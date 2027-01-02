'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const express=require('express');
const {mountCommercialUpload}=require('../dist/commercialUpload');
const {createCommercialStaffApp}=require('../dist/commercialStaff');
const {signValue}=require('../dist/lib/signedCookie');
const {SEND_SESSION_COOKIE}=require('../dist/middleware/commercialSession');
const origin='https://secure-send.example.invalid',secret='isolation-fixture-only-session-key-123456';
const org='00000000-0000-4000-8000-000000000001',user='00000000-0000-4000-8000-000000000002';
const identity={issuer:'https://accounts.google.com',subject:'123456789',email:'admin@example.invalid'};
const staff={issuer:identity.issuer,subject:identity.subject};
const silent={warn(){},info(){},error(){},debug(){}};
const cookie=SEND_SESSION_COOKIE+'='+signValue(secret,{audience:'secure-send',identity,expiresAt:Date.now()+60000});
const config={nodeEnv:'test',commercial:{origin},sso:{sessionSecret:secret,google:{clientId:'fixture',clientSecret:'fixture',redirectUri:origin+'/auth/google/callback'}}};
const storage={commercial:()=>({})};
function pool(){
 let role='admin',calls=[];
 const conn={release(){},async query(sql,args){
  calls.push({sql,args});
  if(sql.includes('FROM user_identities i JOIN users'))return{rows:[{organization_id:org,organization_status:'active',user_id:user,user_status:'active',role,membership_status:'active',can_send:false,email:identity.email}]};
  if(sql.includes('commercial_customer_contract_view'))return{rows:[{value:{fixture:'contract'}}]};
  if(sql.includes('commercial_customer_payment_history'))return{rows:[{value:{fixture:'payments'}}]};
  if(sql.includes('commercial_receipt_list'))return{rows:[{value:{receipts:[],nextOffset:null}}]};
  if(sql.includes('commercial_customer_invite_list'))return{rows:[{value:{invitations:[],nextOffset:null}}]};
  if(sql.includes('jsonb_agg(p ORDER BY p)'))return{rows:[{value:['dashboard:read']}]};
  if(sql.includes('commercial_staff_capture_dashboard'))return{rows:[{value:{environment:'test'}}]};
  if(sql.includes('commercial_staff_is_authorized'))return{rows:[{allowed:true}]};
  if(/^(BEGIN|SET LOCAL|COMMIT|ROLLBACK)/.test(sql))return{rows:[]};
  throw Error('unexpected fixture SQL');
 }};
 return {connect:async()=>conn,query:conn.query,calls,setRole:r=>role=r};
}
const options={invitationMailer:{sendCommercialInvitation:async()=>{throw Error('NO_SMTP');}},signup:{
 view:async p=>({fixture:'signup',org:p.organization.id}),consent:async()=>({status:'CONSENT_RECORDED'}),
 handoff:async()=>{throw Error('NO_PAYMENT');}
}};
function upload(r,w,phase6){let app=express();app.use(express.json());mountCommercialUpload(app,r,storage,{},config,silent,w,false,phase6);return app;}
async function withServer(app,run){
 const server=app.listen(0,'127.0.0.1');
 try{await new Promise(r=>server.once('listening',r));await run('http://127.0.0.1:'+server.address().port);}
 finally{await new Promise(r=>server.close(r));}
}
const get=(base,p,auth=true)=>fetch(base+p,{headers:auth?{cookie}:{}});
test('default application does not mount Phase 6 and explicit fixture requires separated write pool and test origin',async()=>{
 const r=pool(),w=pool();
 assert.throws(()=>upload(r,undefined,options),/PHASE6_FIXTURE_CONFIG/);
 const app=express();
 assert.throws(()=>mountCommercialUpload(app,r,storage,{}, {...config,nodeEnv:'production'},silent,w,false,options),/PHASE6_ISOLATED_FIXTURE_ONLY/);
 await withServer(upload(r,w,undefined),async base=>{
  assert.equal((await get(base,'/api/customer-management/contract')).status,404);
  assert.equal((await get(base,'/api/signup-candidate')).status,404);
  assert.equal((await get(base,'/api/customer-receipts')).status,404);
  assert.equal((await get(base,'/customer/')).status,404);
  assert.equal((await get(base,'/invite/')).status,404);
 });
});
test('combined real upload composition: signed session, customer admin, API mount before fallback, fixed assets, origin denial',async()=>{
 const r=pool(),w=pool();
 await withServer(upload(r,w,options),async base=>{
  for(const p of ['/api/customer-management/contract','/api/signup-candidate','/api/customer-receipts','/customer/','/signup-candidate/']){
   assert.equal((await get(base,p,false)).status,401,p);
  }
  let res=await get(base,'/api/customer-management/contract');assert.equal(res.status,200);assert.deepEqual(await res.json(),{fixture:'contract'});
  assert.deepEqual(await (await get(base,'/api/customer-management/payments')).json(),{fixture:'payments'});
  assert.deepEqual(await (await get(base,'/api/customer-receipts')).json(),{receipts:[],nextOffset:null});
  assert.deepEqual(await (await get(base,'/api/customer-invitations')).json(),{invitations:[],nextOffset:null});
  res=await get(base,'/api/signup-candidate');assert.equal(res.status,200);assert.deepEqual(await res.json(),{fixture:'signup',org});
  for(const p of ['/customer/','/customer/management.js','/signup-candidate/','/invite/','/invite/providers']){
   res=await get(base,p);assert.equal(res.status,200,p);assert.equal(res.headers.get('cache-control'),'no-store',p);
  }
  assert.equal((await get(base,'/customer/unknown.js')).status,404);
  assert.equal((await get(base,'/api/not-a-route')).status,404);
  assert.equal((await fetch(base+'/api/signup-candidate/handoff',{method:'POST',headers:{cookie,origin:'https://evil.example.invalid','content-type':'application/json'},body:'{}'})).status,403);
  assert.equal(w.calls.length,0);
  r.setRole('member');
  for(const p of ['/api/customer-management/contract','/api/signup-candidate','/api/customer-receipts','/customer/','/signup-candidate/']){
   assert.equal((await get(base,p)).status,403,p);
  }
 });
});
test('combined actual staff app: opt-in operations projection with IAP gate, denied POST, no staff write',async()=>{
 const r=pool(),w=pool(),opts={staffReadPool:r,staffWritePool:w,expectedIapAudience:'/projects/fixture',expectedOrigin:origin,expectedDatabase:'fixture',expectedReadRole:'commercial_staff_readonly',expectedWriteRole:'commercial_staff_writer',now:()=>Date.parse('2026-12-20T12:00:00Z'),verifyStaffAssertion:async(t,a)=>{if(t!=='fixture'||a!=='/projects/fixture')throw Error();return staff;}};
 assert.throws(()=>createCommercialStaffApp({...opts,expectedOrigin:'https://other.example.invalid',phase6IsolatedCandidate:true}),/PHASE6_ISOLATED_FIXTURE_ONLY/);
 await withServer(createCommercialStaffApp(opts),async base=>{
  assert.equal((await fetch(base+'/candidate-operations/')).status,404);
 });
 await withServer(createCommercialStaffApp({...opts,phase6IsolatedCandidate:true}),async base=>{
  assert.equal((await fetch(base+'/candidate-operations/api/dashboard?month=2026-12')).status,403);
  const headers={'x-goog-iap-jwt-assertion':'fixture'};
  let res=await fetch(base+'/candidate-operations/',{headers});assert.equal(res.status,200);assert.match(await res.text(),/検証環境/);
  res=await fetch(base+'/candidate-operations/api/dashboard?month=2026-12',{headers});assert.equal(res.status,200);assert.deepEqual(await res.json(),{environment:'test'});
  assert.equal((await fetch(base+'/candidate-operations/api/dashboard',{method:'POST',headers})).status,404);
  assert.equal(w.calls.length,0);
 });
});

