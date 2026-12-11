'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');const express=require('express');
const {CommercialStaffRepository,CommercialStaffManagementService}=require('../dist/services/commercialStaffManagement');
const {createCommercialStaffRouter}=require('../dist/routes/commercialStaffRoutes');
const {COMMERCIAL_PRICE_VERSION_IDS}=require('../dist/domain/commercialPricing');
const identity={issuer:'https://accounts.google.com',subject:'12345678901234567890'};
const audience='/projects/1/locations/asia-northeast1/services/secure-send-staff';
const origin='https://staff.secure-send.invalid';
async function http(app,run){const server=await new Promise(resolve=>{const value=app.listen(0,'127.0.0.1',()=>resolve(value));});try{return await run(`http://127.0.0.1:${server.address().port}`);}finally{await new Promise(r=>server.close(r));}}
const poolFor=query=>({connect:async()=>({query,release(){}})});

test('staff IAP identity is reauthorized from active registered principal and explicit permission on every request',async()=>{
 let authCalls=0,listCalls=0;const pool=poolFor(async sql=>{if(sql.includes('staff_principals')){authCalls++;return{rows:[{permission:'organizations:read'}]};}listCalls++;return{rows:[]};});
 const app=express();app.use('/api/staff',createCommercialStaffRouter(new CommercialStaffRepository(pool),new CommercialStaffManagementService(pool),audience,origin,async(token,aud)=>{assert.equal(token,'signed');assert.equal(aud,audience);return identity;}));
 await http(app,async url=>{for(let n=0;n<2;n++)assert.equal((await fetch(url+'/api/staff/organizations',{headers:{'x-goog-iap-jwt-assertion':'signed'}})).status,200);});
 assert.equal(authCalls,2);assert.equal(listCalls,2);
});

test('missing assertion, unregistered/suspended principal and missing permission are denied before data query',async()=>{
 let dataQueries=0;const pool=poolFor(async sql=>{if(sql.includes('staff_principals'))return{rows:[]};dataQueries++;return{rows:[]};});
 const app=express();app.use('/api/staff',createCommercialStaffRouter(new CommercialStaffRepository(pool),new CommercialStaffManagementService(pool),audience,origin,async()=>identity));
 await http(app,async url=>{assert.equal((await fetch(url+'/api/staff/organizations')).status,403);assert.equal((await fetch(url+'/api/staff/organizations',{headers:{'x-goog-iap-jwt-assertion':'signed'}})).status,403);});assert.equal(dataQueries,0);
});

test('UN preview uses server-side eligibility record and request cannot assert eligibility',async()=>{
 const service=new CommercialStaffManagementService(poolFor(async()=>({rows:[{has_record:true,approved:true}]})));
 const result=await service.preview('11111111-1111-4111-8111-111111111111',COMMERCIAL_PRICE_VERSION_IDS.unSpecial,2);
 assert.equal(result.status,'CALCULATED');assert.equal(result.monthlySubtotalYen,1600);
 let calls=0;const pool=poolFor(async sql=>{if(sql.includes('staff_principals'))return{rows:[{permission:'billing:preview'}]};calls++;return{rows:[{has_record:true,approved:true}]};});
 const app=express();app.use(express.json());app.use('/api/staff',createCommercialStaffRouter(new CommercialStaffRepository(pool),new CommercialStaffManagementService(pool),audience,origin,async()=>identity));
 await http(app,async url=>{const badOrigin=await fetch(url+'/api/staff/billing/preview',{method:'POST',headers:{'content-type':'application/json','x-goog-iap-jwt-assertion':'signed','origin':'https://evil.invalid'},body:'{}'});assert.equal(badOrigin.status,403);const response=await fetch(url+'/api/staff/billing/preview',{method:'POST',headers:{'content-type':'application/json','x-goog-iap-jwt-assertion':'signed','origin':origin,'sec-fetch-site':'same-origin'},body:JSON.stringify({organizationId:'11111111-1111-4111-8111-111111111111',priceVersionId:COMMERCIAL_PRICE_VERSION_IDS.unSpecial,contractedSenderSeats:2,unSpecialEligibilityApproved:true})});assert.equal(response.status,400);});assert.equal(calls,0);
});
