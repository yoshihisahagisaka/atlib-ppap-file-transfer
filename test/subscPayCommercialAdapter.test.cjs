'use strict';
require('./support/register-types.cjs');
const {test}=require('node:test');
const assert=require('node:assert/strict');
const protocol=require('../src/lib/subscPayCommercialProtocol.ts');
const {SubscPayInitialCaptureCandidate,SubscPayVerifiedResultCandidate,PgSubscPayAttemptStore}=require('../src/services/subscPayCommercialAdapter.ts');
const {contractLocalDate,contractAnniversaryAt,contractPeriod}=require('../src/domain/commercialContractPeriod.ts');
const first=Date.parse('2026-12-15T12:00:00+09:00'), next=contractAnniversaryAt(contractLocalDate(first),1);
const plan={id:'fixture',version:'v1',bytesPerContractedSender:5000000000,maxFileBytes:200000000,warningPercent:80,reservationTtlMs:900000,retentionDays:7,downloadWindowMs:3600000,downloadAlertBytes:5000000000,countingMode:'received_bytes'};
const order={provider:'subsc-pay',environment:'test',merchantId:'123456',currency:'JPY',subtotalYen:1800,taxYen:180,totalYen:1980,
  orderId:'order-initial',organizationId:'org-fixture',cod:'SSCommercial001',contractRevision:1,createdAt:first-2000,expiresAt:first+60000,
  purpose:'initial_contract',recurringId:null,bindingId:'fixture-binding',priceVersionId:'issue-13-general-v1',contractedSenderSeats:1,
  unSpecialEligibilityApproved:false,plan};
const key={organizationId:order.organizationId,orderId:order.orderId},email='fixture@example.invalid',tok='synthetic-token';
const receipt=(o=order)=>'<body>'+['123','1','DO_NOT_PERSIST','','0',o.cod,String(o.subtotalYen),String(o.taxYen),'0',String(o.totalYen),
  'SENSITIVE_ID','SENSITIVE_PS','456',`actp=4&ac1=0&ac3=0&acam=${o.subtotalYen}&actx=${o.taxYen}&acsf=0`].join(',')+'</body>';
const ack={status:'CAPTURE_ACK',gid:'123',acid:'456',cod:order.cod,subtotal:1800,tax:180,shipping:0,total:1980};
const fact={source:'independent-provider-fixture',provider:'subsc-pay',environment:'test',merchantId:order.merchantId,cod:order.cod,
  status:'captured',cancelled:false,currency:'JPY',shippingYen:0,gid:'123',recurringId:'456',subtotalYen:1800,taxYen:180,totalYen:1980,
  capturedAt:first,verifiedAt:first+1,confirmedInitialEndsAt:next,raw:'DO_NOT_PERSIST'};
