import {Router} from 'express';
import {staffAuthentication} from './commercialStaffRoutes';
import {manualPaymentCommandSchema, type CommercialManualPayment} from '../services/commercialManualPayment';

/** Explicit opt-in composition only. No startup/env binding in Phase 6 source candidate. */
export function createCommercialManualPaymentRouter(service:CommercialManualPayment,audience:string,origin:string,
 verify?:Parameters<typeof staffAuthentication>[1],approvedOrganization?:string):Router {
 const router=Router();
 router.use(staffAuthentication(audience,verify));
 router.post('/confirm',async(req,res)=>{
  res.set('Cache-Control','no-store');
  if(req.get('origin')!==origin||(req.get('sec-fetch-site')!==undefined&&req.get('sec-fetch-site')!=='same-origin')){
   res.status(403).json({error:'ORIGIN_DENIED'});return;
  }
  const parsed=manualPaymentCommandSchema.safeParse(req.body);
  if(!parsed.success||(approvedOrganization!==undefined&&parsed.data.organizationId!==approvedOrganization)){res.status(400).json({error:'INVALID_REQUEST'});return;}
  try{res.json(await service.confirm(req.staffIdentity!,parsed.data));}
  catch{res.status(503).json({status:'HOLD'});}
 });
 return router;
}
