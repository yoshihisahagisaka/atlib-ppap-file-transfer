'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {rollbackCommercialIdentityFixture}=require('../scripts/validation/commercial-identity-fixture-rollback.cjs');

const organizationId='11111111-1111-4111-8111-111111111111';
const userId='33333333-3333-4333-8333-333333333333';
const createdAt='2026-12-05T00:00:00.000Z';
const input={organizationId,userId,issuer:'https://accounts.google.com',subject:'123456789012345678901',organizationCreatedAt:createdAt,userCreatedAt:createdAt};
const empty=()=>({other_memberships:0,other_identities:0,transfer_groups:0,transfers:0,plan_assignments:0,usage_periods:0,usage_reservations:0,usage_events:0,usage_outbox:0,download_observations:0});

function harness(options={}){
 const calls=[];let checks=0,rolledBack=false,committed=false;
 const client={query:async(sql,args=[])=>{
  calls.push({sql,args});
  if(sql==='ROLLBACK'){rolledBack=true;return{rowCount:null,rows:[]};}
  if(sql==='COMMIT'){committed=true;if(options.commitResponseLost)throw Error('connection lost');return{rowCount:null,rows:[]};}
  if(sql.includes('lock:organization'))return options.foreignOrganization?{rowCount:0,rows:[]}:{rowCount:1,rows:[{id:organizationId,status:'active',created_at:new Date(options.provenanceMismatch?'2026-12-04T00:00:00Z':createdAt)}]};
  if(sql.includes('lock:user'))return{rowCount:1,rows:[{id:userId,status:'active',created_at:new Date(createdAt)}]};
  if(sql.includes('lock:membership'))return options.membershipMismatch?{rowCount:0,rows:[]}:{rowCount:1,rows:[{organization_id:organizationId,user_id:userId}]};
  if(sql.includes('lock:identity'))return options.identityMismatch?{rowCount:0,rows:[]}:{rowCount:1,rows:[{user_id:userId}]};
  if(sql.includes('/* dependencies */')){
   checks++;
   const row={...empty(),...(options.dependency||{}),...(options.concurrentDependency&&checks===2?{transfers:1}:{})};
   return{rowCount:1,rows:[row]};
  }
  if(sql.startsWith('DELETE '))return{rowCount:1,rows:[{}]};
  return{rowCount:null,rows:[]};
 }};
 return{client,calls,get rolledBack(){return rolledBack;},get committed(){return committed;}};
}

test('fixture rollback locks in canonical order, rechecks dependencies and commits count-only result',async()=>{
 const h=harness();
 assert.deepEqual(await rollbackCommercialIdentityFixture(h.client,input),{deleted:{organizations:1,users:1,userIdentities:1,memberships:1},dependencies:0});
 assert.equal(h.committed,true);assert.equal(h.rolledBack,false);
 const statements=h.calls.map(x=>x.sql);
 assert.equal(statements[0],'BEGIN ISOLATION LEVEL SERIALIZABLE');
 const advisory=statements.findIndex(x=>x.includes('pg_advisory_xact_lock'));
 const org=statements.findIndex(x=>x.includes('lock:organization'));
 const user=statements.findIndex(x=>x.includes('lock:user'));
 const membership=statements.findIndex(x=>x.includes('lock:membership'));
 const identity=statements.findIndex(x=>x.includes('lock:identity'));
 assert.ok(advisory<org&&org<user&&user<membership&&membership<identity);
 assert.equal(statements.filter(x=>x.includes('/* dependencies */')).length,2);
 assert.ok(statements.indexOf('COMMIT')>statements.findLastIndex(x=>x.startsWith('DELETE ')));
});

test('fixture rollback accepts only the canonical Google Discovery issuer',async()=>{
 const h=harness();
 await assert.rejects(rollbackCommercialIdentityFixture(h.client,{...input,issuer:'accounts.google.com'}),/INVALID_GOOGLE_ISSUER/);
 assert.equal(h.calls.length,0);
});

for(const [name,options,error] of [
 ['dependency row',{dependency:{usage_events:1}},/FIXTURE_HAS_DEPENDENCY:usage_events/],
 ['foreign organization',{foreignOrganization:true},/FIXTURE_ORGANIZATION_MISMATCH/],
 ['fixture provenance mismatch',{provenanceMismatch:true},/FIXTURE_ORGANIZATION_PROVENANCE_MISMATCH/],
 ['membership ownership mismatch',{membershipMismatch:true},/FIXTURE_MEMBERSHIP_MISMATCH/],
 ['identity ownership mismatch',{identityMismatch:true},/FIXTURE_IDENTITY_MISMATCH/],
 ['another organization membership',{dependency:{other_memberships:1}},/FIXTURE_HAS_DEPENDENCY:other_memberships/],
 ['dependency inserted between checks',{concurrentDependency:true},/FIXTURE_HAS_DEPENDENCY:transfers/],
])test('fixture rollback rejects '+name+' and explicitly rolls back',async()=>{
 const h=harness(options);await assert.rejects(rollbackCommercialIdentityFixture(h.client,input),error);
 assert.equal(h.rolledBack,true);assert.equal(h.committed,false);
 assert.equal(h.calls.some(x=>x.sql.startsWith('DELETE ')),false);
});

test('real PostgreSQL lock and serialization behavior',{skip:'Requires separately approved disposable PostgreSQL fixture; mock ordering is not DB concurrency proof'},()=>{});

test('rollback lost COMMIT response is unknown and never followed by ROLLBACK',async()=>{
 const h=harness({commitResponseLost:true});await assert.rejects(rollbackCommercialIdentityFixture(h.client,input),/ROLLBACK_COMMIT_OUTCOME_UNKNOWN/);
 const statements=h.calls.map(x=>x.sql);assert.equal(statements.at(-1),'COMMIT');assert.equal(statements.includes('ROLLBACK'),false);
});
