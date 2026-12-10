'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const register=require('../scripts/validation/commercial-identity-fixture-register.cjs');
const operationId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
function env(extra={}){return{SECURE_SEND_FIXTURE_OPERATION_ID:operationId,SECURE_SEND_FIXTURE_ENVIRONMENT:'staging',GCP_PROJECT_ID:'atlib-secure-send-stg',DB_NAME:'secure_send_staging',SECURE_SEND_FIXTURE_DB_ROLE:'fixture_writer',SECURE_SEND_FIXTURE_APPROVAL_REFERENCE:'ISSUE-16/GATE-1',SECURE_SEND_FIXTURE_MANIFEST_PATH:path.join(os.tmpdir(),'fixture.json'),SECURE_SEND_FIXTURE_DB_URL:'postgres://fixture.invalid/secure_send_staging',...extra};}
test('runtime target and approval are fail-closed',()=>{
 assert.equal(register.validateRuntime(env()).operationId,operationId);
 for(const bad of [env({SECURE_SEND_FIXTURE_ENVIRONMENT:'production'}),env({GCP_PROJECT_ID:'other'}),env({DB_NAME:'other'}),env({SECURE_SEND_FIXTURE_DB_ROLE:'bad role'}),env({SECURE_SEND_FIXTURE_OPERATION_ID:'not-uuid'}),env({SECURE_SEND_FIXTURE_APPROVAL_REFERENCE:'bad value'})])assert.throws(()=>register.validateRuntime(bad));
});
test('only canonical Google identity values are accepted',()=>{
 assert.deepEqual(register.validateProtectedIdentity('123456789012345678901','OPERATOR@example.invalid'),{subject:'123456789012345678901',email:'operator@example.invalid'});
 for(const subject of ['', 'accounts.google.com:123', 'abc'])assert.throws(()=>register.validateProtectedIdentity(subject,'operator@example.invalid'),/SUBJECT/);
});
test('prepared manifest is exclusive, private and contains no protected identity',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'identity-manifest-')),file=path.join(dir,'fixture.json');
 try{const runtime=register.validateRuntime(env({SECURE_SEND_FIXTURE_MANIFEST_PATH:file}));const record=register.manifestRecord(runtime,{organizationId:'11111111-1111-4111-8111-111111111111',userId:'22222222-2222-4222-8222-222222222222'},'2026-12-05T00:00:00.000Z','PREPARED');
  register.writePreparedManifest(file,record);const text=fs.readFileSync(file,'utf8');assert.doesNotMatch(text,/123456789|operator@/);assert.equal(JSON.parse(text).canSend,false);assert.throws(()=>register.writePreparedManifest(file,record));
  if(process.platform!=='win32')assert.equal(fs.statSync(file).mode&0o777,0o600);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('CLI source never accepts subject from argv or environment',()=>{
 const source=fs.readFileSync(path.join(__dirname,'../scripts/validation/commercial-identity-fixture-register.cjs'),'utf8');
 assert.doesNotMatch(source,/process\.argv|SUBJECT.*process\.env|env\.[A-Z_]*SUBJECT/);
 assert.match(source,/PROTECTED_TTY_REQUIRED/);
});
test('lost COMMIT response is unknown and never followed by ROLLBACK',async()=>{
 const statements=[];const client={query:async sql=>{statements.push(sql);if(sql==='COMMIT')throw Error('connection lost');if(sql.startsWith('SELECT current_database'))return{rows:[{database:'secure_send_staging',role:'fixture_writer',version:170000,read_only:'off'}]};if(sql.startsWith('SELECT\n '))return{rows:[{organizations:0,users:0,memberships:0,identities:0}]};if(sql.startsWith('SELECT count(*)'))return{rows:[{count:1,valid:true}]};return{rows:[],rowCount:1};}};
 await assert.rejects(register.registerCommercialIdentityFixture(client,{runtime:{operationId,dbRole:'fixture_writer'},ids:{organizationId:'11111111-1111-4111-8111-111111111111',userId:'22222222-2222-4222-8222-222222222222'},createdAt:'2026-12-06T00:00:00.000Z',identity:{subject:'123456789',email:'fixture@example.invalid'}}),/COMMIT_OUTCOME_UNKNOWN/);
 assert.equal(statements.at(-1),'COMMIT');assert.equal(statements.filter(sql=>sql==='ROLLBACK').length,1);
});
test('terminal manifest states cannot be reconciled again',async()=>{
 const runtime=register.validateRuntime(env()),base=register.manifestRecord(runtime,{organizationId:'11111111-1111-4111-8111-111111111111',userId:'22222222-2222-4222-8222-222222222222'},'2026-12-06T00:00:00.000Z','COMMITTED');
 const result=await register.executeReconciliation({env:env(),readSecret:async prompt=>prompt.startsWith('Google')?'123456789':'fixture@example.invalid',readManifest:()=>base,createPool:()=>{throw Error('must not connect');}});
 assert.deepEqual(result,{status:'STOP',reason:'RECONCILIATION_NOT_ALLOWED'});
});
test('rollback CLI rejects non-Staging runtime and non-COMMITTED manifest before DB access',async()=>{
 await assert.rejects(register.executeRollback({env:env({SECURE_SEND_FIXTURE_ENVIRONMENT:'production'}),readSecret:async()=>{throw Error('must not prompt');}}),/INVALID_STAGING_TARGET/);
 const runtime=register.validateRuntime(env()),manifest=register.manifestRecord(runtime,{organizationId:'11111111-1111-4111-8111-111111111111',userId:'22222222-2222-4222-8222-222222222222'},'2026-12-06T00:00:00.000Z','ROLLBACK_COMMIT_OUTCOME_UNKNOWN');
 assert.deepEqual(await register.executeRollback({env:env(),readManifest:()=>manifest,readSecret:async()=>{throw Error('must not prompt');},createPool:()=>{throw Error('must not connect');}}),{status:'STOP',reason:'ROLLBACK_NOT_ALLOWED'});
});
