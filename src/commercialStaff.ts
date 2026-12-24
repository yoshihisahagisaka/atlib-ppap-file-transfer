import express = require('express');
import path from 'path';
import type {Express,Request,Response,ErrorRequestHandler,RequestHandler} from 'express';
import type {UsageSqlPool} from './services/pgCommercialUsageStore';
import {PgCommercialUsageStore} from './services/pgCommercialUsageStore';
import {CommercialUsageService} from './services/commercialUsageService';
import {CommercialStaffManagementService,CommercialStaffRepository} from './services/commercialStaffManagement';
import {CommercialAdministrationService} from './services/commercialAdministration';
import {CommercialBillingService} from './services/commercialBilling';
import {CommercialDashboardService} from './services/commercialDashboard';
import {createCommercialStaffRouter,staffAuthentication} from './routes/commercialStaffRoutes';
import {createStaffWriteRouter} from './routes/commercialAdministrationRoutes';
import {createRateLimiter} from './middleware/rateLimit';
import {readFileSync} from 'node:fs';
import {CommercialPaymentService} from './services/commercialPaymentService';
import {CommercialManualPayment} from './services/commercialManualPayment';
import {createCommercialManualPaymentRouter} from './routes/commercialManualPaymentRoutes';
import {createPhase6PrivateStaffRoutes} from './routes/commercialPhase6PrivateStaffRoutes';
import {assertPhase6Fixture,mountPhase6OperationsCandidate,mountPhase6PrivateOperations} from './commercialPhase6Integration';

export interface CommercialStaffAppOptions{staffReadPool:UsageSqlPool;staffWritePool:UsageSqlPool;expectedIapAudience:string;expectedOrigin:string;expectedDatabase:string;expectedReadRole:string;expectedWriteRole:string;verifyStaffAssertion?:Parameters<typeof staffAuthentication>[1];now?:()=>number;phase6IsolatedCandidate?:true;phase6PrivateOperations?:true;phase6PrivateCommercial?:Readonly<{merchantId:string;paymentPool:UsageSqlPool;receiptRecipients:ReadonlySet<string>;organizationId:string}>}

async function readyPool(pool:UsageSqlPool,database:string,role:string):Promise<boolean>{let client:Awaited<ReturnType<UsageSqlPool['connect']>>|undefined;try{client=await pool.connect();await client.query("SET statement_timeout='5s'");const result=await client.query('SELECT current_database() database,current_user role');return result.rows.length===1&&result.rows[0]?.database===database&&result.rows[0]?.role===role;}catch{return false;}finally{client?.release();}}

