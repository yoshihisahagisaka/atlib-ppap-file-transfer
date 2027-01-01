import nodemailer, { type Transporter } from 'nodemailer';
import type { Config } from '../config';
import { assertReceiptPdf, receiptFilename, receiptRecipientAllowed } from './commercialReceiptPdf';

export class MailAcceptanceError extends Error {
  readonly code: 'SMTP_PARTIAL_ACCEPTANCE'|'SMTP_OUTCOME_UNKNOWN';
  constructor(code: 'SMTP_PARTIAL_ACCEPTANCE'|'SMTP_OUTCOME_UNKNOWN') { super(code);this.code=code; }
}

function address(value: unknown): string {
  if (typeof value==='string') return value.trim().toLowerCase();
  if (value && typeof value==='object' && 'address' in value && typeof value.address==='string') return value.address.trim().toLowerCase();
  return '';
}

function uniqueRecipients(values: string[], excluded = new Set<string>()): string[] {
  const seen = new Set(excluded);
  return values.filter((value) => {
    const normalized = address(value);
    if (!normalized || seen.has(normalized)) return false;
    seen.add(normalized);
    return true;
  });
}

function acceptedRecipientCount(
  info: { accepted?: unknown; rejected?: unknown },
  recipients: string[],
): number {
  const expected = new Set(recipients.map(address).filter(Boolean));
  const accepted = new Set((Array.isArray(info.accepted) ? info.accepted : []).map(address).filter(Boolean));
  const rejected = (Array.isArray(info.rejected) ? info.rejected : []).map(address).filter(Boolean);
  if (accepted.size === 0 && expected.size > 0 && rejected.length === 0) {
    throw new MailAcceptanceError('SMTP_OUTCOME_UNKNOWN');
  }
  if (rejected.length > 0 || accepted.size !== expected.size || [...expected].some((item) => !accepted.has(item))) {
    throw new MailAcceptanceError('SMTP_PARTIAL_ACCEPTANCE');
  }
  return accepted.size;
}

export class Mailer {
  private readonly transporter: Transporter;
  private readonly fromHeader: string;
  private readonly serviceName: string;
  private readonly commercialMode: boolean;

  constructor(config: Config['smtp'], commercialMode = false) {
    this.commercialMode = commercialMode;
    this.transporter = nodemailer.createTransport({
      host: config.host,
      port: config.port,
      secure: false, // 587 + STARTTLS
      auth: { user: config.user, pass: config.password },
    });
    // 受信メールボックスの送信者名が "noreply" とだけ表示されるのを避けるため、表示名を付与する。
    this.serviceName = commercialMode ? 'Secure Send' : 'atLIB株式会社';
    this.fromHeader = `"${this.serviceName}" <${config.from}>`;
  }

