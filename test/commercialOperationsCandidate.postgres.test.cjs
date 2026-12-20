'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),pg=require('pg'),crypto=require('node:crypto');
const {StaffReceiptCandidate}=require('../dist/services/commercialReceiptCandidate');
const {CommercialOperationsCandidate}=require('../dist/services/commercialOperationsCandidate');
const {StaffSignupCandidate}=require('../dist/services/commercialSignupCandidate');
const {CommercialPaymentService}=require('../dist/services/commercialPaymentService');
const {CommercialUsageService}=require('../dist/services/commercialUsageService');
const {PgCommercialUsageStore}=require('../dist/services/pgCommercialUsageStore');
const {COMMERCIAL_PRICE_RULES}=require('../dist/domain/commercialPricing');
const {contractLocalDate,contractAnniversaryAt}=require('../dist/domain/commercialContractPeriod');
const {CommercialIdentityRepository}=require('../dist/services/commercialIdentity');
const org='10000000-0000-4000-8000-000000000070',adminUser='20000000-0000-4000-8000-000000000070',other='10000000-0000-4000-8000-000000000071',otherUser='20000000-0000-4000-8000-000000000071';
const issuer='https://accounts.google.com',subject='70707070707070707070',email='invite-admin@example.invalid',staffSubject='99990000999900009999',msIssuer='https://login.microsoftonline.com/30000000-0000-4000-8000-000000000070/v2.0';
const plan={id:'p5f-receipt-fixture',version:'v1',bytesPerContractedSender:5000000000,maxFileBytes:200000000,warningPercent:80,reservationTtlMs:900000,retentionDays:7,downloadWindowMs:3600000,downloadAlertBytes:5000000000,countingMode:'received_bytes'};
const terms='Synthetic fixture terms only',termsHash=crypto.createHash('sha256').update(terms).digest('hex');
test('Phase5GH read-only staff projections isolate rights, capture amounts, current period, hold and receipt state',async()=>{
 const urls={admin:process.env.SECURE_SEND_ADMIN_PG_URL,read:process.env.SECURE_SEND_RUNTIME_PG_URL,customer:process.env.SECURE_SEND_CUSTOMER_WRITE_PG_URL,staff:process.env.SECURE_SEND_STAFF_WRITE_PG_URL,payment:process.env.SECURE_SEND_PAYMENT_PG_URL,operations:process.env.SECURE_SEND_STAFF_READ_PG_URL};
 const roles={admin:'send_migrator',read:'send_runtime',customer:'commercial_customer_admin_writer',staff:'commercial_staff_writer',payment:'commercial_payment_writer',operations:'commercial_staff_readonly'};
 const hosts=new Set();for(const [k,url] of Object.entries(urls)){assert.ok(url);const u=new URL(url);assert.match(u.hostname,/^ss-phase4a-pg-/);assert.equal(u.pathname,'/secure_send_staging');assert.equal(u.port,'5432');assert.equal(u.password,'');assert.equal(u.username,roles[k]);hosts.add(u.hostname);}assert.equal(hosts.size,1);
 const pools=Object.fromEntries(Object.entries(urls).map(([k,u])=>[k,new pg.Pool({connectionString:u,max:4})]));const {admin,read,customer,staff,payment,operations}=pools,q=(sql,args)=>admin.query(sql,args);
 const acl=p=>assert.rejects(p,e=>e.code==='42501');
 const ident=(email,subject,iss=issuer)=>({issuer:iss,subject,email});
 try{
 for(const [k,p] of Object.entries(pools)){assert.deepEqual((await p.query("SELECT current_user AS u,current_setting('server_version_num')::int/10000 AS v")).rows,[{u:roles[k],v:17}]);}
 // Reuse the previously verified commercial signup/paid entitlement writer to seed a paid 1-seat tenant.
 // No prior test suite or provider interaction.
 await q("INSERT INTO staff_principals(issuer,subject,status) VALUES($1,$2,'active')",[issuer,staffSubject]);
 for(const p of ['organizations:write','contracts:write','organizations:read','dashboard:read'])await q('INSERT INTO staff_principal_permissions(issuer,subject,permission) VALUES($1,$2,$3)',[issuer,staffSubject,p]);
 await q('INSERT INTO plan_versions(plan_id,version,sender_limit) VALUES($1,$2,1)',[plan.id,plan.version]);
 await q("INSERT INTO commercial_technical_policy_versions(plan_id,version,policy,policy_sha256,approval_reference,effective_from) VALUES($1,$2,$3::jsonb,encode(sha256(convert_to($3::jsonb::text,'UTF8')),'hex'),'phase5e-invite-policy',(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Tokyo')::date)",[plan.id,plan.version,plan]);
 await q("INSERT INTO commercial_price_versions(price_version_id,channel,currency,tax_treatment,approved_reference,approved_at,effective_from,rules,rules_sha256) VALUES('issue-13-general-v1','general','JPY','tax_exclusive','issue-13',now(),(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Tokyo')::date,$1::jsonb,encode(sha256(convert_to($1::jsonb::text,'UTF8')),'hex'))",[COMMERCIAL_PRICE_RULES['issue-13-general-v1']]);
 const cmd={operationId:'p5f-receipt-reg',identityApprovalReference:'p5f-receipt-identity',paymentApprovalReference:'p5f-receipt-pay',organizationId:org,companyName:'Synthetic receipt tenant',userId:adminUser,subject,email,priceVersionId:'issue-13-general-v1',seats:1,planId:plan.id,planVersion:plan.version,taxYen:180,expiresAt:Date.now()+300000,termsVersion:'fixture-v1',termsText:terms,termsSha256:termsHash};
 await q("INSERT INTO commercial_identity_approval_evidence(approval_reference,organization_id,operation_id,user_id,issuer,subject,email,state,approved_at) VALUES($1,$2,$3,$4,$5,$6,$7,'approved',now())",[cmd.identityApprovalReference,org,cmd.operationId,adminUser,issuer,subject,email]);
 const issued=await new StaffSignupCandidate(staff,'123456').enroll({issuer,subject:staffSubject},cmd);
 const repo=new CommercialIdentityRepository(read),principal=await repo.resolve(ident(email,subject));
 const order=(await q('SELECT expected_order FROM commercial_payment_orders WHERE order_id=$1',[issued.orderId])).rows[0].expected_order;
 assert.equal((await customer.query('SELECT commercial_signup_accept($1,$2,$3,$4) AS ok',[org,adminUser,issued.orderId,termsHash])).rows[0].ok,true);
 const usage=new CommercialUsageService(new PgCommercialUsageStore(payment),{now:Date.now,newId:()=> 'fixture',transfer:async()=>null,metadata:async()=>null,deleteGeneration:async()=>{throw Error('no GCS');},uploadClosed:async()=>false});
 const capturedAt=Date.now();
 await new CommercialPaymentService(payment,usage).applyVerifiedCapture(org,issued.orderId,{provider:'subsc-pay',environment:'test',merchantId:'123456',currency:'JPY',subtotalYen:1800,taxYen:180,totalYen:1980,cod:order.cod,gid:'p5f-receipt-fixture-gid',recurringId:'p5f-receipt-fixture-recurring',status:'captured',cancelled:false,capturedAt,verifiedAt:capturedAt,confirmedInitialEndsAt:contractAnniversaryAt(contractLocalDate(capturedAt),1)});
 await q("INSERT INTO organizations(id,name,status) VALUES($1,'Other fixture','active')",[other]);
 await q("INSERT INTO users(id,status) VALUES($1,'active')",[otherUser]);
 await q("INSERT INTO memberships(organization_id,user_id,role,status,can_send) VALUES($1,$2,'admin','active',false)",[other,otherUser]);
 const actor={issuer,subject:staffSubject},service=new CommercialOperationsCandidate(operations);
 const month=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Tokyo',year:'numeric',month:'2-digit'}).format(new Date(capturedAt)).slice(0,7);
 const grants=await service.permissions(actor);assert.deepEqual(grants,['contracts:write','dashboard:read','organizations:read','organizations:write']);
 const d=await service.dashboard(actor,month);assert.equal(d.environment,'test');assert.equal(d.series.length,6);
 assert.deepEqual(d.series.at(-1),{month,captures:'1',subtotalYen:'1800',taxYen:'180',totalYen:'1980'});
 assert.equal(d.current.activeCompanies,'1');assert.equal(d.current.contractedSenderSeats,'1');assert.equal(d.current.activeSenders,'0');assert.equal(d.current.capacityBytes,'5000000000');
 assert.equal(d.refundStatus,'unknown');assert.equal(d.systemCostYen,null);assert.equal(d.profitYen,null);
 const companies=await service.companies(actor,0,50);assert.deepEqual(companies,{companies:[{id:org,name:cmd.companyName,status:'active'}],nextOffset:null});
 const detail=await service.detail(actor,org,0,50);assert.equal(detail.companyName,cmd.companyName);assert.equal(detail.activePeriod.seats,1);assert.equal(detail.activeMembers,1);
 assert.equal(detail.receiptProfileApproved,false);assert.equal(detail.holdAttempts,0);assert.equal(detail.awaitingCapture,0);
 assert.deepEqual(detail.payments,[{purpose:'initial_contract',capturedAt,subtotalYen:1800,taxYen:180,totalYen:1980,receipt:'not_reserved',delivery:null}]);
 assert.doesNotMatch(JSON.stringify(detail),/example\.invalid|fixture-gid|merchantId|verified_capture|pdf_bytes|subject/);
 const approve=new StaffReceiptCandidate(staff);
 const approval={reference:'p5f-fixture-approved',billingName:'検証請求先',billingEmail:'billing@example.invalid',accountingEmail:'accounting@example.invalid',issuerName:'検証会社',issuerAddress:'検証住所',registrationNumber:'T0000000000000',taxRateBps:1000,rounding:'floor'};
 assert.equal(await approve.approve(actor,org,approval),'APPROVED');
 assert.equal((await service.detail(actor,org,0,50)).receiptProfileApproved,true);
 // Reuse existing reservation as fixture only; no PDF rendering/SMTP.
 assert.equal((await q('SELECT public.commercial_receipt_reserve($1::text) AS result',[issued.orderId])).rows[0].result.status,'RESERVED');
 assert.equal((await service.detail(actor,org,0,50)).payments[0].receipt,'reserved');
 const limited={issuer,subject:'99990000999900009998'};
 await q("INSERT INTO staff_principals(issuer,subject,status) VALUES($1,$2,'active')",[issuer,limited.subject]);
 await q("INSERT INTO staff_principal_permissions(issuer,subject,permission) VALUES($1,$2,'organizations:read')",[issuer,limited.subject]);
 assert.deepEqual(await service.permissions(limited),['organizations:read']);
 assert.equal((await service.companies(limited,0,50)).companies.length,1);
 await assert.rejects(service.dashboard(limited,month),/STAFF_ACCESS_DENIED/);
 await assert.rejects(service.detail(actor,other,0,50),/STAFF_ACCESS_DENIED/);
 await assert.rejects(service.dashboard({...actor,subject:'999'},month),/STAFF_ACCESS_DENIED/);
 await assert.rejects(service.companies({...actor,subject:'999'},0,50),/STAFF_ACCESS_DENIED/);
 await acl(read.query('SELECT public.commercial_staff_capture_dashboard($1,$2,$3::date)',[issuer,staffSubject,month+'-01']));
 await acl(staff.query('SELECT public.commercial_staff_prepaid_detail($1,$2,$3,0,50)',[issuer,staffSubject,org]));
 for(const table of ['commercial_payment_captures','commercial_payment_orders','commercial_receipt_profiles','commercial_receipt_documents','commercial_receipt_deliveries','user_identities'])await acl(operations.query('SELECT * FROM public.'+table+' LIMIT 0'));
 assert.equal((await operations.query("SELECT has_schema_privilege(current_user,'public','CREATE') AS can_create")).rows[0].can_create,false);
 assert.equal((await q('SELECT count(*)::int n FROM schema_migrations')).rows[0].n,14);
 }finally{await Promise.all(Object.values(pools).map(p=>p.end()));}
});
