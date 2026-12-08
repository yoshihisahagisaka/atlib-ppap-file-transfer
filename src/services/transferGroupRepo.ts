import type { Pool } from 'pg';
import type { GroupRecipient, TransferGroup } from '../domain/transfer';

interface TransferGroupRow {
  id: string;
  sender_email: string;
  sender_name: string | null;
  recipient_note: string | null;
  token_hash: string;
  expires_at: Date;
  max_downloads: number;
  download_count: number;
  revoked_at: Date | null;
  notified_at: Date | null;
  created_at: Date;
}

function toGroup(row: TransferGroupRow): TransferGroup {
  return {
    id: row.id,
    senderEmail: row.sender_email,
    senderName: row.sender_name,
    recipientNote: row.recipient_note,
    tokenHash: row.token_hash,
    expiresAt: row.expires_at,
    maxDownloads: row.max_downloads,
    downloadCount: row.download_count,
    revokedAt: row.revoked_at,
    notifiedAt: row.notified_at,
    createdAt: row.created_at,
  };
}

export interface CreateTransferGroupInput {
  senderEmail: string;
  senderName: string;
  to: string[];
  cc: string[];
  recipientNote: string | null;
  tokenHash: string;
  expiresAt: Date;
  maxDownloads: number;
}

export interface NotificationEnvelope {
  attemptId: string;
  group: TransferGroup;
  recipients: GroupRecipient[];
  files: Array<{filename: string}>;
}
export type NotificationStart = {status:'ready';envelope:NotificationEnvelope}|{status:'skip';reason:'already_started'|'already_accepted'|'files_pending'|'no_clean_files'};
export class NotificationCommitOutcomeUnknown extends Error { constructor(){super('NOTIFICATION_COMMIT_OUTCOME_UNKNOWN');} }

/**
 * 1回のフォーム送信(1〜複数ファイル)を表すエンティティ。ダウンロードURL・OTP認証・期限・DL回数は
 * ここに一本化されており、受信者はグループ単位で1つのリンク・1回のOTP認証で全ファイルにアクセスする。
 */
export class TransferGroupRepo {
  constructor(private readonly pool: Pool, private readonly scope?: { organizationId: string; userId: string }) {}

  /** transfer_groups本体とTo/CC宛先(transfer_group_recipients)を1トランザクションで作成する。 */
  async create(input: CreateTransferGroupInput): Promise<TransferGroup> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query<TransferGroupRow>(
        `INSERT INTO transfer_groups
           (sender_email, sender_name, recipient_note, token_hash, expires_at, max_downloads${this.scope ? ",organization_id,sender_user_id" : ""})
         VALUES ($1, $2, $3, $4, $5, $6${this.scope ? ",$7,$8" : ""})
         RETURNING *`,
        [input.senderEmail, input.senderName, input.recipientNote, input.tokenHash, input.expiresAt, input.maxDownloads, ...(this.scope ? [this.scope.organizationId,this.scope.userId] : [])],
      );
      const row = rows[0];
      if (!row) throw new Error('Failed to create transfer group');

      const recipients: Array<{ email: string; kind: 'to' | 'cc' }> = [
        ...input.to.map((email) => ({ email, kind: 'to' as const })),
        ...input.cc.map((email) => ({ email, kind: 'cc' as const })),
      ];
      for (const r of recipients) {
        await client.query(
          'INSERT INTO transfer_group_recipients (group_id, email, kind) VALUES ($1, $2, $3)',
          [row.id, r.email, r.kind],
        );
      }

      await client.query('COMMIT');
      return toGroup(row);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async findRecipients(groupId: string): Promise<GroupRecipient[]> {
    const { rows } = await this.pool.query<{ email: string; kind: 'to' | 'cc' }>(
      'SELECT email, kind FROM transfer_group_recipients WHERE group_id = $1 ORDER BY kind, email',
      [groupId],
    );
    return rows.map((r) => ({ email: r.email, kind: r.kind }));
  }

  /** ダウンロードページで入力されたメールアドレスが、このグループの登録済みTo宛先かどうか(大文字小文字を無視)。 */
  async isToRecipient(groupId: string, email: string): Promise<boolean> {
    const { rows } = await this.pool.query(
      `SELECT 1 FROM transfer_group_recipients
        WHERE group_id = $1 AND kind = 'to' AND lower(email) = lower($2)`,
      [groupId, email],
    );
    return rows.length > 0;
  }

