'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),pg=require('pg'),crypto=require('node:crypto');
const {CommercialReceiptWorker,CommercialCustomerReceiptCandidate,StaffReceiptCandidate}=require('../dist/services/commercialReceiptCandidate');
const {CommercialManualPayment}=require('../dist/services/commercialManualPayment');
const {PgSubscPayAttemptStore,SubscPayInitialCaptureCandidate}=require('../dist/services/subscPayCommercialAdapter');
const {PgSignupCheckoutStore,SignupCheckoutCandidate}=require('../dist/services/commercialSignupCandidate');
const {receiptPdfSha,FORMAL_RECEIPT_ISSUER,renderCommercialReceiptHtml}=require('../dist/services/commercialReceiptPdf');
const {StaffSignupCandidate}=require('../dist/services/commercialSignupCandidate');
const {CommercialPaymentService}=require('../dist/services/commercialPaymentService');
const {CommercialUsageService}=require('../dist/services/commercialUsageService');
const {PgCommercialUsageStore}=require('../dist/services/pgCommercialUsageStore');
const {COMMERCIAL_PRICE_RULES}=require('../dist/domain/commercialPricing');
const {contractLocalDate,contractAnniversaryAt}=require('../dist/domain/commercialContractPeriod');
const {CommercialIdentityRepository}=require('../dist/services/commercialIdentity');
const {CommercialCustomerCandidate}=require('../dist/services/commercialCustomerCandidate');
const {AuthorizationDenied}=require('../dist/domain/tenantAuthorization');
const org='10000000-0000-4000-8000-000000000070',adminUser='20000000-0000-4000-8000-000000000070',other='10000000-0000-4000-8000-000000000071',otherUser='20000000-0000-4000-8000-000000000071';
const issuer='https://accounts.google.com',subject='70707070707070707070',email='invite-admin@example.invalid',staffSubject='99990000999900009999',msIssuer='https://login.microsoftonline.com/30000000-0000-4000-8000-000000000070/v2.0';
const plan={id:'p5f-receipt-fixture',version:'v1',bytesPerContractedSender:5000000000,maxFileBytes:200000000,warningPercent:80,reservationTtlMs:900000,retentionDays:7,downloadWindowMs:3600000,downloadAlertBytes:5000000000,countingMode:'received_bytes'};
const terms='Synthetic fixture terms only',termsHash=crypto.createHash('sha256').update(terms).digest('hex');
function fixturePdf(){
 const chunks=['%PDF-1.4\n'],offsets=[0];
 for(const [i,obj] of ['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>','<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R >>','<< /Length 0 >>\nstream\n\nendstream'].entries()){
  offsets.push(Buffer.byteLength(chunks.join('')));chunks.push((i+1)+' 0 obj\n'+obj+'\nendobj\n');
 }
 chunks.push('% '+('x'.repeat(1100))+'\n');const start=Buffer.byteLength(chunks.join(''));
 chunks.push('xref\n0 5\n0000000000 65535 f \n'+offsets.slice(1).map(n=>String(n).padStart(10,'0')+' 00000 n \n').join('')+'trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n'+start+'\n%%EOF\n');return Buffer.from(chunks.join(''));
}

