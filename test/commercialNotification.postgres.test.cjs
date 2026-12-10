'use strict';
const {test,before,after,beforeEach}=require('node:test');
const assert=require('node:assert/strict');
const {Pool}=require('pg');
const {randomUUID}=require('node:crypto');
const url=process.env.SECURE_SEND_USAGE_PROVISION_PG_URL,runtimeUrl=process.env.SECURE_SEND_NOTIFICATION_RUNTIME_PG_URL;
if(!url)test('commercial notification formal PostgreSQL 17 gate',{skip:'Requires approved disposable PostgreSQL 17 URL'},()=>{});
else{
  assert.ok(runtimeUrl,'SECURE_SEND_NOTIFICATION_RUNTIME_PG_URL is required');
  const parsed=new URL(url);assert.equal(parsed.pathname,'/send_commercial_usage_test');assert.equal(parsed.username,'send_migrator');
  const runtimeParsed=new URL(runtimeUrl);assert.equal(runtimeParsed.pathname,'/send_commercial_usage_test');assert.equal(runtimeParsed.username,'send_runtime');
  const pool=new Pool({connectionString:url,max:8}),runtimePool=new Pool({connectionString:runtimeUrl,max:8});
  const {TransferGroupRepo,NotificationCommitOutcomeUnknown}=require('../dist/services/transferGroupRepo.js');const {TransferRepo}=require('../dist/services/transferRepo.js');
  const group='88888888-8888-4888-8888-888888888888',transfer='99999999-9999-4999-8999-999999999999',org='11111111-1111-4111-8111-111111111111',user='22222222-2222-4222-8222-222222222222',tokenHash='a'.repeat(64);
  before(async()=>{const m=(await pool.query("SELECT current_database() database,current_user role,current_setting('server_version_num')::int version,(SELECT count(*)::int FROM schema_migrations) ledger")).rows[0],r=(await runtimePool.query('SELECT current_user role')).rows[0];assert.deepEqual({database:m.database,role:m.role,ledger:m.ledger},{database:'send_commercial_usage_test',role:'send_migrator',ledger:9});assert.equal(r.role,'send_runtime');assert.ok(Number(m.version)>=170000&&Number(m.version)<180000);});
  after(async()=>{await runtimePool.end();await pool.end();});
  beforeEach(async()=>{
    await pool.query('TRUNCATE audit_logs,download_otps,send_download_observations,send_usage_outbox,send_usage_events,send_usage_reservations,send_usage_periods,transfer_group_recipients,transfers,transfer_groups,organization_plan_assignments,user_identities,memberships,users,organizations,plan_versions CASCADE');
    await pool.query("INSERT INTO organizations(id,name,status) VALUES($1,'notification fixture','active')",[org]);await pool.query("INSERT INTO users(id,status) VALUES($1,'active')",[user]);await pool.query("INSERT INTO memberships(organization_id,user_id,role,status,can_send) VALUES($1,$2,'member','active',true)",[org,user]);
    await pool.query(`INSERT INTO transfer_groups(id,sender_email,sender_name,token_hash,expires_at,organization_id,sender_user_id) VALUES($1,'sender@example.invalid','Sender',$2,now()+interval '1 day',$3,$4)`,[group,tokenHash,org,user]);
    await pool.query(`INSERT INTO transfers(id,group_id,sender_email,original_filename,content_type,size_bytes,storage_object,status,organization_id,sender_user_id) VALUES($1,$2,'sender@example.invalid','fixture.txt','text/plain',178,'incoming/fixture','clean',$3,$4)`,[transfer,group,org,user]);
    await pool.query(`INSERT INTO transfer_group_recipients(group_id,email,kind) VALUES($1,'to@example.invalid','to'),($1,'cc@example.invalid','cc')`,[group]);
  });
  test('row lock creates one durable intent and acceptance atomically marks audit and notified_at',async()=>{
    await pool.query(`INSERT INTO transfers(id,group_id,sender_email,original_filename,content_type,size_bytes,storage_object,status) VALUES('aaaaaaaa-9999-4999-8999-999999999999',$1,'sender@example.invalid','fixture-2.txt','text/plain',10,'incoming/fixture-2','clean')`,[group]);
    const repo=new TransferGroupRepo(runtimePool),a=randomUUID(),b=randomUUID();
    const results=await Promise.all([repo.beginNotification(group,tokenHash,a),repo.beginNotification(group,tokenHash,b)]);
    assert.equal(results.filter(x=>x.status==='ready').length,1);assert.equal(results.filter(x=>x.status==='skip'&&x.reason==='already_started').length,1);
    const ready=results.find(x=>x.status==='ready');assert.equal(ready.envelope.files.length,2);assert.equal(ready.envelope.recipients.length,2);
    await repo.acceptNotification(group,ready.envelope.attemptId,2);
    const state=(await pool.query(`SELECT notified_at IS NOT NULL notified,(SELECT array_agg(event ORDER BY created_at) FROM audit_logs WHERE group_id=$1) events FROM transfer_groups WHERE id=$1`,[group])).rows[0];
    assert.equal(state.notified,true);assert.deepEqual(state.events,['notification_started','notification_accepted']);assert.equal(await repo.commercialNotificationAccepted(group),true);
  });
  test('revoked, expired, pending, token mismatch and missing To never create intent',async()=>{
    const repo=new TransferGroupRepo(runtimePool);
    await assert.rejects(repo.beginNotification(group,'b'.repeat(64),randomUUID()),/NOTIFICATION_GROUP_INVALID/);
    await pool.query('UPDATE transfer_groups SET revoked_at=now() WHERE id=$1',[group]);await assert.rejects(repo.beginNotification(group,tokenHash,randomUUID()),/NOTIFICATION_GROUP_INVALID/);
    await pool.query("UPDATE transfer_groups SET revoked_at=NULL,expires_at=now()-interval '1 second' WHERE id=$1",[group]);await assert.rejects(repo.beginNotification(group,tokenHash,randomUUID()),/NOTIFICATION_GROUP_INVALID/);
    await pool.query("UPDATE transfer_groups SET expires_at=now()+interval '1 day' WHERE id=$1",[group]);await pool.query("UPDATE transfers SET status='scanning' WHERE id=$1",[transfer]);assert.equal((await repo.beginNotification(group,tokenHash,randomUUID())).reason,'files_pending');
    await pool.query("UPDATE transfers SET status='clean' WHERE id=$1",[transfer]);await pool.query("DELETE FROM transfer_group_recipients WHERE kind='to'");await assert.rejects(repo.beginNotification(group,tokenHash,randomUUID()),/NOTIFICATION_TO_REQUIRED/);
    assert.equal((await pool.query("SELECT count(*)::int n FROM audit_logs WHERE event='notification_started'")).rows[0].n,0);
  });
  test('SMTP failure/unknown are terminal evidence and cannot be started again',async()=>{
    const repo=new TransferGroupRepo(runtimePool),attempt=randomUUID();assert.equal((await repo.beginNotification(group,tokenHash,attempt)).status,'ready');
    await repo.recordNotificationOutcome(group,attempt,'notification_outcome_unknown','SMTP_OR_DB_OUTCOME_UNKNOWN');
    assert.equal((await repo.beginNotification(group,tokenHash,randomUUID())).reason,'already_started');
    const state=(await pool.query('SELECT notified_at,(SELECT array_agg(event ORDER BY created_at) FROM audit_logs WHERE group_id=$1) events FROM transfer_groups WHERE id=$1',[group])).rows[0];
    assert.equal(state.notified_at,null);assert.deepEqual(state.events,['notification_started','notification_outcome_unknown']);
  });
  test('lost successful COMMIT response reconciles from notified_at and accepted audit without retry',async()=>{
    const repo=new TransferGroupRepo(runtimePool),attempt=randomUUID();await repo.beginNotification(group,tokenHash,attempt);
    const ambiguous={connect:async()=>{const c=await runtimePool.connect();return{query:async(sql,args)=>{if(sql==='COMMIT'){await c.query(sql,args);throw Error('lost response');}return c.query(sql,args);},release:()=>c.release()};}};
    await assert.rejects(new TransferGroupRepo(ambiguous).acceptNotification(group,attempt,2),NotificationCommitOutcomeUnknown);
    const state=(await pool.query("SELECT notified_at IS NOT NULL notified,(SELECT count(*)::int FROM audit_logs WHERE group_id=$1 AND event='notification_accepted') accepted FROM transfer_groups WHERE id=$1",[group])).rows[0];
    assert.deepEqual(state,{notified:true,accepted:1});assert.equal((await repo.beginNotification(group,tokenHash,randomUUID())).reason,'already_accepted');
  });
  test('legacy notified_at claim without matching start and accepted audits is never commercial success',async()=>{await pool.query('UPDATE transfer_groups SET notified_at=now() WHERE id=$1',[group]);const repo=new TransferGroupRepo(runtimePool);assert.equal(await repo.commercialNotificationAccepted(group),false);assert.equal((await repo.beginNotification(group,tokenHash,randomUUID())).reason,'already_started');});
  test('commercial incomplete predicate counts pending_upload and scanning but not clean or infected under runtime ACL',async()=>{const repo=new TransferRepo(runtimePool);assert.equal(await repo.countIncompleteInGroup(group),0);await pool.query("UPDATE transfers SET status='pending_upload' WHERE id=$1",[transfer]);assert.equal(await repo.countIncompleteInGroup(group),1);await pool.query("UPDATE transfers SET status='scanning' WHERE id=$1",[transfer]);assert.equal(await repo.countIncompleteInGroup(group),1);await pool.query("UPDATE transfers SET status='infected' WHERE id=$1",[transfer]);assert.equal(await repo.countIncompleteInGroup(group),0);});
}
