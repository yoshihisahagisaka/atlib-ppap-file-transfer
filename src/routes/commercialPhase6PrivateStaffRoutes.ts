import {Router} from 'express';
import {z} from 'zod';
import {staffAuthentication} from './commercialStaffRoutes';
import {asyncRoute} from '../lib/asyncRoute';
import {COMMERCIAL_PRICE_VERSION_IDS} from '../domain/commercialPricing';
import {StaffSignupCandidate} from '../services/commercialSignupCandidate';
import {StaffReceiptCandidate} from '../services/commercialReceiptCandidate';
import {receiptApprovalSchema} from '../services/commercialReceiptPdf';
import type {UsageSqlPool} from '../services/pgCommercialUsageStore';

const id=z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/);
const signup=z.object({
  operationId:id,identityApprovalReference:id,paymentApprovalReference:id,
  organizationId:z.string().uuid(),companyName:z.string().min(1).max(200),
  userId:z.string().uuid(),subject:z.string().regex(/^\d{1,255}$/),email:z.string().email().max(254),
  priceVersionId:z.enum([COMMERCIAL_PRICE_VERSION_IDS.general,COMMERCIAL_PRICE_VERSION_IDS.unSpecial]),
  seats:z.number().int().min(1).max(50),planId:id,planVersion:id,
  taxYen:z.number().int().nonnegative().max(9999999),expiresAt:z.number().int().safe(),
  termsVersion:id,termsText:z.string().min(1).max(12000),termsSha256:z.string().regex(/^[a-f0-9]{64}$/)
}).strict();
const receipt=z.object({organizationId:z.string().uuid(),approval:receiptApprovalSchema}).strict();

export function createPhase6PrivateStaffRoutes(staff:UsageSqlPool,merchant:string,
  recipients:ReadonlySet<string>,organizationId:string,audience:string,origin:string){
  const router=Router(),enrollment=new StaffSignupCandidate(staff,merchant,'live'),
    profiles=new StaffReceiptCandidate(staff);
  router.use(staffAuthentication(audience));
  router.use((req,res,next)=>{
    res.set('Cache-Control','no-store');
    if(req.get('origin')!==origin||(req.get('sec-fetch-site')!==undefined&&req.get('sec-fetch-site')!=='same-origin')){
      res.status(403).json({error:'ORIGIN_DENIED'});return;
    }
    next();
  });
  router.post('/enroll',asyncRoute(async(req,res)=>{
    const c=signup.safeParse(req.body);
    if(!c.success||c.data.organizationId!==organizationId){res.status(400).json({error:'INVALID_REQUEST'});return;}
    res.json(await enrollment.enroll(req.staffIdentity!,c.data));
  }));
  router.post('/receipt-profile',asyncRoute(async(req,res)=>{
    const c=receipt.safeParse(req.body);
    if(!c.success||c.data.organizationId!==organizationId||c.data.approval.registrationNumber!=='T6010403020290'||
      !recipients.has(c.data.approval.billingEmail.toLowerCase())||
      !recipients.has(c.data.approval.accountingEmail.toLowerCase())){
      res.status(400).json({error:'INVALID_REQUEST'});return;
    }
    res.json({status:await profiles.approve(req.staffIdentity!,c.data.organizationId,c.data.approval)});
  }));
  return router;
}
