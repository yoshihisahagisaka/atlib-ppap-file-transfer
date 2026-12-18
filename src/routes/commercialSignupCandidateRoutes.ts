import { Router, json } from 'express';
import { z } from 'zod';
import { assertCustomerAdmin, AuthorizationDenied } from '../domain/tenantAuthorization';
import { asyncRoute } from '../lib/asyncRoute';
import type { SignupCheckoutCandidate } from '../services/commercialSignupCandidate';

const id=z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/);
const consent=z.object({orderId:id,termsSha256:z.string().regex(/^[0-9a-f]{64}$/),agreed:z.literal(true)}).strict();
const exchange=z.object({orderId:id,tkn:z.string().min(1).max(4096).regex(/^[\x21-\x7e]+$/),authRequestAccepted:z.literal(true)}).strict();
/** Candidate not mounted by any existing runtime. On isolated acceptance, reuse
 * commercialSession and rate limiter before this router. Never log request body.
 * This is NOT a production endpoint and must not be exposed with live transport. */
export function createCommercialSignupCandidateRouter(checkout:SignupCheckoutCandidate, origin:string){
  if(new URL(origin).origin!==origin)throw new Error('INVALID_ORIGIN');
  const router=Router();
  router.use((req,res,next)=>{
    res.setHeader('Cache-Control','no-store');
    try{
      if(!req.sendPrincipal)throw new AuthorizationDenied();
      assertCustomerAdmin(req.sendPrincipal);
      if(!['GET','HEAD'].includes(req.method)&&req.get('origin')!==origin){res.status(403).json({error:'ORIGIN_DENIED'});return;}
      next();
    }catch{res.status(403).json({error:'ACCESS_DENIED'});}
  });
  router.use(json({limit:'8kb',strict:true}));
  router.get('/',asyncRoute(async(req,res)=>{res.json(await checkout.view(req.sendPrincipal!));}));
  router.post('/consent',asyncRoute(async(req,res)=>{
    const p=consent.safeParse(req.body);if(!p.success){res.status(400).json({error:'INVALID_REQUEST'});return;}
    res.json(await checkout.consent(req.sendPrincipal!,p.data.orderId,p.data.termsSha256));
  }));
  router.post('/handoff',asyncRoute(async(req,res)=>{
    const p=exchange.safeParse(req.body);if(!p.success){res.status(400).json({error:'INVALID_REQUEST'});return;}
    res.json(await checkout.handoff(req.sendPrincipal!,p.data.orderId,p.data.tkn,p.data.authRequestAccepted));
  }));
  router.use((_req,res)=>res.status(404).json({error:'NOT_FOUND'}));
  // Fixed error projection; no token, body, SQL, provider response or exception logging.
  router.use(((err:unknown,_req:unknown,res:import('express').Response,_next:unknown)=>{
    res.status(err instanceof AuthorizationDenied?403:409).json({error:err instanceof AuthorizationDenied?'ACCESS_DENIED':'CHECKOUT_HOLD'});
  }) as import('express').ErrorRequestHandler);
  return router;
}