const now=first+100;
function setup(o=order){
 let claimed=false,outcome=null,calls=0,applies=0,reconciles=0,lookup=0;
 const store={load:async()=>o, claim:async()=>{if(claimed)return false;claimed=true;return true;},
   finish:async(_o,r)=>{outcome=r;return true;},outcome:async()=>outcome};
 const transport=async()=>{calls++;return {status:200,body:receipt(o)};};
 const reader={lookup:async()=>{lookup++;return fact;}};
 const writer={applyVerifiedCapture:async()=>{applies++;return 'COMMITTED';},reconcile:async()=>{reconciles++;return 'NOT_FOUND';}};
 return {store,transport,reader,writer,counts:()=>({calls,applies,reconciles,lookup}),setOutcome:x=>{outcome=x;}};
}
test('P4-A request uses approved dynamic commercial price and identical 3DS fields, no fixed 100 yen',()=>{
 const o=protocol.initialOrder(order,email,now);
 const auth=protocol.authParams(o);
 const params=new URLSearchParams(protocol.captureRequest(o,tok).body);
 for(const [k,v] of Object.entries(auth))assert.equal(params.get(k),String(v));
 assert.equal(params.get('acam'),'1800');assert.equal(params.get('actx'),'180');assert.equal(params.get('actp'),'4');
 assert.equal(params.get('cod'),order.cod);assert.equal(params.get('jb'),'CAPTURE');
 assert.deepEqual(protocol.parseCapture(200,receipt(),o),ack);
 assert.doesNotMatch(JSON.stringify(ack),/SENSITIVE|DO_NOT_PERSIST|synthetic-token/);
});
test('wrong approved price, inconsistent tax, expired order and renewal capture blocked',()=>{
 for(const o of [{...order,subtotalYen:1,totalYen:181},{...order,totalYen:1},{...order,expiresAt:now},{...order,purpose:'renewal'}]){
  assert.throws(()=>protocol.initialOrder(o,email,now));
 }
});
test('new commercial change amount is dynamic; stop and cancel remain separate ACKs',()=>{
 const b={gid:'123',acid:'456'};
 const p=new URLSearchParams(protocol.operationRequest('change','123456',b,{subtotalYen:2100,taxYen:210,totalYen:2310}).body);
 assert.equal(p.get('am'),'2100');assert.equal(p.get('tx'),'210');assert.equal(p.get('acid'),'456');
 assert.equal(new URLSearchParams(protocol.operationRequest('stop','123456',b).body).get('acid'),'456');
 assert.equal(new URLSearchParams(protocol.operationRequest('cancel','123456',b).body).get('tid'),'123');
 assert.deepEqual(protocol.parseOperation('change',200,'OK'),{status:'OPERATION_ACK',managementConfirmationRequired:true});
});
test('commercial response mismatch remains HOLD (cod, price, recurring, acid)',()=>{
 const o=protocol.initialOrder(order,email,now);
 for(const b of [receipt().replace(order.cod,'Different'),receipt().replace(',1980,',',1981,'),receipt().replace('acam=1800','acam=1801'),receipt().replace(',456,',',0,')])
  assert.equal(protocol.parseCapture(200,b,o).status,'HOLD');
});
test('successful live protocol forms: plain CSV, wrapped HTML and optional recurring echo remain ACK only',()=>{
 const o=protocol.initialOrder(order,email,now);
 const csv=receipt().slice(6,-7);
 const noEcho=csv.slice(0,csv.lastIndexOf(',')+1);
 for(const body of [csv,noEcho,'<!doctype html><html><head><title>Result</title></head><body class="result">'+noEcho+'</body></html>',
   '<body>'+csv.replace(/&/g,'&amp;')+'</body>']){
   const actual=protocol.parseCapture(200,body,o);
   assert.deepEqual(actual,ack);
   assert.doesNotMatch(JSON.stringify(actual),/SENSITIVE|DO_NOT_PERSIST/);
 }
 for(const body of [noEcho.slice(0,-1),noEcho.replace(',456,',',0,'),noEcho+'acam=1801',
   noEcho+'acam=1800&acam=1800',noEcho+'ac4=15',noEcho+'trtp=1','<body><script>'+csv+'</script></body>',
   csv.replace(',1980,',',1981,'),csv.replace(order.cod,'OtherOrder')]){
   assert.equal(protocol.parseCapture(200,body,o).status,'HOLD');
 }
 assert.deepEqual(protocol.parseCapture(200,'ER574',o),{status:'HOLD',reason:'PROVIDER_ER574'});
 assert.deepEqual(protocol.parseCapture(200,'0,2,,ER001',o),{status:'HOLD',reason:'PROVIDER_ER001'});
});
test('transport reuses allowlist and redirect error; mock only',async()=>{
 let n=0;const t=protocol.makeTransport(async(_u,opts)=>{n++;assert.equal(opts.redirect,'error');return new Response(receipt(),{status:200});});
 const req=protocol.captureRequest(protocol.initialOrder(order,email,now),tok);
 assert.equal((await t(req)).body,receipt());
 await assert.rejects(t({...req,url:'https://example.invalid/'}),/ENDPOINT_DENIED/);
 assert.equal(n,1);
});
test('transport supports explicit provider Japanese charset without exposing response data',async()=>{
 const req=protocol.captureRequest(protocol.initialOrder(order,email,now),tok);
 const bytes=Uint8Array.from([0x45,0x52,0x35,0x37,0x34,0x3a,0x83,0x47,0x83,0x89,0x81,0x5b]);
 const t=protocol.makeTransport(async()=>new Response(bytes,{headers:{'content-type':'text/html; charset=Shift_JIS'}}));
 assert.deepEqual(protocol.parseCapture(200,(await t(req)).body,protocol.initialOrder(order,email,now)),{status:'HOLD',reason:'PROVIDER_ER574'});
 const unsupported=protocol.makeTransport(async()=>new Response(bytes,{headers:{'content-type':'text/html; charset=utf-16'}}));
 await assert.rejects(unsupported(req),/RESPONSE_CHARSET_UNSUPPORTED/);
});
test('capture: two parallel handoffs, exactly one transport, no writer and ACK only',async()=>{
 const f=setup(),c=new SubscPayInitialCaptureCandidate(f.store,f.transport,()=>now);
 const r=await Promise.all([c.capture(key,email,tok,true),c.capture(key,email,tok,true)]);
 assert.equal(r.filter(x=>x.status==='CAPTURE_ACK').length,1);assert.equal(f.counts().calls,1);assert.equal(f.counts().applies,0);
});
test('capture: browser callback alone, wrong scope, live and invalid token do not claim',async()=>{
 for(const [o,k,token,accepted] of [[order,key,tok,false],[order,{...key,organizationId:'other'},tok,true],
   [{...order,environment:'live'},key,tok,true],[order,key,' invalid',true]]){
   const f=setup(o);f.store.claim=async()=>assert.fail('claim forbidden');
   const c=new SubscPayInitialCaptureCandidate(f.store,f.transport,()=>now);
   assert.equal((await c.capture(k,email,token,accepted)).status,'HOLD');assert.equal(f.counts().calls,0);
 }
});
test('claim COMMIT ambiguity has no HTTP; no token or raw response persisted',async()=>{
 const f=setup();f.store.claim=async()=>{throw Error('ambiguous '+tok);};
 const c=new SubscPayInitialCaptureCandidate(f.store,f.transport,()=>now);
 assert.deepEqual(await c.capture(key,email,tok,true),{status:'HOLD',reason:'CLAIM_UNKNOWN'});assert.equal(f.counts().calls,0);
});
test('transport UNKNOWN: irreversible claim, no re-send',async()=>{
 const f=setup();let calls=0;
 const c=new SubscPayInitialCaptureCandidate(f.store,async()=>{calls++;throw Error(tok);},()=>now);
 assert.equal((await c.capture(key,email,tok,true)).reason,'TRANSPORT_UNKNOWN');
 assert.equal((await c.capture(key,email,tok,true)).reason,'ALREADY_CLAIMED_OR_ORDER_CHANGED');assert.equal(calls,1);
 assert.doesNotMatch(JSON.stringify(await f.store.outcome(order)),/synthetic-token/);
});
test('finalization failure cannot repeat CAPTURE',async()=>{
 const f=setup();f.store.finish=async()=>{throw Error('lost commit');};
 const c=new SubscPayInitialCaptureCandidate(f.store,f.transport,()=>now);
 assert.equal((await c.capture(key,email,tok,true)).reason,'FINALIZE_UNKNOWN');
 assert.equal((await c.capture(key,email,tok,true)).reason,'ALREADY_CLAIMED_OR_ORDER_CHANGED');assert.equal(f.counts().calls,1);
});
test('initial: independent fact + ACK invokes original 5-B service contract, projected evidence only',async()=>{
 const f=setup();f.setOutcome(ack);let received;
 f.writer.applyVerifiedCapture=async(org,id,p)=>{assert.equal(org,key.organizationId);assert.equal(id,key.orderId);received=p;return 'COMMITTED';};
 const c=new SubscPayVerifiedResultCandidate(f.store,f.reader,f.writer,()=>now);
 assert.deepEqual(await c.apply(key,'123'),{status:'COMMITTED'});
 assert.equal(received.gid,'123');assert.equal(received.recurringId,'456');assert.equal(received.confirmedInitialEndsAt,next);
 assert.equal(Object.hasOwn(received,'raw'),false);assert.equal(Object.hasOwn(received,'source'),false);assert.equal(f.counts().calls,0);
});
test('ACK alone, wrong provider fact, cancellation, missing boundary or unknown must HOLD before apply',async()=>{
 for(const raw of [ack,null,{...fact,cancelled:true},{...fact,merchantId:'999999'},{...fact,cod:'Other'},{...fact,gid:'111'},
   {...fact,totalYen:1981},{...fact,recurringId:'789'},{...fact,confirmedInitialEndsAt:next+1},{...fact,shippingYen:1}]){
  const f=setup();f.setOutcome(ack);f.reader.lookup=async()=>raw;
  const c=new SubscPayVerifiedResultCandidate(f.store,f.reader,f.writer,()=>now);
  assert.equal((await c.apply(key,'123')).status,'HOLD');assert.equal(f.counts().applies,0);
 }
});
test('missing initial ACK, even with independently confirmed fact, stays HOLD',async()=>{
 const f=setup();
 const c=new SubscPayVerifiedResultCandidate(f.store,f.reader,f.writer,()=>now);
 assert.equal((await c.apply(key,'123')).status,'HOLD');assert.equal(f.counts().applies,0);
});
test('renewal and additional capacity share verified-result path but never trigger new charge',async()=>{
 const p1=contractPeriod({bindingId:order.bindingId,sequence:1,anchorLocalDate:contractLocalDate(first),initialCapturedAt:first,confirmedEndsAt:next});
 const end2=contractAnniversaryAt(contractLocalDate(first),2);
 const p2=contractPeriod({bindingId:order.bindingId,sequence:2,anchorLocalDate:contractLocalDate(first),initialCapturedAt:first,confirmedEndsAt:end2});
 for(const [o,cap,clock] of [
  [{...order,purpose:'renewal',recurringId:'456',orderId:'renewal',period:p2,createdAt:next-1000,expiresAt:next+60000},
   {...fact,gid:'234',capturedAt:next,verifiedAt:next+1,confirmedInitialEndsAt:null},next+100],
  [{...order,purpose:'additional_capacity',recurringId:null,orderId:'extra',cod:'SSExtra001',period:p1,additionalBytes:5000000000},
   {...fact,gid:'345',cod:'SSExtra001',recurringId:null,confirmedInitialEndsAt:null},now]
 ]){
  const f=setup(o);f.reader.lookup=async()=>cap;
  const c=new SubscPayVerifiedResultCandidate(f.store,f.reader,f.writer,()=>clock);
  assert.equal((await c.apply({organizationId:o.organizationId,orderId:o.orderId},cap.gid)).status,'COMMITTED');
  assert.equal(f.counts().applies,1);assert.equal(f.counts().calls,0);
 }
});
test('mismatched renewal acid, additional recurring ID and period-end purchase fail closed',async()=>{
 const p=contractPeriod({bindingId:order.bindingId,sequence:1,anchorLocalDate:contractLocalDate(first),initialCapturedAt:first,confirmedEndsAt:next});
 const o={...order,purpose:'additional_capacity',recurringId:null,orderId:'extra',period:p,additionalBytes:5000000000};
 const renewalPeriod=contractPeriod({bindingId:order.bindingId,sequence:2,anchorLocalDate:contractLocalDate(first),initialCapturedAt:first,confirmedEndsAt:contractAnniversaryAt(contractLocalDate(first),2)});
 const renew={...order,purpose:'renewal',orderId:'renewal',recurringId:'456',period:renewalPeriod,createdAt:next-1000,expiresAt:next+60000};
 const renewalFixture=setup(renew);
 renewalFixture.reader.lookup=async()=>({...fact,recurringId:'789',capturedAt:next,verifiedAt:next+1,confirmedInitialEndsAt:null});
 assert.equal((await new SubscPayVerifiedResultCandidate(renewalFixture.store,renewalFixture.reader,renewalFixture.writer,()=>next+100).apply({organizationId:renew.organizationId,orderId:renew.orderId},'123')).status,'HOLD');
 assert.equal(renewalFixture.counts().applies,0);
 for(const [cap,clock] of [[{...fact,confirmedInitialEndsAt:null},now],[{...fact,recurringId:null,confirmedInitialEndsAt:null},next]]){
  const f=setup(o);f.reader.lookup=async()=>cap;
  assert.equal((await new SubscPayVerifiedResultCandidate(f.store,f.reader,f.writer,()=>clock).apply({organizationId:o.organizationId,orderId:o.orderId},'123')).status,'HOLD');
  assert.equal(f.counts().applies,0);
 }
});
test('already committed is read-only; unknown COMMIT reconciles once, no apply retry',async()=>{
 const f=setup();f.setOutcome(ack);let apply=0,read=0;
 f.writer.reconcile=async()=>++read===1?'NOT_FOUND':'COMMITTED';
 f.writer.applyVerifiedCapture=async()=>{apply++;throw Error('unknown commit');};
 const c=new SubscPayVerifiedResultCandidate(f.store,f.reader,f.writer,()=>now);
 assert.equal((await c.apply(key,'123')).status,'RECONCILED_COMMITTED');assert.equal(apply,1);assert.equal(read,2);
 assert.equal((await c.apply(key,'123')).status,'ALREADY_COMMITTED');assert.equal(apply,1);assert.equal(f.counts().calls,0);
});
test('not found after DB unknown means HOLD, no second apply nor charge',async()=>{
 const f=setup();f.setOutcome(ack);let apply=0;
 f.writer.applyVerifiedCapture=async()=>{apply++;throw Error('db');};
 assert.equal((await new SubscPayVerifiedResultCandidate(f.store,f.reader,f.writer,()=>now).apply(key,'123')).reason,'DB_RECONCILIATION_REQUIRED');
 assert.equal(apply,1);assert.equal(f.counts().reconciles,2);assert.equal(f.counts().calls,0);
});
test('PG connector uses bound parameters and autocommit; unknown claim releases client',async()=>{
 const calls=[];let releases=0;const pool={connect:async()=>({query:async(sql,args)=>{calls.push({sql,args});if(sql.includes('INSERT'))throw Error('db');return {rows:[{expected_order:order}]};},release:()=>releases++})};
 const p=new PgSubscPayAttemptStore(pool);
 assert.deepEqual(await p.load(key),order);await assert.rejects(p.claim(order));
 assert.equal(releases,2);assert.match(calls[1].sql,/ON CONFLICT DO NOTHING/);
 assert.deepEqual(calls[1].args,[key.organizationId,key.orderId,JSON.stringify(order),'test',null]);
 assert.ok(calls.every(x=>!/^BEGIN|^COMMIT/.test(x.sql)));
});