test('isolated PG17 formal: live-shaped mock ACK/HOLD, administrator confirmation, one entitlement, official receipt, tenant/ACL',async()=>{
 const urls={admin:process.env.SECURE_SEND_ADMIN_PG_URL,read:process.env.SECURE_SEND_RUNTIME_PG_URL,customer:process.env.SECURE_SEND_CUSTOMER_WRITE_PG_URL,staff:process.env.SECURE_SEND_STAFF_WRITE_PG_URL,payment:process.env.SECURE_SEND_PAYMENT_PG_URL,receipt:process.env.SECURE_SEND_RECEIPT_PG_URL,connector:process.env.SECURE_SEND_CONNECTOR_PG_URL};
 const roles={admin:'send_migrator',read:'send_runtime',customer:'commercial_customer_admin_writer',staff:'commercial_staff_writer',payment:'commercial_payment_writer',receipt:'commercial_receipt_writer',connector:'commercial_payment_connector'};
 const hosts=new Set();for(const [k,url] of Object.entries(urls)){assert.ok(url);const u=new URL(url);assert.match(u.hostname,/^ss-phase4a-pg-/);assert.equal(u.pathname,'/secure_send_staging');assert.equal(u.port,'5432');assert.equal(u.password,'');assert.equal(u.username,roles[k]);hosts.add(u.hostname);}assert.equal(hosts.size,1);
 const pools=Object.fromEntries(Object.entries(urls).map(([k,u])=>[k,new pg.Pool({connectionString:u,max:4})]));const {admin,read,customer,staff,payment,receipt,connector}=pools,q=(sql,args)=>admin.query(sql,args);
 const denied=p=>assert.rejects(p,AuthorizationDenied),acl=p=>assert.rejects(p,e=>e.code==='42501');
 const newId=()=>crypto.randomUUID();
 const ident=(email,subject,iss=issuer)=>({issuer:iss,subject,email});
 try{
 for(const [k,p] of Object.entries(pools)){assert.deepEqual((await p.query("SELECT current_user AS u,current_setting('server_version_num')::int/10000 AS v")).rows,[{u:roles[k],v:17}]);}
 assert.deepEqual((await receipt.query("SELECT has_schema_privilege(current_user,'public','USAGE') AS usage,has_schema_privilege(current_user,'public','CREATE') AS can_create")).rows,[{usage:true,can_create:false}]);
 // Reuse the previously verified commercial signup/paid entitlement writer to seed a paid 1-seat tenant.
 // No prior test suite or provider interaction.
 await q("INSERT INTO staff_principals(issuer,subject,status) VALUES($1,$2,'active')",[issuer,staffSubject]);
 for(const p of ['organizations:write','contracts:write','dashboard:read','billing:preview'])await q('INSERT INTO staff_principal_permissions(issuer,subject,permission) VALUES($1,$2,$3)',[issuer,staffSubject,p]);
 await q('INSERT INTO plan_versions(plan_id,version,sender_limit) VALUES($1,$2,1)',[plan.id,plan.version]);
 await q("INSERT INTO commercial_technical_policy_versions(plan_id,version,policy,policy_sha256,approval_reference,effective_from) VALUES($1,$2,$3::jsonb,encode(sha256(convert_to($3::jsonb::text,'UTF8')),'hex'),'phase5e-invite-policy',(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Tokyo')::date)",[plan.id,plan.version,plan]);
 await q("INSERT INTO commercial_price_versions(price_version_id,channel,currency,tax_treatment,approved_reference,approved_at,effective_from,rules,rules_sha256) VALUES('issue-13-general-v1','general','JPY','tax_exclusive','issue-13',now(),(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Tokyo')::date,$1::jsonb,encode(sha256(convert_to($1::jsonb::text,'UTF8')),'hex'))",[COMMERCIAL_PRICE_RULES['issue-13-general-v1']]);
 const catalogCommand={kind:'channel',id:'fixture-referral',displayName:'Synthetic referral',planId:'general',approvalReference:'catalog-fixture'};
 const register=(pool,command)=>pool.query('SELECT commercial_staff_register_catalog($1,$2,$3::jsonb) status',[issuer,staffSubject,JSON.stringify(command)]);
 assert.equal((await register(staff,catalogCommand)).rows[0].status,'COMMITTED');
 assert.equal((await register(staff,catalogCommand)).rows[0].status,'ALREADY_COMMITTED');
 await assert.rejects(register(staff,{...catalogCommand,displayName:'Tampered'}),e=>e.code==='23514');
 await acl(register(read,catalogCommand));
 const newPlan={kind:'plan_version',id:'fixture-discount',displayName:'Synthetic discount',approvalReference:'catalog-fixture',priceVersionId:'fixture-discount-v1',requiresEligibility:true,effectiveFrom:contractLocalDate(Date.now()),rules:{lowerTierMax:10,quoteFrom:51,lowerBaseYen:1300,upperBaseYen:2600,perSenderYen:250}};
 assert.equal((await register(staff,newPlan)).rows[0].status,'COMMITTED');
 await assert.rejects(register(staff,{...newPlan,priceVersionId:'fixture-bad',rules:{...newPlan.rules,perSenderYen:-1}}),e=>e.code==='23514');
 await acl(staff.query("UPDATE commercial_sales_channels SET display_name='invalid'"));
 const cmd={operationId:'p5f-receipt-reg',identityApprovalReference:'p5f-receipt-identity',paymentApprovalReference:'p5f-receipt-pay',organizationId:org,companyName:'Synthetic receipt tenant',userId:adminUser,subject,email,priceVersionId:'issue-13-general-v1',salesChannelId:'fixture-referral',seats:1,planId:plan.id,planVersion:plan.version,taxYen:180,expiresAt:Date.now()+300000,termsVersion:'fixture-v1',termsText:terms,termsSha256:termsHash};
 await q("INSERT INTO commercial_identity_approval_evidence(approval_reference,organization_id,operation_id,user_id,issuer,subject,email,state,approved_at) VALUES($1,$2,$3,$4,$5,$6,$7,'approved',now())",[cmd.identityApprovalReference,org,cmd.operationId,adminUser,issuer,subject,email]);
 const issued=await new StaffSignupCandidate(staff,'123456','live').enroll({issuer,subject:staffSubject},cmd);
 const repo=new CommercialIdentityRepository(read),principal=await repo.resolve(ident(email,subject));
 const order=(await q('SELECT expected_order FROM commercial_payment_orders WHERE order_id=$1',[issued.orderId])).rows[0].expected_order;
 assert.equal((await customer.query('SELECT commercial_signup_accept($1,$2,$3,$4) AS ok',[org,adminUser,issued.orderId,termsHash])).rows[0].ok,true);
 const usage=new CommercialUsageService(new PgCommercialUsageStore(payment),{now:Date.now,newId:()=> 'fixture',transfer:async()=>null,metadata:async()=>null,deleteGeneration:async()=>{throw Error('no GCS');},uploadClosed:async()=>false});
 const writer=new CommercialPaymentService(payment,usage);
 const key={organizationId:org,orderId:issued.orderId};
 const store=new PgSubscPayAttemptStore(connector,'123456');
 let sendCount=0,capturedAt=0;
 const capture=new SubscPayInitialCaptureCandidate(store,async()=>{
  sendCount++;capturedAt=Date.now();
  return {status:200,body:'<body>123,1,fixture,,0,'+order.cod+',1800,180,0,1980,id,ps,456,actp=4&ac1=0&ac3=0&acam=1800&actx=180&acsf=0</body>'};
 },Date.now,'123456');
 const checkout=new SignupCheckoutCandidate(new PgSignupCheckoutStore(customer,'123456'),capture,null,Date.now,'123456');
 const manual=new CommercialManualPayment(staff,writer,'123456');
 const paymentActor={issuer,subject:staffSubject};
 const before=()=>q('SELECT count(*)::int n FROM commercial_payment_captures WHERE organization_id=$1',[org]).then(x=>x.rows[0].n);
 assert.equal(await before(),0);
 assert.deepEqual(await checkout.handoff(principal,issued.orderId,'synthetic-token',true),{status:'HOLD'});
 assert.equal(sendCount,1);assert.equal(await before(),0);assert.equal((await checkout.view(principal)).status,'HOLD');
 await assert.rejects(checkout.handoff(principal,issued.orderId,'synthetic-token',true));assert.equal(sendCount,1);
 const evidence={provider:'subsc-pay',environment:'live',merchantId:'123456',currency:'JPY',subtotalYen:1800,taxYen:180,totalYen:1980,cod:order.cod,gid:'123',recurringId:'456',status:'captured',cancelled:false,capturedAt,shippingYen:0,confirmedInitialEndsAt:contractAnniversaryAt(contractLocalDate(capturedAt),1)};
 const input={...key,evidenceReference:'synthetic-management-check',facts:evidence,recurring:{initialGid:evidence.gid,acid:evidence.recurringId,state:'active',cycle:'monthly',subtotalYen:evidence.subtotalYen,taxYen:evidence.taxYen,totalYen:evidence.totalYen,shippingYen:0,nextChargeAt:evidence.confirmedInitialEndsAt}};
 const {shippingYen,...normalized}=evidence;
 await assert.rejects(writer.applyVerifiedCapture(org,issued.orderId,{...normalized,verifiedAt:Date.now()}),e=>e.code==='23514'&&e.message==='independent live confirmation required');
 assert.deepEqual(await manual.confirm({...paymentActor,subject:'999'},input),{status:'HOLD'});
 assert.deepEqual(await manual.confirm(paymentActor,{...input,facts:{...evidence,gid:'789'},recurring:{...input.recurring,initialGid:'789'}}),{status:'HOLD'});
 assert.equal(await before(),0);
 assert.deepEqual(await manual.confirm(paymentActor,input),{status:'COMMITTED'});
 assert.deepEqual(await manual.confirm(paymentActor,input),{status:'ALREADY_COMMITTED'});
 assert.deepEqual(await manual.confirm(paymentActor,{...input,evidenceReference:'different'}),{status:'HOLD'});
 assert.equal(await before(),1);assert.equal((await checkout.view(principal)).status,'COMMITTED');
 for(const pool of [read,customer,staff,payment,receipt,connector])await acl(pool.query('SELECT * FROM commercial_live_capture_confirmations LIMIT 0'));
 await acl(payment.query('SELECT commercial_staff_confirm_live_capture($1,$2,$3,$4,$5,$6)',[issuer,staffSubject,org,issued.orderId,input.evidenceReference,evidence]));
 assert.equal((await q('SELECT count(*)::int n FROM commercial_live_capture_confirmations WHERE order_id=$1',[issued.orderId])).rows[0].n,1);
 await q("INSERT INTO organizations(id,name,status) VALUES($1,'Other fixture','active')",[other]);
 await q("INSERT INTO users(id,status) VALUES($1,'active')",[otherUser]);
 await q("INSERT INTO memberships(organization_id,user_id,role,status,can_send) VALUES($1,$2,'admin','active',false)",[other,otherUser]);
 const outsider={...principal,organization:{id:other,status:'active'},user:{id:otherUser,status:'active'},membership:{...principal.membership,organizationId:other,userId:otherUser}};
 // Forward quote reads only the current verified paid period. No provider calls or new captures.
 const quoteService=new CommercialCustomerCandidate(read,customer);
 const quote=await quoteService.contractChangeQuote(principal,2);
 assert.equal(quote.status,'CALCULATED');assert.equal(quote.change,'INCREASE');assert.equal(quote.nextRecurring.totalYen,2310);
 assert.equal(quote.nextRenewalAt,evidence.confirmedInitialEndsAt);
 const cancellation=await quoteService.contractChangeQuote(principal,0);
 assert.equal(cancellation.change,'CANCEL');assert.equal(cancellation.dueNow.totalYen,0);
 assert.deepEqual(await quoteService.contractChangeQuote(outsider,2),{status:'UNAVAILABLE'});
 assert.equal((await read.query('SELECT commercial_customer_contract_change_context($1,$2) AS value',[org,otherUser])).rows[0].value,null);
 for(const rolePool of [customer,staff,payment,receipt,connector])await acl(rolePool.query('SELECT commercial_customer_contract_change_context($1,$2)',[org,adminUser]));
 assert.equal(await before(),1);


 const pdf=fixturePdf(),sha=receiptPdfSha(pdf),commands=[];
 const approve=new StaffReceiptCandidate(staff),service=new CommercialCustomerReceiptCandidate(read,customer);
 const approval={reference:'p5f-fixture-approved',billingName:'検証請求先',billingEmail:'billing@example.com',accountingEmail:'accounting@example.com',...FORMAL_RECEIPT_ISSUER};
 const actor={issuer,subject:staffSubject};
 const broken=new CommercialReceiptWorker(receipt,async()=>{throw Error('mock render failure');},{sendCommercialReceipt:async()=>{throw Error('unexpected SMTP');}},'live');
 const testWorker=new CommercialReceiptWorker(receipt,async()=>{throw Error('test worker must not render live');},{sendCommercialReceipt:async()=>{throw Error('test worker must not mail live');}});
 assert.equal((await testWorker.reserve(issued.orderId)).status,'DENIED');
 assert.equal((await broken.reserve(issued.orderId)).status,'PROFILE_REQUIRED');
 assert.equal((await broken.reserve('uncommitted-order')).status,'DENIED');
 await denied(approve.approve({...actor,subject:'999'},org,approval));
 assert.equal(await approve.approve(actor,org,approval),'APPROVED');
 assert.equal(await approve.approve(actor,org,approval),'ALREADY_APPROVED');
 assert.equal(await approve.approve(actor,org,{...approval,billingName:'別宛名'}),'CONFLICT');
 assert.deepEqual(await broken.discover(10),{reserve:[issued.orderId],render:[],deliver:[]});
 const reservations=await Promise.all([broken.reserve(issued.orderId),broken.reserve(issued.orderId)]);
 assert.deepEqual(reservations.map(x=>x.status).sort(),['ALREADY_RESERVED','RESERVED']);
 const id=reservations[0].receiptId;assert.equal(reservations[1].receiptId,id);
 await assert.rejects(broken.issue(id),/mock render failure/);
 assert.deepEqual(await broken.discover(10),{reserve:[],render:[id],deliver:[]});
 let renders=0;
 const worker=new CommercialReceiptWorker(receipt,async v=>{renders++;assert.equal(v.snapshot.receiptId,id);assert.equal(v.snapshot.totalYen,1980);assert.equal(v.snapshot.quantity,1);assert.equal(v.snapshot.billingName,approval.billingName);assert.equal(v.snapshot.environment,'live');assert.match(renderCommercialReceiptHtml(v),/T6010403020290/);return pdf;},
 {sendCommercialReceipt:async(to,receiptId,bytes,environment)=>{assert.equal(environment,'live');commands.push({to,receiptId,sha:receiptPdfSha(bytes)});if(to===approval.accountingEmail)throw Error('mock SMTP unconfirmed');}},'live');
 assert.equal(await worker.issue(id),'ISSUED');assert.equal(await worker.issue(id),'NO_RENDER_WORK');assert.equal(renders,1);
 const work=await worker.discover(10);assert.equal(work.render.length,0);assert.equal(work.deliver.length,2);
 assert.deepEqual(await testWorker.discover(10),{reserve:[],render:[],deliver:[]});
 assert.equal(await testWorker.deliver(work.deliver[0]),'NO_DELIVERY_WORK');
 const attempts=await Promise.all(work.deliver.map(x=>worker.deliver(x)));assert.deepEqual(attempts.sort(),['accepted','unconfirmed']);
 assert.equal(commands.length,2);assert.deepEqual(commands.map(x=>x.to).sort(),[approval.accountingEmail,approval.billingEmail].sort());assert.ok(commands.every(x=>x.sha===sha&&x.receiptId===id));
 assert.equal(await worker.deliver(work.deliver[0]),'NO_DELIVERY_WORK');
 assert.deepEqual(await worker.discover(10),{reserve:[],render:[],deliver:[]});
 assert.deepEqual(await service.read(principal,id),pdf);
 await denied(service.read(outsider,id));await denied(service.resend(outsider,id,newId()));
 assert.deepEqual(await service.list(outsider,0,10),{receipts:[],nextOffset:null});
 const list=await service.list(principal,0,10);assert.equal(list.receipts[0].receiptId,id);assert.equal(list.receipts[0].delivery,'accepted');assert.equal(list.receipts[0].totalYen,1980);
 assert.doesNotMatch(JSON.stringify(list),/example\.com|gid|merchant|orderId/);
 const resend=newId();
 assert.equal(await service.resend(principal,id,resend),'QUEUED');assert.equal(await service.resend(principal,id,resend),'ALREADY_QUEUED');
 assert.equal(await service.resend(principal,id,newId()),'HOLD');assert.equal(await worker.deliver(resend),'accepted');assert.equal(commands.length,3);assert.equal(commands[2].sha,sha);assert.equal(commands[2].to,approval.billingEmail);
 for(const pool of [read,customer,staff,payment,receipt])for(const table of ['commercial_receipt_profiles','commercial_receipt_documents','commercial_receipt_deliveries'])await acl(pool.query('SELECT * FROM '+table+' LIMIT 0'));
 await acl(read.query('SELECT commercial_receipt_finalize($1,current_date,$2,$3)',[id,pdf,sha]));
 await acl(receipt.query('SELECT * FROM commercial_payment_captures LIMIT 0'));
 await acl(customer.query('SELECT * FROM commercial_receipt_claim($1)',[newId()]));
 await assert.rejects(q("UPDATE commercial_receipt_documents SET pdf_sha256=pdf_sha256 WHERE receipt_id=$1",[id]),e=>e.code==='23514');
 await assert.rejects(q("DELETE FROM commercial_receipt_documents WHERE receipt_id=$1",[id]),e=>e.code==='23514');
 assert.equal((await q('SELECT count(*)::int n FROM commercial_payment_captures WHERE organization_id=$1',[org])).rows[0].n,1);
 assert.equal((await q('SELECT count(*)::int n FROM commercial_receipt_documents WHERE organization_id=$1',[org])).rows[0].n,1);
 const channel=(await q('SELECT sales_channel_id FROM commercial_contract_revisions WHERE organization_id=$1 AND revision=1',[org])).rows[0];
 assert.equal(channel.sales_channel_id,'fixture-referral');
 const dashboard=(await q("SELECT commercial_staff_dashboard($1,$2,date_trunc('month',CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Tokyo')::date) value",[issuer,staffSubject])).rows[0].value;
 const referral=dashboard.revenueByChannel.find(x=>x.channelId==='fixture-referral');
 assert.equal(referral.estimated,'1800');assert.equal(referral.captured,'1800');assert.equal(referral.activeContracts,'1');
 assert.equal(dashboard.revenueByChannel.find(x=>x.channelId==='general').estimated,'0');
 assert.equal((await q('SELECT count(*)::int n FROM schema_migrations')).rows[0].n,22);
 }finally{await Promise.all(Object.values(pools).map(p=>p.end()));}
});
