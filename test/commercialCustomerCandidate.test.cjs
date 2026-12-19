'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),express=require('express');
const {CommercialCustomerCandidate}=require('../dist/services/commercialCustomerCandidate');
const {createCommercialCustomerCandidateRouter}=require('../dist/routes/commercialCustomerCandidateRoutes');
const {canonicalSha256}=require('../dist/services/commercialAdministration');
const {AuthorizationDenied}=require('../dist/domain/tenantAuthorization');
const org='10000000-0000-4000-8000-000000000080',user='20000000-0000-4000-8000-000000000080',target='20000000-0000-4000-8000-000000000081';
const principal=(role='admin')=>({organization:{id:org,status:'active'},user:{id:user,status:'active'},membership:{organizationId:org,userId:user,role,status:'active',canSend:false},email:'admin@example.invalid'});
const hash=canonicalSha256({kind:'membership_role',organizationId:org,actorUserId:user,targetUserId:target,role:'admin'});
const command={targetUserId:target,role:'admin',operationId:'fixture-role',canonicalSha256:hash};
function pool(value,calls){return{connect:async()=>({query:async(sql,params)=>{calls.push([sql,params]);return{rows:sql.startsWith('SELECT')?[{value}]:[]};},release(){calls.push(['release']);}})}}
test('read projection uses only session tenant/actor and bounded paging, no write pool',async()=>{const calls=[];const v={payments:[],nextOffset:null};const s=new CommercialCustomerCandidate(pool(v,calls),null);assert.deepEqual(await s.payments(principal(),0,50),v);assert.deepEqual(calls[0][1],[org,user,0,50]);assert.match(calls[0][0],/commercial_customer_payment_history/);assert.equal(calls[1][0],'release');});
test('member, suspended, invalid paging and bad command hash deny before DB',async()=>{const calls=[];const s=new CommercialCustomerCandidate(pool(null,calls),pool(null,calls));await assert.rejects(s.contract(principal('member')),AuthorizationDenied);const p=principal();p.membership.status='suspended';await assert.rejects(s.contract(p),AuthorizationDenied);await assert.rejects(s.payments(principal(),0,101),/INVALID_PAGE/);await assert.rejects(s.role(principal(),target,'admin','op','0'.repeat(64)),/COMMAND_HASH_MISMATCH/);assert.equal(calls.length,0);});
test('DB authorization revocation denies rather than returning empty data',async()=>{const calls=[];const s=new CommercialCustomerCandidate(pool(null,calls),null);await assert.rejects(s.contract(principal()),AuthorizationDenied);assert.equal(calls.at(-1)[0],'release');});
test('role command uses separate write pool, bound values, serializable, no retry',async()=>{const r=[],w=[];const s=new CommercialCustomerCandidate(pool(null,r),pool('COMMITTED',w));assert.equal(await s.role(principal(),target,'admin','fixture-role',hash),'COMMITTED');assert.equal(r.length,0);assert.match(w[0][0],/SERIALIZABLE/);assert.deepEqual(w[3][1],[org,user,target,'admin','fixture-role',hash]);assert.equal(w[4][0],'COMMIT');assert.equal(w[5][0],'release');});
test('unknown role outcome rolls back without resend; writer absent is denied',async()=>{const w=[];const s=new CommercialCustomerCandidate(pool(null,[]),pool('UNEXPECTED',w));await assert.rejects(s.role(principal(),target,'admin','fixture-role',hash),/UNKNOWN/);assert.equal(w.filter(x=>x[0].startsWith('SELECT')).length,1);assert.equal(w.at(-2)[0],'ROLLBACK');await assert.rejects(new CommercialCustomerCandidate(pool(null,[]),null).role(principal(),target,'admin','fixture-role',hash),AuthorizationDenied);});
test('actual router rejects injected tenant, wrong origin, member, invalid body; no-store; maps conflict',async()=>{
 let calls=0;const app=express();app.use(express.json());app.use((req,res,next)=>{req.sendPrincipal=principal(req.get('x-fixture-role')||'admin');next();});
 const service={contract:async p=>{calls++;assert.equal(p.organization.id,org);return{companyName:'fixture',current:null,scheduled:null};},payments:async()=>{calls++;return{payments:[],nextOffset:null};},role:async()=>{calls++;return'LAST_ACTIVE_ADMIN';}};
 app.use('/api/customer-management',createCommercialCustomerCandidateRouter(service,'https://fixture.invalid'));app.use((err,req,res,next)=>res.status(403).json({error:'ACCESS_DENIED'}));
 const server=await new Promise(r=>{const s=app.listen(0,'127.0.0.1',()=>r(s));});const url='http://127.0.0.1:'+server.address().port+'/api/customer-management';
 const post=(body,origin='https://fixture.invalid',extra={})=>fetch(url+'/role',{method:'POST',headers:{'content-type':'application/json',origin,...extra},body:JSON.stringify(body)});
 try{
 assert.equal((await fetch(url+'/contract?organizationId='+target)).status,400);
 assert.equal((await fetch(url+'/payments?limit=101')).status,400);
 assert.equal((await fetch(url+'/payments',{headers:{'x-fixture-role':'member'}})).status,403);
 assert.equal((await post(command,'https://other.invalid')).status,403);
 assert.equal((await post(command,'https://fixture.invalid',{'sec-fetch-site':'cross-site'})).status,403);
 assert.equal((await post({...command,organizationId:target})).status,400);
 assert.equal(calls,0);
 const ok=await fetch(url+'/contract');assert.equal(ok.status,200);assert.equal(ok.headers.get('cache-control'),'no-store');assert.equal((await ok.json()).companyName,'fixture');
 assert.equal((await post(command)).status,409);assert.equal(calls,2);
 }finally{await new Promise(r=>server.close(r));}
});
