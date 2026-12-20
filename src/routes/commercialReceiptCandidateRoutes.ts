import {Router} from 'express';
import {asyncRoute} from '../lib/asyncRoute';
import {assertCustomerAdmin,AuthorizationDenied} from '../domain/tenantAuthorization';
import {receiptPageSchema,receiptResendSchema,type CommercialCustomerReceiptCandidate} from '../services/commercialReceiptCandidate';
import {receiptFilename,receiptIdSchema} from '../services/commercialReceiptPdf';
/** Call after commercialSession and rate limiter, only in separately approved integration. */
export function createCommercialReceiptCandidateRouter(s:CommercialCustomerReceiptCandidate,origin:string):Router {
 if(new URL(origin).origin!==origin||!origin.startsWith('https://'))throw Error('RECEIPT_ORIGIN_REQUIRED');
 const r=Router();
 r.use((req,res,next)=>{
  res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');
  try{if(!req.sendPrincipal)throw new AuthorizationDenied();assertCustomerAdmin(req.sendPrincipal);}catch(e){next(e);return;}
  if(req.method!=='GET'&&(req.get('origin')!==origin||(req.get('sec-fetch-site')!==undefined&&req.get('sec-fetch-site')!=='same-origin'))){res.status(403).json({error:'ORIGIN_DENIED'});return;}
  next();
 });
 r.get('/',asyncRoute(async(req,res)=>{
  const p=receiptPageSchema.safeParse(req.query);if(!p.success){res.status(400).json({error:'INVALID_PAGE'});return;}
  res.json(await s.list(req.sendPrincipal!,p.data.offset,p.data.limit));
 }));
 r.get('/:receiptId/pdf',asyncRoute(async(req,res)=>{
  const id=receiptIdSchema.safeParse(req.params.receiptId);if(!id.success){res.status(400).json({error:'INVALID_RECEIPT'});return;}
  const pdf=await s.read(req.sendPrincipal!,id.data);res.type('application/pdf');
  res.setHeader('Content-Disposition','attachment; filename="'+receiptFilename(id.data)+'"');res.send(pdf);
 }));
 r.post('/:receiptId/resend',asyncRoute(async(req,res)=>{
  const id=receiptIdSchema.safeParse(req.params.receiptId),p=receiptResendSchema.safeParse(req.body);
  if(!id.success||!p.success){res.status(400).json({error:'INVALID_REQUEST'});return;}
  const status=await s.resend(req.sendPrincipal!,id.data,p.data.operationId);
  res.status(status==='RATE_LIMIT'?429:status==='HOLD'||status==='CONFLICT'?409:200).json({status});
 }));
 return r;
}
