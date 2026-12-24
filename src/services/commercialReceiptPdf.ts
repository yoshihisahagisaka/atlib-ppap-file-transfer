/** Phase 5-F: reuse Sales Tools freeDiagnosisDesignV2ReportPdf.ts at
 * 3746b27d7c87789b84db29ecc699e9033c2fa9d2 (blob 787f00e...).
 * Only the isolated template/layout and output bounds differ.
 * Chromium is injected from the approved Playwright runtime; no browser install,
 * auto-launch, or dependency change in the existing Secure Send runtime. */
import {createHash} from 'node:crypto';
import {z} from 'zod';

const text=z.string().min(1).max(120).refine(s=>s===s.trim()&&!/[\x00-\x1f\x7f]/.test(s));
const integer=z.number().safe().int().nonnegative();
const date=z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(s=>{const d=new Date(s+'T00:00:00Z');return Number.isFinite(d.getTime())&&d.toISOString().slice(0,10)===s;});
export const receiptIdSchema=z.string().uuid().regex(/^[0-9a-f-]+$/);
export const FORMAL_RECEIPT_ISSUER=Object.freeze({issuerName:'atLIB株式会社',issuerAddress:'〒104-0032 東京都中央区八丁堀4-12-7 明豊パークタワービル3階',registrationNumber:'T6010403020290',taxRateBps:1000,rounding:'floor' as const});
export function receiptRecipientAllowed(to:string,environment:'test'|'live'):boolean {
 const test=/^[A-Za-z0-9._+-]{1,64}@example\.invalid$/.test(to);
 return environment==='test'?test:environment==='live'&&to.length<=254&&/^[A-Za-z0-9._+-]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(to)&&!/\.invalid$/i.test(to);
}
const matchesFormal=(s:{issuerName:string;issuerAddress:string;registrationNumber:string;taxRateBps:number;rounding:string})=>Object.entries(FORMAL_RECEIPT_ISSUER).every(([k,v])=>s[k as keyof typeof s]===v);
export const receiptApprovalSchema=z.object({
 reference:z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/),billingName:text,
 billingEmail:z.string().max(254),
 accountingEmail:z.string().max(254),
 issuerName:text,issuerAddress:text,registrationNumber:z.enum(['T0000000000000','T6010403020290']),
 taxRateBps:integer.max(10000),rounding:z.enum(['floor','ceil','half_up']),
}).strict().refine(x=>{
 const env=x.registrationNumber==='T0000000000000'?'test':'live';
 return x.billingEmail.toLowerCase()!==x.accountingEmail.toLowerCase()&&receiptRecipientAllowed(x.billingEmail,env)&&receiptRecipientAllowed(x.accountingEmail,env)&&(env==='test'||matchesFormal(x));
});
const snapshot=z.object({
 receiptId:receiptIdSchema,environment:z.enum(['test','live']),purpose:z.enum(['initial_contract','renewal','additional_capacity']),
 capturedAt:integer,startsAt:integer,endsAt:integer,
 subtotalYen:integer.max(999999999),taxYen:integer.max(999999999),totalYen:integer.positive().max(999999999),
 quantity:integer.positive(),billingName:text,issuerName:text,issuerAddress:text,registrationNumber:z.enum(['T0000000000000','T6010403020290']),
 taxRateBps:integer.max(10000),rounding:z.enum(['floor','ceil','half_up']),
}).strict().superRefine((s,ctx)=>{
 const dates=[s.capturedAt,s.startsAt,s.endsAt];
 const raw=s.subtotalYen*s.taxRateBps/10000; // <= 10^13: exact integer multiplication, no separately rounded line.
 const tax=s.rounding==='floor'?Math.floor(raw):s.rounding==='ceil'?Math.ceil(raw):Math.floor(raw+0.5);
 if((s.environment==='test'?s.registrationNumber!=='T0000000000000':!matchesFormal(s))||dates.some(v=>v<946684800000||v>253402214399999)||s.startsAt>=s.endsAt
  ||s.subtotalYen+s.taxYen!==s.totalYen||tax!==s.taxYen
  ||(s.purpose!=='additional_capacity'&&s.quantity>50))ctx.addIssue({code:z.ZodIssueCode.custom,message:'INVALID_RECEIPT_SNAPSHOT'});
});
export const receiptRenderInputSchema=z.object({snapshot,issuedDate:date}).strict();
export type ReceiptRenderInput=z.infer<typeof receiptRenderInputSchema>;
export type ReceiptApproval=z.infer<typeof receiptApprovalSchema>;
const escape=(s:string)=>s.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!));
const jst=(ms:number)=>new Date(ms+9*3600000).toISOString().slice(0,10);
const yen=(n:number)=>n.toLocaleString('ja-JP')+' 円';
export const receiptPdfSha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
export const receiptFilename=(id:string)=>'SS-'+receiptIdSchema.parse(id)+'.pdf';

