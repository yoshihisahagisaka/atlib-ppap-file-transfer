'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),pg=require('pg');
const {createCommercialStaffApp}=require('../dist/commercialStaff');
const {dashboardCanonicalSha256,COST_CATEGORIES}=require('../dist/services/commercialDashboard');
const readUrl=process.env.SECURE_SEND_STAFF_READ_PG_URL,writeUrl=process.env.SECURE_SEND_STAFF_WRITE_PG_URL,enabled=Boolean(readUrl&&writeUrl);
const identity={issuer:'https://cloud.google.com/iap',subject:'accounts.google.com:44444444444444444444'},origin='https://staff.secure-send.invalid',audience='/projects/1/locations/asia-northeast1/services/secure-send-admin';
function pool(url){return new pg.Pool({connectionString:url,max:2});}
async function serve(app,work){const server=await new Promise(resolve=>{const value=app.listen(0,'127.0.0.1',()=>resolve(value));});try{return await work(`http://127.0.0.1:${server.address().port}`);}finally{await new Promise(resolve=>server.close(resolve));}}
function headers(json=false){return {'x-goog-iap-jwt-assertion':'signed','origin':origin,'sec-fetch-site':'same-origin',...(json?{'content-type':'application/json'}:{})};}
test('Phase 4-C HTTP -> service -> PostgreSQL 17 delta',{skip:!enabled&&'requires isolated PostgreSQL 17'},async()=>{
 const read=pool(readUrl),write=pool(writeUrl);try{
  const now=Date.parse('2026-12-12T03:00:00Z'),month='2026-12';
  const app=createCommercialStaffApp({staffReadPool:read,staffWritePool:write,expectedIapAudience:audience,expectedOrigin:origin,expectedDatabase:'secure_send_staging',expectedReadRole:'commercial_staff_readonly',expectedWriteRole:'commercial_staff_writer',verifyStaffAssertion:async()=>identity,now:()=>now});
  await serve(app,async base=>{
   assert.equal((await fetch(base+'/healthz')).status,200);assert.equal((await fetch(base+'/readyz')).status,200);
   assert.equal((await fetch(base+'/',{headers:headers()})).status,200);assert.equal((await fetch(base+'/assets/staff.js',{headers:headers()})).status,200);
   const first=await fetch(base+`/api/staff/dashboard?month=${month}`,{headers:headers()}),firstBody=await first.json();assert.equal(first.status,200,JSON.stringify(firstBody));assert.equal(firstBody.activeContracts,'1');assert.equal(firstBody.fullMonthCapacityBytes,'5000000000');assert.equal(firstBody.appliedCapacityBytes,'5000000100');assert.equal(firstBody.notifications,'1');assert.equal(firstBody.activeSenders.value,'1');assert.equal(firstBody.revenue.status,'estimate');assert.equal(firstBody.usageCoverage.coverage,'full');
   const lines=COST_CATEGORIES.map((category,index)=>({category,sourceRef:`phase4c-${category}`,status:index===8?'not_applicable':'actual',coverage:'full',amountYen:index===8?'0':String(index+1),note:index===8?'対象サービス未使用':null}));
   const body={month,operationId:'phase4c-cost-http-1',approvalReference:'phase4c-review-7646523759',expectedVersion:0,environment:'staging',projectId:'atlib-secure-send-stg',currency:'JPY',taxTreatment:'tax_exclusive',lines};body.canonicalSha256=dashboardCanonicalSha256(body);
   const written=await fetch(base+'/api/staff-write/costs/monthly',{method:'POST',headers:headers(true),body:JSON.stringify(body)});assert.equal(written.status,200,await written.text());
   const replay=await fetch(base+'/api/staff-write/costs/monthly',{method:'POST',headers:headers(true),body:JSON.stringify(body)});assert.equal(replay.status,200);assert.equal((await replay.json()).status,'ALREADY_COMMITTED');
   const reconcile=await fetch(base+`/api/staff-write/costs/reconcile/phase4c-cost-http-1?month=${month}&canonicalSha256=${body.canonicalSha256}`,{headers:headers()});assert.equal(reconcile.status,200);assert.equal((await reconcile.json()).status,'COMMITTED');
   const dashboard=await (await fetch(base+`/api/staff/dashboard?month=${month}`,{headers:headers()})).json();assert.equal(dashboard.cost.value,'36');assert.equal(dashboard.cost.status,'actual');assert.equal(dashboard.profit.value,'1764');assert.equal(dashboard.profit.status,'partial');assert.equal(dashboard.profitMarginBasisPoints,null);
  });
 }finally{await Promise.all([read.end(),write.end()]);}
});
