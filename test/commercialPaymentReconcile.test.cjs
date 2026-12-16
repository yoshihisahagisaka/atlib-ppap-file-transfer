require('./support/register-types.cjs');
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {CommercialPaymentService}=require('../src/services/commercialPaymentService.ts');
const capture={provider:'subsc-pay',environment:'test',merchantId:'fixture',gid:'gid-1',cod:'Order1',currency:'JPY',subtotalYen:1800,taxYen:180,totalYen:1980,status:'captured',cancelled:false,capturedAt:42,verifiedAt:43,recurringId:'rec1',confirmedInitialEndsAt:90};
function fixture(row){
 const calls=[];let released=0;
 const pool={connect:async()=>({query:async(sql,args)=>{calls.push({sql,args});return {rows:row?[row]:[]};},release:()=>released++})};
 return {service:new CommercialPaymentService(pool,{}),calls,released:()=>released};
}
const row={organization_id:'org1',order_id:'order1',verified_capture:capture,applied:true};
test('reconciliation reads only provider-scoped capture and committed usage event',async()=>{
 const f=fixture(row);
 assert.equal(await f.service.reconcile('org1','order1',{...capture,verifiedAt:99}),'COMMITTED');
 assert.equal(f.calls.length,1);assert.match(f.calls[0].sql,/^SELECT/);
 assert.deepEqual(f.calls[0].args,['subsc-pay','test','fixture','gid-1']);assert.equal(f.released(),1);
});
test('replay of a committed capture returns without new writes or date re-evaluation',async()=>{
 const f=fixture(row);assert.equal(await f.service.applyVerifiedCapture('org1','order1',{...capture,verifiedAt:99}),'ALREADY_COMMITTED');assert.equal(f.calls.length,1);
});
test('same gid with conflicting tenant/order or amount cannot be replayed',async()=>{
 for(const [org,id,p] of [['org2','order1',capture],['org1','order2',capture],['org1','order1',{...capture,totalYen:1981}]]){
  const f=fixture(row);await assert.rejects(f.service.reconcile(org,id,p),/PAYMENT_IDEMPOTENCY_CONFLICT/);assert.equal(f.released(),1);
 }
});
test('capture without paid usage event is not committed',async()=>{
 const f=fixture({...row,applied:false});await assert.rejects(f.service.reconcile('org1','order1',capture),/PAYMENT_RECONCILIATION_REQUIRED/);
});
test('absence is NOT_FOUND, not automatic retry or charge',async()=>{
 const f=fixture(null);assert.equal(await f.service.reconcile('org1','order1',capture),'NOT_FOUND');assert.equal(f.calls.length,1);
});
