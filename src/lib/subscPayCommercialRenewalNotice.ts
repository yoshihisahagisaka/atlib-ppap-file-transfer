/** Standard SubscPay HTTP API only: documented recurring-payment kickback.
 * https://docs.subsc-pay.jp/api/ (自動課金実行結果通知/停止結果通知)
 * A notification by itself has no store ID, currency, capture timestamp, or
 * cancellation proof. It is a reconciliation hint, NEVER VerifiedCapture.
 * This pure parser has no listener, persistence, or network. No raw IP or
 * forwarded-header assertion establishes trust. Reuse existing authenticated
 * provider/management reconciliation before any entitlement transaction.
 */
import {hold,positiveProviderId,validateAmount,type Hold} from './subscPayCommercialProtocol';

type Ref=Readonly<{gid:string;acid:string;cod:string}>;
export type RenewalNotice=Readonly<{
 status:'REVIEW_REQUIRED';ref:Ref;
 result:'SUCCESS_REPORTED'|'FAILED_STOPPED'|'FAILED_RETRY_PLANNED'|'STOPPED'|'TRIAL_FAILED_RETRY_PLANNED';
 amounts:null|Readonly<{subtotalYen:number;taxYen:number;totalYen:number}>;
}>|Hold;
const result={
 '1':'SUCCESS_REPORTED','2':'FAILED_STOPPED','3':'FAILED_RETRY_PLANNED','4':'STOPPED','5':'TRIAL_FAILED_RETRY_PLANNED',
} as const;
const fields=new Set(['gid','rst','cod','acid','am','tx','sf','id','ps','ec']);
const yen=/^[0-9]{1,7}$/;
export function parseSubscPayRenewalNotice(raw:unknown):RenewalNotice{
 try{
  if(typeof raw!=='string'||!raw||Buffer.byteLength(raw,'utf8')>4096||
    /%(?![0-9a-f]{2})/i.test(raw)||/[^\x21-\x7e]/.test(raw))throw Error();
  const p=new URLSearchParams(raw),seen=new Set<string>();
  for(const [key,value] of p){
   if(!fields.has(key)||seen.has(key)||value.length>160||/[^\x20-\x7e]/.test(value))throw Error();
   seen.add(key);
  }
  const gid=p.get('gid'),acid=p.get('acid'),cod=p.get('cod'),rst=p.get('rst');
  if(!positiveProviderId(gid)||!positiveProviderId(acid)||!cod||!(/^[A-Za-z0-9]{1,50}$/).test(cod)||
   !rst||!Object.prototype.hasOwnProperty.call(result,rst))throw Error();
  const ref=Object.freeze({gid,acid,cod});
  // Notification for stopping may omit amount fields entirely. Do not convert
  // a stop or failure into a charge, restart, refund, or entitlement decision.
  const present=['am','tx','sf'].map(k=>p.has(k));let amounts=null;
  if(present.some(Boolean)){
   const a=p.get('am'),t=p.get('tx'),s=p.get('sf');
   if(a===null||t===null||s===null||!yen.test(a)||!yen.test(t)||!yen.test(s)||Number(s)!==0)throw Error();
   const value={subtotalYen:Number(a),taxYen:Number(t),totalYen:Number(a)+Number(t)};
   if(rst==='1')validateAmount(value);
   amounts=Object.freeze(value);
  }
  if(rst==='1'&&(!amounts||(p.get('ec')??'')!==''))throw Error();
  // Never retain id, ps, ec, raw form, caller URL, or timestamps inferred
  // from receipt time. Merchant/date/actual capture/cancellation must be
  // separately verified, including late and out-of-order notifications.
  return Object.freeze({status:'REVIEW_REQUIRED',ref,result:result[rst as keyof typeof result],amounts});
 }catch{return hold('RENEWAL_NOTICE_INVALID');}
}
