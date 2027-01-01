/**
 * Phase 5-C candidate. Port of SHA-pinned P4-A protocol.cjs and makeTransport
 * in runner.cjs. The parser's narrow grammar and ACK semantics are retained.
 * No live client, endpoint registration, or global fetch invocation.
 */
import { type ExpectedPaymentOrder } from '../domain/commercialPayment';
import { fullMonthCapacity, requireValue } from '../domain/commercialUsage';
import { previewCommercialMonthlyPrice } from '../domain/commercialPricing';
export type Hold = Readonly<{ status: 'HOLD'; reason: string }>;
export type CaptureAck = Readonly<{ status: 'CAPTURE_ACK'; gid: string; acid: string; cod: string;
  subtotal: number; tax: number; shipping: number; total: number }>;
export type OperationAck = Readonly<{ status: 'OPERATION_ACK'; managementConfirmationRequired: true }>;
export type InitialOrder = Readonly<{ aid: string; cod: string; em: string; am: number; tx: number; sf: 0;
  acam: number; actx: number; acsf: 0; actp: 4; ac1: 0; ac3: 0 }>;
export type ProviderRequest = Readonly<{ url: string; method: 'POST'; headers: { 'Content-Type': string };
  redirect: 'error'; body: string }>;
export type ProviderResponse = { status: number; body: string };
export type ProviderTransport = (req: ProviderRequest) => Promise<ProviderResponse>;
export type Operation = 'change' | 'stop' | 'cancel';
export type NextAmount = Readonly<{ subtotalYen: number; taxYen: number; totalYen: number }>;
const digits = (s: unknown): s is string => typeof s === 'string' && /^[0-9]+$/.test(s);
export const positiveProviderId = (s: unknown): s is string =>
  digits(s) && s.length <= 160 && !/^0+$/.test(s);
