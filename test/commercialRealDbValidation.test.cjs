// Real PG queries against a disposable, formally migrated database only.
// No real IdP, SMTP, GCS, credentials or production environment.
const {test,before,after}=require('node:test');
const assert=require('node:assert/strict');
const {Pool}=require('pg');
const {HistoryExportService}=require('../dist/services/historyExport');
const {AuthorizationDenied}=require('../dist/domain/tenantAuthorization');
const {CommercialIdentityRepository}=require('../dist/services/commercialIdentity');

const db='send_commercial_usage_test';
function target(key,role){
 const value=process.env[key];assert.ok(value,'Missing explicit '+key);
 const x=new URL(value);
 assert.ok(['127.0.0.1','localhost'].includes(x.hostname));
 assert.equal(x.pathname,'/'+db);assert.equal(x.username,role);
 assert.equal(x.search,'');assert.equal(x.password,'');
 return x.href;
}
assert.equal(process.env.SECURE_SEND_PHASE6_DISPOSABLE_ONLY,'yes');
const migrator=new Pool({connectionString:target('SECURE_SEND_PHASE6_MIGRATOR_URL','send_migrator'),max:2});
const runtime=new Pool({connectionString:target('SECURE_SEND_PHASE6_RUNTIME_URL','send_runtime'),max:6});
const A='11111111-1111-4111-8111-111111111111',B='22222222-2222-4222-8222-222222222222';
const U1='33333333-3333-4333-8333-333333333333',U2='44444444-4444-4444-8444-444444444444';
const G1='55555555-5555-4555-8555-555555555555',G2='66666666-6666-4666-8666-666666666666';
const T1='77777777-7777-4777-8777-777777777777',T2='88888888-8888-4888-8888-888888888888';
const identity={issuer:'https://issuer.fixture.invalid',subject:'immutable-A',email:'same@example.invalid'};
const range={kind:'transfers',from:new Date(Date.now()-60000).toISOString(),to:new Date(Date.now()+86400000).toISOString()};
const limits={maxDays:90,maxRows:100,maxBytes:1048576};
let principal,ownAudit,poisonAudit;

before(async()=>{
 const x=await migrator.query('SELECT current_user, (SELECT count(*)::int FROM public.schema_migrations) AS applied');
 assert.equal(x.rows[0].current_user,'send_migrator');assert.equal(x.rows[0].applied,9);
 assert.equal((await runtime.query('SELECT current_user')).rows[0].current_user,'send_runtime');
 assert.equal((await migrator.query('SELECT count(*)::int AS n FROM organizations')).rows[0].n,0);
 await migrator.query("INSERT INTO organizations(id,name,status) VALUES($1,'Fixture A','active'),($2,'Fixture B','active')",[A,B]);
 await migrator.query("INSERT INTO users(id,status) VALUES($1,'active'),($2,'active')",[U1,U2]);
 await migrator.query("INSERT INTO memberships(organization_id,user_id,role,status,can_send) VALUES($1,$3,'admin','active',false),($2,$4,'admin','active',false)",[A,B,U1,U2]);
 await migrator.query("INSERT INTO user_identities(issuer,subject,user_id,email) VALUES($1,$2,$3,$4),($1,'immutable-B',$5,$4)",
  [identity.issuer,identity.subject,U1,identity.email,U2]);
 await migrator.query("INSERT INTO transfer_groups(id,sender_email,token_hash,expires_at,organization_id,sender_user_id) VALUES($1,$3,'fixture-A',now()+interval '1 day',$4,$5),($2,$3,'fixture-B',now()+interval '1 day',$6,$7)",
  [G1,G2,identity.email,A,U1,B,U2]);
 await migrator.query("INSERT INTO transfers(id,organization_id,sender_user_id,group_id,sender_email,original_filename,content_type,size_bytes,storage_object) VALUES($1,$3,$4,$5,$7,'OWN_FILE.txt','text/plain',12,'object-A'),($2,$6,$8,$9,$7,'FOREIGN_FILE.txt','text/plain',13,'object-B')",
  [T1,T2,A,U1,G1,B,identity.email,U2,G2]);
 ownAudit=(await migrator.query("INSERT INTO audit_logs(transfer_id,group_id,event,actor) VALUES($1,$2,'uploaded','fixtureA') RETURNING id",[T1,G1])).rows[0].id;
 await migrator.query("INSERT INTO audit_logs(transfer_id,group_id,event,actor) VALUES($1,$2,'uploaded','fixtureB')",[T2,G2]);
 poisonAudit=(await migrator.query("INSERT INTO audit_logs(transfer_id,group_id,event,actor) VALUES($1,$2,'uploaded','cross-parent') RETURNING id",[T1,G2])).rows[0].id;
 await migrator.query("INSERT INTO audit_logs(event,actor) VALUES('uploaded','orphan')");
});
after(async()=>{await Promise.allSettled([runtime.end(),migrator.end()]);});

