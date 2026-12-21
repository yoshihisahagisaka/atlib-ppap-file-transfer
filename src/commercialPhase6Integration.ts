import type {Express, RequestHandler} from 'express';
import path from 'node:path';
import {readFileSync} from 'node:fs';
import type {UsageSqlPool} from './services/pgCommercialUsageStore';
import type {CommercialIdentityRepository} from './services/commercialIdentity';
import type {InvitationMailer} from './services/commercialInvitationCandidate';
import type {SignupCheckoutCandidate} from './services/commercialSignupCandidate';
import {CommercialCustomerCandidate} from './services/commercialCustomerCandidate';
import {CommercialCustomerReceiptCandidate} from './services/commercialReceiptCandidate';
import {CommercialOperationsCandidate} from './services/commercialOperationsCandidate';
import {createCommercialCustomerCandidateRouter} from './routes/commercialCustomerCandidateRoutes';
import {createCommercialSignupCandidateRouter} from './routes/commercialSignupCandidateRoutes';
import {createCommercialOperationsCandidateRouter} from './routes/commercialOperationsCandidateRoutes';
import {mountCommercialReceiptAdmin} from './commercialReceiptCandidate';
import {commercialSession} from './middleware/commercialSession';
import {createRateLimiter} from './middleware/rateLimit';
import {assertCustomerAdmin} from './domain/tenantAuthorization';
import type {staffAuthentication} from './routes/commercialStaffRoutes';

/** Explicit in-process fixture composition only. No startup env flag, live merchant,
 * worker, SMTP construction, or public routing. The existing main() calls remain unchanged. */
export type Phase6CustomerCandidateOptions = Readonly<{
  invitationMailer:InvitationMailer;
  signup:SignupCheckoutCandidate;
}>;
export function assertPhase6Fixture(origin:string,nodeEnv:string|undefined):void {
  if(nodeEnv!=='test'||process.env.NODE_ENV!=='test'||origin!=='https://secure-send.example.invalid'){
    throw Error('PHASE6_ISOLATED_FIXTURE_ONLY');
  }
}
const admin:RequestHandler=(req,res,next)=>{
  try{if(!req.sendPrincipal)throw Error();assertCustomerAdmin(req.sendPrincipal);next();}
  catch{res.status(403).json({error:'ACCESS_DENIED'});}
};
function fixedAssets(app:Express,prefix:string,dir:string,files:readonly string[],auth:RequestHandler,html?:string){
  const root=path.resolve(__dirname,'../public',dir);
  for(const name of files){
    const url=name==='index.html'?prefix+'/':prefix+'/'+name;
    app.get(url,auth,admin,(_req,res)=>{
      res.set({'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff',
        'X-Robots-Tag':'noindex, nofollow',
        'Content-Security-Policy':"default-src 'none';script-src 'self';style-src 'self';img-src 'self';connect-src 'self';base-uri 'none';form-action 'none';frame-ancestors 'none'"});
      if(name==='index.html'&&html!==undefined){res.type('html').send(html);return;}
      res.sendFile(path.join(root,name));
    });
  }
}
/** Normal private deployment: reuse the existing customer management and invitation code.
 * The fixture receipt and signup endpoints are deliberately not mounted here. */
export function privateManagementHtml(template:string):string {
  let result=template;
  for(const region of ['SECTION','SCRIPT']){
    const start='<!-- RECEIPT_TEST_'+region+'_START -->',end='<!-- RECEIPT_TEST_'+region+'_END -->';
    const a=result.indexOf(start),b=result.indexOf(end);
    if(a<0||b<a||a!==result.lastIndexOf(start)||b!==result.lastIndexOf(end))throw Error('CUSTOMER_UI_TEMPLATE_INVALID');
    result=result.slice(0,a)+result.slice(b+end.length);
  }
  return result;
}
export function mountPhase6PrivateManagement(app:Express,read:UsageSqlPool,write:UsageSqlPool,
  identities:CommercialIdentityRepository,secret:string,origin:string):void{
  if(read===write||new URL(origin).protocol!=='https:'||new URL(origin).origin!==origin)throw Error('PRIVATE_MANAGEMENT_CONFIG');
  const root=path.resolve(__dirname,'../public/commercial-customer-candidate');
  const html=privateManagementHtml(readFileSync(path.join(root,'index.html'),'utf8'));
  app.use('/api/customer-management',createRateLimiter({windowMs:60000,maxRequests:30}),
    createCommercialCustomerCandidateRouter(new CommercialCustomerCandidate(read,write),origin));
  fixedAssets(app,'/customer','commercial-customer-candidate',['index.html','management.css','management.js','invitation-management.js'],
    commercialSession(identities,secret,origin),html);
}
/** Called only after the existing /api commercialSession and before the API 404. */
export function mountPhase6CustomerCandidate(app:Express,read:UsageSqlPool,write:UsageSqlPool,
  identities:CommercialIdentityRepository,secret:string,origin:string,options:Phase6CustomerCandidateOptions):void {
  assertPhase6Fixture(origin,process.env.NODE_ENV);
  const limit=()=>createRateLimiter({windowMs:60000,maxRequests:30});
  app.use('/api/customer-management',limit(),createCommercialCustomerCandidateRouter(new CommercialCustomerCandidate(read,write),origin));
  mountCommercialReceiptAdmin(app,new CommercialCustomerReceiptCandidate(read,write),origin);
  app.use('/api/signup-candidate',limit(),createCommercialSignupCandidateRouter(options.signup,origin));
  const auth=commercialSession(identities,secret,origin);
  fixedAssets(app,'/customer','commercial-customer-candidate',['index.html','management.css','management.js','invitation-management.js','receipt-management.js'],auth);
  // No external SDK origin, token generation or genuine payment is enabled.
  fixedAssets(app,'/signup-candidate','commercial-signup-candidate',['index.html','signup.css','bridge.js','signup.js'],auth);
}
/** Existing staff IAP/DB permissions are checked by the existing operations router. */
export function mountPhase6OperationsCandidate(app:Express,read:UsageSqlPool,audience:string,
  verifier:Parameters<typeof staffAuthentication>[1],now:()=>number):void {
  if(process.env.NODE_ENV!=='test'||!verifier)throw Error('PHASE6_ISOLATED_FIXTURE_ONLY');
  app.use('/candidate-operations',createCommercialOperationsCandidateRouter(new CommercialOperationsCandidate(read,now),audience,verifier));
}

/** Private read-only staff preview. Existing verified IAP boundary; no test verifier. */
export function mountPhase6PrivateOperations(app:Express,read:UsageSqlPool,audience:string):void {
  if(process.env.NODE_ENV!=='production'||!audience.startsWith('/projects/747923289662/'))throw Error('PRIVATE_STAFF_OPERATIONS_CONFIG');
  app.use('/candidate-operations',createCommercialOperationsCandidateRouter(new CommercialOperationsCandidate(read),audience));
}