test('card replacement uses recurring acid in 3DS, same token/contact, no price/schedule changes and no live transport',async()=>{
 const b={gid:'123',acid:'456'};
 const auth=protocol.cardChangeAuthParams('123456',b,tok,email);
 assert.deepEqual(auth,{aid:'123456',acid:'456',tkn:tok,em:email});
 const req=protocol.cardChangeRequest('123456',b,tok,email,'Success');
 assert.equal(req.url,'https://credit.j-payment.co.jp/gateway/accgate_token.aspx');
 assert.equal(req.method,'POST');
 assert.deepEqual(Object.fromEntries(new URLSearchParams(req.body)),{...auth,cmd:'1'});
 for(const code of ['ER000','', 'success'])assert.throws(()=>protocol.cardChangeRequest('123456',b,tok,email,code));
 for(const invalid of [{gid:'0',acid:'456'},{gid:'123',acid:'0'}])assert.throws(()=>protocol.cardChangeAuthParams('123456',invalid,tok,email));
 assert.throws(()=>protocol.cardChangeAuthParams('123456',b,'bad token',email));
 assert.throws(()=>protocol.cardChangeAuthParams('123456',b,tok,''));
 assert.deepEqual(protocol.parseCardChange(200,'OK'),{status:'OPERATION_ACK',managementConfirmationRequired:true});
 for(const value of ['ER001','<body>OK</body>','OK,extra',''])assert.equal(protocol.parseCardChange(200,value).status,'HOLD');
 let calls=0;
 const transport=protocol.makeTransport(async()=>{calls++;throw Error('UNEXPECTED')});
 await assert.rejects(()=>transport(req),/ENDPOINT_DENIED/);
 assert.equal(calls,0);
});
