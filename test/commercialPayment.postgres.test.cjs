'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),pg=require('pg');
const {CommercialPaymentService}=require('../dist/services/commercialPaymentService');
const {CommercialUsageService}=require('../dist/services/commercialUsageService');
const {PgCommercialUsageStore}=require('../dist/services/pgCommercialUsageStore');
const {COMMERCIAL_PRICE_RULES}=require('../dist/domain/commercialPricing');
const {contractLocalDate,contractAnniversaryAt,contractPeriod}=require('../dist/domain/commercialContractPeriod');
const {decidePaymentApplication}=require('../dist/domain/commercialPayment');
const org='10000000-0000-4000-8000-000000000071',user='20000000-0000-4000-8000-000000000071',legacy='10000000-0000-4000-8000-000000000099';
const plan={id:'phase5b-fixture',version:'v1',bytesPerContractedSender:5000000000,maxFileBytes:200000000,warningPercent:80,reservationTtlMs:900000,retentionDays:7,downloadWindowMs:3600000,downloadAlertBytes:5000000000,countingMode:'received_bytes'};
const scope={provider:'subsc-pay',environment:'test',merchantId:'phase5b-fixture'};
const money={currency:'JPY',subtotalYen:1800,taxYen:180,totalYen:1980};
const code=(err,value)=>err?.code===value;
const rejectCode=(p,value)=>assert.rejects(p,e=>code(e,value),value);
const urls={admin:process.env.SECURE_SEND_ADMIN_PG_URL,payment:process.env.SECURE_SEND_PAYMENT_PG_URL,staff:process.env.SECURE_SEND_STAFF_WRITE_PG_URL,read:process.env.SECURE_SEND_STAFF_READ_PG_URL,customer:process.env.SECURE_SEND_CUSTOMER_WRITE_PG_URL,runtime:process.env.SECURE_SEND_RUNTIME_PG_URL,legacyRead:process.env.SECURE_SEND_LEGACY_READ_PG_URL};
// Explicit runner only; no environment -> FAIL, never SKIP or a default local connection.
test('Phase 5-B PG17: identity, payment, rights, audit, ACL, replay, rollback and COMMIT reconciliation',async t=>{
 for(const [role,url] of Object.entries(urls)) {
   assert.ok(url,'missing fixture URL '+role);
   const p=new URL(url);assert.match(p.hostname,/^ss-phase4a-pg-/);assert.equal(p.pathname,'/secure_send_staging');assert.equal(p.port,'5432');assert.equal(p.password,'');
 }
 const pools=Object.fromEntries(Object.entries(urls).map(([k,url])=>[k,new pg.Pool({connectionString:url,max:4})]));
 const {admin,payment,staff,read,customer,runtime,legacyRead}=pools;
 const query=(sql,args)=>admin.query(sql,args);
 try{
  assert.equal((await query("SELECT current_user AS u,current_setting('server_version_num')::int/10000 AS v")).rows[0].u,'send_migrator');
  assert.equal((await query("SELECT current_setting('server_version_num')::int/10000 AS v")).rows[0].v,17);
  assert.equal((await payment.query('SELECT current_user AS u')).rows[0].u,'commercial_payment_writer');
  assert.equal((await query("SELECT count(*)::int n FROM schema_migrations")).rows[0].n,14);
  const first=Number((await query("SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS at")).rows[0].at);
  const day=contractLocalDate(first),boundary=contractAnniversaryAt(day,1);
  let clock=first+1000;
  const deps={now:()=>clock,newId:()=> 'phase5b-fixture',transfer:async()=>null,metadata:async()=>null,deleteGeneration:async()=>{throw Error('no GCS');},uploadClosed:async()=>false};
  const serviceFor=pool=>new CommercialPaymentService(pool,new CommercialUsageService(new PgCommercialUsageStore(pool),deps),()=>clock);
  const service=serviceFor(payment);
  const initial={...scope,...money,orderId:'p5b-initial',organizationId:org,cod:'P5BInitial',contractRevision:1,createdAt:first-1000,expiresAt:first+60000,purpose:'initial_contract',recurringId:null,bindingId:'p5b-binding',priceVersionId:'issue-13-general-v1',contractedSenderSeats:1,unSpecialEligibilityApproved:false,plan};
  const cap={...scope,...money,cod:initial.cod,gid:'p5b-gid-initial',recurringId:'p5b-recurring',status:'captured',cancelled:false,capturedAt:first,verifiedAt:first+500,confirmedInitialEndsAt:boundary};
  const a=decidePaymentApplication(initial,cap,clock);
  async function order(o){await query(`INSERT INTO commercial_payment_orders(order_id,organization_id,provider,environment,merchant_id,purpose,cod,expected_order,approval_reference)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[o.orderId,o.organizationId,o.provider,o.environment,o.merchantId,o.purpose,o.cod,o,'approved:'+o.orderId]);}
  async function state(){return (await query(`SELECT
    (SELECT count(*) FROM commercial_payment_captures WHERE organization_id=$1)::int captures,
    (SELECT count(*) FROM commercial_contract_revisions WHERE organization_id=$1)::int revisions,
    (SELECT count(*) FROM commercial_entitlement_snapshots WHERE organization_id=$1)::int snapshots,
    (SELECT count(*) FROM send_usage_periods WHERE organization_id=$1)::int periods,
    (SELECT count(*) FROM send_usage_events WHERE organization_id=$1)::int events,
    (SELECT count(*) FROM audit_logs WHERE event='commercial_payment_applied' AND detail->>'organizationId'=$1::text)::int audits,
    (SELECT coalesce(sum(extra_bytes),0)::text FROM send_usage_periods WHERE organization_id=$1) extra,
    (SELECT coalesce(sum(consumed_bytes),0)::text FROM send_usage_periods WHERE organization_id=$1) consumed,
    (SELECT coalesce(sum(reserved_bytes),0)::text FROM send_usage_periods WHERE organization_id=$1) reserved,
    (SELECT count(*) FROM commercial_billing_statements WHERE organization_id=$1)::int bills`,[org])).rows[0];}
  const expected=(captures,revisions,snapshots,periods,events,extra)=>({captures,revisions,snapshots,periods,events,audits:captures,extra:String(extra),consumed:'0',reserved:'0',bills:0});
  async function step(name,fn){
    let error;
    await t.test(name,async()=>{try{await fn();}catch(e){error=e;throw e;}});
    if(error) throw error;
  }
  await step('approved identity only; pristine enrollment; unpaid old paths denied',async()=>{
    await query('INSERT INTO organizations(id,name,status) VALUES($1,$2,\'active\')',[org,'Synthetic prepaid']);
    await query("INSERT INTO users(id,status) VALUES($1,'active')",[user]);
    await query("INSERT INTO memberships(organization_id,user_id,role,status,can_send) VALUES($1,$2,'admin','active',false)",[org,user]);
    await query(`INSERT INTO commercial_identity_approval_evidence(approval_reference,organization_id,operation_id,user_id,issuer,subject,email,state,approved_at)
      VALUES('p5b-identity',$1,'p5b-registration',$2,'https://accounts.google.com','71717171717171717171','p5b@example.invalid','approved',now())`,[org,user]);
    await query("INSERT INTO commercial_identity_evidence_consumptions(approval_reference,organization_id,user_id,operation_id) VALUES('p5b-identity',$1,$2,'p5b-registration')",[org,user]);
    const enroll=()=>query(`INSERT INTO commercial_prepaid_accounts(organization_id,binding_id,provider,environment,merchant_id,identity_approval_reference)
      VALUES($1,'p5b-binding','subsc-pay','test','phase5b-fixture','p5b-identity')`,[org]);
    await rejectCode(enroll(),'23514');
    await query("INSERT INTO user_identities(issuer,subject,user_id,email) VALUES('https://accounts.google.com','71717171717171717171',$1,'p5b@example.invalid')",[user]);
    await enroll();
    await query("INSERT INTO plan_versions(plan_id,version,sender_limit) VALUES($1,$2,1)",[plan.id,plan.version]);
    await query(`INSERT INTO commercial_price_versions(price_version_id,channel,currency,tax_treatment,approved_reference,approved_at,effective_from,rules,rules_sha256)
      SELECT 'issue-13-general-v1','general','JPY','tax_exclusive','issue-13',now(),$1,$2::jsonb,encode(sha256(convert_to($2::jsonb::text,'UTF8')),'hex')`,[day,COMMERCIAL_PRICE_RULES[initial.priceVersionId]]);
    await query(`INSERT INTO commercial_technical_policy_versions(plan_id,version,policy,policy_sha256,approval_reference,effective_from)
      VALUES($1,$2,$3::jsonb,encode(sha256(convert_to($3::jsonb::text,'UTF8')),'hex'),'phase5b-policy',$4)`,[plan.id,plan.version,plan,day]);
    await order(initial);
    await rejectCode(staff.query("INSERT INTO send_usage_periods(organization_id,period_id,allowance,consumed_bytes,reserved_bytes,extra_bytes) VALUES($1,$2,$3,0,0,0)",[org,a.periodId,a.allowance]),'23514');
    await rejectCode(staff.query("INSERT INTO commercial_contract_revisions(organization_id,revision,approval_reference,effective_from,event_type,contracted_sender_seats,price_version_id,technical_plan_id,technical_plan_version,monthly_subtotal_yen) VALUES($1,1,'legacy',$2,'activated',1,$3,$4,$5,1800)",[org,day,initial.priceVersionId,plan.id,plan.version]),'23514');
    await rejectCode(staff.query("INSERT INTO commercial_billing_statements(organization_id,billing_month,statement_version,subtotal_yen) VALUES($1,$2,1,1800)",[org,day.slice(0,7)+'-01']),'23514');
    assert.deepEqual(await state(),expected(0,0,0,0,0,0));
  });
  await step('role ACL: no direct enrollment/order creation, existing roles have no payment table privileges',async()=>{
    for(const pool of [staff,read,customer,runtime,legacyRead]){
      await rejectCode(pool.query('SELECT * FROM commercial_payment_captures LIMIT 0'),'42501');
      await assert.rejects(pool.query('INSERT INTO commercial_payment_captures DEFAULT VALUES'),e=>['42501','25006'].includes(e.code));
    }
    for(const name of ['commercial_prepaid_accounts','commercial_payment_orders','memberships','transfers']){
      await rejectCode(payment.query('INSERT INTO '+name+' DEFAULT VALUES'),'42501');
    }
    for(const sql of ['UPDATE commercial_payment_captures SET gid=gid','DELETE FROM commercial_payment_captures','TRUNCATE commercial_payment_captures','CREATE TABLE forbidden_p5b(id int)','SELECT * FROM user_identities LIMIT 0']){
      await rejectCode(payment.query(sql),'42501');
    }
    const attrs=(await query("SELECT rolcanlogin,rolsuper,rolinherit,rolcreaterole,rolcreatedb,rolreplication,rolbypassrls FROM pg_roles WHERE rolname='commercial_payment_writer'")).rows[0];
    assert.deepEqual(attrs,{rolcanlogin:true,rolsuper:false,rolinherit:false,rolcreaterole:false,rolcreatedb:false,rolreplication:false,rolbypassrls:false});
    assert.equal((await query("SELECT count(*)::int n FROM pg_auth_members WHERE member=(SELECT oid FROM pg_roles WHERE rolname='commercial_payment_writer') OR roleid=(SELECT oid FROM pg_roles WHERE rolname='commercial_payment_writer')")).rows[0].n,0);
    assert.equal((await query("SELECT count(*)::int n FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace CROSS JOIN LATERAL aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a WHERE n.nspname='public' AND c.relname IN('commercial_payment_captures','commercial_payment_orders','commercial_prepaid_accounts') AND a.grantee=0")).rows[0].n,0);
  });
  await step('wrong amount and merchant denied; incomplete capture rolls back at actual COMMIT',async()=>{
    await assert.rejects(service.applyVerifiedCapture(org,initial.orderId,{...cap,totalYen:1981}));
    await assert.rejects(service.applyVerifiedCapture(org,initial.orderId,{...cap,merchantId:'other'}),/PAYMENT_SCOPE_MISMATCH/);
    const c=await payment.connect();
    try{
      await c.query('BEGIN');
      await c.query(`INSERT INTO commercial_payment_captures(order_id,organization_id,provider,environment,merchant_id,gid,purpose,period_id,verified_capture,application)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,[initial.orderId,org,cap.provider,cap.environment,cap.merchantId,cap.gid,initial.purpose,a.periodId,cap,a]);
      await rejectCode(c.query('COMMIT'),'23514');
    }finally{await c.query('ROLLBACK');c.release();}
    assert.deepEqual(await state(),expected(0,0,0,0,0,0));
    assert.equal(await service.reconcile(org,initial.orderId,cap),'NOT_FOUND');
  });
  await step('concurrent initial delivery commits exactly once; replay and conflicting gid',async()=>{
    const res=await Promise.all([service.applyVerifiedCapture(org,initial.orderId,cap),service.applyVerifiedCapture(org,initial.orderId,cap)]);
    assert.deepEqual(res.sort(),['ALREADY_COMMITTED','COMMITTED']);
    assert.deepEqual(await state(),expected(1,1,1,1,1,0));
    assert.equal((await query("SELECT can_send FROM memberships WHERE organization_id=$1 AND user_id=$2",[org,user])).rows[0].can_send,false);
    assert.equal(await service.reconcile(org,initial.orderId,{...cap,verifiedAt:clock}),'COMMITTED');
    await assert.rejects(service.reconcile(legacy,initial.orderId,cap),/PAYMENT_IDEMPOTENCY_CONFLICT/);
    await assert.rejects(service.reconcile(org,initial.orderId,{...cap,totalYen:1981}),/PAYMENT_IDEMPOTENCY_CONFLICT/);
    assert.deepEqual((await query("SELECT allowance FROM send_usage_periods WHERE organization_id=$1 AND period_id=$2",[org,a.periodId])).rows[0].allowance,a.allowance);
  });
  const period2=contractPeriod({bindingId:initial.bindingId,sequence:2,anchorLocalDate:day,initialCapturedAt:first,confirmedEndsAt:contractAnniversaryAt(day,2)});
  const renew={...initial,purpose:'renewal',orderId:'p5b-renewal',recurringId:cap.recurringId,period:period2,createdAt:boundary-1000,expiresAt:period2.endsAt};
  const rc={...cap,gid:'p5b-gid-renewal',capturedAt:boundary+1000,verifiedAt:boundary+2000,confirmedInitialEndsAt:null};
  const extra={...scope,currency:'JPY',subtotalYen:123,taxYen:12,totalYen:135,orderId:'p5b-extra',organizationId:org,cod:'P5BExtra',contractRevision:1,createdAt:boundary,expiresAt:period2.endsAt,purpose:'additional_capacity',recurringId:null,period:period2,additionalBytes:5000000000};
  const ec={...scope,currency:'JPY',subtotalYen:123,taxYen:12,totalYen:135,cod:extra.cod,gid:'p5b-gid-extra',recurringId:null,status:'captured',cancelled:false,capturedAt:boundary+3000,verifiedAt:boundary+4000,confirmedInitialEndsAt:null};
  await step('renewal gap denies unpaid extra; skipped sequence denied; renewal is anchored',async()=>{
    clock=boundary+5000;
    await order(renew);await order(extra);
    await assert.rejects(service.applyVerifiedCapture(org,renew.orderId,{...rc,recurringId:'wrong'}),/PAYMENT_RECURRING_MISMATCH/);
    await assert.rejects(service.applyVerifiedCapture(org,renew.orderId,{...rc,capturedAt:renew.expiresAt,verifiedAt:renew.expiresAt+1}),/PAYMENT_OUTSIDE_ORDER_WINDOW/);
    await assert.rejects(service.applyVerifiedCapture(org,extra.orderId,ec),/ACTIVE_PAID_PERIOD_REQUIRED/);
    const p3=contractPeriod({bindingId:initial.bindingId,sequence:3,anchorLocalDate:day,initialCapturedAt:first,confirmedEndsAt:contractAnniversaryAt(day,3)});
    const skip={...renew,orderId:'p5b-skip',period:p3,createdAt:p3.startsAt-1000,expiresAt:p3.endsAt};
    await order(skip);clock=p3.startsAt+3000;
    await assert.rejects(service.applyVerifiedCapture(org,skip.orderId,{...rc,gid:'p5b-gid-skip',capturedAt:p3.startsAt+1000,verifiedAt:p3.startsAt+2000}),/PREPAID_RENEWAL_SEQUENCE_MISMATCH/);
    clock=boundary+5000;
    assert.equal(await service.applyVerifiedCapture(org,renew.orderId,rc),'COMMITTED');
    assert.deepEqual(await state(),expected(2,1,2,2,2,0));
    assert.equal((await query("SELECT allowance->>'startsAt' AS starts FROM send_usage_periods WHERE organization_id=$1 AND period_id=$2",[org,period2.periodId])).rows[0].starts,String(boundary));
  });
  // Fault injection only at the actual PG client's SQL boundary; no fake state.
  function intercept(mode){
    return {connect:async()=>{const c=await payment.connect();return {release:()=>c.release(),query:async(sql,args)=>{
      if(mode==='rollback' && /INSERT INTO audit_logs/.test(sql)) throw Error('fixture before audit');
      const result=await c.query(sql,args);
      if(mode==='lost-commit' && sql==='COMMIT') throw Error('fixture lost COMMIT acknowledgement');
      return result;
    }};}};
  }
  await step('rollback before audit; no capture or grant survives; unknown COMMIT reconciles read-only',async()=>{
    await assert.rejects(serviceFor(intercept('rollback')).applyVerifiedCapture(org,extra.orderId,ec),/fixture before audit/);
    assert.deepEqual(await state(),expected(2,1,2,2,2,0));
    assert.equal(await service.reconcile(org,extra.orderId,ec),'NOT_FOUND');
    // This known rolled-back fixture is invoked again only to test a lost response, not live retry logic.
    await assert.rejects(serviceFor(intercept('lost-commit')).applyVerifiedCapture(org,extra.orderId,ec),/fixture lost COMMIT acknowledgement/);
    assert.deepEqual(await state(),expected(3,1,2,2,3,5000000000));
    assert.equal(await service.reconcile(org,extra.orderId,ec),'COMMITTED');
    assert.equal(await service.applyVerifiedCapture(org,extra.orderId,ec),'ALREADY_COMMITTED');
    assert.deepEqual(await state(),expected(3,1,2,2,3,5000000000));
  });
  await step('paid entitlement is immutable; legacy tenant behavior unchanged',async()=>{
    await rejectCode(staff.query("UPDATE send_usage_periods SET extra_bytes=extra_bytes+1 WHERE organization_id=$1 AND period_id=$2",[org,period2.periodId]),'23514');
    await rejectCode(staff.query("UPDATE send_usage_periods SET allowance=jsonb_set(allowance,'{baseQuotaBytes}','99999999999') WHERE organization_id=$1 AND period_id=$2",[org,period2.periodId]),'23514');
    await rejectCode(query("UPDATE commercial_payment_captures SET gid=gid WHERE organization_id=$1",[org]),'55000');
    const c=await staff.connect();
    try{
      await c.query('BEGIN');
      const modified=await c.query("UPDATE send_usage_periods SET extra_bytes=extra_bytes+1 WHERE organization_id=$1 RETURNING extra_bytes",[legacy]);
      assert.equal(modified.rows.length,1);assert.equal(String(modified.rows[0].extra_bytes),'1');
      await c.query('ROLLBACK');
    }finally{c.release();}
    assert.deepEqual((await query("SELECT consumed_bytes::text,reserved_bytes::text,extra_bytes::text FROM send_usage_periods WHERE organization_id=$1",[legacy])).rows[0],{consumed_bytes:'578',reserved_bytes:'0',extra_bytes:'0'});
    assert.deepEqual(await state(),expected(3,1,2,2,3,5000000000));
  });
 }finally{await Promise.all(Object.values(pools).map(p=>p.end()));}
});
