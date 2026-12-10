import { asyncRoute } from '../lib/asyncRoute';
import { Router } from 'express';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import type { Config } from '../config';
import type { TransferRepo } from '../services/transferRepo';
import type { AuditLogRepo } from '../services/auditLogRepo';
import type { StorageService } from '../services/storageService';
import type { CommercialSendConnection } from '../services/commercialSendConnection';
import { requestScan } from '../services/scanClient';

const createSchema = z.object({
  groupId: z.string().uuid(),
  filename: z.string().min(1).max(500),
  contentType: z.string().min(1).max(255),
  sizeBytes: z.number().int().positive(),
});

const completeSchema = z.object({
  groupId: z.string().uuid(),
  groupToken: z.string().min(1),
});

export function createUploadRouter(
  transferRepo: TransferRepo,
  auditLogRepo: AuditLogRepo,
  storageService: StorageService,
  config: Config,
  commercial?: CommercialSendConnection,
  commercialGroupToken: (id: string, token: string) => Promise<boolean> = async () => false,
  scan: typeof requestScan = requestScan,
  commercialGroupNotified: (id: string) => Promise<boolean> = async () => false,
) {
  const router = Router();

  router.post('/', asyncRoute(async (req, res) => {
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid request', details: parsed.error.flatten() });
      return;
    }
    const input = parsed.data;
    const senderEmail = req.userEmail;
    if (!senderEmail) {
      res.status(401).json({ error: 'Not authenticated' });
      return;
    }

    const maxBytes = config.transfer.maxUploadSizeMb * 1024 * 1024;
    if (input.sizeBytes > maxBytes) {
      res.status(413).json({ error: `File too large (max ${config.transfer.maxUploadSizeMb}MB)` });
      return;
    }

    // オブジェクトパスはgroupId配下にランダムなプレフィックスを付けて格納する。バケット自体が
    // 非公開でダウンロードは常に署名付きURL経由のため、パスそのものを秘匿する必要はない。
    if (commercial) await commercial.assertGroup(input.groupId,input.sizeBytes);
    const objectPath = storageService.objectPath(input.groupId, `${randomUUID()}-${input.filename}`);

    const transfer = await transferRepo.create({
      groupId: input.groupId,
      senderEmail,
      originalFilename: input.filename,
      contentType: input.contentType,
      sizeBytes: input.sizeBytes,
      storageObject: objectPath,
    });

    await auditLogRepo.log({
      transferId: transfer.id,
      groupId: input.groupId,
      event: 'created',
      actor: senderEmail,
      ipAddress: req.ip ?? null,
      detail: { filename: input.filename },
    });

    const grant = commercial ? await commercial.reserve(transfer.id,input.groupId,input.sizeBytes,input.contentType) :
      { uploadUrl: await storageService.createUploadUrl(objectPath,input.contentType) };

    res.status(201).json({
      transferId: transfer.id,
      ...grant,
    });
  }));

  router.post('/:id/complete', asyncRoute(async (req, res) => {
    const senderEmail = req.userEmail;
    if (!senderEmail) {
      res.status(401).json({ error: 'Not authenticated' });
      return;
    }
    const parsed = completeSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid request' });
      return;
    }

    const transfer = await transferRepo.findById(req.params.id as string);
    if (!transfer || transfer.senderEmail !== senderEmail || transfer.groupId !== parsed.data.groupId) {
      res.status(404).json({ error: 'Transfer not found' });
      return;
    }
    if (!commercial && transfer.status !== 'pending_upload') {
      res.status(409).json({ error: `Transfer is already in status: ${transfer.status}` });
      return;
    }

    // Verify token before a scan can send recipient notifications. Never accept an arbitrary link token.
    if (commercial) {
      const group = await commercialGroupToken(transfer.groupId!, parsed.data.groupToken);
      if (!group) { res.status(404).json({error:'Group not found'}); return; }
    }
    const metadata = commercial ? await commercial.complete(transfer.id,parsed.data.groupId) :
      await storageService.getMetadata(transfer.storageObject);
    if (!metadata) {
      res.status(409).json({ error: 'Upload not found in storage yet' });
      return;
    }

    if (!commercial) await transferRepo.markUploaded(transfer.id);
    await auditLogRepo.log({
      transferId: transfer.id,
      groupId: parsed.data.groupId,
      event: 'uploaded',
      actor: senderEmail,
      ipAddress: req.ip ?? null,
      detail: { sizeBytes: 'bytes' in metadata ? metadata.bytes : metadata.sizeBytes },
    });

    if (commercial && (transfer.status === 'clean' || transfer.status === 'infected')) {
      const incomplete=await transferRepo.countIncompleteInGroup(parsed.data.groupId);
      if(incomplete>0){res.json({ok:true});return;}
      const clean=await transferRepo.findCleanInGroup(parsed.data.groupId);
      if(clean.length>0 && !(await commercialGroupNotified(parsed.data.groupId))){
        res.status(409).json({error:'notification_not_confirmed'});return;
      }
      res.json({ok:true}); return;
    }
    if (!config.scanServiceUrl) {
      req.log.error('SCAN_SERVICE_URL is not configured');
      res.status(500).json({ error: 'scan_not_configured' });
      return;
    }

    // ここでスキャンサービスを同期呼び出しし、完了(clean/infected判定・DB更新まで)を待ってから
    // レスポンスする。受信者への統合通知メールは、同じフォーム送信内の全ファイルのスキャンが
    // 出揃った時点で(このリクエストがその最後の1件だった場合に)scan-server側から送られる。
    try {
      await scan(
        config.scanServiceUrl,
        {
          bucket: config.storageBucket,
          objectName: transfer.storageObject,
          groupId: parsed.data.groupId,
          groupToken: parsed.data.groupToken,
        },
        req.log,
      );
    } catch (err) {
      req.log.error(commercial ? { code: 'SCAN_FAILED' } : { err }, 'Synchronous scan request failed');
      res.status(502).json({ error: 'scan_failed' });
      return;
    }

    if (commercial) {
      const incomplete=await transferRepo.countIncompleteInGroup(parsed.data.groupId);
      if(incomplete===0){
        const clean=await transferRepo.findCleanInGroup(parsed.data.groupId);
        if(clean.length>0 && !(await commercialGroupNotified(parsed.data.groupId))){
          res.status(409).json({error:'notification_not_confirmed'});return;
        }
      }
    }

    res.json({ ok: true });
  }));

  router.get('/', asyncRoute(async (req, res) => {
    const senderEmail = req.userEmail;
    if (!senderEmail) {
      res.status(401).json({ error: 'Not authenticated' });
      return;
    }
    const rows = await transferRepo.listHistoryBySender(senderEmail);
    res.json({
      transfers: rows.map((t) => ({
        id: t.id,
        groupId: t.groupId,
        recipientEmail: t.recipientEmail,
        filename: t.filename,
        sizeBytes: t.sizeBytes,
        status: t.groupRevoked ? 'revoked' : t.status,
        downloadCount: t.downloadCount,
        maxDownloads: t.maxDownloads,
        expiresAt: t.expiresAt,
        createdAt: t.createdAt,
      })),
    });
  }));

  return router;
}