export function createCommercialStaffApp(options:CommercialStaffAppOptions):Express{
  const origin=new URL(options.expectedOrigin);if(origin.protocol!=='https:'||origin.origin!==options.expectedOrigin||origin.username||origin.password)throw Error('STAFF_ORIGIN_REQUIRED');
  if(options.phase6IsolatedCandidate){assertPhase6Fixture(options.expectedOrigin,process.env.NODE_ENV);if(!options.verifyStaffAssertion)throw Error('PHASE6_FIXTURE_VERIFIER_REQUIRED');}
  if(options.phase6PrivateOperations&&(options.phase6IsolatedCandidate||options.verifyStaffAssertion||options.now||
    options.expectedDatabase!=='secure_send_staging'||options.staffReadPool===options.staffWritePool||
    options.expectedReadRole!=='commercial_staff_readonly'||options.expectedWriteRole!=='commercial_staff_writer'||
    process.env.NODE_ENV!=='production'||!options.expectedIapAudience.startsWith('/projects/747923289662/')))throw Error('PRIVATE_STAFF_OPERATIONS_CONFIG');
  const live=options.phase6PrivateCommercial;
  if(live&&(!options.phase6PrivateOperations||options.phase6IsolatedCandidate||options.verifyStaffAssertion||options.now||
    options.expectedOrigin!=='https://secure-send-admin-stg-747923289662.asia-northeast1.run.app'||
    options.expectedIapAudience!=='/projects/747923289662/locations/asia-northeast1/services/secure-send-admin-stg'||
    live.paymentPool===options.staffWritePool||live.paymentPool===options.staffReadPool))throw Error('PHASE6_PRIVATE_STAFF_CONFIG');
  const now=options.now??Date.now,usage=new CommercialUsageService(new PgCommercialUsageStore(options.staffWritePool),{now,newId:()=>{throw Error('NOT_AVAILABLE_IN_STAFF_APP');},transfer:async()=>null,metadata:async()=>null,deleteGeneration:async()=>{},uploadClosed:async()=>false});
  const administration=new CommercialAdministrationService(options.staffWritePool,new PgCommercialUsageStore(options.staffWritePool),usage),billingWrite=new CommercialBillingService(options.staffWritePool),billingRead=new CommercialBillingService(options.staffReadPool),dashboard=new CommercialDashboardService(options.staffReadPool,options.staffWritePool,now),staffRepository=new CommercialStaffRepository(options.staffReadPool);
  const app=express();app.disable('x-powered-by');app.set('trust proxy',true);app.use((_req,res,next)=>{res.setHeader('Cache-Control','no-store');res.setHeader('Pragma','no-cache');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");next();});
  app.get('/healthz',(_req,res)=>res.status(200).send('ok'));
  app.get('/readyz',async(_req,res)=>{const [read,write]=await Promise.all([readyPool(options.staffReadPool,options.expectedDatabase,options.expectedReadRole),readyPool(options.staffWritePool,options.expectedDatabase,options.expectedWriteRole)]);res.status(read&&write?200:503).json({status:read&&write?'ready':'unavailable',read,write});});
  app.use(createRateLimiter({windowMs:60_000,maxRequests:120}));app.use(express.json({limit:'16kb',strict:true}));
  app.use('/api/staff',createCommercialStaffRouter(new CommercialStaffManagementService(options.staffReadPool),options.expectedIapAudience,options.expectedOrigin,options.verifyStaffAssertion,dashboard));
  if(live){
    const paymentUsage=new CommercialUsageService(new PgCommercialUsageStore(live.paymentPool),
      {now:Date.now,newId:()=>{throw Error('NOT_AVAILABLE_IN_STAFF_APP');},transfer:async()=>null,metadata:async()=>null,deleteGeneration:async()=>{},uploadClosed:async()=>false});
    const payment=new CommercialPaymentService(live.paymentPool,paymentUsage,Date.now);
    app.use('/api/staff-write/commercial',createPhase6PrivateStaffRoutes(options.staffWritePool,live.merchantId,live.receiptRecipients,live.organizationId,options.expectedIapAudience,options.expectedOrigin));
    app.use('/api/staff-write/payment',createCommercialManualPaymentRouter(new CommercialManualPayment(options.staffWritePool,payment,live.merchantId),options.expectedIapAudience,options.expectedOrigin,undefined,live.organizationId));
  }
  app.use('/api/staff-write',createStaffWriteRouter(administration,billingWrite,billingRead,options.expectedIapAudience,options.expectedOrigin,options.verifyStaffAssertion,now,dashboard));
  const dir=path.join(__dirname,'../public/commercial-staff-candidate'),authenticate=staffAuthentication(options.expectedIapAudience,options.verifyStaffAssertion),authorizeUi:RequestHandler=async(req,res,next)=>{try{await staffRepository.authorizeAny(req.staffIdentity!,['dashboard:read','organizations:read','costs:write','contracts:write','billing:finalize']);next();}catch{res.status(403).json({error:'STAFF_ACCESS_DENIED'});}};
  app.get('/',authenticate,authorizeUi,(_req,res)=>{
    if(!live){res.sendFile(path.join(dir,'index.html'));return;}
    const template=readFileSync(path.join(dir,'index.html'),'utf8');
    const marker='<details id="phase6-command-section" hidden>';
    if(template.indexOf(marker)<0||template.indexOf(marker)!==template.lastIndexOf(marker))throw Error('PHASE6_STAFF_TEMPLATE_INVALID');
    res.type('html').send(template.replace(marker,'<details id="phase6-command-section">'));
  });app.use('/assets',authenticate,authorizeUi,express.static(dir,{index:false,fallthrough:false}));
  if(options.phase6IsolatedCandidate)mountPhase6OperationsCandidate(app,options.staffReadPool,options.expectedIapAudience,options.verifyStaffAssertion,now);
  if(options.phase6PrivateOperations)mountPhase6PrivateOperations(app,options.staffReadPool,options.expectedIapAudience);
  app.use((_req:Request,res:Response)=>res.status(404).json({error:'NOT_FOUND'}));
  const errors:ErrorRequestHandler=(error,_req,res,_next)=>{const sql=(error as{code?:string})?.code,code=error instanceof Error?error.message:'';if(sql==='42501'||/DENIED/.test(code)){res.status(403).json({error:'ACCESS_DENIED'});return;}if(sql==='40001'||sql==='23505'||/CONFLICT|MISMATCH/.test(code)){res.status(409).json({error:'ADMIN_CONFLICT'});return;}if(sql==='22023'||/^INVALID_|FUTURE_MONTH/.test(code)){res.status(400).json({error:'INVALID_REQUEST'});return;}res.status(500).json({error:'ADMIN_REQUEST_FAILED'});};app.use(errors);return app;
}
