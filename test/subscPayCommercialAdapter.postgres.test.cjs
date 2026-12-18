'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),pg=require('pg');
const {PgSubscPayAttemptStore,SubscPayInitialCaptureCandidate,SubscPayVerifiedResultCandidate}=require('../dist/services/subscPayCommercialAdapter');
const {CommercialPaymentService}=require('../dist/services/commercialPaymentService');
const {CommercialUsageService}=require('../dist/services/commercialUsageService');
const {PgCommercialUsageStore}=require('../dist/services/pgCommercialUsageStore');
const {COMMERCIAL_PRICE_RULES}=require('../dist/domain/commercialPricing');
const {contractLocalDate,contractAnniversaryAt}=require('../dist/domain/commercialContractPeriod');
const org='10000000-0000-4000-8000-000000000081',user='20000000-0000-4000-8000-000000000081';
const plan={id:'phase5c-fixture',version:'v1',bytesPerContractedSender:5000000000,maxFileBytes:200000000,warningPercent:80,reservationTtlMs:900000,retentionDays:7,downloadWindowMs:3600000,downloadAlertBytes:5000000000,countingMode:'received_bytes'};
const rejectCode=(promise,code)=>assert.rejects(promise,e=>e?.code===code);
test('Phase 5-C PG17 delta: actual durable claim, separated roles, independent fixture -> original 5-B transaction, replay',async()=>{
 const urls={admin:process.env.SECURE_SEND_ADMIN_PG_URL,connector:process.env.SECURE_SEND_CONNECTOR_PG_URL,payment:process.env.SECURE_SEND_PAYMENT_PG_URL,staff:process.env.SECURE_SEND_STAFF_WRITE_PG_URL};
 const hosts=new Set();
 for(const [role,url] of Object.entries(urls)){
  assert.ok(url,'missing fixture URL '+role);const u=new URL(url);
  assert.match(u.hostname,/^ss-phase4a-pg-/);assert.equal(u.pathname,'/secure_send_staging');assert.equal(u.port,'5432');assert.equal(u.password,'');
  hosts.add(u.hostname);
 }
 assert.equal(hosts.size,1);
 const pools=Object.fromEntries(Object.entries(urls).map(([k,u])=>[k,new pg.Pool({connectionString:u,max:4})]));
 const {admin,connector,payment,staff}=pools,q=(sql,args)=>admin.query(sql,args);
 try{
  for(const [pool,role] of [[admin,'send_migrator'],[connector,'commercial_payment_connector'],[payment,'commercial_payment_writer'],[staff,'commercial_staff_writer']]){
   const r=(await pool.query("SELECT current_user AS u,current_setting('server_version_num')::int/10000 AS v")).rows[0];assert.deepEqual(r,{u:role,v:17});
  }
  assert.equal((await q('SELECT count(*)::int n FROM schema_migrations')).rows[0].n,14);
  const first=Number((await q("SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS at")).rows[0].at);
  const day=contractLocalDate(first),boundary=contractAnniversaryAt(day,1);
  const order={provider:'subsc-pay',environment:'test',merchantId:'123456',currency:'JPY',subtotalYen:1800,taxYen:180,totalYen:1980,
    orderId:'p5c-initial',organizationId:org,cod:'P5CInitial',contractRevision:1,createdAt:first-1000,expiresAt:first+120000,
    purpose:'initial_contract',recurringId:null,bindingId:'p5c-binding',priceVersionId:'issue-13-general-v1',contractedSenderSeats:1,unSpecialEligibilityApproved:false,plan};
  const key={organizationId:org,orderId:order.orderId};
  // Same enrollment/price/plan fixture pattern as commercialPayment.postgres.test.cjs; no prior suite rerun.
  await q("INSERT INTO organizations(id,name,status) VALUES($1,'Synthetic prepaid','active')",[org]);
  await q("INSERT INTO users(id,status) VALUES($1,'active')",[user]);
  await q("INSERT INTO memberships(organization_id,user_id,role,status,can_send) VALUES($1,$2,'admin','active',false)",[org,user]);
  await q(`INSERT INTO commercial_identity_approval_evidence(approval_reference,organization_id,operation_id,user_id,issuer,subject,email,state,approved_at)
    VALUES('p5c-identity',$1,'p5c-registration',$2,'https://accounts.google.com','81818181818181818181','p5c@example.invalid','approved',now())`,[org,user]);
  await q("INSERT INTO commercial_identity_evidence_consumptions(approval_reference,organization_id,user_id,operation_id) VALUES('p5c-identity',$1,$2,'p5c-registration')",[org,user]);
  await q("INSERT INTO user_identities(issuer,subject,user_id,email) VALUES('https://accounts.google.com','81818181818181818181',$1,'p5c@example.invalid')",[user]);
  await q(`INSERT INTO commercial_prepaid_accounts(organization_id,binding_id,provider,environment,merchant_id,identity_approval_reference)
    VALUES($1,'p5c-binding','subsc-pay','test','123456','p5c-identity')`,[org]);
  await q("INSERT INTO plan_versions(plan_id,version,sender_limit) VALUES($1,$2,1)",[plan.id,plan.version]);
  await q(`INSERT INTO commercial_price_versions(price_version_id,channel,currency,tax_treatment,approved_reference,approved_at,effective_from,rules,rules_sha256)
    SELECT 'issue-13-general-v1','general','JPY','tax_exclusive','issue-13',now(),$1,$2::jsonb,encode(sha256(convert_to($2::jsonb::text,'UTF8')),'hex')`,[day,COMMERCIAL_PRICE_RULES[order.priceVersionId]]);
  await q(`INSERT INTO commercial_technical_policy_versions(plan_id,version,policy,policy_sha256,approval_reference,effective_from)
    VALUES($1,$2,$3::jsonb,encode(sha256(convert_to($3::jsonb::text,'UTF8')),'hex'),'phase5c-policy',$4)`,[plan.id,plan.version,plan,day]);
  async function addOrder(o){
   await q(`INSERT INTO commercial_payment_orders(order_id,organization_id,provider,environment,merchant_id,purpose,cod,expected_order,approval_reference)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[o.orderId,o.organizationId,o.provider,o.environment,o.merchantId,o.purpose,o.cod,o,'approved:'+o.orderId]);
  }
  await addOrder(order);
  const another={...order,orderId:'p5c-initial-other',cod:'P5COther'};await addOrder(another);
  for(const sql of ['INSERT INTO commercial_payment_captures DEFAULT VALUES','INSERT INTO commercial_payment_orders DEFAULT VALUES',
    'SELECT * FROM memberships LIMIT 0','UPDATE commercial_subscpay_initial_attempts SET order_id=order_id',
    'DELETE FROM commercial_subscpay_initial_outcomes','TRUNCATE commercial_subscpay_initial_attempts','CREATE TABLE p5c_forbidden(id int)']){
    await rejectCode(connector.query(sql),'42501');
  }
  for(const pool of [payment,staff]){
   await rejectCode(pool.query('SELECT * FROM commercial_subscpay_initial_attempts LIMIT 0'),'42501');
   await rejectCode(pool.query('INSERT INTO commercial_subscpay_initial_outcomes DEFAULT VALUES'),'42501');
  }
  const role=(await q("SELECT rolsuper,rolinherit,rolcreaterole,rolcreatedb,rolreplication,rolbypassrls FROM pg_roles WHERE rolname='commercial_payment_connector'")).rows[0];
  assert.ok(Object.values(role).every(v=>v===false));
  assert.equal((await q("SELECT count(*)::int n FROM pg_auth_members WHERE member=(SELECT oid FROM pg_roles WHERE rolname='commercial_payment_connector') OR roleid=(SELECT oid FROM pg_roles WHERE rolname='commercial_payment_connector')")).rows[0].n,0);
  const store=new PgSubscPayAttemptStore(connector);
  const transportCalls=[];
  const transport=async(req)=>{
   // Simulated response only; no fetch or provider traffic. DB claim must already be committed.
   assert.equal((await q('SELECT count(*)::int n FROM commercial_subscpay_initial_attempts WHERE organization_id=$1',[org])).rows[0].n,1);
   await rejectCode(connector.query(
    'INSERT INTO commercial_subscpay_initial_outcomes(organization_id,order_id,result) VALUES($1,$2,$3::jsonb)',
    [org,key.orderId,JSON.stringify({status:'HOLD',reason:'TRANSPORT_UNKNOWN',token:'forbidden-fixture'})]),'23514');
   transportCalls.push(new URLSearchParams(req.body).get('cod'));
   return {status:200,body:'<body>123,1,approval,,0,P5CInitial,1800,180,0,1980,id,ps,456,actp=4&ac1=0&ac3=0&acam=1800&actx=180&acsf=0</body>'};
  };
  const capture=new SubscPayInitialCaptureCandidate(store,transport,()=>first+1000);
  const r=await Promise.all([capture.capture(key,'p5c@example.invalid','fixture-token',true),capture.capture(key,'p5c@example.invalid','fixture-token',true)]);
  assert.equal(r.filter(x=>x.status==='CAPTURE_ACK').length,1);assert.deepEqual(transportCalls,['P5CInitial']);
  assert.equal((await capture.capture({organizationId:org,orderId:another.orderId},'p5c@example.invalid','fixture-token',true)).status,'HOLD');
  assert.equal(transportCalls.length,1);
  assert.equal((await q('SELECT count(*)::int n FROM commercial_payment_captures WHERE organization_id=$1',[org])).rows[0].n,0);
  const saved=(await q('SELECT result FROM commercial_subscpay_initial_outcomes WHERE order_id=$1',[key.orderId])).rows[0].result;
  assert.equal(saved.gid,'123');assert.doesNotMatch(JSON.stringify(saved),/fixture-token|approval|p5c@example/);
  // Existing immutable rows may not be updated, even by connector.
  await rejectCode(connector.query('UPDATE commercial_subscpay_initial_outcomes SET result=result WHERE order_id=$1',[key.orderId]),'42501');
  const clock=first+2000;
  const usage=new CommercialUsageService(new PgCommercialUsageStore(payment),{now:()=>clock,newId:()=> 'p5c-fixture',transfer:async()=>null,metadata:async()=>null,deleteGeneration:async()=>{throw Error('no GCS');},uploadClosed:async()=>false});
  const writer=new CommercialPaymentService(payment,usage,()=>clock);
  const fact={source:'independent-provider-fixture',provider:'subsc-pay',environment:'test',merchantId:'123456',currency:'JPY',subtotalYen:1800,taxYen:180,totalYen:1980,
   shippingYen:0,cod:order.cod,gid:'123',recurringId:'456',status:'captured',cancelled:false,capturedAt:first,verifiedAt:first+1000,confirmedInitialEndsAt:boundary};
  const result=new SubscPayVerifiedResultCandidate(store,{lookup:async()=>fact},writer,()=>clock);
  assert.equal((await result.apply(key,'123')).status,'COMMITTED');
  assert.equal((await result.apply(key,'123')).status,'ALREADY_COMMITTED');
  assert.deepEqual((await q(`SELECT
   (SELECT count(*)::int FROM commercial_payment_captures WHERE organization_id=$1) captures,
   (SELECT count(*)::int FROM commercial_contract_revisions WHERE organization_id=$1) revisions,
   (SELECT count(*)::int FROM commercial_entitlement_snapshots WHERE organization_id=$1) snapshots,
   (SELECT count(*)::int FROM send_usage_events WHERE organization_id=$1) events`,[org])).rows[0],
   {captures:1,revisions:1,snapshots:1,events:1});
  assert.equal(transportCalls.length,1);
 }finally{await Promise.all(Object.values(pools).map(p=>p.end()));}
});
