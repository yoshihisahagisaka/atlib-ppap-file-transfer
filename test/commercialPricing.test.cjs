'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {previewCommercialMonthlyPrice,COMMERCIAL_PRICE_VERSION_IDS,CommercialPricingInputError}=require('../dist/domain/commercialPricing');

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
