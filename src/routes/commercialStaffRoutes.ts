import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { verifyIapGoogleAssertion, type VerifiedIapGoogleIdentity } from '../lib/iapGoogleIdentity';
import { COMMERCIAL_PRICE_VERSION_IDS } from '../domain/commercialPricing';
import { CommercialStaffRepository, CommercialStaffManagementService, type StaffPermission } from '../services/commercialStaffManagement';
import { asyncRoute } from '../lib/asyncRoute';

type AssertionVerifier=(assertion:string,audience:string)=>Promise<VerifiedIapGoogleIdentity & {email?:string}>;
export function staffAuthorization(repo:CommercialStaffRepository,audience:string,required:StaffPermission,
  verify:AssertionVerifier=verifyIapGoogleAssertion):RequestHandler{
  if(!audience.startsWith('/projects/'))throw new Error('STAFF_IAP_AUDIENCE_REQUIRED');
  return async(req,res,next)=>{try{
    const assertion=req.get('x-goog-iap-jwt-assertion');if(!assertion)throw new Error('STAFF_ACCESS_DENIED');
    const identity=await verify(assertion,audience);await repo.authorize(identity,required);next();
  }catch{res.status(403).json({error:'STAFF_ACCESS_DENIED'});}};
}
const page=z.object({offset:z.coerce.number().int().min(0).default(0),limit:z.coerce.number().int().min(1).max(100).default(50)}).strict();
const preview=z.object({organizationId:z.string().uuid(),priceVersionId:z.enum([COMMERCIAL_PRICE_VERSION_IDS.general,COMMERCIAL_PRICE_VERSION_IDS.unSpecial]),contractedSenderSeats:z.number().int().positive()}).strict();
export function createCommercialStaffRouter(repo:CommercialStaffRepository,service:CommercialStaffManagementService,audience:string,expectedOrigin:string,
  verify?:AssertionVerifier){const router=Router();
  router.get('/organizations',staffAuthorization(repo,audience,'organizations:read',verify),asyncRoute(async(req,res)=>{const q=page.safeParse(req.query);if(!q.success){res.status(400).json({error:'INVALID_PAGE'});return;}res.setHeader('Cache-Control','no-store');res.json(await service.organizations(q.data.offset,q.data.limit));}));
  router.post('/billing/preview',staffAuthorization(repo,audience,'billing:preview',verify),asyncRoute(async(req,res)=>{if(req.get('origin')!==expectedOrigin||(req.get('sec-fetch-site')!==undefined&&req.get('sec-fetch-site')!=='same-origin')){res.status(403).json({error:'STAFF_ORIGIN_DENIED'});return;}const body=preview.safeParse(req.body);if(!body.success){res.status(400).json({error:'INVALID_PREVIEW'});return;}res.setHeader('Cache-Control','no-store');res.json(await service.preview(body.data.organizationId,body.data.priceVersionId,body.data.contractedSenderSeats));}));
  return router;}