test('composite tenant foreign key rejects a cross-organization group',async()=>{
 await assert.rejects(migrator.query("INSERT INTO transfers(organization_id,sender_user_id,group_id,sender_email,original_filename,content_type,size_bytes,storage_object) VALUES($1,$2,$3,'same@example.invalid','FORBIDDEN_FILE','text/plain',1,'bad-object')",[A,U1,G2]),e=>e.code==='23503');
});
test('real runtime resolves issuer and immutable subject, not matching email or foreign org selector',async()=>{
 const identityRepository=new CommercialIdentityRepository(runtime);
 principal=await identityRepository.resolve(identity,A);
 assert.equal(principal.organization.id,A);assert.equal(principal.membership.role,'admin');
 assert.equal(principal.membership.canSend,false);
 await assert.rejects(identityRepository.resolve(identity,B),/MEMBERSHIP_SELECTION_REQUIRED_OR_DENIED/);
 await assert.rejects(identityRepository.resolve({issuer:identity.issuer,subject:'UNKNOWN',email:identity.email},A));
});
test('real runtime exports own tenant only and audit filters contradictions; SQL query has a valid plan',async()=>{
 const seen=[];
 const traced={connect:async()=>{const c=await runtime.connect();return{
  query:async(sql,args)=>{if(sql.startsWith('SELECT t.created_at AS recorded_at'))seen.push([sql,args]);return c.query(sql,args);},
  release:()=>c.release(),
 };}};
 const service=new HistoryExportService(traced,limits);
 const exp=await service.read(principal,range,{exportCsv:true});
 assert.equal(exp.rows.length,1);assert.match(exp.csv.toString(),/OWN_FILE/);
 assert.doesNotMatch(exp.csv.toString(),/FOREIGN_FILE/);assert.ok(exp.operationId);
 assert.equal(seen.length,1);assert.equal(seen[0][1][0],A);
 const explained=await runtime.query('EXPLAIN (FORMAT JSON) '+seen[0][0],seen[0][1]);
 assert.ok(explained.rows[0]['QUERY PLAN'][0].Plan);
 const audit=await service.read(principal,{...range,kind:'audit'},{exportCsv:true});
 assert.ok(audit.rows.some(r=>r.auditId===ownAudit));
 assert.ok(audit.rows.some(r=>r.auditId===exp.operationId));
 assert.ok(!audit.rows.some(r=>r.auditId===poisonAudit));
 assert.doesNotMatch(audit.csv.toString(),/cross-parent|FOREIGN_FILE|fixtureB|orphan/);
 console.log('REAL_PG_TENANT_CSV_QUERY_PLAN=PASS');
});
test('stale admin session cannot export after concurrent actual role demotion',async()=>{
 const service=new HistoryExportService(runtime,limits);
 const c=await migrator.connect();
 try{
  await c.query('BEGIN');
  await c.query("UPDATE memberships SET role='member' WHERE organization_id=$1 AND user_id=$2",[A,U1]);
  const pending=service.read(principal,range,{exportCsv:true});
  const outcome=pending.then(()=>null,e=>e);
  await new Promise(resolve=>setTimeout(resolve,120));
  await c.query('COMMIT');
  const error=await outcome;
  assert.ok(error instanceof Error,'Stale admin export unexpectedly succeeded');
  assert.ok(error instanceof AuthorizationDenied || error.code==='40001');
  await assert.rejects(service.read(principal,range,{exportCsv:true}),AuthorizationDenied);
  console.log('REAL_PG_ROLE_DEMOTION_RECHECK=PASS');
 }finally{
  try{await c.query('ROLLBACK');}catch{}
  c.release();
 }
});
