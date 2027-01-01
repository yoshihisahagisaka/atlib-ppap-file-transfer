'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto'),express=require('express');
const {CommercialOperationsCandidate}=require('../dist/services/commercialOperationsCandidate');
const {createCommercialOperationsCandidateRouter}=require('../dist/routes/commercialOperationsCandidateRoutes');
const actor={issuer:'https://accounts.google.com',subject:'123456789'},org='00000000-0000-4000-8000-000000000001',month='2026-12';
const sample={environment:'test',refundStatus:'unknown',systemCostYen:null,profitYen:null};
function fixture(value){
 const calls=[];let releases=0;const client={query:async(sql,args)=>{calls.push([sql,args]);if(sql.startsWith('SELECT')){if(value instanceof Error)throw value;return{rows:[{value}]};}return{rows:[]};},release(){releases++;}};
 return{calls,releases:()=>releases,service:new CommercialOperationsCandidate({connect:async()=>client},()=>Date.parse('2026-12-20T12:00:00Z'))};
}
test('candidate uses only parameterized read-only transaction and preserves unknown metrics',async()=>{
 const f=fixture(sample);assert.deepEqual(await f.service.dashboard(actor,month),sample);
 assert.equal(f.calls[0][0],'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
 assert.deepEqual(f.calls[2][1],[actor.issuer,actor.subject,month+'-01']);assert.match(f.calls[2][0],/commercial_staff_capture_dashboard/);
 assert.equal(f.calls[3][0],'COMMIT');assert.equal(f.releases(),1);
 const invalid=fixture(null);await assert.rejects(invalid.service.dashboard(actor,'2027-01'),/FUTURE_MONTH/);await assert.rejects(invalid.service.companies(actor,0,101),/INVALID_PAGE/);await assert.rejects(invalid.service.detail(actor,'not-a-uuid',0,10),/INVALID_ORGANIZATION/);await assert.rejects(invalid.service.permissions({...actor,subject:'not-valid'}),/STAFF_ACCESS_DENIED/);assert.equal(invalid.calls.length,0);
 await assert.rejects(invalid.service.detail(actor,org,0,10),/STAFF_ACCESS_DENIED/);
 const bad=fixture(Error('private database diagnostic'));await assert.rejects(bad.service.dashboard(actor,month));assert.equal(bad.calls.at(-1)[0],'ROLLBACK');assert.equal(bad.releases(),1);
});
test('permissions are DB derived; absent or malformed grants fail closed',async()=>{
 assert.deepEqual(await fixture(['organizations:read']).service.permissions(actor),['organizations:read']);
 await assert.rejects(fixture([]).service.permissions(actor),/STAFF_ACCESS_DENIED/);
 await assert.rejects(fixture(['unexpected']).service.permissions(actor),/PROJECTION_UNAVAILABLE/);
});
test('actual candidate router: IAP verified identity, strict pagination, no writes, no diagnostics, original protected logo',async()=>{
 let calls=[];const svc={permissions:async(a)=>{assert.deepEqual(a,actor);return['dashboard:read'];},dashboard:async(a,m)=>{calls.push(['dashboard',a,m]);return sample;},companies:async()=>{throw Error('STAFF_ACCESS_DENIED');},detail:async()=>{throw Error('sensitive private diagnostic');}};
 const app=express();app.use('/candidate-operations',createCommercialOperationsCandidateRouter(svc,'/projects/fixture',async(t,a)=>{assert.equal(a,'/projects/fixture');if(t!=='verified-fixture')throw Error('bad');return actor;}));
 const server=app.listen(0,'127.0.0.1');try{
 await new Promise(r=>server.once('listening',r));const base='http://127.0.0.1:'+server.address().port+'/candidate-operations',headers={'x-goog-iap-jwt-assertion':'verified-fixture'};
 assert.equal((await fetch(base+'/api/dashboard?month='+month)).status,403);assert.equal((await fetch(base+'/atlib-logo.webp')).status,403);
 let r=await fetch(base+'/api/dashboard?month='+month,{headers});assert.equal(r.status,200);assert.equal(r.headers.get('cache-control'),'no-store');assert.deepEqual(await r.json(),sample);
 assert.equal(calls.length,1);assert.deepEqual(calls[0],['dashboard',actor,month]);
 for(const q of ['?month='+month+'&extra=1','?month=2026-13','?month=2026-12&month=2026-11'])assert.equal((await fetch(base+'/api/dashboard'+q,{headers})).status,400);
 for(const q of ['?offset=-1','?limit=101','?limit=1&limit=2','?offset=1e3','?offset%5B%5D=0'])assert.equal((await fetch(base+'/api/companies'+q,{headers})).status,400);
 assert.equal((await fetch(base+'/api/companies',{headers})).status,403);
 r=await fetch(base+'/api/companies/'+org,{headers});assert.equal(r.status,503);assert.deepEqual(await r.json(),{error:'PROJECTION_UNAVAILABLE'});
 assert.equal((await fetch(base+'/api/companies',{headers,method:'POST'})).status,404);
 assert.equal((await fetch(base+'/unlisted.js',{headers})).status,404);
 r=await fetch(base+'/atlib-logo.webp',{headers});assert.equal(r.status,200);assert.equal(crypto.createHash('sha256').update(Buffer.from(await r.arrayBuffer())).digest('hex'),'848b6bbe1b0d0ae336cd1482f74fc51678d71b78a01b339324dfb8d8c69d3552');
 r=await fetch(base+'/',{headers});assert.equal(r.status,200);assert.match(r.headers.get('content-security-policy'),/frame-ancestors 'none'/);assert.match(await r.text(),/検証環境/);
 r=await fetch(base+'/help.html',{headers});assert.equal(r.status,200);const help=await r.text();assert.ok(help.includes('href="https://www.atlib.jp/" target="_blank" rel="noopener noreferrer"'));assert.match(help,/atLIB公式サイトのお問い合わせフォーム/);
 }finally{await new Promise(r=>server.close(r));}
});
