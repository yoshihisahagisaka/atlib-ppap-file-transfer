'use strict';
const {test,before,after,beforeEach}=require('node:test');
const assert=require('node:assert/strict');
const {Pool}=require('pg');
const {rollbackCommercialIdentityFixture}=require('../scripts/validation/commercial-identity-fixture-rollback.cjs');

const connectionString=process.env.SECURE_SEND_IDENTITY_ROLLBACK_PG_URL;
if(!connectionString){
 test('real PostgreSQL 17 identity rollback locking',{skip:'Requires explicit disposable PostgreSQL 17 URL'},()=>{});
}else{
 const parsed=new URL(connectionString);
 assert.equal(parsed.hostname,'pg');assert.equal(parsed.pathname,'/identity_rollback_test');
 const pool=new Pool({connectionString,max:8});
 const organizationId='11111111-1111-4111-8111-111111111111';
 const userId='33333333-3333-4333-8333-333333333333';
 const issuer='https://accounts.google.com',subject='123456789012345678901';
 const createdAt='2026-12-05T00:00:00.000Z';
 const input={organizationId,userId,issuer,subject,organizationCreatedAt:createdAt,userCreatedAt:createdAt};

 before(async()=>{
  const ddl=[
   `CREATE TABLE organizations(id uuid PRIMARY KEY,status text NOT NULL,created_at timestamptz NOT NULL)`,
   `CREATE TABLE users(id uuid PRIMARY KEY,status text NOT NULL,created_at timestamptz NOT NULL)`,
   `CREATE TABLE user_identities(issuer text,subject text,user_id uuid REFERENCES users(id),PRIMARY KEY(issuer,subject))`,
   `CREATE TABLE memberships(organization_id uuid REFERENCES organizations(id),user_id uuid REFERENCES users(id),PRIMARY KEY(organization_id,user_id))`,
   `CREATE TABLE organization_plan_assignments(organization_id uuid PRIMARY KEY REFERENCES organizations(id))`,
   `CREATE TABLE transfer_groups(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid REFERENCES organizations(id),sender_user_id uuid REFERENCES users(id))`,
   `CREATE TABLE transfers(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid REFERENCES organizations(id),sender_user_id uuid REFERENCES users(id))`,
   `CREATE TABLE send_usage_periods(organization_id uuid REFERENCES organizations(id))`,
   `CREATE TABLE send_usage_reservations(organization_id uuid REFERENCES organizations(id))`,
   `CREATE TABLE send_usage_events(organization_id uuid REFERENCES organizations(id))`,
   `CREATE TABLE send_usage_outbox(organization_id uuid REFERENCES organizations(id))`,
   `CREATE TABLE send_download_observations(organization_id uuid REFERENCES organizations(id))`,
   `CREATE TABLE unlisted_fixture_reference(user_id uuid REFERENCES users(id))`,
  ];
  for(const sql of ddl)await pool.query(sql);
 });
 after(async()=>pool.end());
 beforeEach(async()=>{
  await pool.query(`TRUNCATE unlisted_fixture_reference,send_download_observations,send_usage_outbox,send_usage_events,
   send_usage_reservations,send_usage_periods,transfers,transfer_groups,organization_plan_assignments,
   user_identities,memberships,users,organizations CASCADE`);
  await pool.query(`INSERT INTO organizations VALUES($1,'active',$3),($2,'active',$3)`,[organizationId,'22222222-2222-4222-8222-222222222222',createdAt]);
  await pool.query(`INSERT INTO users VALUES($1,'active',$2)`,[userId,createdAt]);
  await pool.query(`INSERT INTO memberships VALUES($1,$2)`,[organizationId,userId]);
  await pool.query(`INSERT INTO user_identities VALUES($1,$2,$3)`,[issuer,subject,userId]);
 });

 test('PostgreSQL 17 normal rollback deletes only the proven fixture',async()=>{
  const client=await pool.connect();try{assert.equal((await rollbackCommercialIdentityFixture(client,input)).dependencies,0);}finally{client.release();}
  assert.equal(Number((await pool.query('SELECT count(*) AS n FROM organizations')).rows[0].n),1);
  assert.equal(Number((await pool.query('SELECT count(*) AS n FROM users')).rows[0].n),0);
 });

 test('manifest mismatch rejects and fully rolls back',async()=>{
  const client=await pool.connect();try{await assert.rejects(rollbackCommercialIdentityFixture(client,{...input,userCreatedAt:'2026-12-04T00:00:00Z'}),/PROVENANCE/);}finally{client.release();}
  assert.equal(Number((await pool.query('SELECT count(*) AS n FROM memberships')).rows[0].n),1);
  assert.equal(Number((await pool.query('SELECT count(*) AS n FROM user_identities')).rows[0].n),1);
 });

 test('canonical advisory lock serializes a cooperating dependency writer',async()=>{
  const rollbackClient=await pool.connect(),writer=await pool.connect();let releasePause;
  const pause=new Promise(resolve=>{releasePause=resolve;});let dependencyChecks=0,writerStarted;
  const wrapped={query:async(sql,args)=>{const result=await rollbackClient.query(sql,args);if(sql.includes('/* dependencies */')&&++dependencyChecks===1){writerStarted=(async()=>{
    await writer.query('BEGIN');await writer.query("SELECT pg_advisory_xact_lock(hashtextextended('send-usage:'||$1,0))",[organizationId]);
    return writer.query('INSERT INTO transfer_groups(organization_id,sender_user_id) VALUES($1,$2)',[organizationId,userId]);
   })();await new Promise(resolve=>setTimeout(resolve,100));releasePause();await pause;}return result;}};
  try{
   const rollback=rollbackCommercialIdentityFixture(wrapped,input);await pause;await rollback;
   await assert.rejects(writerStarted,error=>error.code==='23503');await writer.query('ROLLBACK');
  }finally{try{await writer.query('ROLLBACK');}catch{}rollbackClient.release();writer.release();}
 });

 test('organization and user row locks fence a non-cooperating dependency writer',async()=>{
  const rollbackClient=await pool.connect(),writer=await pool.connect();let firstCheck=false,writerStarted;
  const wrapped={query:async(sql,args)=>{const result=await rollbackClient.query(sql,args);if(sql.includes('/* dependencies */')&&!firstCheck){firstCheck=true;
    writerStarted=writer.query('INSERT INTO transfer_groups(organization_id,sender_user_id) VALUES($1,$2)',[organizationId,userId]);
    await new Promise(resolve=>setTimeout(resolve,100));
   }return result;}};
  try{await rollbackCommercialIdentityFixture(wrapped,input);await assert.rejects(writerStarted,error=>error.code==='23503');}
  finally{rollbackClient.release();writer.release();}
  assert.equal(Number((await pool.query('SELECT count(*) AS n FROM users')).rows[0].n),0);
 });

 test('database serialization failure triggers total rollback',async()=>{
  const client=await pool.connect();let checks=0;
  const wrapped={query:async(sql,args)=>{const result=await client.query(sql,args);if(sql.includes('/* dependencies */')&&++checks===2)
    await client.query("DO $$BEGIN RAISE EXCEPTION 'fixture serialization failure' USING ERRCODE='40001'; END$$");return result;}};
  try{await assert.rejects(rollbackCommercialIdentityFixture(wrapped,input),error=>error.code==='40001');}finally{client.release();}
  assert.equal(Number((await pool.query('SELECT count(*) AS n FROM memberships')).rows[0].n),1);
  assert.equal(Number((await pool.query('SELECT count(*) AS n FROM user_identities')).rows[0].n),1);
 });

 test('unlisted FK dependency still fails closed and rolls back every delete',async()=>{
  await pool.query('INSERT INTO unlisted_fixture_reference VALUES($1)',[userId]);
  const client=await pool.connect();try{await assert.rejects(rollbackCommercialIdentityFixture(client,input),error=>error.code==='23503');}finally{client.release();}
  assert.equal(Number((await pool.query('SELECT count(*) AS n FROM memberships')).rows[0].n),1);
  assert.equal(Number((await pool.query('SELECT count(*) AS n FROM user_identities')).rows[0].n),1);
 });
}
