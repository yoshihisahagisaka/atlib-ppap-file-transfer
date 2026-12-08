'use strict';
const {test,before,after,beforeEach}=require('node:test');
const assert=require('node:assert/strict');
const {Pool}=require('pg');
const {randomUUID}=require('node:crypto');
const url=process.env.SECURE_SEND_USAGE_PROVISION_PG_URL;
if(!url)test('commercial notification formal PostgreSQL 17 gate',{skip:'Requires approved disposable PostgreSQL 17 URL'},()=>{});
else{
  const parsed=new URL(url);assert.equal(parsed.pathname,'/send_commercial_usage_test');assert.equal(parsed.username,'send_migrator');
  const pool=new Pool({connectionString:url,max:8});
  const {TransferGroupRepo,NotificationCommitOutcomeUnknown}=require('../dist/services/transferGroupRepo.js');
  const group='88888888-8888-4888-8888-888888888888',transfer='99999999-9999-4999-8999-999999999999',tokenHash='a'.repeat(64);
  before(async()=>{const m=(await pool.query("SELECT current_database() database,current_user role,current_setting('server_version_num')::int version,(SELECT count(*)::int FROM schema_migrations) ledger")).rows[0];assert.deepEqual({database:m.database,role:m.role,ledger:m.ledger},{database:'send_commercial_usage_test',role:'send_migrator',ledger:9});assert.ok(Number(m.version)>=170000&&Number(m.version)<180000);});
  after(async()=>pool.end());
  beforeEach(async()=>{
    await pool.query('TRUNCATE audit_logs,download_otps,send_download_observations,send_usage_outbox,send_usage_events,send_usage_reservations,send_usage_periods,transfer_group_recipients,transfers,transfer_groups,organization_plan_assignments,user_identities,memberships,users,organizations,plan_versions CASCADE');
    await pool.query(`INSERT INTO transfer_groups(id,sender_email,sender_name,token_hash,expires_at) VALUES($1,'sender@example.invalid','Sender',$2,now()+interval '1 day')`,[group,tokenHash]);
    await pool.query(`INSERT INTO transfers(id,group_id,sender_email,original_filename,content_type,size_bytes,storage_object,status) VALUES($1,$2,'sender@example.invalid','fixture.txt','text/plain',178,'incoming/fixture','clean')`,[transfer,group]);
    await pool.query(`INSERT INTO transfer_group_recipients(group_id,email,kind) VALUES($1,'to@example.invalid','to'),($1,'cc@example.invalid','cc')`,[group]);
  });
  test('row lock creates one durable intent and acceptance atomically marks audit and notified_at',async()=>{
    await pool.query(`INSERT INTO transfers(id,group_id,sender_email,original_filename,content_type,size_bytes,storage_object,status) VALUES('aaaaaaaa-9999-4999-8999-999999999999',$1,'sender@example.invalid','fixture-2.txt','text/plain',10,'incoming/fixture-2','clean')`,[group]);
    const repo=new TransferGroupRepo(pool),a=randomUUID(),b=randomUUID();
    const results=await Promise.all([repo.beginNotification(group,tokenHash,a),repo.beginNotification(group,tokenHash,b)]);
    assert.equal(results.filter(x=>x.status==='ready').length,1);assert.equal(results.filter(x=>x.status==='skip'&&x.reason==='already_started').length,1);
    const ready=results.find(x=>x.status==='ready');assert.equal(ready.envelope.files.length,2);assert.equal(ready.envelope.recipients.length,2);
    await repo.acceptNotification(group,ready.envelope.attemptId,2);
    const state=(await pool.query(`SELECT notified_at IS NOT NULL notified,(SELECT array_agg(event ORDER BY created_at) FROM audit_logs WHERE group_id=$1) events FROM transfer_groups WHERE id=$1`,[group])).rows[0];
    assert.equal(state.notified,true);assert.deepEqual(state.events,['notification_started','notification_accepted']);
  });
  test('revoked, expired, pending, token mismatch and missing To never create intent',async()=>{
    const repo=new TransferGroupRepo(pool);
    await assert.rejects(repo.beginNotification(group,'b'.repeat(64),randomUUID()),/NOTIFICATION_GROUP_INVALID/);
    await pool.query('UPDATE transfer_groups SET revoked_at=now() WHERE id=$1',[group]);await assert.rejects(repo.beginNotification(group,tokenHash,randomUUID()),/NOTIFICATION_GROUP_INVALID/);
    await pool.query("UPDATE transfer_groups SET revoked_at=NULL,expires_at=now()-interval '1 second' WHERE id=$1",[group]);await assert.rejects(repo.beginNotification(group,tokenHash,randomUUID()),/NOTIFICATION_GROUP_INVALID/);
    await pool.query("UPDATE transfer_groups SET expires_at=now()+interval '1 day' WHERE id=$1",[group]);await pool.query("UPDATE transfers SET status='scanning' WHERE id=$1",[transfer]);assert.equal((await repo.beginNotification(group,tokenHash,randomUUID())).reason,'files_pending');
    await pool.query("UPDATE transfers SET status='clean' WHERE id=$1",[transfer]);await pool.query("DELETE FROM transfer_group_recipients WHERE kind='to'");await assert.rejects(repo.beginNotification(group,tokenHash,randomUUID()),/NOTIFICATION_TO_REQUIRED/);
    assert.equal((await pool.query("SELECT count(*)::int n FROM audit_logs WHERE event='notification_started'")).rows[0].n,0);
  });
  test('SMTP failure/unknown are terminal evidence and cannot be started again',async()=>{
    const repo=new TransferGroupRepo(pool),attempt=randomUUID();assert.equal((await repo.beginNotification(group,tokenHash,attempt)).status,'ready');
    await repo.recordNotificationOutcome(group,attempt,'notification_outcome_unknown','SMTP_OR_DB_OUTCOME_UNKNOWN');
    assert.equal((await repo.beginNotification(group,tokenHash,randomUUID())).reason,'already_started');
    const state=(await pool.query('SELECT notified_at,(SELECT array_agg(event ORDER BY created_at) FROM audit_logs WHERE group_id=$1) events FROM transfer_groups WHERE id=$1',[group])).rows[0];
    assert.equal(state.notified_at,null);assert.deepEqual(state.events,['notification_started','notification_outcome_unknown']);
  });
  test('lost successful COMMIT response reconciles from notified_at and accepted audit without retry',async()=>{
    const repo=new TransferGroupRepo(pool),attempt=randomUUID();await repo.beginNotification(group,tokenHash,attempt);
    const ambiguous={connect:async()=>{const c=await pool.connect();return{query:async(sql,args)=>{if(sql==='COMMIT'){await c.query(sql,args);throw Error('lost response');}return c.query(sql,args);},release:()=>c.release()};}};
    await assert.rejects(new TransferGroupRepo(ambiguous).acceptNotification(group,attempt,2),NotificationCommitOutcomeUnknown);
    const state=(await pool.query("SELECT notified_at IS NOT NULL notified,(SELECT count(*)::int FROM audit_logs WHERE group_id=$1 AND event='notification_accepted') accepted FROM transfer_groups WHERE id=$1",[group])).rows[0];
    assert.deepEqual(state,{notified:true,accepted:1});assert.equal((await repo.beginNotification(group,tokenHash,randomUUID())).reason,'already_accepted');
  });
}
