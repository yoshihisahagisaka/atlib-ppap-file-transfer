'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {manualPaymentCommandSchema,CommercialManualPayment}=require('../dist/services/commercialManualPayment');
const {FORMAL_RECEIPT_ISSUER,receiptApprovalSchema,renderCommercialReceiptHtml}=require('../dist/services/commercialReceiptPdf');
const {contractLocalDate,contractAnniversaryAt}=require('../dist/domain/commercialContractPeriod');
const actor={issuer:'https://accounts.google.com',subject:'123'};
const now=Date.UTC(2026,11,21),end=contractAnniversaryAt(contractLocalDate(now),1);
const command={organizationId:'10000000-0000-4000-8000-000000000001',orderId:'formal-order',
 evidenceReference:'fixture-management-check',facts:{provider:'subsc-pay',environment:'live',merchantId:'123456',cod:'Formal1',gid:'123',recurringId:'456',status:'captured',cancelled:false,currency:'JPY',subtotalYen:91,taxYen:9,totalYen:100,shippingYen:0,capturedAt:now,confirmedInitialEndsAt:end},recurring:{initialGid:'123',acid:'456',state:'active',cycle:'monthly',subtotalYen:91,taxYen:9,totalYen:100,shippingYen:0,nextChargeAt:end}};
const {shippingYen:unused,...verified}=command.facts;
const normalized={...verified,verifiedAt:now+1};
test('staff confirmation accepts only independent exact facts and floor tax; no raw payment data',()=>{
 assert.equal(manualPaymentCommandSchema.safeParse(command).success,true);
 assert.equal(manualPaymentCommandSchema.safeParse({...command,recurring:undefined}).success,false);
 for(const patch of [{initialGid:'999'},{acid:'789'},{state:'stopped'},{cycle:'weekly'},{subtotalYen:92},
   {taxYen:10},{totalYen:101},{shippingYen:1},{nextChargeAt:end+86400000}]){
  assert.equal(manualPaymentCommandSchema.safeParse({...command,recurring:{...command.recurring,...patch}}).success,false);
 }
 for(const facts of [{...command.facts,taxYen:10,totalYen:101},{...command.facts,cancelled:true},{...command.facts,shippingYen:1},{...command.facts,token:'forbidden'},{...command.facts,environment:'test'},{...command.facts,verifiedAt:now}]){
  assert.equal(manualPaymentCommandSchema.safeParse({...command,facts}).success,false);
 }
});
test('HOLD with no confirmation and exact prior commit; no provider call or repeated writer',async()=>{
 let row=null,writes=0,reconciles=0,released=0;
 const pool={connect:async()=>({query:async(sql,args)=>{assert.match(sql,/commercial_staff_confirm_live_capture/);assert.equal(args[0],actor.issuer);return {rows:[{value:row}]};},release(){released++;}})};
 const writer={reconcile:async()=>++reconciles>1?'COMMITTED':'NOT_FOUND',applyVerifiedCapture:async(_org,_id,p)=>{writes++;assert.deepEqual(p,normalized);throw Error('lost commit');}};
 const service=new CommercialManualPayment(pool,writer,'123456');
 assert.deepEqual(await service.confirm(actor,command),{status:'HOLD'});assert.equal(writes,0);assert.equal(reconciles,0);
 row={...normalized,gid:'999'};assert.deepEqual(await service.confirm(actor,command),{status:'HOLD'});assert.equal(writes,0);
 row=normalized;assert.deepEqual(await service.confirm(actor,command),{status:'RECONCILED_COMMITTED'});assert.equal(writes,1);assert.equal(reconciles,2);
 assert.deepEqual(await service.confirm(actor,command),{status:'ALREADY_COMMITTED'});assert.equal(writes,1);assert.equal(released,4);
});
test('formal invoice exact approved registration, floor, test isolation and recipient controls',()=>{
 const {issuerName,issuerAddress,registrationNumber,taxRateBps,rounding}=FORMAL_RECEIPT_ISSUER;
 const snapshot={receiptId:command.organizationId,environment:'live',purpose:'initial_contract',capturedAt:now,startsAt:now,endsAt:end,subtotalYen:91,taxYen:9,totalYen:100,quantity:1,billingName:'合成顧客',issuerName,issuerAddress,registrationNumber,taxRateBps,rounding};
 const input={snapshot,issuedDate:'2026-12-21'};
 const html=renderCommercialReceiptHtml(input);assert.match(html,/T6010403020290/);assert.match(html,/100 円/);assert.doesNotMatch(html,/テスト帳票|お支払済み（テスト）/);
 for(const patch of [{rounding:'ceil',taxYen:10,totalYen:101},{taxYen:10,totalYen:101},{registrationNumber:'T0000000000000'},{environment:'test'}])assert.throws(()=>renderCommercialReceiptHtml({...input,snapshot:{...snapshot,...patch}}));
 const profile={reference:'fixture',billingName:snapshot.billingName,billingEmail:'billing@example.com',accountingEmail:'accounting@example.com',issuerName,issuerAddress,registrationNumber,taxRateBps,rounding};
 assert.equal(receiptApprovalSchema.safeParse(profile).success,true);
 assert.equal(receiptApprovalSchema.safeParse({...profile,billingEmail:'test@example.invalid'}).success,false);
 assert.equal(receiptApprovalSchema.safeParse({...profile,rounding:'ceil'}).success,false);
 assert.equal(receiptApprovalSchema.safeParse({...profile,billingEmail:'header\r\n@example.com'}).success,false);
});
test('manual confirm router is IAP staff only, same-origin, strict body and no provider data response',async()=>{
 const express=require('express');
 const {createCommercialManualPaymentRouter}=require('../dist/routes/commercialManualPaymentRoutes');
 let calls=0;
 const origin='https://secure-send.example.invalid',aud='/projects/123/global/backendServices/456';
 const app=express();app.use(express.json({limit:'16kb'}));
 app.use('/manual',createCommercialManualPaymentRouter({confirm:async(who,body)=>{calls++;assert.deepEqual(who,actor);assert.deepEqual(body,command);return {status:'HOLD'};}},aud,origin,async(assertion,audience)=>{assert.equal(audience,aud);if(assertion!=='synthetic')throw Error();return actor;}));
 const server=app.listen(0,'127.0.0.1');
 try{
  await new Promise((res,rej)=>{server.once('listening',res);server.once('error',rej);});
  const url='http://127.0.0.1:'+server.address().port+'/manual/confirm';
  const send=(headers,body=command)=>fetch(url,{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(body)});
  const good={'x-goog-iap-jwt-assertion':'synthetic',origin,'sec-fetch-site':'same-origin'};
  assert.equal((await send({origin})).status,403);
  assert.equal((await send({...good,origin:'https://wrong.example.invalid'})).status,403);
  assert.equal((await send(good,{...command,actor:'user supplied'})).status,400);
  assert.equal(calls,0);
  const response=await send(good);assert.equal(response.status,200);assert.deepEqual(await response.json(),{status:'HOLD'});assert.equal(calls,1);
 }finally{await new Promise(res=>server.close(res));}
});
