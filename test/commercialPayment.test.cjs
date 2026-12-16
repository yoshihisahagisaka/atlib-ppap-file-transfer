'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {contractPeriod}=require('../dist/domain/commercialContractPeriod');
const {decidePaymentApplication}=require('../dist/domain/commercialPayment');
const {COMMERCIAL_PRICE_VERSION_IDS}=require('../dist/domain/commercialPricing');
const at=s=>Date.parse(s);
const first=at('2026-12-13T15:30:00+09:00'),end=at('2027-01-13T00:00:00+09:00');
const plan={id:'fixture-plan',version:'1',bytesPerContractedSender:5000000000,maxFileBytes:1000000000,warningPercent:80,reservationTtlMs:60000,retentionDays:7,downloadWindowMs:3600000,downloadAlertBytes:1000000000,countingMode:'received_bytes'};
// All amounts and identifiers are synthetic fixtures. No tax or add-on price decision is encoded here.
const scope={provider:'subsc-pay',environment:'test',merchantId:'merchant-fixture'};
const money={currency:'JPY',subtotalYen:4500,taxYen:450,totalYen:4950};
const order={...scope,...money,orderId:'order-1',organizationId:'organization-1',cod:'opaqueFixtureOrder1',contractRevision:1,createdAt:first-1000,expiresAt:first+60000,purpose:'initial_contract',recurringId:null,bindingId:'binding-1',priceVersionId:COMMERCIAL_PRICE_VERSION_IDS.general,contractedSenderSeats:10,unSpecialEligibilityApproved:false,plan};
const payment={...scope,...money,cod:order.cod,gid:'payment-1',recurringId:'recurring-1',status:'captured',cancelled:false,capturedAt:first,verifiedAt:first+2000,confirmedInitialEndsAt:end};
const period2=contractPeriod({bindingId:'binding-1',sequence:2,anchorLocalDate:'2026-12-13',initialCapturedAt:first,confirmedEndsAt:at('2027-02-13T00:00:00+09:00')});
const renewal={...order,purpose:'renewal',orderId:'order-2',recurringId:'recurring-1',period:period2,createdAt:end-1000,expiresAt:period2.endsAt};
const renewalPayment={...payment,gid:'payment-2',capturedAt:end+86400000,verifiedAt:end+86402000,confirmedInitialEndsAt:null};
const extra={...scope,currency:'JPY',subtotalYen:123,taxYen:12,totalYen:135,orderId:'order-extra',organizationId:order.organizationId,cod:'opaqueExtraOrder',contractRevision:1,createdAt:end+1000,expiresAt:period2.endsAt,purpose:'additional_capacity',recurringId:null,period:period2,additionalBytes:5000000000};
const extraPayment={...scope,currency:'JPY',subtotalYen:123,taxYen:12,totalYen:135,cod:extra.cod,gid:'payment-extra',recurringId:null,status:'captured',cancelled:false,capturedAt:end+5000,verifiedAt:end+6000,confirmedInitialEndsAt:null};
const decide=(o=order,p=payment,now=p.verifiedAt)=>decidePaymentApplication(o,p,now);
test('first verified capture yields full approved allowance, no proration',()=>{
 const a=decide();assert.equal(a.kind,'base');assert.equal(a.allowance.baseQuotaBytes,50000000000);assert.equal(a.allowance.startsAt,first);assert.equal(a.allowance.endsAt,end);assert.equal(a.allowance.effectiveAt,first);assert.equal(a.allowance.sourceOrderId,order.orderId);assert.equal(a.recurringId,payment.recurringId);
});
test('delayed renewal does not shift period or contract revision',()=>{
 const a=decide(renewal,renewalPayment);assert.equal(a.periodId,period2.periodId);assert.equal(a.allowance.startsAt,end);assert.equal(a.allowance.endsAt,period2.endsAt);assert.equal(a.allowance.effectiveAt,renewalPayment.capturedAt);assert.equal(renewal.contractRevision,1);
});
test('renewal uses unique internal order even when provider cod stays the same',()=>{
 assert.equal(renewal.cod,order.cod);assert.notEqual(decide(renewal,renewalPayment).allowance.sourceOrderId,decide().allowance.sourceOrderId);
});
test('additional capacity uses approved order quantity, not an embedded price',()=>assert.deepEqual(decide(extra,extraPayment),{kind:'extra',orderId:extra.orderId,periodId:period2.periodId,bytes:5000000000}));
test('merchant, environment, provider and order mismatch rejected',()=>{
 for(const change of [{merchantId:'other'},{environment:'live'},{provider:'unknown'},{cod:'anotherOrder'}])assert.throws(()=>decide(order,{...payment,...change}));
});
test('noncapture and cancelled states rejected',()=>{
 for(const status of ['auth','pending','failed','cancelled'])assert.throws(()=>decide(order,{...payment,status}),/PAYMENT_NOT_CAPTURED/);
 assert.throws(()=>decide(order,{...payment,cancelled:true}),/PAYMENT_NOT_CAPTURED/);
});
test('currency, exact tax/subtotal/total, invalid integers rejected',()=>{
 for(const change of [{currency:'USD'},{subtotalYen:4499,taxYen:451},{totalYen:4951},{taxYen:450.5},{totalYen:NaN}])assert.throws(()=>decide(order,{...payment,...change}));
});
test('provider recurring binding cannot be absent or cross-bound',()=>{
 assert.throws(()=>decide(order,{...payment,recurringId:null}));
 assert.throws(()=>decide(renewal,{...renewalPayment,recurringId:'other'}),/PAYMENT_RECURRING_MISMATCH/);
 assert.throws(()=>decide(extra,{...extraPayment,recurringId:'recurring-1'}),/PAYMENT_RECURRING_MISMATCH/);
});
test('early, expired or not-yet-verified capture is rejected',()=>{
 assert.throws(()=>decide(order,{...payment,capturedAt:order.createdAt-1}),/PAYMENT_OUTSIDE_ORDER_WINDOW/);
 assert.throws(()=>decide(order,{...payment,capturedAt:order.expiresAt,verifiedAt:order.expiresAt+1}),/PAYMENT_OUTSIDE_ORDER_WINDOW/);
 assert.throws(()=>decide(order,payment,payment.verifiedAt-1),/PAYMENT_TIME_MISMATCH/);
});
test('delayed verification before period end is allowed, after end stops',()=>{
 assert.equal(decide(order,payment,order.expiresAt+60000).kind,'base');
 assert.throws(()=>decide(order,payment,end),/PAYMENT_PERIOD_REVIEW_REQUIRED/);
 assert.throws(()=>decide(extra,extraPayment,period2.endsAt),/PAYMENT_PERIOD_REVIEW_REQUIRED/);
});
test('first provider boundary must be confirmed and match',()=>{
 assert.throws(()=>decide(order,{...payment,confirmedInitialEndsAt:null}));
 assert.throws(()=>decide(order,{...payment,confirmedInitialEndsAt:end+1}),/CONTRACT_PERIOD_BOUNDARY_MISMATCH/);
 assert.throws(()=>decide(renewal,{...renewalPayment,confirmedInitialEndsAt:end}),/UNEXPECTED_INITIAL_PERIOD_BOUNDARY/);
});
test('period forgery and zero extra rejected',()=>{
 assert.throws(()=>decide({...extra,period:{...period2,endsAt:period2.endsAt+1}},extraPayment));
 assert.throws(()=>decide({...extra,additionalBytes:0},extraPayment),/INVALID_EXTRA_BYTES/);
});
test('existing price and plan, eligibility and 51+ gate retained',()=>{
 assert.throws(()=>decide({...order,contractedSenderSeats:11}),/PAYMENT_CONTRACT_PRICE_MISMATCH/);
 assert.throws(()=>decide({...order,contractedSenderSeats:51}),/PAYMENT_CONTRACT_PRICE_MISMATCH/);
 assert.throws(()=>decide({...order,priceVersionId:COMMERCIAL_PRICE_VERSION_IDS.unSpecial}),/ELIGIBILITY_NOT_APPROVED/);
 assert.throws(()=>decide({...order,plan:{...plan,bytesPerContractedSender:1}}),/PAYMENT_PLAN_CAPACITY_MISMATCH/);
});
test('approved union existing price formula is reused',()=>{
 const m={subtotalYen:3200,taxYen:320,totalYen:3520};
 const a=decide({...order,...m,priceVersionId:COMMERCIAL_PRICE_VERSION_IDS.unSpecial,unSpecialEligibilityApproved:true},{...payment,...m});
 assert.equal(a.allowance.baseQuotaBytes,50000000000);
});
test('repeat pure decisions are deterministic; no side effects or external calls',()=>{
 const before=JSON.stringify([order,payment]);assert.deepEqual(decide(),decide());assert.equal(JSON.stringify([order,payment]),before);
});

test('late-month initial and renewal captures use original anniversary without drift',()=>{
 const f=at('2027-01-31T12:00:00+09:00'),b=at('2027-02-28T00:00:00+09:00'),e=at('2027-03-31T00:00:00+09:00');
 const o={...order,createdAt:f-1000,expiresAt:f+60000};
 const a=decide(o,{...payment,capturedAt:f,verifiedAt:f+2000,confirmedInitialEndsAt:b});
 const period=contractPeriod({bindingId:order.bindingId,sequence:2,anchorLocalDate:'2027-01-31',initialCapturedAt:f,confirmedEndsAt:e});
 const r=decide({...renewal,period,createdAt:b-1000,expiresAt:e},{...renewalPayment,capturedAt:b+86400000,verifiedAt:b+86402000});
 assert.equal(a.allowance.endsAt,r.allowance.startsAt);assert.equal(r.allowance.endsAt,e);assert.equal(r.allowance.baseQuotaBytes,50000000000);
});
