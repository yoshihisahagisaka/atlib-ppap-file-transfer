'use strict';
require('./support/register-types.cjs');
const assert=require('node:assert/strict'),{test}=require('node:test'),vm=require('node:vm'),fs=require('node:fs'),crypto=require('node:crypto');
const {SignupCheckoutCandidate,StaffSignupCandidate}=require('../src/services/commercialSignupCandidate.ts');
const {AuthorizationDenied}=require('../src/domain/tenantAuthorization.ts');
const p={organization:{id:'10000000-0000-4000-8000-000000000090',status:'active'},user:{id:'20000000-0000-4000-8000-000000000090',status:'active'},
  membership:{organizationId:'10000000-0000-4000-8000-000000000090',userId:'20000000-0000-4000-8000-000000000090',role:'admin',status:'active',canSend:false},email:'fixture@example.invalid'};
const now=Date.parse('2026-12-18T12:00:00+09:00'),terms='Synthetic terms only';
const hash=crypto.createHash('sha256').update(terms).digest('hex');
const plan={id:'p5d',version:'v1',bytesPerContractedSender:5000000000,maxFileBytes:200000000,warningPercent:80,reservationTtlMs:900000,retentionDays:7,downloadWindowMs:3600000,downloadAlertBytes:5000000000,countingMode:'received_bytes'};
const order={organizationId:p.organization.id,orderId:'p5d-order',bindingId:'p5d-bind',cod:'SSP5D',provider:'subsc-pay',environment:'test',merchantId:'123456',currency:'JPY',purpose:'initial_contract',recurringId:null,contractRevision:1,createdAt:now-1,expiresAt:now+60000,subtotalYen:1800,taxYen:180,totalYen:1980,priceVersionId:'issue-13-general-v1',contractedSenderSeats:1,unSpecialEligibilityApproved:false,plan};
function fixture(){
 const row={order_data:{...order},company_name:'Fixture company',approved_email:p.email,terms_version:'fixture-v1',terms_text:terms,terms_sha256:hash,consented:false,attempted:false,committed:false};
 let send=0,verify=0,accept=0;
 const store={load:async()=>row,accept:async()=>{accept++;row.consented=true;return true;}};
 const capture={capture:async(key,email,token,accepted)=>{assert.deepEqual(key,{organizationId:p.organization.id,orderId:order.orderId});assert.equal(email,p.email);assert.equal(token,'fixture-token');assert.equal(accepted,true);send++;row.attempted=true;return {status:'CAPTURE_ACK',gid:'123'};}};
 const verified={apply:async(k,g)=>{assert.equal(g,'123');verify++;return {status:'HOLD'};}};
 const svc=new SignupCheckoutCandidate(store,capture,verified,()=>now);
 return {row,store,capture,verified,svc,counts:()=>[send,verify,accept]};
}
test('server-loaded quote, terms and no authorization before consent; 5GB/seat',async()=>{
 const f=fixture();const v=await f.svc.view(p);assert.equal(v.status,'CONSENT_REQUIRED');assert.equal(v.totalYen,1980);assert.equal(v.capacityGb,5);assert.equal(v.authorization,null);
 assert.deepEqual(await f.svc.consent(p,order.orderId,hash),{status:'CONSENT_RECORDED'});
 const after=await f.svc.view(p);assert.equal(after.status,'READY');assert.deepEqual(after.authorization,{aid:'123456',em:p.email,am:1800,tx:180,sf:0});assert.deepEqual(f.counts(),[0,0,1]);
});
test('member, wrong tenant, wrong email, suspended and live denied',async()=>{
 for(const principal of [{...p,membership:{...p.membership,role:'member'}},{...p,organization:{...p.organization,id:'other'},membership:{...p.membership,organizationId:'other'}},{...p,email:'wrong@example.invalid'},{...p,user:{...p.user,status:'suspended'}}]){
  const f=fixture();await assert.rejects(f.svc.view(principal),AuthorizationDenied);assert.deepEqual(f.counts(),[0,0,0]);
 }
 const f=fixture();f.row.order_data.environment='live';await assert.rejects(f.svc.view(p),AuthorizationDenied);
});
test('wrong consent/order, unconsented, expiry and invalid callback/token never call payment',async()=>{
 const f=fixture();await assert.rejects(f.svc.consent(p,'other',hash));await assert.rejects(f.svc.consent(p,order.orderId,'0'.repeat(64)));
 await assert.rejects(f.svc.handoff(p,order.orderId,'fixture-token',true));f.row.consented=true;
 await assert.rejects(f.svc.handoff(p,'other','fixture-token',true));await assert.rejects(f.svc.handoff(p,order.orderId,'fixture-token',false));await assert.rejects(f.svc.handoff(p,order.orderId,' invalid',true));
 f.row.order_data.expiresAt=now;await assert.rejects(f.svc.handoff(p,order.orderId,'fixture-token',true));assert.equal((await f.svc.view(p)).status,'EXPIRED');assert.deepEqual(f.counts(),[0,0,0]);
});
test('ACK only remains HOLD; never automatically sends again',async()=>{
 const f=fixture();f.row.consented=true;assert.deepEqual(await f.svc.handoff(p,order.orderId,'fixture-token',true),{status:'HOLD'});
 assert.deepEqual(f.counts(),[1,1,0]);assert.equal((await f.svc.view(p)).status,'HOLD');
 await assert.rejects(f.svc.handoff(p,order.orderId,'fixture-token',true));assert.deepEqual(f.counts(),[1,1,0]);
});
test('only original verified transaction committed moves result to COMMITTED',async()=>{
 const f=fixture();f.row.consented=true;
 f.verified.apply=async()=>{f.row.committed=true;return {status:'RECONCILED_COMMITTED'};};
 assert.deepEqual(await f.svc.handoff(p,order.orderId,'fixture-token',true),{status:'COMMITTED'});assert.equal((await f.svc.view(p)).status,'COMMITTED');
});
test('staff denies invalid input and 51+ before connecting',async()=>{
 let connected=0;const pool={connect:async()=>{connected++;throw Error('must not connect');}};
 const cmd={operationId:'op',identityApprovalReference:'identity',paymentApprovalReference:'purchase',organizationId:p.organization.id,companyName:'Fixture company',userId:p.user.id,subject:'123',email:p.email,priceVersionId:'issue-13-general-v1',seats:51,planId:'p5d',planVersion:'v1',taxYen:180,expiresAt:now+60000,termsVersion:'fixture-v1',termsText:terms,termsSha256:hash};
 const staff=new StaffSignupCandidate(pool,'123456');await assert.rejects(staff.enroll({issuer:'https://accounts.google.com',subject:'123'},cmd),/QUOTE_OR_PRICE_REQUIRED/);
 await assert.rejects(staff.enroll({issuer:'https://accounts.google.com',subject:'123'},{...cmd,seats:1,termsSha256:'0'.repeat(64)}),/APPROVED_TERMS_REQUIRED/);assert.equal(connected,0);
});
test('real candidate router: origin and strict body authorize only own server order; no body leakage',async()=>{
 const express=require('express'),{createCommercialSignupCandidateRouter}=require('../src/routes/commercialSignupCandidateRoutes.ts');
 const f=fixture(),app=express(),origin='http://127.0.0.1';app.use((req,res,next)=>{req.sendPrincipal=p;next();});
 app.use('/api/signup-candidate',createCommercialSignupCandidateRouter(f.svc,origin));
 const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
 try{
  const url='http://127.0.0.1:'+server.address().port+'/api/signup-candidate';
  const post=(path,body,o=origin)=>fetch(url+path,{method:'POST',headers:{origin:o,'content-type':'application/json'},body:JSON.stringify(body)});
  assert.equal((await post('/consent',{orderId:order.orderId,termsSha256:hash,agreed:true},'https://wrong.invalid')).status,403);
  assert.equal((await post('/consent',{orderId:order.orderId,termsSha256:hash,agreed:true,organizationId:'other'})).status,400);
  assert.equal((await post('/consent',{orderId:order.orderId,termsSha256:hash,agreed:true})).status,200);
  assert.equal((await post('/handoff',{orderId:order.orderId,tkn:'fixture-token',authRequestAccepted:true,amount:1})).status,400);
  const result=await post('/handoff',{orderId:order.orderId,tkn:'fixture-token',authRequestAccepted:true});assert.equal(result.status,200);assert.deepEqual(await result.json(),{status:'HOLD'});assert.equal(result.headers.get('cache-control'),'no-store');
  assert.deepEqual(f.counts(),[1,1,1]);
 }finally{await new Promise(resolve=>server.close(resolve));}
});
test('reused browser bridge: late callbacks and duplicate clicks do not repeat handoff, token cleared',async()=>{
 const events={},elements=Object.fromEntries(['mainform','open','tkn'].map(id=>[id,{value:'',disabled:false,addEventListener(k,fn){events[id+':'+k]=fn;}}]));let sdkCb,dsCb,n=0;
 const window={CPToken:{CardInfo(_p,cb){sdkCb=cb;}},ThreeDSAdapter:{authenticate(params,cb){assert.equal(params.am,1800);assert.equal(params.tkn,'fixture-token');dsCb=cb;}},setTimeout(){return 1;},clearTimeout(){},addEventListener(k,fn){events[k]=fn;}};
 vm.runInNewContext(fs.readFileSync('public/commercial-signup-candidate/bridge.js','utf8'),{window,document:{getElementById:id=>elements[id]}});
 window.installSignupBridge({aid:'123456',em:p.email,am:1800,tx:180,sf:0},async payload=>{n++;assert.equal(payload.tkn,'fixture-token');},()=>{});
 events['open:click']();events['open:click']();elements.tkn.value='fixture-token';sdkCb('Success');dsCb('Success');dsCb('Success');assert.equal(n,1);assert.equal(elements.tkn.value,'');events.pagehide();assert.equal(elements.open.disabled,true);
});
