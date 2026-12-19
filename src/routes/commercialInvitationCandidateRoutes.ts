import { Router } from 'express';
import { z } from 'zod';
import { asyncRoute } from '../lib/asyncRoute';
import { assertCustomerAdmin, AuthorizationDenied } from '../domain/tenantAuthorization';
import { newInvitationSchema, invitationOperationSchema, type CommercialInvitationCandidate } from '../services/commercialInvitationCandidate';
const page=z.object({offset:z.coerce.number().int().min(0).max(1000000).default(0),limit:z.coerce.number().int().min(1).max(100).default(50)}).strict();
/** Mount after existing commercialSession and rate limiter. No public identity-claim accept endpoint. */
export function createCommercialInvitationCandidateRouter(s:CommercialInvitationCandidate,origin:string):Router {
 const r=Router();
 r.use((req,res,next)=>{res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');
  try{if(!req.sendPrincipal)throw new AuthorizationDenied();assertCustomerAdmin(req.sendPrincipal);}catch(e){next(e);return;}
  if(req.method!=='GET'&&(req.get('origin')!==origin||(req.get('sec-fetch-site')!==undefined&&req.get('sec-fetch-site')!=='same-origin'))){res.status(403).json({error:'ORIGIN_DENIED'});return;}
  next();
 });
 r.get('/',asyncRoute(async(req,res)=>{const p=page.safeParse(req.query);if(!p.success){res.status(400).json({error:'INVALID_PAGE'});return;}res.json(await s.list(req.sendPrincipal!,p.data.offset,p.data.limit));}));
 r.post('/',asyncRoute(async(req,res)=>{const p=newInvitationSchema.safeParse(req.body);if(!p.success){res.status(400).json({error:'INVALID_REQUEST'});return;}const v=await s.issue(req.sendPrincipal!,p.data);res.status(v.status==='CONFLICT'?409:v.status==='RATE_LIMIT'?429:200).json(v);}));
 for(const action of ['resend','revoke'] as const)r.post('/'+action,asyncRoute(async(req,res)=>{const p=invitationOperationSchema.safeParse(req.body);if(!p.success){res.status(400).json({error:'INVALID_REQUEST'});return;}const v=await s[action](req.sendPrincipal!,p.data);res.status(v.status==='CONFLICT'?409:v.status==='RATE_LIMIT'?429:200).json(v);}));
 return r;
}