/** Bounded A4 Japanese receipt: test mark remains on fixtures; live uses approved issuer.
 * No network, raw provider IDs or billing addresses in the HTML. */
export function renderCommercialReceiptHtml(value:ReceiptRenderInput):string {
 const {snapshot:s,issuedDate}=receiptRenderInputSchema.parse(value);
 const purpose={initial_contract:'初回契約',renewal:'継続契約',additional_capacity:'追加容量'}[s.purpose];
 const quantity=s.purpose==='additional_capacity'?s.quantity.toLocaleString('ja-JP')+' bytes':s.quantity+' 送信者ID';
 return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><style>
 @page { size:A4; margin:15mm; } *{box-sizing:border-box} body{margin:0;font-family:"Noto Sans CJK JP",sans-serif;color:#172b43;font-size:10pt;line-height:1.45} main{width:180mm;max-width:100%;overflow-wrap:anywhere} h1{font-size:22pt;margin:7mm 0 2mm;color:#172b43} h2{font-size:12pt;margin:0 0 2mm} .mark{border:2px solid #ba3643;color:#ba3643;text-align:center;font-weight:bold;padding:2mm} .meta{font-size:9pt;text-align:right;margin-top:2mm} .parties{display:grid;grid-template-columns:1fr 1fr;gap:5mm;margin:7mm 0} .party{border-top:1px solid #8092a0;padding-top:3mm} .total{padding:4mm;background:#eaf2f7;margin:4mm 0;font-size:16pt;font-weight:bold} table{border-collapse:collapse;width:100%;margin:4mm 0;table-layout:fixed} td,th{border-bottom:1px solid #bac5ce;padding:3mm 2mm;text-align:left;vertical-align:top} th{background:#eaf2f7} .money{text-align:right;width:42mm} .note{font-size:9pt;margin-top:6mm} p{margin:1mm 0} </style></head><body><main>
 ${s.environment==='test'?'<div class="mark">テスト帳票・無効（正式な請求書・領収書ではありません）</div>':''}
 <div class="meta">証憑番号：SS-${escape(s.receiptId)}<br>発行日：${issuedDate}</div>
 <h1>請求書兼領収書</h1><p>Secure Send</p>
 <div class="parties"><section class="party"><h2>交付先</h2><p>${escape(s.billingName)} 御中</p></section><section class="party"><h2>発行者${s.environment==='test'?'（検証値）':''}</h2><p>${escape(s.issuerName)}</p><p>${escape(s.issuerAddress)}</p><p>登録番号${s.environment==='test'?'（検証値）':''}：${s.registrationNumber}</p></section></div>
 <div class="total">お支払済み${s.environment==='test'?'（テスト）':''}　${yen(s.totalYen)}</div>
 <p>決済日：${jst(s.capturedAt)}（日本時間）</p>
 <p>対象期間：${jst(s.startsAt)} 〜 ${jst(s.endsAt)}（終了日を含まない）</p>
 <table><thead><tr><th>取引内容</th><th>数量</th><th class="money">金額（税抜）</th></tr></thead><tbody><tr><td>Secure Send　${purpose}</td><td>${quantity}</td><td class="money">${yen(s.subtotalYen)}</td></tr><tr><td colspan="2">小計</td><td class="money">${yen(s.subtotalYen)}</td></tr><tr><td colspan="2">消費税（${s.taxRateBps/100}%）</td><td class="money">${yen(s.taxYen)}</td></tr><tr><th colspan="2">合計（税込）</th><th class="money">${yen(s.totalYen)}</th></tr></tbody></table>
 ${s.environment==='test'?'<p class="note">隔離検証用です。実際の決済・会計処理には使用できません。</p>':'<p class="note">お問い合わせ：https://www.atlib.jp/</p>'}
 </main></body></html>`;
}

/** Narrow structural boundary around the existing trusted Chromium driver. */
export interface ReceiptChromium {
 launch(options:{headless:true;timeout:number}):Promise<{
 newContext(options:{serviceWorkers:'block';javaScriptEnabled:false}):Promise<{
 route(pattern:string,handler:(route:{abort():Promise<void>})=>Promise<void>):Promise<unknown>;
 newPage():Promise<{
 setContent(html:string,options:{waitUntil:'load';timeout:number}):Promise<void>;
 emulateMedia(options:{media:'print'}):Promise<void>;
 pdf(options:{format:'A4';printBackground:true;preferCSSPageSize:true}):Promise<Uint8Array>;
 }>;
 }>;
 close():Promise<void>;
 }>;
}
/** The trusted Chromium output uses cleartext page dictionaries. Reject
 * unsupported/compressed object-stream PDFs and anything other than one page.
 * Actual page count and layout must independently pass pdfinfo/visual acceptance
 * on the pinned Playwright/JP-font image before enabling the production path. */
export function assertReceiptPdf(bytes:Buffer):void {
 if(!Buffer.isBuffer(bytes)||bytes.length<1000||bytes.length>1048576||bytes.subarray(0,5).toString('ascii')!=='%PDF-')throw Error('RECEIPT_PDF_INVALID');
 const body=bytes.toString('latin1');
 if(/\/ObjStm\b|\/Encrypt\b/.test(body)||(body.match(/\/Type\s*\/Page\b/g)||[]).length!==1
  ||(body.match(/\/Type\s*\/Pages\b/g)||[]).length!==1||!/\/Count\s+1\b/.test(body)
  ||!body.trimEnd().endsWith('%%EOF'))throw Error('RECEIPT_PDF_NOT_ONE_PAGE');
}
export function createCommercialReceiptRenderer(chromium:ReceiptChromium):(input:ReceiptRenderInput)=>Promise<Buffer> {
 let active=false; // same one-at-a-time capacity pattern as Sales Tools.
 return async input=>{
  const html=renderCommercialReceiptHtml(input);
  if(active)throw Error('RECEIPT_PDF_BUSY');active=true;
  try{
   const browser=await chromium.launch({headless:true,timeout:30_000});
   try{
    const context=await browser.newContext({serviceWorkers:'block',javaScriptEnabled:false});
    await context.route('**/*',route=>route.abort());
    const page=await context.newPage();
    await page.setContent(html,{waitUntil:'load',timeout:30_000});
    await page.emulateMedia({media:'print'});
    let timeout:NodeJS.Timeout|undefined;
    const pdf=Buffer.from(await Promise.race([
     page.pdf({format:'A4',printBackground:true,preferCSSPageSize:true}),
     new Promise<never>((_,reject)=>{timeout=setTimeout(()=>reject(Error('RECEIPT_PDF_TIMEOUT')),60_000);}),
    ]).finally(()=>{if(timeout)clearTimeout(timeout);}));
    assertReceiptPdf(pdf);return pdf;
   }finally{await browser.close();}
  }finally{active=false;}
 };
}