  /**
   * 同じフォーム送信でアップロードされた複数ファイル(clean判定のもののみ)をまとめて1通・1リンクで
   * 通知する。1ファイルの送信でもこのメソッドを使う(filesが1件のリストになるだけ)。
   * 商用モードではToとCCを別送し、CC通知に製品生成ダウンロードURLやOTP案内を含めない。
   * 社内版は従来どおりTo/Ccヘッダで同送する。
   */
  async sendGroupDownloadLinkNotice(params: {
    to: string[];
    cc: string[];
    senderEmail: string;
    senderName: string;
    note: string | null;
    expiresAt: Date;
    downloadUrl: string;
    files: Array<{ filename: string }>;
  }): Promise<{acceptedCount: number}> {
    const expiresLabel = params.expiresAt.toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' });
    const noteLine = params.note ? `\n添付メッセージ: ${params.note}\n` : '';
    const fileList = params.files.map((f) => `・${f.filename}`).join('\n');
    const subject = this.commercialMode
      ? `【Secure Send】${params.senderName}様からファイルが届いています`
      : `atLIB株式会社 ${params.senderName} より ファイルが届いています`;
    const commercialNote = params.note ? `\n【送信者からのメッセージ】\n${params.note}\n` : '';
    const commercialText =
      `${params.senderName}（${params.senderEmail}）様から、Secure Sendを利用してファイルが送信されました。\n` +
      commercialNote +
      `\n【送付ファイル】\n${fileList}\n\n` +
      `ダウンロード期限：${expiresLabel}\n\n` +
      `■ ダウンロード方法\n\n` +
      `1. 以下のリンクを開いてください。\n` +
      `2. ご自身のメールアドレスを入力してください。\n` +
      `3. メールで届く確認コードを入力し、ファイルをダウンロードしてください。\n\n` +
      `${params.downloadUrl}\n\n` +
      `※ファイルに関するお問い合わせは、送信者へご連絡ください。\n` +
      `※このメールにお心当たりがない場合は、リンクを開かずに削除してください。\n\n` +
      `――――――――――\n` +
      `Secure Send\n` +
      `提供：atLIB株式会社\n` +
      `https://service.atlib.jp/secure-send/`;
    const commercialCcText =
      `${params.senderName}（${params.senderEmail}）様が、Secure Sendを利用してファイルを共有しました。\n` +
      commercialNote +
      `\n【送付ファイル】\n${fileList}\n\n` +
      `このメールは共有先のCC受信者への通知です。\n` +
      `CC受信者にはファイルのダウンロード権限がありません。\n\n` +
      `※ファイルに関するお問い合わせは、送信者へご連絡ください。\n` +
      `※このメールにお心当たりがない場合は、削除してください。\n\n` +
      `――――――――――\n` +
      `Secure Send\n` +
      `提供：atLIB株式会社\n` +
      `https://service.atlib.jp/secure-send/`;
    const legacyText =
      `atLIB株式会社の${params.senderName}(${params.senderEmail})よりファイルが送信されました。\n\n` +
      `有効期限: ${expiresLabel}\n` +
      noteLine +
      `\n【送付ファイル】\n${fileList}\n\n` +
      `以下のリンクからダウンロードしてください(確認コードの入力が必要です。宛先(To)欄に記載の` +
      `ご自身のメールアドレスをダウンロードページで入力すると、その宛先に確認コードが届きます):\n` +
      `${params.downloadUrl}\n\n` +
      `※このメールに心当たりがない場合は破棄してください。返信は受け付けておりません。`;
    if (this.commercialMode) {
      const to = uniqueRecipients(params.to);
      const toAddresses = new Set(to.map(address));
      const cc = uniqueRecipients(params.cc, toAddresses);
      const toInfo = await this.transporter.sendMail({
        from: this.fromHeader,
        replyTo: params.senderEmail,
        to,
        subject,
        text: commercialText,
      });
      let acceptedCount = acceptedRecipientCount(toInfo, to);
      if (cc.length > 0) {
        const ccInfo = await this.transporter.sendMail({
          from: this.fromHeader,
          replyTo: params.senderEmail,
          to: cc,
          subject,
          text: commercialCcText,
        });
        acceptedCount += acceptedRecipientCount(ccInfo, cc);
      }
      return { acceptedCount };
    }
    const info=await this.transporter.sendMail({
      from: this.fromHeader,
      to: params.to,
      cc: params.cc.length > 0 ? params.cc : undefined,
      subject,
      text: legacyText,
    });
    const accepted=new Set((Array.isArray(info.accepted)?info.accepted:[]).map(address).filter(Boolean));
    return {acceptedCount:accepted.size};
  }

  /** Invitation only; use the existing SMTP transport and explicit recipient acceptance.
      Do not log the URL or provider failure body. */
  async sendCommercialInvitation(to: string, inviteUrl: string, expiresAt: Date): Promise<void> {
    const url = new URL(inviteUrl);
    if (!this.commercialMode || url.protocol !== 'https:' || url.pathname !== '/invite/' || url.search ||
        !/^#token=[A-Za-z0-9_-]{43}$/.test(url.hash) || url.username || url.password ||
        !Number.isFinite(expiresAt.getTime())) throw new Error('INVALID_COMMERCIAL_INVITATION');
    const info = await this.transporter.sendMail({
      from: this.fromHeader, to,
      subject: '【Secure Send】利用者招待のお知らせ',
      text: 'Secure Sendの企業管理者から利用者として招待されました。\n\n' +
        '以下のリンクから招待されたメールアドレスのアカウントでログインしてください。\n' +
        url.toString() + '\n\n' +
        '有効期限：' + expiresAt.toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'}) + '\n' +
        '招待URLを第三者に共有しないでください。お心当たりがない場合は、このメールを削除してください。\n\n' +
        'Secure Send\n提供：atLIB株式会社',
    });
    acceptedRecipientCount(info,[to]);
  }

