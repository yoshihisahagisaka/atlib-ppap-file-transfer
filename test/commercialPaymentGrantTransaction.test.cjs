require('./support/register-types.cjs');
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {CommercialUsageService}=require('../src/services/commercialUsageService.ts');
const {MemoryUsageStore}=require('./support/usageHarness.cjs');
const now=Date.parse('2026-12-15T12:00:00+09:00');
const org='org-fixture', period='contract:binding-fixture:1', actor='payment-fixture';
const plan={id:'fixture',version:'1',bytesPerContractedSender:5000000000,maxFileBytes:1000000000,warningPercent:80,reservationTtlMs:60000,retentionDays:7,downloadWindowMs:3600000,downloadAlertBytes:1000000000,countingMode:'received_bytes'};
const a={organizationId:org,periodId:period,startsAt:now-1000,endsAt:now+86400000,contractedSenders:1,baseQuotaBytes:5000000000,sourceOrderId:'initial',sourceRevision:1,effectiveAt:now-1000,sendingEnabled:true,plan};
const input={requestId:'order-extra',bytes:5000000000,reason:'verified payment',externalReference:'gid-fixture'};
function fixture(){
 const store=new MemoryUsageStore(); let transactions=0;
 const service=new CommercialUsageService({transaction:(...args)=>{transactions++;return store.transaction(...args);}},
 {now:()=>now,newId:()=>actor,transfer:async()=>null,metadata:async()=>null,deleteGeneration:async()=>{},uploadClosed:async()=>false});
 return {store,service,count:()=>transactions, async state(){return store.transaction(org,period,async tx=>({period:await tx.period(),event:await tx.event('grant:order-extra')}));}};
}
test('same transaction allowance and extra capacity: no nested transaction; replay preserves bytes',async()=>{
 const f=fixture();
 await f.store.transaction(org,period,async tx=>{
   await f.service.applyAllowanceInTransaction(actor,a,tx);
   await f.service.grantCapacityInTransaction(actor,input,tx);
   await f.service.grantCapacityInTransaction(actor,input,tx);
 });
 const actual=await f.state();
 assert.equal(f.count(),0);
 assert.equal(actual.period.extraBytes,input.bytes);
 assert.equal(actual.event.kind,'extra_capacity_granted');
 assert.deepEqual(actual.event.data,input);
});
test('same transaction rollback on event failure preserves prior capacity',async()=>{
 const f=fixture();
 await f.store.transaction(org,period,tx=>f.service.applyAllowanceInTransaction(actor,a,tx));
 f.store.failNextEvent=true;
 await assert.rejects(f.store.transaction(org,period,tx=>f.service.grantCapacityInTransaction(actor,input,tx)),/simulated DB failure/);
 const actual=await f.state();assert.equal(actual.period.extraBytes,0);assert.equal(actual.event,null);
});
test('outer rollback after both allowance and grant leaves no rights or grant event',async()=>{
 const f=fixture();
 await assert.rejects(f.store.transaction(org,period,async tx=>{await f.service.applyAllowanceInTransaction(actor,a,tx);await f.service.grantCapacityInTransaction(actor,input,tx);throw Error('capture persistence failed');}),/capture persistence failed/);
 const actual=await f.state();assert.equal(actual.period,null);assert.equal(actual.event,null);
});
test('same order and conflicting bytes rejected without applying second grant',async()=>{
 const f=fixture();
 await f.store.transaction(org,period,async tx=>{await f.service.applyAllowanceInTransaction(actor,a,tx);await f.service.grantCapacityInTransaction(actor,input,tx);});
 await assert.rejects(f.store.transaction(org,period,tx=>f.service.grantCapacityInTransaction(actor,{...input,bytes:1},tx)),/IDEMPOTENCY_CONFLICT/);
 assert.equal((await f.state()).period.extraBytes,input.bytes);
});
test('legacy grant permission and input validation preserved',async()=>{
 const f=fixture();
 await assert.rejects(f.service.grantCapacity({actorId:actor,permissions:[]},org,period,input),/STAFF_PERMISSION_DENIED/);
 await assert.rejects(f.service.grantCapacity({actorId:actor,permissions:['capacity:grant']},org,period,{...input,bytes:-1}),/INVALID_EXTRA_BYTES/);
 assert.equal(f.count(),0);
 await f.store.transaction(org,period,tx=>f.service.applyAllowanceInTransaction(actor,a,tx));
 await f.service.grantCapacity({actorId:actor,permissions:['capacity:grant']},org,period,input);
 assert.equal(f.count(),1);assert.equal((await f.state()).period.extraBytes,input.bytes);
});
