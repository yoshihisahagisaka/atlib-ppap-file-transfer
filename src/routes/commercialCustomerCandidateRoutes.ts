import { Router } from 'express';
import { z } from 'zod';
import { asyncRoute } from '../lib/asyncRoute';
import { assertCustomerAdmin, AuthorizationDenied } from '../domain/tenantAuthorization';
import type { CommercialCustomerCandidate } from '../services/commercialCustomerCandidate';

const page=z.object({offset:z.coerce.number().int().min(0).max(1000000).default(0),limit:z.coerce.number().int().min(1).max(100).default(50)}).strict();
const seats=z.object({requestedSeats:z.string().regex(/^(0|[1-9][0-9]{0,6})$/).transform(Number).pipe(z.number().int().min(0).max(1000000))}).strict();
const role=z.object({targetUserId:z.string().uuid().regex(/^[a-f0-9-]+$/),role:z.enum(['admin','member']),
  operationId:z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/),canonicalSha256:z.string().regex(/^[0-9a-f]{64}$/)}).strict();
/** Isolated candidate. Mount only behind existing commercialSession at integration. */
export function createCommercialCustomerCandidateRouter(service:CommercialCustomerCandidate,origin:string):Router {
  const r=Router();
  r.use((req,res,next)=>{
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    try { if(!req.sendPrincipal)throw new AuthorizationDenied(); assertCustomerAdmin(req.sendPrincipal); next(); }catch(e){next(e);}
  });
  r.get('/contract',asyncRoute(async(req,res)=>{
    if(Object.keys(req.query).length){res.status(400).json({error:'INVALID_REQUEST'});return;}
    res.json(await service.contract(req.sendPrincipal!));
  }));
  r.get('/contract-change-quote',asyncRoute(async(req,res)=>{
    const q=seats.safeParse(req.query);
    if(!q.success){res.status(400).json({error:'INVALID_REQUEST'});return;}
    res.json(await service.contractChangeQuote(req.sendPrincipal!,q.data.requestedSeats));
  }));
  r.get('/payments',asyncRoute(async(req,res)=>{
    const q=page.safeParse(req.query);if(!q.success){res.status(400).json({error:'INVALID_PAGE'});return;}
    res.json(await service.payments(req.sendPrincipal!,q.data.offset,q.data.limit));
  }));
  r.post('/role',asyncRoute(async(req,res)=>{
    if(req.get('origin')!==origin||(req.get('sec-fetch-site')!==undefined&&req.get('sec-fetch-site')!=='same-origin')){res.status(403).json({error:'ORIGIN_DENIED'});return;}
    const q=role.safeParse(req.body);
    if(!q.success){res.status(400).json({error:'INVALID_REQUEST'});return;}
    const p=q.data,result=await service.role(req.sendPrincipal!,p.targetUserId,p.role,p.operationId,p.canonicalSha256);
    res.status(result==='CONFLICT'||result==='LAST_ACTIVE_ADMIN'?409:200).json({status:result});
  }));
  return r;
}
