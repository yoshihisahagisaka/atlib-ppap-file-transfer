'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),pg=require('pg'),crypto=require('node:crypto');
const {CommercialCustomerCandidate}=require('../dist/services/commercialCustomerCandidate');
const {StaffSignupCandidate}=require('../dist/services/commercialSignupCandidate');
const {CommercialPaymentService}=require('../dist/services/commercialPaymentService');
const {CommercialUsageService}=require('../dist/services/commercialUsageService');
const {PgCommercialUsageStore}=require('../dist/services/pgCommercialUsageStore');
const {COMMERCIAL_PRICE_RULES}=require('../dist/domain/commercialPricing');
const {contractLocalDate,contractAnniversaryAt}=require('../dist/domain/commercialContractPeriod');
const {canonicalSha256}=require('../dist/services/commercialAdministration');
const {CommercialIdentityRepository}=require('../dist/services/commercialIdentity');
const {AuthorizationDenied}=require('../dist/domain/tenantAuthorization');
const org='10000000-0000-4000-8000-000000000080',user='20000000-0000-4000-8000-000000000080',member='20000000-0000-4000-8000-000000000081',other='10000000-0000-4000-8000-000000000082',otherUser='20000000-0000-4000-8000-000000000082';
const issuer='https://accounts.google.com',subject='80808080808080808080',email='p5e@example.invalid',staffSubject='99990000999900009999';
const plan={id:'p5e-fixture',version:'v1',bytesPerContractedSender:5000000000,maxFileBytes:200000000,warningPercent:80,reservationTtlMs:900000,retentionDays:7,downloadWindowMs:3600000,downloadAlertBytes:5000000000,countingMode:'received_bytes'};
const terms='Synthetic fixture terms only, not an approved commercial agreement.',termsHash=crypto.createHash('sha256').update(terms).digest('hex');
test('Phase5E internal PG17: self-tenant verified history/contract, least ACL, role ledger, last admin and unchanged sending',async()=>{
 const urls={admin:process.env.SECURE_SEND_ADMIN_PG_URL,read:process.env.SECURE_SEND_RUNTIME_PG_URL,customer:process.env.SECURE_SEND_CUSTOMER_WRITE_PG_URL,staff:process.env.SECURE_SEND_STAFF_WRITE_PG_URL,payment:process.env.SECURE_SEND_PAYMENT_PG_URL};
 const roles={admin:'send_migrator',read:'send_runtime',customer:'commercial_customer_admin_writer',staff:'commercial_staff_writer',payment:'commercial_payment_writer'};
 const hosts=new Set();for(const [k,url] of Object.entries(urls)){assert.ok(url);const u=new URL(url);assert.match(u.hostname,/^ss-phase4a-pg-/);assert.equal(u.pathname,'/secure_send_staging');assert.equal(u.port,'5432');assert.equal(u.password,'');assert.equal(u.username,roles[k]);hosts.add(u.hostname);}assert.equal(hosts.size,1);
 const pools=Object.fromEntries(Object.entries(urls).map(([k,u])=>[k,new pg.Pool({connectionString:u,max:3})]));const {admin,read,customer,staff,payment}=pools,q=(sql,args)=>admin.query(sql,args);
 const s=new CommercialCustomerCandidate(read,customer),denied=p=>assert.rejects(p,AuthorizationDenied),acl=p=>assert.rejects(p,e=>e.code==='42501');
 const role=(actor,target,role,operation)=>s.role(actor,target,role,operation,canonicalSha256({kind:'membership_role',organizationId:actor.organization.id,actorUserId:actor.user.id,targetUserId:target,role}));
 try{
 for(const [k,pool] of Object.entries(pools)){const r=await pool.query("SELECT current_user AS u,current_setting('server_version_num')::int/10000 AS v");assert.deepEqual(r.rows,[{u:roles[k],v:17}]);}
 await q("INSERT INTO staff_principals(issuer,subject,status) VALUES($1,$2,'active')",[issuer,staffSubject]);
 for(const p of ['organizations:write','contracts:write'])await q('INSERT INTO staff_principal_permissions(issuer,subject,permission) VALUES($1,$2,$3)',[issuer,staffSubject,p]);
 await q('INSERT INTO plan_versions(plan_id,version,sender_limit) VALUES($1,$2,1)',[plan.id,plan.version]);
 await q("INSERT INTO commercial_technical_policy_versions(plan_id,version,policy,policy_sha256,approval_reference,effective_from) VALUES($1,$2,$3::jsonb,encode(sha256(convert_to($3::jsonb::text,'UTF8')),'hex'),'phase5e-policy',(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Tokyo')::date)",[plan.id,plan.version,plan]);
 await q("INSERT INTO commercial_price_versions(price_version_id,channel,currency,tax_treatment,approved_reference,approved_at,effective_from,rules,rules_sha256) VALUES('issue-13-general-v1','general','JPY','tax_exclusive','issue-13',now(),(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Tokyo')::date,$1::jsonb,encode(sha256(convert_to($1::jsonb::text,'UTF8')),'hex'))",[COMMERCIAL_PRICE_RULES['issue-13-general-v1']]);
 // Use the existing approved signup and verified capture only to seed the read fixture.
 // No external API, no previous test suite, no real capture.
 const cmd={operationId:'p5e-reg',identityApprovalReference:'p5e-identity',paymentApprovalReference:'p5e-pay',organizationId:org,companyName:'Synthetic A',userId:user,subject,email,priceVersionId:'issue-13-general-v1',seats:1,planId:plan.id,planVersion:plan.version,taxYen:180,expiresAt:Date.now()+300000,termsVersion:'fixture-v1',termsText:terms,termsSha256:termsHash};
 await q("INSERT INTO commercial_identity_approval_evidence(approval_reference,organization_id,operation_id,user_id,issuer,subject,email,state,approved_at) VALUES($1,$2,$3,$4,$5,$6,$7,'approved',now())",[cmd.identityApprovalReference,org,cmd.operationId,user,issuer,subject,email]);
 const issued=await new StaffSignupCandidate(staff,'123456').enroll({issuer,subject:staffSubject},cmd);
 const principal=await new CommercialIdentityRepository(admin).resolve({issuer,subject,email});
 assert.deepEqual(await s.contract(principal),{companyName:'Synthetic A',current:null,scheduled:null});
 assert.deepEqual(await s.payments(principal,0,50),{payments:[],nextOffset:null});
 const order=(await q('SELECT expected_order FROM commercial_payment_orders WHERE order_id=$1',[issued.orderId])).rows[0].expected_order;
 assert.equal((await customer.query('SELECT commercial_signup_accept($1,$2,$3,$4) AS ok',[org,user,issued.orderId,termsHash])).rows[0].ok,true);
 const usage=new CommercialUsageService(new PgCommercialUsageStore(payment),{now:Date.now,newId:()=> 'fixture',transfer:async()=>null,metadata:async()=>null,deleteGeneration:async()=>{throw Error('no GCS');},uploadClosed:async()=>false});
 const capturedAt=Date.now();
 await new CommercialPaymentService(payment,usage).applyVerifiedCapture(org,issued.orderId,{provider:'subsc-pay',environment:'test',merchantId:'123456',currency:'JPY',subtotalYen:1800,taxYen:180,totalYen:1980,cod:order.cod,gid:'p5e-fixture-gid',recurringId:'p5e-fixture-recurring',status:'captured',cancelled:false,capturedAt,verifiedAt:capturedAt,confirmedInitialEndsAt:contractAnniversaryAt(contractLocalDate(capturedAt),1)});
 const c=await s.contract(principal);assert.deepEqual(c.current,{eventType:'activated',effectiveFrom:contractLocalDate(capturedAt),contractedSenderSeats:1,monthlySubtotalYen:1800});
 const history=await s.payments(principal,0,1);assert.deepEqual(history,{payments:[{purpose:'initial_contract',environment:'test',capturedAt,subtotalYen:1800,taxYen:180,totalYen:1980}],nextOffset:null});assert.deepEqual(await s.payments(principal,1,1),{payments:[],nextOffset:null});
 assert.doesNotMatch(JSON.stringify(history),/gid|merchant|recurring|cod|orderId|bindingId|approval/i);
 await q("INSERT INTO organizations(id,name,status) VALUES($1,'Synthetic B','active')",[other]);
 for(const id of [member,otherUser])await q("INSERT INTO users(id,status) VALUES($1,'active')",[id]);
 await q("INSERT INTO memberships(organization_id,user_id,role,status,can_send) VALUES($1,$2,'member','active',false),($3,$4,'admin','active',false)",[org,member,other,otherUser]);
 const otherPrincipal={...principal,organization:{id:other,status:'active'},user:{id:otherUser,status:'active'},membership:{...principal.membership,organizationId:other,userId:otherUser}};
 assert.deepEqual(await s.payments(otherPrincipal,0,50),{payments:[],nextOffset:null});
 await denied(s.contract({...otherPrincipal,user:{id:user,status:'active'},membership:{...otherPrincipal.membership,userId:user}}));
 await denied(role(principal,otherUser,'admin','p5e-cross'));
 await acl(read.query('SELECT * FROM commercial_payment_captures LIMIT 0'));await acl(customer.query('SELECT * FROM commercial_payment_captures LIMIT 0'));
 await acl(read.query('SELECT commercial_customer_change_role($1,$2,$3,$4,$5,$6)',[org,user,member,'admin','p5e-no','0'.repeat(64)]));
 await acl(customer.query('SELECT commercial_customer_contract_view($1,$2)',[org,user]));
 await acl(customer.query("UPDATE memberships SET role='admin' WHERE false"));
 assert.equal(await role(principal,user,'member','p5e-last'),'LAST_ACTIVE_ADMIN');
 assert.equal(await role(principal,member,'admin','p5e-promote'),'COMMITTED');
 assert.equal(await role(principal,member,'admin','p5e-promote'),'ALREADY_COMMITTED');
 assert.equal(await role(principal,member,'member','p5e-promote'),'CONFLICT');
 assert.equal((await q('SELECT role,can_send FROM memberships WHERE organization_id=$1 AND user_id=$2',[org,member])).rows[0].can_send,false);
 assert.equal(await role(principal,member,'member','p5e-demote'),'COMMITTED');
 const stale={...principal,user:{id:member,status:'active'},membership:{...principal.membership,userId:member}};
 await denied(s.payments(stale,0,50));await denied(role(stale,user,'member','p5e-stale'));
 assert.equal((await q("SELECT count(*)::int n FROM audit_logs WHERE event='commercial_membership_role_changed' AND detail->>'organizationId'=$1",[org])).rows[0].n,2);
 assert.equal((await q('SELECT count(*)::int n FROM commercial_customer_operations WHERE organization_id=$1',[org])).rows[0].n,2);
 assert.deepEqual(await s.payments(principal,0,1),history);
 // Competing admin demotions must never remove the final active admin.
 assert.equal(await role(principal,member,'admin','p5e-race-promote'),'COMMITTED');
 const race=await Promise.allSettled([role(principal,member,'member','p5e-race-a'),role(stale,user,'member','p5e-race-b')]);
 assert.equal(race.filter(x=>x.status==='fulfilled'&&x.value==='COMMITTED').length,1);
 for(const item of race)if(item.status==='rejected')assert.ok(item.reason instanceof AuthorizationDenied||item.reason.code==='40001');
 assert.equal((await q("SELECT count(*)::int n FROM memberships WHERE organization_id=$1 AND role='admin' AND status='active'",[org])).rows[0].n,1);

 assert.equal((await q('SELECT count(*)::int n FROM schema_migrations')).rows[0].n,14);
 }finally{await Promise.all(Object.values(pools).map(p=>p.end()));}
});
