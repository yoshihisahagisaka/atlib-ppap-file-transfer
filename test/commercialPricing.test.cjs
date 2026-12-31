'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {previewCommercialMonthlyPrice,previewCommercialContractChange,COMMERCIAL_PRICE_VERSION_IDS,CommercialPricingInputError}=require('../dist/domain/commercialPricing');

const calculated=(version,seats,options)=>previewCommercialMonthlyPrice(version,seats,options);

test('general approved price boundaries use contracted seats and exact decimal capacity',()=>{
  for(const [seats,subtotal] of [[1,1800],[10,4500],[11,6300],[50,18000]]){
    assert.deepEqual(calculated(COMMERCIAL_PRICE_VERSION_IDS.general,seats),{
      status:'CALCULATED',priceVersionId:COMMERCIAL_PRICE_VERSION_IDS.general,contractedSenderSeats:seats,
      monthlySubtotalYen:subtotal,fullMonthCapacityBytes:5_000_000_000*seats});
  }
  assert.deepEqual(calculated(COMMERCIAL_PRICE_VERSION_IDS.general,51),{
    status:'QUOTE_REQUIRED',priceVersionId:COMMERCIAL_PRICE_VERSION_IDS.general,contractedSenderSeats:51});
});

test('UN special price requires separately approved eligibility and honors boundaries',()=>{
  assert.throws(()=>calculated(COMMERCIAL_PRICE_VERSION_IDS.unSpecial,1),e=>e instanceof CommercialPricingInputError&&e.code==='ELIGIBILITY_NOT_APPROVED');
  for(const [seats,subtotal] of [[1,1400],[10,3200],[11,4700],[50,12500]]){
    assert.equal(calculated(COMMERCIAL_PRICE_VERSION_IDS.unSpecial,seats,{unSpecialEligibilityApproved:true}).monthlySubtotalYen,subtotal);
  }
  assert.equal(calculated(COMMERCIAL_PRICE_VERSION_IDS.unSpecial,51,{unSpecialEligibilityApproved:true}).status,'QUOTE_REQUIRED');
});

test('invalid price versions, zero, negative, fractional and unsafe seat counts fail closed',()=>{
  assert.throws(()=>calculated('other',1),/INVALID_PRICE_VERSION/);
  for(const seats of [0,-1,1.5,Number.MAX_SAFE_INTEGER,Number.MAX_SAFE_INTEGER+1,NaN]) assert.throws(()=>calculated(COMMERCIAL_PRICE_VERSION_IDS.general,seats),/INVALID_SENDER_SEATS/);
});


const {contractPeriod,contractAnniversaryAt}=require('../dist/domain/commercialContractPeriod');
const general=COMMERCIAL_PRICE_VERSION_IDS.general;
const period=(anchor,sequence=1)=>contractPeriod({
  bindingId:'seat-test',sequence,anchorLocalDate:anchor,
  initialCapturedAt:Date.parse(anchor+'T15:00:00+09:00'),
  confirmedEndsAt:contractAnniversaryAt(anchor,sequence),
});
const change=(p,from,to,at,version=general,options)=>previewCommercialContractChange({
  priceVersionId:version,currentSeats:from,requestedSeats:to,period:p,requestedAt:Date.parse(at),
},options);

test('seat change prorates the full monthly difference including the tier transition',()=>{
  const p=period('2027-03-01');
  const r=change(p,10,11,'2027-03-16T13:00:00+09:00');
  assert.equal(r.change,'INCREASE');
  assert.equal(r.timing,'AFTER_VERIFICATION');
  assert.equal(r.periodDays,31);
  assert.equal(r.remainingDays,16);
  assert.deepEqual(r.dueNow,{subtotalYen:929,taxYen:92,totalYen:1021});
  assert.deepEqual(r.nextRecurring,{subtotalYen:6300,taxYen:630,totalYen:6930});
  assert.equal(r.quoteExpiresAt,Date.parse('2027-03-17T00:00:00+09:00'));
});

