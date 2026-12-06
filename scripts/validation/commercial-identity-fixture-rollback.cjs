'use strict';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function required(value,name){
 if(typeof value!=='string'||!value||value.length>512)throw new Error('INVALID_'+name);
 return value;
}
function fixture(input){
 const organizationId=required(input.organizationId,'ORGANIZATION_ID');
 const userId=required(input.userId,'USER_ID');
 if(!UUID.test(organizationId)||!UUID.test(userId))throw new Error('INVALID_FIXTURE_UUID');
 const issuer=required(input.issuer,'ISSUER');
 if(issuer!=='https://accounts.google.com')throw new Error('INVALID_GOOGLE_ISSUER');
 const organizationCreatedAt=required(input.organizationCreatedAt,'ORGANIZATION_CREATED_AT');
 const userCreatedAt=required(input.userCreatedAt,'USER_CREATED_AT');
 if(!Number.isFinite(Date.parse(organizationCreatedAt))||!Number.isFinite(Date.parse(userCreatedAt)))
  throw new Error('INVALID_FIXTURE_CREATED_AT');
 const subject=required(input.subject,'SUBJECT');
 if(!/^[0-9]{1,255}$/.test(subject))throw new Error('INVALID_GOOGLE_SUBJECT');
 return{organizationId,userId,issuer,subject,organizationCreatedAt,userCreatedAt};
}
function one(result,code){if(result.rowCount!==1)throw new Error(code);return result.rows[0];}
function sameInstant(actual,expected,code){
 if(!(actual instanceof Date)||actual.toISOString()!==new Date(expected).toISOString())throw new Error(code);
}
function noDependencies(result){
 const row=one(result,'DEPENDENCY_CHECK_FAILED');
 for(const [name,value] of Object.entries(row))if(Number(value)!==0)throw new Error('FIXTURE_HAS_DEPENDENCY:'+name);
}

const dependencySql=`/* dependencies */ SELECT
 (SELECT count(*)::int FROM memberships WHERE (organization_id=$1 OR user_id=$2)
   AND NOT (organization_id=$1 AND user_id=$2)) AS other_memberships,
 (SELECT count(*)::int FROM user_identities WHERE user_id=$2
   AND NOT (issuer=$3 AND subject=$4)) AS other_identities,
 (SELECT count(*)::int FROM transfer_groups WHERE organization_id=$1 OR sender_user_id=$2) AS transfer_groups,
 (SELECT count(*)::int FROM transfers WHERE organization_id=$1 OR sender_user_id=$2) AS transfers,
 (SELECT count(*)::int FROM organization_plan_assignments WHERE organization_id=$1) AS plan_assignments,
 (SELECT count(*)::int FROM send_usage_periods WHERE organization_id=$1) AS usage_periods,
 (SELECT count(*)::int FROM send_usage_reservations WHERE organization_id=$1) AS usage_reservations,
 (SELECT count(*)::int FROM send_usage_events WHERE organization_id=$1) AS usage_events,
 (SELECT count(*)::int FROM send_usage_outbox WHERE organization_id=$1) AS usage_outbox,
 (SELECT count(*)::int FROM send_download_observations WHERE organization_id=$1) AS download_observations`;

async function rollbackCommercialIdentityFixture(client,input){
 const f=fixture(input);let phase='before-transaction';
 try{
  await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');phase='write-transaction';
  await client.query("SET LOCAL lock_timeout='5s'");
  await client.query("SET LOCAL statement_timeout='60s'");
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('send-usage:'||$1,0))",[f.organizationId]);
  const organization=one(await client.query('/* lock:organization */ SELECT id,status,created_at FROM organizations WHERE id=$1 FOR UPDATE',[f.organizationId]),'FIXTURE_ORGANIZATION_MISMATCH');
  sameInstant(organization.created_at,f.organizationCreatedAt,'FIXTURE_ORGANIZATION_PROVENANCE_MISMATCH');
  const user=one(await client.query('/* lock:user */ SELECT id,status,created_at FROM users WHERE id=$1 FOR UPDATE',[f.userId]),'FIXTURE_USER_MISMATCH');
  sameInstant(user.created_at,f.userCreatedAt,'FIXTURE_USER_PROVENANCE_MISMATCH');
  one(await client.query('/* lock:membership */ SELECT organization_id,user_id FROM memberships WHERE organization_id=$1 AND user_id=$2 FOR UPDATE',[f.organizationId,f.userId]),'FIXTURE_MEMBERSHIP_MISMATCH');
  one(await client.query('/* lock:identity */ SELECT user_id FROM user_identities WHERE issuer=$1 AND subject=$2 AND user_id=$3 FOR UPDATE',[f.issuer,f.subject,f.userId]),'FIXTURE_IDENTITY_MISMATCH');
  noDependencies(await client.query(dependencySql,[f.organizationId,f.userId,f.issuer,f.subject]));
  // Recheck immediately before deletion. SERIALIZABLE plus the canonical advisory-lock
  // contract rejects a cooperating concurrent writer; FK/serialization errors also rollback.
  noDependencies(await client.query(dependencySql,[f.organizationId,f.userId,f.issuer,f.subject]));
  one(await client.query('DELETE FROM memberships WHERE organization_id=$1 AND user_id=$2 RETURNING organization_id',[f.organizationId,f.userId]),'FIXTURE_MEMBERSHIP_DELETE_MISMATCH');
  one(await client.query('DELETE FROM user_identities WHERE issuer=$1 AND subject=$2 AND user_id=$3 RETURNING user_id',[f.issuer,f.subject,f.userId]),'FIXTURE_IDENTITY_DELETE_MISMATCH');
  one(await client.query('DELETE FROM users WHERE id=$1 RETURNING id',[f.userId]),'FIXTURE_USER_DELETE_MISMATCH');
  one(await client.query('DELETE FROM organizations WHERE id=$1 RETURNING id',[f.organizationId]),'FIXTURE_ORGANIZATION_DELETE_MISMATCH');
  phase='commit-sent';await client.query('COMMIT');phase='committed';
  return{deleted:{organizations:1,users:1,userIdentities:1,memberships:1},dependencies:0};
 }catch(error){
  if(phase==='commit-sent')throw new Error('ROLLBACK_COMMIT_OUTCOME_UNKNOWN');
  if(phase==='write-transaction'){try{await client.query('ROLLBACK');}catch{}}
  throw error;
 }
}

module.exports={rollbackCommercialIdentityFixture,dependencySql};