test('private management startup: default off, exact target and role, required routines, separate pool; no mutation',async()=>{
 const {privateManagementEnabled,assertPrivateManagementDatabase}=require('../dist/commercialPhase6PrivateManagement');
 const target={nodeEnv:'production',commercial:{origin},gcpProjectId:'atlib-secure-send-stg',db:{name:'secure_send_staging',user:'send_runtime'}};
 assert.equal(privateManagementEnabled(undefined,target,false),false);
 assert.equal(privateManagementEnabled('disabled',target,false),false);
 assert.equal(privateManagementEnabled('enabled',target,true),true);
 for(const [val,cfg,write] of [['yes',target,true],['enabled',{...target,gcpProjectId:'other'},true],['enabled',target,false],['enabled',{...target,nodeEnv:'test'},true],['enabled',{...target,db:{name:'secure_send_staging',user:'send_migrator'}},true]])
  assert.throws(()=>privateManagementEnabled(val,cfg,write),/PRIVATE_MANAGEMENT_CONFIG/);
 const queries=[];
 const metadata=(role,overrides={})=>({connect:async()=>({release(){},query:async(sql,params)=>{
  queries.push({sql,params});return{rows:[{db:'secure_send_staging',role,permitted:true,separated:true,...overrides}]};
 }})});
 const r=metadata('send_runtime'),w=metadata('commercial_customer_admin_writer');
 await assertPrivateManagementDatabase(r,w);
 assert.equal(queries.length,2);assert.ok(queries.every(q=>/^SELECT/.test(q.sql)));
 assert.ok(queries[0].params[0].includes('public.commercial_customer_contract_change_context(uuid,uuid)'));
 assert.deepEqual(queries[0].params[0],queries[1].params[1]);
 await assert.rejects(assertPrivateManagementDatabase(r,r),/POOL_SEPARATION/);
 await assert.rejects(assertPrivateManagementDatabase(r,metadata('commercial_customer_admin_writer',{separated:false})),/DB_CAPABILITIES/);
 await assert.rejects(assertPrivateManagementDatabase(r,metadata('commercial_customer_admin_writer',{permitted:false})),/DB_CAPABILITIES/);
});
test('private customer management uses existing secure session and invite; test checkout and receipt are absent',async()=>{
 const r=pool(),w=pool(),app=express();
 app.use(express.json());
 mountCommercialUpload(app,r,storage,{}, {...config,nodeEnv:'production',smtp:{host:'example.invalid',port:587,user:'synthetic',password:'synthetic',from:'synthetic@example.invalid'}},silent,w,true);
 await withServer(app,async base=>{
  assert.equal((await get(base,'/customer/',false)).status,401);
  assert.equal((await (await get(base,'/api/session')).json()).customerManagementAvailable,true);
  const html=await (await get(base,'/customer/')).text();
  assert.match(html,/利用者招待/);
  assert.doesNotMatch(html,/請求書兼領収書（テスト）|receipt-management\.js/);
  for(const p of ['/api/customer-management/contract','/api/customer-invitations','/customer/management.js','/invite/','/invite/providers'])
   assert.equal((await get(base,p)).status,200,p);
  for(const p of ['/api/signup-candidate','/api/customer-receipts','/customer/receipt-management.js','/signup-candidate/'])
   assert.equal((await get(base,p)).status,404,p);
  r.setRole('member');
  assert.equal((await (await get(base,'/api/session')).json()).customerManagementAvailable,undefined);
  assert.equal((await get(base,'/customer/')).status,403);
  assert.equal((await get(base,'/api/customer-management/contract')).status,403);
  assert.equal(w.calls.length,0);
 });
});
test('private staff operations startup: exact database/audience, separate roles, no injected identity',async()=>{
 const {privateStaffOperationsEnabled:enabled,assertPrivateStaffOperationsDatabase:dbGate}=require('../dist/commercialPhase6PrivateManagement');
 const db='secure_send_staging',rr='commercial_staff_readonly',wr='commercial_staff_writer',aud='/projects/747923289662/locations/asia-northeast1/services/fixture';
 assert.equal(enabled(undefined,'production',db,rr,wr,aud),false);
 assert.equal(enabled('enabled','production',db,rr,wr,aud),true);
 for(const args of [['enabled','test',db,rr,wr,aud],['enabled','production','other',rr,wr,aud],['enabled','production',db,wr,rr,aud],['enabled','production',db,rr,wr,'/projects/other/x']])
  assert.throws(()=>enabled(...args),/PRIVATE_STAFF_OPERATIONS_CONFIG/);
 const calls=[];const p=(role,allowed=true)=>({connect:async()=>({release(){},query:async(sql,params)=>{calls.push({sql,params});return{rows:[{db,role,allowed}]};}})});
 const r=p(rr),w=p(wr);
 await dbGate(r,w);assert.equal(calls.length,2);assert.equal(calls[0].params[1],true);assert.equal(calls[1].params[1],false);
 await assert.rejects(dbGate(r,p(wr,false)),/PRIVATE_STAFF_OPERATIONS_DB_CAPABILITIES/);
 await assert.rejects(dbGate(r,r),/PRIVATE_STAFF_POOL_SEPARATION/);
 const opts={staffReadPool:r,staffWritePool:w,expectedIapAudience:aud,expectedOrigin:origin,expectedDatabase:db,expectedReadRole:rr,expectedWriteRole:wr,phase6PrivateOperations:true,verifyStaffAssertion:async()=>staff};
 assert.throws(()=>createCommercialStaffApp(opts),/PRIVATE_STAFF_OPERATIONS_CONFIG/);
});
