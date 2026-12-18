'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),pg=require('pg'),crypto=require('node:crypto');
const {StaffSignupCandidate,PgSignupCheckoutStore,SignupCheckoutCandidate}=require('../dist/services/commercialSignupCandidate');
const {SubscPayInitialCaptureCandidate,SubscPayVerifiedResultCandidate,PgSubscPayAttemptStore}=require('../dist/services/subscPayCommercialAdapter');
const {CommercialPaymentService}=require('../dist/services/commercialPaymentService');
const {CommercialUsageService}=require('../dist/services/commercialUsageService');
const {PgCommercialUsageStore}=require('../dist/services/pgCommercialUsageStore');
const {COMMERCIAL_PRICE_RULES}=require('../dist/domain/commercialPricing');
const {contractLocalDate,contractAnniversaryAt}=require('../dist/domain/commercialContractPeriod');
const {CommercialIdentityRepository}=require('../dist/services/commercialIdentity');
const org='10000000-0000-4000-8000-000000000090',user='20000000-0000-4000-8000-000000000090',issuer='https://accounts.google.com';
const plan={id:'p5d-fixture',version:'v1',bytesPerContractedSender:5000000000,maxFileBytes:200000000,warningPercent:80,reservationTtlMs:900000,retentionDays:7,downloadWindowMs:3600000,downloadAlertBytes:5000000000,countingMode:'received_bytes'};
const terms='Synthetic fixture terms only, not an approved commercial agreement.';
const hash=crypto.createHash('sha256').update(terms).digest('hex');
const subject='90909090909090909090',email='p5d@example.invalid',staffSubject='99990000999900009999';
test('Phase5D PG17 delta: staff-approved identity/order without rights, exact consent, one mock capture and original verified transaction',async()=>{
 const urls={admin:process.env.SECURE_SEND_ADMIN_PG_URL,connector:process.env.SECURE_SEND_CONNECTOR_PG_URL,payment:process.env.SECURE_SEND_PAYMENT_PG_URL,staff:process.env.SECURE_SEND_STAFF_WRITE_PG_URL,customer:process.env.SECURE_SEND_CUSTOMER_WRITE_PG_URL};
 const expectedRoles={admin:'send_migrator',connector:'commercial_payment_connector',payment:'commercial_payment_writer',staff:'commercial_staff_writer',customer:'commercial_customer_admin_writer'};
 const hosts=new Set();for(const [k,url] of Object.entries(urls)){assert.ok(url,'missing '+k);const u=new URL(url);assert.match(u.hostname,/^ss-phase4a-pg-/);assert.equal(u.pathname,'/secure_send_staging');assert.equal(u.port,'5432');assert.equal(u.password,'');assert.equal(u.username,expectedRoles[k]);hosts.add(u.hostname);}assert.equal(hosts.size,1);
 const pools=Object.fromEntries(Object.entries(urls).map(([k,u])=>[k,new pg.Pool({connectionString:u,max:4})]));
 const {admin,connector,payment,staff,customer}=pools,q=(sql,args)=>admin.query(sql,args);
 const deny=(promise,code)=>assert.rejects(promise,e=>e.code===code);
 async function counts(id=org){
   const r=await q(`SELECT
     (SELECT count(*)::int FROM commercial_payment_captures WHERE organization_id=$1) captures,
     (SELECT count(*)::int FROM commercial_contract_revisions WHERE organization_id=$1) revisions,
     (SELECT count(*)::int FROM commercial_entitlement_snapshots WHERE organization_id=$1) snapshots,
     (SELECT count(*)::int FROM send_usage_periods WHERE organization_id=$1) periods,
     (SELECT count(*)::int FROM memberships WHERE organization_id=$1 AND can_send) senders`,[id]);return r.rows[0];
 }
 try{
  for(const [k,pool] of Object.entries(pools)){const r=(await pool.query("SELECT current_user AS u,current_setting('server_version_num')::int/10000 AS v")).rows[0];assert.deepEqual(r,{u:expectedRoles[k],v:17});}
  assert.equal((await q('SELECT count(*)::int n FROM schema_migrations')).rows[0].n,14);
  const now=Number((await q("SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS at")).rows[0].at);
  await q("INSERT INTO staff_principals(issuer,subject,status) VALUES($1,$2,'active')",[issuer,staffSubject]);
  for(const permission of ['organizations:write','contracts:write'])await q('INSERT INTO staff_principal_permissions(issuer,subject,permission) VALUES($1,$2,$3)',[issuer,staffSubject,permission]);
  await q("INSERT INTO plan_versions(plan_id,version,sender_limit) VALUES($1,$2,1)",[plan.id,plan.version]);
  await q(`INSERT INTO commercial_technical_policy_versions(plan_id,version,policy,policy_sha256,approval_reference,effective_from)
    VALUES($1,$2,$3::jsonb,encode(sha256(convert_to($3::jsonb::text,'UTF8')),'hex'),'phase5d-policy',(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Tokyo')::date)`,[plan.id,plan.version,plan]);
  for(const [priceVersion,channel] of [['issue-13-general-v1','general'],['issue-13-un-special-v1','un_special']]){
    await q(`INSERT INTO commercial_price_versions(price_version_id,channel,currency,tax_treatment,approved_reference,approved_at,effective_from,rules,rules_sha256)
      SELECT $1,$2,'JPY','tax_exclusive','issue-13',now(),(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Tokyo')::date,$3::jsonb,encode(sha256(convert_to($3::jsonb::text,'UTF8')),'hex')`,[priceVersion,channel,COMMERCIAL_PRICE_RULES[priceVersion]]);
  }
  const cmd={operationId:'p5d-reg',identityApprovalReference:'p5d-identity',paymentApprovalReference:'p5d-pay',organizationId:org,companyName:'Synthetic applicant',userId:user,subject,email,priceVersionId:'issue-13-general-v1',seats:1,planId:plan.id,planVersion:plan.version,taxYen:180,expiresAt:now+300000,termsVersion:'fixture-v1',termsText:terms,termsSha256:hash};
  async function evidence(c){await q(`INSERT INTO commercial_identity_approval_evidence(approval_reference,organization_id,operation_id,user_id,issuer,subject,email,state,approved_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,'approved',now())`,[c.identityApprovalReference,c.organizationId,c.operationId,c.userId,issuer,c.subject,c.email]);}
  const s=new StaffSignupCandidate(staff,'123456'),actor={issuer,subject:staffSubject};
  await assert.rejects(s.enroll(actor,cmd),/IDENTITY_EVIDENCE_REQUIRED/);await evidence(cmd);
  await assert.rejects(s.enroll({...actor,subject:'111'},cmd));const issued=await s.enroll(actor,cmd);assert.equal(issued.status,'COMMITTED');
  assert.deepEqual(await s.enroll(actor,cmd),{status:'ALREADY_COMMITTED',orderId:issued.orderId});
  await assert.rejects(s.enroll(actor,{...cmd,taxYen:181}),/IDEMPOTENCY_CONFLICT/);
  const zero={captures:0,revisions:0,snapshots:0,periods:0,senders:0};assert.deepEqual(await counts(),zero);
  const principal=await new CommercialIdentityRepository(admin).resolve({issuer,subject,email});assert.equal(principal.membership.canSend,false);
  const order=(await q('SELECT expected_order FROM commercial_payment_orders WHERE order_id=$1',[issued.orderId])).rows[0].expected_order;
  assert.equal(order.totalYen,1980);
  // An independently approved empty joint-purchase organization may already carry eligibility.
  // Without explicit approval, enrollment cannot manufacture it or commit identity/order.
  const joint={...cmd,organizationId:'10000000-0000-4000-8000-000000000091',userId:'20000000-0000-4000-8000-000000000091',operationId:'p5d-joint-reg',identityApprovalReference:'p5d-joint-identity',paymentApprovalReference:'p5d-joint-pay',subject:'91919191919191919191',email:'joint@example.invalid',companyName:'Synthetic joint applicant',priceVersionId:'issue-13-un-special-v1',taxYen:140};
  await evidence(joint);await assert.rejects(s.enroll(actor,joint),/ELIGIBILITY_NOT_APPROVED/);
  assert.equal((await q('SELECT count(*)::int n FROM organizations WHERE id=$1',[joint.organizationId])).rows[0].n,0);
  await q("INSERT INTO organizations(id,name,status) VALUES($1,$2,'active')",[joint.organizationId,joint.companyName]);
  // The existing append-only guard prohibits retroactive effective dates.
  await assert.rejects(q("INSERT INTO commercial_price_eligibility_events(organization_id,channel,revision,state,approval_reference,effective_from) VALUES($1,'un_special',1,'approved','fixture-retroactive',(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Tokyo')::date-1)",[joint.organizationId]),e=>e.code==='23514'&&e.message==='retroactive commercial event is prohibited');
  await q("INSERT INTO commercial_price_eligibility_events(organization_id,channel,revision,state,approval_reference,effective_from) VALUES($1,'un_special',1,'approved','fixture-eligibility',(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Tokyo')::date)",[joint.organizationId]);
  const j=await s.enroll(actor,joint);assert.equal(j.status,'COMMITTED');assert.deepEqual(await counts(joint.organizationId),zero);
  const jOrder=(await q('SELECT expected_order FROM commercial_payment_orders WHERE order_id=$1',[j.orderId])).rows[0].expected_order;assert.equal(jOrder.totalYen,1540);
  await deny(customer.query('INSERT INTO commercial_payment_orders DEFAULT VALUES'),'42501');
  await deny(customer.query('SELECT * FROM commercial_signup_consents LIMIT 0'),'42501');
  await deny(connector.query('INSERT INTO commercial_signup_consents DEFAULT VALUES'),'42501');
  await deny(payment.query('INSERT INTO commercial_signup_approvals DEFAULT VALUES'),'42501');
  await deny(staff.query('INSERT INTO commercial_payment_captures DEFAULT VALUES'),'42501');
  const store=new PgSubscPayAttemptStore(connector);
  let sends=0,capturedAt=0,verifiedCalls=0;
  const capture=new SubscPayInitialCaptureCandidate(store,async(req)=>{
    sends++;capturedAt=Date.now();assert.equal(new URLSearchParams(req.body).get('cod'),order.cod);
    assert.deepEqual(await counts(),zero);
    return {status:200,body:'<body>123,1,fixture,,0,'+order.cod+',1800,180,0,1980,id,ps,456,actp=4&ac1=0&ac3=0&acam=1800&actx=180&acsf=0</body>'};
  });
  // DB blocks independent claim before consent, even if connector is invoked directly.
  assert.equal((await capture.capture({organizationId:org,orderId:issued.orderId},email,'fixture-token',true)).status,'HOLD');assert.equal(sends,0);
  const usage=new CommercialUsageService(new PgCommercialUsageStore(payment),{now:Date.now,newId:()=> 'fixture',transfer:async()=>null,metadata:async()=>null,deleteGeneration:async()=>{throw Error('no GCS');},uploadClosed:async()=>false});
  const writer=new CommercialPaymentService(payment,usage);
  const verified=new SubscPayVerifiedResultCandidate(store,{lookup:async()=>{verifiedCalls++;assert.deepEqual(await counts(),zero);return {source:'independent-provider-fixture',provider:'subsc-pay',environment:'test',merchantId:'123456',currency:'JPY',subtotalYen:1800,taxYen:180,totalYen:1980,shippingYen:0,cod:order.cod,gid:'123',recurringId:'456',status:'captured',cancelled:false,capturedAt,verifiedAt:Date.now(),confirmedInitialEndsAt:contractAnniversaryAt(contractLocalDate(capturedAt),1)};}},writer);
  const cs=new SignupCheckoutCandidate(new PgSignupCheckoutStore(customer),capture,verified);
  const jointPrincipal=await new CommercialIdentityRepository(admin).resolve({issuer,subject:joint.subject,email:joint.email});
  await cs.consent(jointPrincipal,j.orderId,hash);
  // A second eligibility event must have a later effective date. Tomorrow's
  // revocation is not effective today. Exercise the real claim trigger inside
  // a rolled-back connector transaction, without invoking any provider.
  await q("INSERT INTO commercial_price_eligibility_events(organization_id,channel,revision,state,approval_reference,effective_from) VALUES($1,'un_special',2,'revoked','fixture-future-revocation',(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Tokyo')::date+1)",[joint.organizationId]);
  const jc=await connector.connect();
  try{
    await jc.query('BEGIN');
    const claim=await jc.query('INSERT INTO commercial_subscpay_initial_attempts(organization_id,order_id) VALUES($1,$2) RETURNING order_id',[joint.organizationId,j.orderId]);
    assert.equal(claim.rows[0].order_id,j.orderId);
  }finally{try{await jc.query('ROLLBACK');}finally{jc.release();}}
  assert.equal((await q('SELECT count(*)::int n FROM commercial_subscpay_initial_attempts WHERE organization_id=$1',[joint.organizationId])).rows[0].n,0);
  assert.equal(sends,0);assert.deepEqual(await counts(joint.organizationId),zero);
  // An already-effective revoked state cannot be reached from today's approval
  // without advancing the calendar. Seed a separate, intentionally stale order
  // through the migrator fixture path (not the staff API); no trigger is disabled,
  // no records are rewritten, and all dates obey the existing monotonic guard.
  const revoked={...joint,organizationId:'10000000-0000-4000-8000-000000000092',userId:'20000000-0000-4000-8000-000000000092',operationId:'p5d-revoked-reg',identityApprovalReference:'p5d-revoked-identity',paymentApprovalReference:'p5d-revoked-pay',subject:'92929292929292929292',email:'revoked@example.invalid',companyName:'Synthetic revoked applicant'};
  await evidence(revoked);
  await q("INSERT INTO organizations(id,name,status) VALUES($1,$2,'active')",[revoked.organizationId,revoked.companyName]);
  await q("INSERT INTO commercial_price_eligibility_events(organization_id,channel,revision,state,approval_reference,effective_from) VALUES($1,'un_special',1,'revoked','fixture-revoked',(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Tokyo')::date)",[revoked.organizationId]);
  await assert.rejects(s.enroll(actor,revoked),/ELIGIBILITY_NOT_APPROVED/);
  await q("INSERT INTO users(id,status) VALUES($1,'active')",[revoked.userId]);
  await q("INSERT INTO user_identities(issuer,subject,user_id,email) VALUES($1,$2,$3,$4)",[issuer,revoked.subject,revoked.userId,revoked.email]);
  await q("INSERT INTO memberships(organization_id,user_id,role,status,can_send) VALUES($1,$2,'admin','active',false)",[revoked.organizationId,revoked.userId]);
  await q("INSERT INTO commercial_identity_evidence_consumptions(approval_reference,organization_id,user_id,operation_id) VALUES($1,$2,$3,$4)",[revoked.identityApprovalReference,revoked.organizationId,revoked.userId,revoked.operationId]);
  const stale={...jOrder,organizationId:revoked.organizationId,orderId:'p5d-revoked-order',bindingId:'p5d-revoked-binding',cod:'P5DRevoked'};
  await q("INSERT INTO commercial_prepaid_accounts(organization_id,binding_id,provider,environment,merchant_id,identity_approval_reference) VALUES($1,$2,'subsc-pay','test','123456',$3)",[revoked.organizationId,stale.bindingId,revoked.identityApprovalReference]);
  await q("INSERT INTO commercial_payment_orders(order_id,organization_id,provider,environment,merchant_id,purpose,cod,expected_order,approval_reference,eligibility_revision,eligibility_approval_reference) VALUES($1,$2,'subsc-pay','test','123456','initial_contract',$3,$4,$5,1,'fixture-revoked')",[stale.orderId,revoked.organizationId,stale.cod,stale,revoked.paymentApprovalReference]);
  await q("INSERT INTO commercial_admin_operations(operation_id,organization_id,kind,canonical_sha256,actor_issuer,actor_subject,approval_reference) VALUES($1,$2,'identity_register',$3,$4,$5,$6)",[revoked.operationId,revoked.organizationId,'0'.repeat(64),issuer,staffSubject,revoked.identityApprovalReference]);
  await q("INSERT INTO commercial_signup_approvals(organization_id,order_id,operation_id,terms_version,terms_text,terms_sha256) VALUES($1,$2,$3,$4,$5,$6)",[revoked.organizationId,stale.orderId,revoked.operationId,revoked.termsVersion,terms,hash]);
  const revokedPrincipal=await new CommercialIdentityRepository(admin).resolve({issuer,subject:revoked.subject,email:revoked.email});
  await cs.consent(revokedPrincipal,stale.orderId,hash);
  // All other claim prerequisites are satisfied; the effective revoked state
  // itself must reject the claim with the precise existing guard exception.
  await assert.rejects(connector.query('INSERT INTO commercial_subscpay_initial_attempts(organization_id,order_id) VALUES($1,$2)',[revoked.organizationId,stale.orderId]),e=>e.code==='23514'&&e.message==='signup eligibility changed');
  assert.deepEqual(await cs.handoff(revokedPrincipal,stale.orderId,'fixture-token',true),{status:'HOLD'});
  assert.equal((await q('SELECT count(*)::int n FROM commercial_subscpay_initial_attempts WHERE organization_id=$1',[revoked.organizationId])).rows[0].n,0);
  assert.equal(sends,0);assert.deepEqual(await counts(revoked.organizationId),zero);
  assert.equal((await cs.view(principal)).status,'CONSENT_REQUIRED');await assert.rejects(cs.consent(principal,order.orderId,'0'.repeat(64)));
  await assert.rejects(cs.view({...principal,organization:{id:joint.organizationId,status:'active'},membership:{...principal.membership,organizationId:joint.organizationId}}));
  await cs.consent(principal,order.orderId,hash);assert.equal((await cs.view(principal)).status,'READY');assert.deepEqual(await counts(),zero);
  assert.deepEqual(await cs.handoff(principal,order.orderId,'fixture-token',true),{status:'COMMITTED'});
  assert.equal(sends,1);assert.equal(verifiedCalls,1);assert.deepEqual(await counts(),{captures:1,revisions:1,snapshots:1,periods:1,senders:0});
  assert.equal((await cs.view(principal)).status,'COMMITTED');await assert.rejects(cs.handoff(principal,order.orderId,'fixture-token',true));assert.equal(sends,1);
  const rows=(await q('SELECT terms_sha256 FROM commercial_signup_consents WHERE organization_id=$1',[org])).rows;assert.deepEqual(rows,[{terms_sha256:hash}]);
  assert.equal((await q('SELECT count(*)::int n FROM schema_migrations')).rows[0].n,14);
 }finally{await Promise.all(Object.values(pools).map(p=>p.end()));}
});