test('seat change uses the existing JST clamped-anniversary boundary and includes the first and last days',()=>{
  const p=period('2027-01-31');
  assert.equal(change(p,1,2,'2027-01-31T15:00:00+09:00').dueNow.totalYen,330);
  const r=change(p,1,2,'2027-02-14T00:00:00+09:00');
  assert.equal(r.periodDays,28);
  assert.equal(r.remainingDays,14);
  assert.equal(r.dueNow.totalYen,165);
  const last=change(p,1,2,'2027-02-27T23:59:59+09:00');
  assert.equal(last.remainingDays,1);
  assert.deepEqual(last.dueNow,{subtotalYen:10,taxYen:1,totalYen:11});
  assert.equal(last.quoteExpiresAt,p.endsAt);
  assert.throws(()=>change(p,1,2,'2027-02-28T00:00:00+09:00'),/INVALID_CHANGE_TIME/);
  assert.throws(()=>change(p,1,2,'2027-01-31T14:59:59+09:00'),/INVALID_CHANGE_TIME/);
});

test('seat change decrease and cancellation have no current charge and take effect only at renewal',()=>{
  const p=period('2027-03-01'),at='2027-03-16T00:00:00+09:00';
  const d=change(p,11,10,at), c=change(p,10,0,at),same=change(p,10,10,at);
  assert.equal(d.change,'DECREASE');
  assert.equal(d.timing,'NEXT_RENEWAL');
  assert.equal(d.nextRenewalAt,p.endsAt);
  assert.equal(d.dueNow.totalYen,0);
  assert.equal(d.nextRecurring.totalYen,4950);
  assert.equal(c.change,'CANCEL');
  assert.equal(c.timing,'NEXT_RENEWAL');
  assert.equal(c.dueNow.totalYen,0);
  assert.equal(c.nextRecurring.totalYen,0);
  assert.equal(same.change,'UNCHANGED');
  assert.equal(same.timing,'NONE');
  assert.equal(same.dueNow.totalYen,0);
});

test('seat change preserves eligibility and individual quotes; invalid seats and tampered periods fail closed',()=>{
  const p=period('2027-03-01'),at='2027-03-16T00:00:00+09:00',special=COMMERCIAL_PRICE_VERSION_IDS.unSpecial;
  assert.equal(change(p,50,51,at).status,'QUOTE_REQUIRED');
  assert.equal(change(p,51,50,at).status,'QUOTE_REQUIRED');
  assert.throws(()=>change(p,1,2,at,special),/ELIGIBILITY_NOT_APPROVED/);
  assert.equal(change(p,1,2,at,special,{unSpecialEligibilityApproved:true}).nextRecurring.totalYen,1760);
  for(const v of [-1,1.5,NaN,Number.MAX_SAFE_INTEGER]) assert.throws(()=>change(p,1,v,at),/INVALID_SENDER_SEATS/);
  assert.throws(()=>change({...p,endsAt:p.endsAt+1},1,2,at),/CONTRACT_PERIOD_BOUNDARY_MISMATCH/);
});

test('catalog pricing uses trusted approved version rules, not a name or hardcoded channel',()=>{
 const id='catalog-partner-v1',rules={lowerTierMax:10,lowerBaseYen:1300,upperBaseYen:2600,perSenderYen:250,quoteFrom:51};
 const options={rules,eligibilityRequired:true,unSpecialEligibilityApproved:true};
 assert.equal(calculated(id,1,options).monthlySubtotalYen,1550);
 assert.equal(calculated(id,11,options).monthlySubtotalYen,5350);
 assert.equal(calculated(id,51,options).status,'QUOTE_REQUIRED');
 assert.throws(()=>calculated(id,1,{rules}),/INVALID_PRICE_VERSION/);
 assert.throws(()=>calculated(id,1,{rules,eligibilityRequired:true}),/ELIGIBILITY_NOT_APPROVED/);
 for(const bad of [{...rules,upperBaseYen:1000},{...rules,perSenderYen:-1},{...rules,quoteFrom:60},{...rules,perSenderYen:9999999},{...rules,extra:1}])
  assert.throws(()=>calculated(id,1,{...options,rules:bad}),/INVALID_PRICE_VERSION/);
 assert.throws(()=>calculated(general,1,options),/INVALID_PRICE_VERSION/);
 const result=change(period('2027-03-01'),1,2,'2027-03-16T00:00:00+09:00',id,options);
 assert.equal(result.dueNow.subtotalYen,Math.floor(250*16/31));
 assert.equal(result.nextRecurring.totalYen,1980);
});