  /** Existing Phase 5-F SMTP attachment path. Test mode never sends to real destinations. */
  async sendCommercialReceipt(to: string, receiptId: string, pdf: Buffer, environment:'test'|'live'='test'): Promise<void> {
    if (!this.commercialMode || !receiptRecipientAllowed(to,environment)) {
      throw new Error('INVALID_COMMERCIAL_RECEIPT_RECIPIENT');
    }
    assertReceiptPdf(pdf);
    const filename=receiptFilename(receiptId);
    const info=await this.transporter.sendMail({
      from:this.fromHeader,to,
      subject:environment==='test'?'【Secure Send】テスト帳票（無効）':'【Secure Send】請求書兼領収書',
      text:environment==='test'?'隔離検証用の請求書兼領収書です。実際の決済・会計処理には使用できません。':'Secure Sendの請求書兼領収書を添付いたします。内容をご確認ください。',
      attachments:[{filename,content:pdf,contentType:'application/pdf'}],
      disableFileAccess:true,disableUrlAccess:true,
    });
    acceptedRecipientCount(info,[to]);
  }

  async sendOtpCode(to: string, code: string, filename: string): Promise<void> {
    const commercialText =
      `ファイルのダウンロードに必要な確認コードをお知らせします。\n\n` +
      `確認コード：${code}\n\n` +
      `ダウンロードページに上記の確認コードを入力してください。\n\n` +
      `確認コードの有効期限は10分間です。\n\n` +
      `※確認コードを第三者に共有しないでください。\n` +
      `※お心当たりがない場合は、このメールを削除してください。\n\n` +
      `――――――――――\n` +
      `Secure Send\n` +
      `提供：atLIB株式会社`;
    await this.transporter.sendMail({
      from: this.fromHeader,
      to,
      subject: this.commercialMode
        ? '【Secure Send】ダウンロード確認コードのお知らせ'
        : `【atLIB】ダウンロード確認コード: ${code}`,
      text: this.commercialMode ? commercialText :
        `ファイル「${filename}」のダウンロード確認コードです。\n\n` +
        `確認コード: ${code}\n\n` +
        `このコードは10分間有効です。ダウンロードページに入力してください。\n` +
        `※心当たりがない場合はこのメールを破棄してください。`,
    });
  }

  async sendInfectedNotice(to: string, filename: string): Promise<void> {
    await this.transporter.sendMail({
      from: this.fromHeader,
      to,
      subject: `【${this.serviceName}】ウイルススキャンでファイルが検出されました(${filename})`,
      text:
        `送信いただいたファイル「${filename}」からウイルス/マルウェアの疑いが検出されたため、\n` +
        `安全のため削除し、受信者への送信をブロックしました。\n\n` +
        `お手数ですが、送信元ファイルをウイルスチェックのうえ再送信をお願いします。\n` +
        `解消しない場合は情報システム担当までご連絡ください。`,
    });
  }

  async sendStaffAlert(to: string, subject: string, body: string): Promise<void> {
    const prefix = this.commercialMode ? 'Secure Send' : 'PPAP回避システム';
    await this.transporter.sendMail({ from: this.fromHeader, to, subject: `【${prefix}】${subject}`, text: body });
  }

  /** Commercial usage notifier supplies only current tenant admins and a minimal, token-free body. */
  async sendUsageNotice(to: string[], subject: string, text: string): Promise<void> {
    await this.transporter.sendMail({ from: this.fromHeader, to, subject, text });
  }
}