const yen = (s: unknown): s is string => typeof s === 'string' && /^[0-9]{1,7}$/.test(s);
const yenNumber = (n: number): boolean => Number.isSafeInteger(n) && n >= 0 && n <= 9999999;
export const hold = (reason: string): Hold => Object.freeze({status:'HOLD',reason});
const result: OperationAck = Object.freeze({status:'OPERATION_ACK',managementConfirmationRequired:true});
const base='https://credit.j-payment.co.jp/gateway/';
const request=(path: string,params: Record<string,string|number>): ProviderRequest=>({
  url:base+path,method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},
  redirect:'error',body:new URLSearchParams(Object.entries(params).map(([k,v]):[string,string]=>[k,String(v)])).toString()
});
export function validateAmount(a: NextAmount): void {
  requireValue([a.subtotalYen,a.taxYen,a.totalYen].every(yenNumber) && a.totalYen > 0 &&
    a.subtotalYen + a.taxYen === a.totalYen,'PAYMENT_AMOUNT_INVALID');
}
/** Only for a server-loaded approved initial order. Email must come from trusted enrollment. */
export function initialOrder(o: ExpectedPaymentOrder, email: string, now: number): InitialOrder {
  requireValue(o.purpose==='initial_contract' && o.provider==='subsc-pay' && o.currency==='JPY' &&
    o.recurringId===null && o.contractRevision===1 &&
    Number.isSafeInteger(now) && Number.isSafeInteger(o.createdAt) && Number.isSafeInteger(o.expiresAt) &&
    o.createdAt<=now && now<o.expiresAt && /^\d{6}$/.test(o.merchantId) &&
    /^[A-Za-z0-9]{1,50}$/.test(o.cod) &&
    typeof email==='string' && email.length<=254 && /^[-+.a-zA-Z0-9_]+@[-.a-zA-Z0-9]+\.[a-zA-Z]{2,}$/.test(email),'ORDER_INVALID');
  validateAmount(o);
  const price=previewCommercialMonthlyPrice(o.priceVersionId,o.contractedSenderSeats,
    {rules:o.priceRules,eligibilityRequired:o.eligibilityRequired,unSpecialEligibilityApproved:o.unSpecialEligibilityApproved===true});
  requireValue(price.status==='CALCULATED' && price.monthlySubtotalYen===o.subtotalYen &&
    price.fullMonthCapacityBytes===fullMonthCapacity(o.plan,o.contractedSenderSeats),'PAYMENT_CONTRACT_PRICE_MISMATCH');
  return Object.freeze({aid:o.merchantId,cod:o.cod,em:email,am:o.subtotalYen,tx:o.taxYen,sf:0,
    acam:o.subtotalYen,actx:o.taxYen,acsf:0,actp:4,ac1:0,ac3:0});
}
export function authParams(order: InitialOrder) {
  const {aid,em,am,tx,sf}=order;return {aid,em,am,tx,sf};
}
export function captureRequest(order: InitialOrder,tkn: string): ProviderRequest {
  if(typeof tkn!=='string'||!tkn||tkn.length>4096||/[^\x21-\x7e]/.test(tkn)) throw Error('TOKEN_INVALID');
  const {aid,cod,em,am,tx,sf,acam,actx,acsf,actp,ac1,ac3}=order;
  return request('gateway_token.aspx',{aid,jb:'CAPTURE',rt:'1',tkn,cod,em,am,tx,sf,acam,actx,acsf,actp,ac1,ac3});
}
// Port the successful P4B 1,980-yen CAPTURE response reader. Only bounded
// plaintext or a single HTML body is eligible for CSV parsing; never render it.
function responseText(body:unknown):string|null {
  if(typeof body!=='string'||body.length>16384)return null;
  const s=body.trim();
  if(!/[<>]/.test(s))return s;
  const m=/^(?:<!doctype html>\s*)?(?:<html(?:\s[^<>]*)?>\s*(?:<head(?:\s[^<>]*)?>[\s\S]*?<\/head>\s*)?)?<body(?:\s[^<>]*)?>([^<>]*)<\/body>\s*(?:<\/html>)?$/i.exec(s);
  return m?.[1]?.trim()??null;
}
const safeErrorCode=(s:unknown):string|null=>typeof s==='string'&&/^ER[0-9]{3}$/.test(s)?'PROVIDER_'+s:null;
/** Only a protocol ACK, never a verified capture or entitlement. */
export function parseCapture(httpStatus: number, body: unknown, order: InitialOrder): Hold | CaptureAck {
  if(httpStatus!==200) return hold('HTTP_UNKNOWN');
  const value=responseText(body);
  if(value===null||/[\r\n]/.test(value))return hold('FORMAT');
  const standalone=/^(ER[0-9]{3})(?:\s*[:：][^<>]*)?$/.exec(value);
  if(standalone?.[1])return hold(safeErrorCode(standalone[1])??'PROVIDER_REPORTED_FAILURE');
  if(!value.includes(','))return hold('FORMAT');
  const fields=value.split(',');
  if(fields.length>=4&&fields[1]==='2')return hold(safeErrorCode(fields[3])??'PROVIDER_REPORTED_FAILURE');
  if(fields.length===13)return hold('ACID_NOT_ASSURED');
  if(fields.length!==14)return hold('FIELD_COUNT');
  const [gid,rst,_ap,ec,god,cod,am,tx,sf,ta,_id,_ps,acid,other]=fields;
  if(rst!=='1'||ec!==''||!positiveProviderId(gid)||!digits(god)||!positiveProviderId(acid))return hold('RESULT_OR_ID');
  if(cod!==order.cod)return hold('ORDER_MISMATCH');
  if(![am,tx,sf,ta].every(yen)||Number(am)!==order.am||Number(tx)!==order.tx||Number(sf)!==order.sf||
    Number(ta)!==order.am+order.tx+order.sf)return hold('AMOUNT_MISMATCH');
  // Optional provider echoes are not proof. Independent recurring verification remains mandatory.
  const params=new URLSearchParams(other?.replace(/&amp;/g,'&'));
  for(const k of ['actp','ac1','ac3','acam','actx','acsf'] as const){
    const values=params.getAll(k);
    if(values.length>1||(values.length===1&&(!digits(values[0])||Number(values[0])!==order[k])))return hold('RECURRING_MISMATCH');
  }
  for(const k of ['ac4','ac5','tr3'])if(params.getAll(k).length>1||(params.has(k)&&params.get(k)!==''))return hold('SCHEDULE_MISMATCH');
  for(const k of ['trtp','tr1','tr2','tram','trtx','trsf'])if(params.getAll(k).length>1||
    (params.has(k)&&params.get(k)!=='0'&&params.get(k)!==''))return hold('TRIAL_MISMATCH');
  return Object.freeze({status:'CAPTURE_ACK',gid,acid,cod,subtotal:Number(am),tax:Number(tx),shipping:Number(sf),total:Number(ta)});
}
/** Builders only. No commercial change/stop/cancel execution or entitlement mutation. */
export function operationRequest(op: Operation,aid: string,binding: Readonly<{gid:string;acid:string}>,next?: NextAmount): ProviderRequest {
  requireValue(/^\d{6}$/.test(aid)&&positiveProviderId(binding?.gid)&&positiveProviderId(binding?.acid),'BINDING_INVALID');
  if(op==='change'){
    requireValue(next,'CHANGE_AMOUNT_REQUIRED');validateAmount(next);
    return request('accgate.aspx',{aid,acid:binding.acid,cmd:'1',am:next.subtotalYen,tx:next.taxYen,sf:0});
  }
  if(op==='stop')return request('acsgate.aspx',{aid,acid:binding.acid,cmd:'1'});
  if(op==='cancel')return request('gateway.aspx',{aid,jb:'CANCEL',rt:'1',tid:binding.gid});
  throw Error('OPERATION_INVALID');
}
export function parseOperation(op: Operation,status: number,body: unknown): Hold | OperationAck {
  if(status!==200)return hold('HTTP_UNKNOWN');
  if(typeof body!=='string'||body.length>16384)return hold('FORMAT');
  if(op==='change'||op==='stop')return body.trim()==='OK'?result:hold('NOT_OK');
  if(op!=='cancel')return hold('OPERATION');
  const m=/^\s*<body>([^<>\r\n]*)<\/body>\s*$/i.exec(body);
  if(!m?.[1])return hold('FORMAT');
  const f=m[1].split(',');
  if(f.length!==14)return hold('FIELD_COUNT');
  const [gid,rst,_ap,ec,god,_cod,am,tx,sf,ta,_id,_ps,acid]=f;
  if(rst==='2')return hold('PROVIDER_REPORTED_FAILURE');
  if(rst!=='1'||ec!==''||!positiveProviderId(gid)||!digits(god)||!digits(acid))return hold('RESULT_OR_ID');
  if(![am,tx,sf,ta].every(yen)||Number(am)+Number(tx)+Number(sf)!==Number(ta))return hold('AMOUNT_FORMAT');
  return result;
}
/** Card replacement only (ROBOT PAYMENT change/stop spec, pp. 6, 18).
 * Server-loaded recurring binding and verified current contact; never collect PAN.
 * Use the same values for SDK authentication and the subsequent request.
 * No live route, transport allowlist expansion or entitlement mutation. */
