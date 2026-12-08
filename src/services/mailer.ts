import nodemailer, { type Transporter } from 'nodemailer';
import type { Config } from '../config';

export class MailAcceptanceError extends Error {
  readonly code: 'SMTP_PARTIAL_ACCEPTANCE'|'SMTP_OUTCOME_UNKNOWN';
  constructor(code: 'SMTP_PARTIAL_ACCEPTANCE'|'SMTP_OUTCOME_UNKNOWN') { super(code);this.code=code; }
}

function address(value: unknown): string {
  if (typeof value==='string') return value.trim().toLowerCase();
  if (value && typeof value==='object' && 'address' in value && typeof value.address==='string') return value.address.trim().toLowerCase();
  return '';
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
   * To/CCはSMTPのネイティブなTo/Ccヘッダで同送する(本文は同一)。ダウンロード権限の実際の境界は
   * ここではなくOTP認証側にある — CCは本文のリンクを見えても、Toの受信箱宛にしか
   * OTPコードが送られないため、自分でダウンロードを完了させることはできない。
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
    const legacyText =
      `atLIB株式会社の${params.senderName}(${params.senderEmail})よりファイルが送信されました。\n\n` +
      `有効期限: ${expiresLabel}\n` +
      noteLine +
      `\n【送付ファイル】\n${fileList}\n\n` +
      `以下のリンクからダウンロードしてください(確認コードの入力が必要です。宛先(To)欄に記載の` +
      `ご自身のメールアドレスをダウンロードページで入力すると、その宛先に確認コードが届きます):\n` +
      `${params.downloadUrl}\n\n` +
      `※このメールに心当たりがない場合は破棄してください。返信は受け付けておりません。`;
    const info=await this.transporter.sendMail({
      from: this.fromHeader,
      replyTo: this.commercialMode ? params.senderEmail : undefined,
      to: params.to,
      cc: params.cc.length > 0 ? params.cc : undefined,
      subject,
      text: this.commercialMode ? commercialText : legacyText,
    });
    const expected=new Set([...params.to,...params.cc].map(address).filter(Boolean));
    const accepted=new Set((Array.isArray(info.accepted)?info.accepted:[]).map(address).filter(Boolean));
    const rejected=(Array.isArray(info.rejected)?info.rejected:[]).map(address).filter(Boolean);
    if (!this.commercialMode) return {acceptedCount:accepted.size};
    if (accepted.size===0 && expected.size>0 && rejected.length===0) throw new MailAcceptanceError('SMTP_OUTCOME_UNKNOWN');
    if (rejected.length>0 || accepted.size!==expected.size || [...expected].some(x=>!accepted.has(x))) {
      throw new MailAcceptanceError('SMTP_PARTIAL_ACCEPTANCE');
    }
    return {acceptedCount:accepted.size};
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
