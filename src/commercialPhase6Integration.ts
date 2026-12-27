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
import type {PrivateSdkPolicy} from './commercialPhase6Runtime';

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
const defaultAssetCsp="default-src 'none';script-src 'self';style-src 'self';img-src 'self';connect-src 'self';base-uri 'none';form-action 'none';frame-ancestors 'none'";
function fixedAssets(app:Express,prefix:string,dir:string,files:readonly string[],auth:RequestHandler,html?:string,csp=defaultAssetCsp,checkoutReferrer=false){
  const root=path.resolve(__dirname,'../public',dir);
  for(const name of files){
    const url=name==='index.html'?prefix+'/':prefix+'/'+name;
    app.get(url,auth,admin,(_req,res)=>{
      res.set({'Cache-Control':'no-store','Referrer-Policy':checkoutReferrer&&name==='index.html'?'strict-origin-when-cross-origin':'no-referrer','X-Content-Type-Options':'nosniff',
        'X-Robots-Tag':'noindex, nofollow',
        'Content-Security-Policy':csp});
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
export type Phase6PrivateCheckout=Readonly<{signup:SignupCheckoutCandidate;sdk:PrivateSdkPolicy;organizationId:string}>;
const sdkOrigin='https://credit.j-payment.co.jp';
function replaceOnce(s:string,from:string,to:string):string {
  const i=s.indexOf(from);
  if(i<0||s.indexOf(from,i+from.length)>=0)throw Error('PRIVATE_UI_TEMPLATE_INVALID');
  return s.slice(0,i)+to+s.slice(i+from.length);
}
export function privateSignupHtml(template:string,policy:PrivateSdkPolicy):string {
  let s=replaceOnce(template,
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'">`,'');
  s=replaceOnce(s,'<form id="mainform" autocomplete="off">','<form id="mainform" method="POST" action="/signup-candidate/" autocomplete="off">');
  s=replaceOnce(s,'<body>','<body data-phase6-flow-timeout-ms="'+policy.totalFlowMs+'">');
  s=replaceOnce(s,'<input type="hidden" id="tkn" value="">',
    '<input type="hidden" id="tkn" name="tkn" value=""><div id="CARD_INPUT_FORM"></div><div id="EMV3DS_INPUT_FORM"></div>');
  return replaceOnce(s,'<script defer src="bridge.js"></script>',
    '<script defer src="'+sdkOrigin+'/gateway/js/jquery.js"></script>'+
    '<script defer src="'+sdkOrigin+'/gateway/js/CPToken.js"></script>'+
    '<script defer src="'+sdkOrigin+'/gateway/js/EMV3DSAdapter.js"></script>'+
    '<script defer src="bridge.js"></script>');
}
export function privateSignupCsp(policy:PrivateSdkPolicy):string{
  const sources=(a:readonly string[])=>[...new Set(a)].join(' ');
  return ["default-src 'none'","script-src 'self' "+sdkOrigin+" 'unsafe-inline'","style-src 'self' 'unsafe-inline' "+sdkOrigin,
    "img-src 'self' data: "+sdkOrigin,"connect-src "+sources(["'self'",sdkOrigin,...policy.connectOrigins]),
    "frame-src "+sources([sdkOrigin,...policy.frameOrigins]),
    "form-action "+(policy.formSources.length?sources(policy.formSources):"'none'"),
    "base-uri 'none'","frame-ancestors 'none'","object-src 'none'"].join(';');
}
function liveCustomerHtml(template:string):string{
  let s=replaceOnce(template,'請求書兼領収書（テスト）','請求書兼領収書');
  s=replaceOnce(s,'発行済みの検証用PDFを取得できます。正式な証憑としては使用できません。',
    '発行済みPDFを取得できます。テスト帳票はPDFの表示に従い、正式な証憑として使用しないでください。');
  return replaceOnce(s,'<section><h2>契約内容</h2>','<section><h2>契約内容</h2><p><a href="/signup-candidate/">承認済み初回契約の申込み</a></p>');
}
export function mountPhase6PrivateManagement(app:Express,read:UsageSqlPool,write:UsageSqlPool,
  identities:CommercialIdentityRepository,secret:string,origin:string,live?:Phase6PrivateCheckout):void{
  if(read===write||new URL(origin).protocol!=='https:'||new URL(origin).origin!==origin)throw Error('PRIVATE_MANAGEMENT_CONFIG');
  const root=path.resolve(__dirname,'../public/commercial-customer-candidate');
  const template=readFileSync(path.join(root,'index.html'),'utf8');
  const html=live?liveCustomerHtml(template):privateManagementHtml(template);
  if(live&&process.env.NODE_ENV!=='production')throw Error('PHASE6_PRIVATE_CHECKOUT_CONFIG');
  app.use('/api/customer-management',createRateLimiter({windowMs:60000,maxRequests:30}),
    createCommercialCustomerCandidateRouter(new CommercialCustomerCandidate(read,write),origin));
  const auth=commercialSession(identities,secret,origin);
  if(live){
    const scope:RequestHandler=(req,res,next)=>{
      if(req.sendPrincipal?.organization.id!==live.organizationId){res.status(403).json({error:'ACCESS_DENIED'});return;}
      next();
    };
    app.use('/api/customer-receipts',scope);
    mountCommercialReceiptAdmin(app,new CommercialCustomerReceiptCandidate(read,write),origin);
    app.use('/api/signup-candidate',scope,createRateLimiter({windowMs:60000,maxRequests:30}),createCommercialSignupCandidateRouter(live.signup,origin));
    const signupRoot=path.resolve(__dirname,'../public/commercial-signup-candidate');
    fixedAssets(app,'/signup-candidate','commercial-signup-candidate',['index.html','signup.css','bridge.js','signup.js'],(req,res,next)=>auth(req,res,err=>{if(err){next(err);return;}scope(req,res,next);}),
      privateSignupHtml(readFileSync(path.join(signupRoot,'index.html'),'utf8'),live.sdk),privateSignupCsp(live.sdk),true);
  }
  fixedAssets(app,'/customer','commercial-customer-candidate',
    live?['index.html','management.css','management.js','invitation-management.js','receipt-management.js']:['index.html','management.css','management.js','invitation-management.js'],
    auth,html);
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