export function cardChangeAuthParams(aid:string,binding:Readonly<{gid:string;acid:string}>,tkn:string,email:string) {
  requireValue(/^\d{6}$/.test(aid)&&positiveProviderId(binding?.gid)&&positiveProviderId(binding?.acid),'BINDING_INVALID');
  requireValue(typeof tkn==='string'&&tkn.length>0&&tkn.length<=4096&&!/[^\x21-\x7e]/.test(tkn),'TOKEN_INVALID');
  requireValue(typeof email==='string'&&email.length<=254&&/^[-+.a-zA-Z0-9_]+@[-.a-zA-Z0-9]+\.[a-zA-Z]{2,}$/.test(email),'CONTACT_INVALID');
  return Object.freeze({aid,tkn,acid:binding.acid,em:email});
}
/** An SDK Success is permission to ask the provider, not proof of authentication.
 * This pure builder deliberately cannot send via the existing allowlisted transport.
 * The future one-attempt authorized workflow must reconcile provider state first. */
export function cardChangeRequest(aid:string,binding:Readonly<{gid:string;acid:string}>,tkn:string,email:string,callbackCode:string):ProviderRequest {
  requireValue(callbackCode==='Success','3DS_CALLBACK_FAILURE');
  const params=cardChangeAuthParams(aid,binding,tkn,email);
  return request('accgate_token.aspx',{...params,cmd:'1'});
}
export function parseCardChange(status:number,body:unknown):Hold|OperationAck {
  return parseOperation('change',status,body);
}
const endpoints=new Set(['gateway_token.aspx','accgate.aspx','acsgate.aspx','gateway.aspx'].map(s=>base+s));
/** P4-A bounded transport. No default fetch, no retries, credentials or raw logging. */
export function makeTransport(fetchImpl: typeof fetch,timeoutMs=30000): ProviderTransport {
  if(typeof fetchImpl!=='function'||!Number.isSafeInteger(timeoutMs)||timeoutMs<=0||timeoutMs>30000)throw Error('TRANSPORT_REQUIRED');
  return async req=>{
    if(!endpoints.has(req.url)||req.method!=='POST'||req.redirect!=='error')throw Error('ENDPOINT_DENIED');
    const signal=AbortSignal.timeout(timeoutMs);
    const init={method:'POST',headers:req.headers,body:req.body,redirect:'error',signal,cache:'no-store'} as const;
    const response=await fetchImpl(req.url,init);
    if(response.status!==200){await response.body?.cancel();return {status:response.status,body:''};}
    if(!response.body)throw Error('NO_BODY');
    const charset=(response.headers.get('content-type')||'').match(/charset\s*=\s*["']?([a-z0-9_-]+)/i)?.[1]?.toLowerCase();
    const japanese=['shift_jis','shift-jis','windows-31j','cp932'];
    if(charset&&!['utf-8','utf8','us-ascii',...japanese].includes(charset)){
      await response.body.cancel();throw Error('RESPONSE_CHARSET_UNSUPPORTED');
    }
    const reader=response.body.getReader();const decoder=new TextDecoder(charset&&japanese.includes(charset)?'shift_jis':'utf-8',{fatal:true});let n=0,body='';
    try{for(;;){const {done,value}=await reader.read();if(done)break;n+=value.byteLength;if(n>16384)throw Error('BODY_LIMIT');body+=decoder.decode(value,{stream:true});}body+=decoder.decode();}
    finally{try{await reader.cancel();}catch{}reader.releaseLock();}
    return {status:response.status,body};
  };
}