  async findById(id: string): Promise<TransferGroup | null> {
    const { rows } = await this.pool.query<TransferGroupRow>(`SELECT * FROM transfer_groups WHERE id = $1 ${this.scope ? 'AND organization_id=$2 AND sender_user_id=$3' : ''}`, [id,...(this.scope ? [this.scope.organizationId,this.scope.userId] : [])]);
    const row = rows[0];
    return row ? toGroup(row) : null;
  }

  async findByTokenHash(tokenHash: string): Promise<TransferGroup | null> {
    const { rows } = await this.pool.query<TransferGroupRow>(
      'SELECT * FROM transfer_groups WHERE token_hash = $1',
      [tokenHash],
    );
    const row = rows[0];
    return row ? toGroup(row) : null;
  }

  async listBySender(senderEmail: string, limit = 50): Promise<TransferGroup[]> {
    const { rows } = await this.pool.query<TransferGroupRow>(
      'SELECT * FROM transfer_groups WHERE sender_email = $1 ORDER BY created_at DESC LIMIT $2',
      [senderEmail, limit],
    );
    return rows.map(toGroup);
  }

  /** Persist one notification intent under the group row lock; SMTP is never called inside this transaction. */
  async beginNotification(groupId: string, tokenHash: string, attemptId: string): Promise<NotificationStart> {
    const client=await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result=await client.query<TransferGroupRow>(`SELECT * FROM transfer_groups
        WHERE id=$1 AND token_hash=$2 AND revoked_at IS NULL AND expires_at>now() FOR UPDATE`,[groupId,tokenHash]);
      const row=result.rows[0];
      if(!row) throw new Error('NOTIFICATION_GROUP_INVALID');
      if(row.notified_at){
        const accepted=await client.query(`SELECT 1 FROM audit_logs accepted JOIN audit_logs started
          ON started.id=(accepted.detail->>'attemptId')::uuid AND started.group_id=accepted.group_id
          AND started.event='notification_started' AND started.actor='system'
          WHERE accepted.group_id=$1 AND accepted.event='notification_accepted' LIMIT 1`,[groupId]);
        await client.query('COMMIT');
        return{status:'skip',reason:accepted.rowCount?'already_accepted':'already_started'};
      }
      const prior=await client.query(`SELECT event FROM audit_logs WHERE group_id=$1
        AND event IN ('notification_started','notification_failed','notification_outcome_unknown','notification_accepted') LIMIT 1`,[groupId]);
      if(prior.rowCount){await client.query('COMMIT');return{status:'skip',reason:'already_started'};}
      const files=await client.query<{filename:string}>(`SELECT original_filename filename FROM transfers
        WHERE group_id=$1 AND status='clean' ORDER BY created_at,id`,[groupId]);
      const pending=await client.query(`SELECT 1 FROM transfers WHERE group_id=$1
        AND status IN ('pending_upload','scanning') LIMIT 1`,[groupId]);
      if(pending.rowCount){await client.query('COMMIT');return{status:'skip',reason:'files_pending'};}
      if(!files.rowCount){await client.query('COMMIT');return{status:'skip',reason:'no_clean_files'};}
      const recipients=await client.query<{email:string;kind:'to'|'cc'}>(`SELECT email,kind FROM transfer_group_recipients
        WHERE group_id=$1 ORDER BY kind,email`,[groupId]);
      if(!recipients.rows.some(r=>r.kind==='to')) throw new Error('NOTIFICATION_TO_REQUIRED');
      await client.query(`INSERT INTO audit_logs(id,transfer_id,group_id,event,actor,ip_address,detail)
        VALUES($1,NULL,$2,'notification_started','system',NULL,$3)`,[attemptId,groupId,JSON.stringify({attemptId})]);
      await client.query('COMMIT');
      return{status:'ready',envelope:{attemptId,group:toGroup(row),recipients:recipients.rows.map(r=>({email:r.email,kind:r.kind})),files:files.rows}};
    } catch(error) {try{await client.query('ROLLBACK');}catch{}throw error;} finally {client.release();}
  }

  /** Commercial success requires the accepted audit to reference its persisted start intent. */
  async commercialNotificationAccepted(groupId: string): Promise<boolean> {
    const result=await this.pool.query(`SELECT 1 FROM transfer_groups g
      JOIN audit_logs accepted ON accepted.group_id=g.id AND accepted.event='notification_accepted'
      JOIN audit_logs started ON started.id=(accepted.detail->>'attemptId')::uuid
        AND started.group_id=g.id AND started.event='notification_started' AND started.actor='system'
      WHERE g.id=$1 AND g.notified_at IS NOT NULL LIMIT 1`,[groupId]);
    return (result.rowCount??0)>0;
  }

  /** SMTP acceptance is already known; this transaction atomically marks both group and audit evidence. */
  async acceptNotification(groupId: string, attemptId: string, acceptedCount: number): Promise<void> {
    const client=await this.pool.connect();let phase:'before'|'transaction'|'commit-sent'|'committed'='before';
    try {
      await client.query('BEGIN');phase='transaction';
      const group=await client.query('SELECT notified_at FROM transfer_groups WHERE id=$1 FOR UPDATE',[groupId]);
      if(group.rowCount!==1 || group.rows[0].notified_at) throw new Error('NOTIFICATION_ACCEPT_STATE_INVALID');
      const started=await client.query(`SELECT 1 FROM audit_logs WHERE id=$1 AND group_id=$2
        AND event='notification_started' AND actor='system'`,[attemptId,groupId]);
      const terminal=await client.query(`SELECT 1 FROM audit_logs WHERE group_id=$1
        AND event IN ('notification_failed','notification_outcome_unknown','notification_accepted') LIMIT 1`,[groupId]);
      if(started.rowCount!==1 || terminal.rowCount) throw new Error('NOTIFICATION_ACCEPT_STATE_INVALID');
      await client.query('UPDATE transfer_groups SET notified_at=now() WHERE id=$1 AND notified_at IS NULL',[groupId]);
      await client.query(`INSERT INTO audit_logs(transfer_id,group_id,event,actor,ip_address,detail)
        VALUES(NULL,$1,'notification_accepted','system',NULL,$2)`,[groupId,JSON.stringify({attemptId,acceptedCount})]);
      phase='commit-sent';await client.query('COMMIT');phase='committed';
    } catch(error) {
      if(phase==='commit-sent') throw new NotificationCommitOutcomeUnknown();
      if(phase==='transaction')try{await client.query('ROLLBACK');}catch{}
      throw error;
    } finally {client.release();}
  }

  /** A started attempt is terminal and never retried automatically, even when SMTP outcome is unknown. */
  async recordNotificationOutcome(groupId: string, attemptId: string,
    event: 'notification_failed'|'notification_outcome_unknown', code: string): Promise<void> {
    const client=await this.pool.connect();
    try {
      await client.query('BEGIN');
      const group=await client.query('SELECT notified_at FROM transfer_groups WHERE id=$1 FOR UPDATE',[groupId]);
      const started=await client.query(`SELECT 1 FROM audit_logs WHERE id=$1 AND group_id=$2 AND event='notification_started'`,[attemptId,groupId]);
      const terminal=await client.query(`SELECT 1 FROM audit_logs WHERE group_id=$1
        AND event IN ('notification_failed','notification_outcome_unknown','notification_accepted') LIMIT 1`,[groupId]);
      if(group.rowCount!==1 || group.rows[0].notified_at || started.rowCount!==1) throw new Error('NOTIFICATION_OUTCOME_STATE_INVALID');
      if(!terminal.rowCount)await client.query(`INSERT INTO audit_logs(transfer_id,group_id,event,actor,ip_address,detail)
        VALUES(NULL,$1,$2,'system',NULL,$3)`,[groupId,event,JSON.stringify({attemptId,code})]);
      await client.query('COMMIT');
    } catch(error){try{await client.query('ROLLBACK');}catch{}throw error;}finally{client.release();}
  }

  /** Legacy internal-mode claim. Commercial mode uses begin/accept notification evidence instead. */
  async claimForNotification(groupId: string): Promise<boolean> {
    const {rowCount}=await this.pool.query(
      'UPDATE transfer_groups SET notified_at=now() WHERE id=$1 AND notified_at IS NULL',[groupId]);
    return (rowCount??0)>0;
  }

  async incrementDownload(id: string): Promise<void> {
    await this.pool.query('UPDATE transfer_groups SET download_count = download_count + 1 WHERE id = $1', [id]);
  }

  /** Atomic gate for issued download links, including concurrent OTP verification. */
  async claimDownload(id: string): Promise<boolean> {
    const {rowCount}=await this.pool.query(`UPDATE transfer_groups SET download_count=download_count+1
      WHERE id=$1 AND revoked_at IS NULL AND expires_at>now() AND download_count<max_downloads RETURNING id`,[id]);
    return (rowCount ?? 0)>0;
  }

  async revoke(id: string): Promise<void> {
    await this.pool.query(`UPDATE transfer_groups SET revoked_at = now() WHERE id = $1 ${this.scope ? 'AND organization_id=$2 AND sender_user_id=$3' : ''}`, [id,...(this.scope ? [this.scope.organizationId,this.scope.userId] : [])]);
  }
}
