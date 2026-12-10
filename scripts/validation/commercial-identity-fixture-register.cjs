'use strict';

const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {Pool}=require('pg');
const {rollbackCommercialIdentityFixture}=require('./commercial-identity-fixture-rollback.cjs');
const ISSUER='https://accounts.google.com';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function required(value,name,max=512){if(typeof value!=='string'||!value||value.length>max)throw Error('INVALID_'+name);return value;}
function validateRuntime(env){
 const operationId=required(env.SECURE_SEND_FIXTURE_OPERATION_ID,'OPERATION_ID');
 if(!UUID.test(operationId))throw Error('INVALID_OPERATION_ID');
 if(env.SECURE_SEND_FIXTURE_ENVIRONMENT!=='staging'||env.GCP_PROJECT_ID!=='atlib-secure-send-stg'||env.DB_NAME!=='secure_send_staging')throw Error('INVALID_STAGING_TARGET');
 const approvalReference=required(env.SECURE_SEND_FIXTURE_APPROVAL_REFERENCE,'APPROVAL_REFERENCE',128);
 if(!/^[A-Za-z0-9][A-Za-z0-9._:/#-]{2,127}$/.test(approvalReference))throw Error('INVALID_APPROVAL_REFERENCE');
 const manifestPath=path.resolve(required(env.SECURE_SEND_FIXTURE_MANIFEST_PATH,'MANIFEST_PATH'));
 const connectionString=required(env.SECURE_SEND_FIXTURE_DB_URL,'DB_URL',2048);
 const dbRole=required(env.SECURE_SEND_FIXTURE_DB_ROLE,'DB_ROLE',63);
 if(!/^[A-Za-z_][A-Za-z0-9_-]{0,62}$/.test(dbRole))throw Error('INVALID_DB_ROLE');
 return{operationId,approvalReference,manifestPath,connectionString,dbRole};
}
function validateProtectedIdentity(subject,email){
 if(!/^[0-9]{1,255}$/.test(subject))throw Error('INVALID_GOOGLE_SUBJECT');
 if(typeof email!=='string'||email.length>320||!/^[^\s@]+@[^\s@]+$/.test(email))throw Error('INVALID_IDENTITY_EMAIL');
 return{subject,email:email.toLowerCase()};
}
function manifestRecord(runtime,ids,createdAt,status){return{
 version:1,status,environment:'staging',projectId:'atlib-secure-send-stg',database:'secure_send_staging',
 operationId:runtime.operationId,approvalReference:runtime.approvalReference,
 organizationId:ids.organizationId,userId:ids.userId,organizationCreatedAt:createdAt,userCreatedAt:createdAt,
 issuer:ISSUER,canSend:false,createdAt,
};}
function writePreparedManifest(file,record){
 fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
 if(process.platform!=='win32'&&(fs.statSync(path.dirname(file)).mode&0o077)!==0)throw Error('INSECURE_MANIFEST_DIRECTORY');
 const fd=fs.openSync(file,'wx',0o600);try{fs.writeFileSync(fd,JSON.stringify(record,null,2)+'\n',{encoding:'utf8'});fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
 fs.chmodSync(file,0o600);
}
function updateManifest(file,record){
 const temporary=file+'.tmp-'+process.pid;
 const fd=fs.openSync(temporary,'wx',0o600);try{fs.writeFileSync(fd,JSON.stringify(record,null,2)+'\n',{encoding:'utf8'});fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
 try{fs.renameSync(temporary,file);}catch(error){try{fs.unlinkSync(temporary);}catch{}throw error;}
 fs.chmodSync(file,0o600);
}
function readProtectedManifest(file,runtime){
 const stat=fs.statSync(file);if(!stat.isFile()||(process.platform!=='win32'&&(stat.mode&0o077)!==0))throw Error('INSECURE_FIXTURE_MANIFEST');
 let record;try{record=JSON.parse(fs.readFileSync(file,'utf8'));}catch{throw Error('INVALID_FIXTURE_MANIFEST');}
 if(record.version!==1||record.environment!=='staging'||record.projectId!=='atlib-secure-send-stg'||record.database!=='secure_send_staging'||
  record.operationId!==runtime.operationId||record.approvalReference!==runtime.approvalReference||record.issuer!==ISSUER||record.canSend!==false||
  !UUID.test(record.organizationId)||!UUID.test(record.userId)||!Number.isFinite(Date.parse(record.organizationCreatedAt))||
  !Number.isFinite(Date.parse(record.userCreatedAt))||!['PREPARED','COMMIT_OUTCOME_UNKNOWN','COMMITTED','ROLLED_BACK','ROLLBACK_PREPARED','ROLLBACK_COMMIT_OUTCOME_UNKNOWN'].includes(record.status))throw Error('INVALID_FIXTURE_MANIFEST');
 return record;
}
async function readMaskedLine(prompt,stdin=process.stdin,stdout=process.stdout){
 if(!stdin.isTTY||!stdout.isTTY||typeof stdin.setRawMode!=='function')throw Error('PROTECTED_TTY_REQUIRED');
 stdout.write(prompt);stdin.setEncoding('utf8');stdin.setRawMode(true);stdin.resume();
 return new Promise((resolve,reject)=>{let value='';const finish=(error)=>{stdin.off('data',onData);stdin.setRawMode(false);stdin.pause();stdout.write('\n');error?reject(error):resolve(value);};
  const onData=chunk=>{for(const char of chunk){if(char==='\r'||char==='\n')return finish();if(char==='\u0003')return finish(Error('INPUT_CANCELLED'));if(char==='\b'||char==='\u007f'){value=value.slice(0,-1);continue;}if(char>=' '&&value.length<512)value+=char;}};stdin.on('data',onData);
 });
}
async function assertTarget(client,expectedDatabase,expectedRole){
 const row=(await client.query("SELECT current_database() AS database,current_user AS role,current_setting('server_version_num')::int AS version,current_setting('transaction_read_only') AS read_only")).rows[0];
 if(row.database!==expectedDatabase||row.role!==expectedRole||Number(row.version)<170000||Number(row.version)>=180000)throw Error('INVALID_DATABASE_TARGET');
}
async function preflightRollbackTarget(client,runtime){
 let begun=false;try{await client.query('BEGIN READ ONLY');begun=true;await assertTarget(client,'secure_send_staging',runtime.dbRole);await client.query('ROLLBACK');begun=false;}
 catch(error){if(begun){try{await client.query('ROLLBACK');}catch{}}throw error;}
}
async function assertAbsent(client,ids,identity){
 const row=(await client.query(`SELECT
  (SELECT count(*)::int FROM organizations WHERE id=$1) AS organizations,
  (SELECT count(*)::int FROM users WHERE id=$2) AS users,
  (SELECT count(*)::int FROM memberships WHERE organization_id=$1 OR user_id=$2) AS memberships,
  (SELECT count(*)::int FROM user_identities WHERE issuer=$3 AND subject=$4 OR user_id=$2) AS identities`,[ids.organizationId,ids.userId,ISSUER,identity.subject])).rows[0];
 if(Object.values(row).some(value=>Number(value)!==0))throw Error('FIXTURE_TARGET_NOT_EMPTY');
}
async function registerCommercialIdentityFixture(client,input){
 const {runtime,ids,createdAt,identity}=input;let phase='before-transaction';
 if(!UUID.test(ids.organizationId)||!UUID.test(ids.userId)||!Number.isFinite(Date.parse(createdAt)))throw Error('INVALID_FIXTURE_PROVENANCE');
 try{
  await client.query('BEGIN READ ONLY');phase='read-only';await assertTarget(client,'secure_send_staging',runtime.dbRole);await assertAbsent(client,ids,identity);await client.query('ROLLBACK');phase='before-transaction';
  await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');phase='write-transaction';
  await client.query("SET LOCAL lock_timeout='5s'");await client.query("SET LOCAL statement_timeout='60s'");
  await assertTarget(client,'secure_send_staging',runtime.dbRole);
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('send-usage:'||$1,0))",[ids.organizationId]);
  await assertAbsent(client,ids,identity);
  await client.query("INSERT INTO organizations(id,name,status,created_at) VALUES($1,$2,'active',$3)",[ids.organizationId,'Secure Send SSO fixture '+runtime.operationId.slice(0,8),createdAt]);
  await client.query('SELECT id FROM organizations WHERE id=$1 FOR UPDATE',[ids.organizationId]);
  await client.query("INSERT INTO users(id,status,created_at) VALUES($1,'active',$2)",[ids.userId,createdAt]);
  await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[ids.userId]);
  await client.query('INSERT INTO user_identities(issuer,subject,user_id,email) VALUES($1,$2,$3,$4)',[ISSUER,identity.subject,ids.userId,identity.email]);
  await client.query("INSERT INTO memberships(organization_id,user_id,role,status,can_send) VALUES($1,$2,'member','active',false)",[ids.organizationId,ids.userId]);
  const verified=(await client.query(`SELECT count(*)::int AS count,bool_and(o.status='active' AND u.status='active' AND m.status='active' AND m.can_send=false) AS valid
   FROM organizations o JOIN memberships m ON m.organization_id=o.id JOIN users u ON u.id=m.user_id JOIN user_identities i ON i.user_id=u.id
   WHERE o.id=$1 AND u.id=$2 AND i.issuer=$3 AND i.subject=$4`,[ids.organizationId,ids.userId,ISSUER,identity.subject])).rows[0];
  if(Number(verified.count)!==1||verified.valid!==true)throw Error('FIXTURE_POSTCONDITION_FAILED');
  phase='commit-sent';await client.query('COMMIT');phase='committed';
  return{inserted:{organizations:1,users:1,userIdentities:1,memberships:1},canSend:false};
 }catch(error){
  if(phase==='commit-sent')throw Error('COMMIT_OUTCOME_UNKNOWN');
  if(phase==='read-only'||phase==='write-transaction'){try{await client.query('ROLLBACK');}catch{}}
  throw error;
 }
}
function sameInstant(actual,expected){return actual instanceof Date&&actual.toISOString()===new Date(expected).toISOString();}
async function reconcileCommercialIdentityFixture(client,input){
 const {runtime,manifest,identity}=input;let begun=false;
 try{
  await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY');begun=true;
  await client.query("SET LOCAL lock_timeout='5s'");await client.query("SET LOCAL statement_timeout='30s'");
  await assertTarget(client,'secure_send_staging',runtime.dbRole);
  const organization=await client.query('SELECT id,name,status,created_at FROM organizations WHERE id=$1',[manifest.organizationId]);
  const user=await client.query('SELECT id,status,created_at FROM users WHERE id=$1',[manifest.userId]);
  const identities=await client.query('SELECT issuer,subject,user_id,email FROM user_identities WHERE (issuer=$1 AND subject=$2) OR user_id=$3',[ISSUER,identity.subject,manifest.userId]);
  const memberships=await client.query('SELECT organization_id,user_id,role,status,can_send FROM memberships WHERE organization_id=$1 OR user_id=$2',[manifest.organizationId,manifest.userId]);
  await client.query('ROLLBACK');begun=false;
  const counts={organizations:organization.rowCount,users:user.rowCount,userIdentities:identities.rowCount,memberships:memberships.rowCount};
  if(Object.values(counts).every(value=>value===0))return{outcome:'ROLLED_BACK',counts};
  const o=organization.rows[0],u=user.rows[0],i=identities.rows[0],m=memberships.rows[0];
  const complete=Object.values(counts).every(value=>value===1)&&o.id===manifest.organizationId&&o.name==='Secure Send SSO fixture '+runtime.operationId.slice(0,8)&&o.status==='active'&&sameInstant(o.created_at,manifest.organizationCreatedAt)&&
   u.id===manifest.userId&&u.status==='active'&&sameInstant(u.created_at,manifest.userCreatedAt)&&i.issuer===ISSUER&&i.subject===identity.subject&&i.user_id===manifest.userId&&i.email===identity.email&&
   m.organization_id===manifest.organizationId&&m.user_id===manifest.userId&&m.role==='member'&&m.status==='active'&&m.can_send===false;
  if(!complete)throw Error('RECONCILIATION_STOP');
  return{outcome:'COMMITTED',counts};
 }catch(error){if(begun){try{await client.query('ROLLBACK');}catch{}}if(error.message==='RECONCILIATION_STOP')throw error;throw Error('RECONCILIATION_STOP');}
}
async function executeRegistration({env=process.env,readSecret=readMaskedLine,createPool=options=>new Pool(options),writePrepared=writePreparedManifest,writeFinal=updateManifest,now=()=>new Date(),randomUUID=crypto.randomUUID}={}){
 const runtime=validateRuntime(env),identity=validateProtectedIdentity(await readSecret('Google Subject: '),await readSecret('Identity email: '));
 const ids={organizationId:randomUUID(),userId:randomUUID()},createdAt=now().toISOString();
 const prepared=manifestRecord(runtime,ids,createdAt,'PREPARED');writePrepared(runtime.manifestPath,prepared);
 const pool=createPool({connectionString:runtime.connectionString,max:1,connectionTimeoutMillis:5000});let committed=false;
 try{const client=await pool.connect();try{const result=await registerCommercialIdentityFixture(client,{runtime,ids,createdAt,identity});committed=true;
    try{writeFinal(runtime.manifestPath,{...prepared,status:'COMMITTED'});}catch{return{status:'COMMITTED_MANIFEST_RECOVERY_REQUIRED',counts:result.inserted,canSend:false};}
    return{status:'COMMITTED',counts:result.inserted,canSend:false};
   }finally{client.release();}}
 catch(error){if(error.message==='COMMIT_OUTCOME_UNKNOWN'){
    try{writeFinal(runtime.manifestPath,{...prepared,status:'COMMIT_OUTCOME_UNKNOWN'});}catch{}
    return{status:'COMMIT_OUTCOME_UNKNOWN'};
   }
   if(!committed){try{writeFinal(runtime.manifestPath,{...prepared,status:'ROLLED_BACK'});}catch{}}throw error;}
 finally{await pool.end();}
}
async function executeReconciliation({env=process.env,readSecret=readMaskedLine,createPool=options=>new Pool(options),readManifest=readProtectedManifest,writeFinal=updateManifest}={}){
 const runtime=validateRuntime(env),manifest=readManifest(runtime.manifestPath,runtime),identity=validateProtectedIdentity(await readSecret('Google Subject: '),await readSecret('Identity email: '));
 if(!['PREPARED','COMMIT_OUTCOME_UNKNOWN'].includes(manifest.status))return{status:'STOP',reason:'RECONCILIATION_NOT_ALLOWED'};
 const pool=createPool({connectionString:runtime.connectionString,max:1,connectionTimeoutMillis:5000});
 try{const client=await pool.connect();try{const result=await reconcileCommercialIdentityFixture(client,{runtime,manifest,identity});
    const status=result.outcome==='COMMITTED'?'COMMITTED':'ROLLED_BACK';
    try{writeFinal(runtime.manifestPath,{...manifest,status});}catch{return{status:'RECONCILIATION_MANIFEST_RECOVERY_REQUIRED',outcome:result.outcome,counts:result.counts};}
    return{status,outcome:result.outcome,counts:result.counts};
   }finally{client.release();}}
 catch{return{status:'STOP',reason:'RECONCILIATION_STOP'};}finally{await pool.end();}
}
async function reconcileRollbackOutcome(client,{runtime,manifest,subject}){
 let begun=false;try{
  await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY');begun=true;await client.query("SET LOCAL statement_timeout='30s'");await assertTarget(client,'secure_send_staging',runtime.dbRole);
  const organization=await client.query('SELECT id,name,status,created_at FROM organizations WHERE id=$1',[manifest.organizationId]);
  const user=await client.query('SELECT id,status,created_at FROM users WHERE id=$1',[manifest.userId]);
  const identities=await client.query('SELECT issuer,subject,user_id FROM user_identities WHERE (issuer=$1 AND subject=$2) OR user_id=$3',[ISSUER,subject,manifest.userId]);
  const memberships=await client.query('SELECT organization_id,user_id,role,status,can_send FROM memberships WHERE organization_id=$1 OR user_id=$2',[manifest.organizationId,manifest.userId]);
  await client.query('ROLLBACK');begun=false;
  const counts={organizations:organization.rowCount,users:user.rowCount,userIdentities:identities.rowCount,memberships:memberships.rowCount};
  if(Object.values(counts).every(value=>value===0))return{outcome:'ROLLED_BACK',counts};
  const o=organization.rows[0],u=user.rows[0],i=identities.rows[0],m=memberships.rows[0];
  const complete=Object.values(counts).every(value=>value===1)&&o.id===manifest.organizationId&&o.name==='Secure Send SSO fixture '+runtime.operationId.slice(0,8)&&o.status==='active'&&sameInstant(o.created_at,manifest.organizationCreatedAt)&&
   u.id===manifest.userId&&u.status==='active'&&sameInstant(u.created_at,manifest.userCreatedAt)&&i.issuer===ISSUER&&i.subject===subject&&i.user_id===manifest.userId&&
   m.organization_id===manifest.organizationId&&m.user_id===manifest.userId&&m.role==='member'&&m.status==='active'&&m.can_send===false;
  if(!complete)throw Error('ROLLBACK_RECONCILIATION_STOP');return{outcome:'COMMITTED',counts};
 }catch(error){if(begun){try{await client.query('ROLLBACK');}catch{}}if(error.message==='ROLLBACK_RECONCILIATION_STOP')throw error;throw Error('ROLLBACK_RECONCILIATION_STOP');}
}
async function executeRollback({env=process.env,readSecret=readMaskedLine,createPool=options=>new Pool(options),readManifest=readProtectedManifest,writeFinal=updateManifest}={}){
 const runtime=validateRuntime(env),manifest=readManifest(runtime.manifestPath,runtime);if(manifest.status!=='COMMITTED')return{status:'STOP',reason:'ROLLBACK_NOT_ALLOWED'};
 const subject=await readSecret('Google Subject: ');if(!/^[0-9]{1,255}$/.test(subject))throw Error('INVALID_GOOGLE_SUBJECT');
 writeFinal(runtime.manifestPath,{...manifest,status:'ROLLBACK_PREPARED'});
 const pool=createPool({connectionString:runtime.connectionString,max:1,connectionTimeoutMillis:5000});
 try{const client=await pool.connect();try{await preflightRollbackTarget(client,runtime);const result=await rollbackCommercialIdentityFixture(client,{organizationId:manifest.organizationId,userId:manifest.userId,issuer:ISSUER,subject,organizationCreatedAt:manifest.organizationCreatedAt,userCreatedAt:manifest.userCreatedAt});
    try{writeFinal(runtime.manifestPath,{...manifest,status:'ROLLED_BACK'});}catch{return{status:'ROLLBACK_MANIFEST_RECOVERY_REQUIRED',counts:result.deleted};}
    return{status:'ROLLED_BACK',counts:result.deleted};
   }finally{client.release();}}
 catch(error){if(error.message==='ROLLBACK_COMMIT_OUTCOME_UNKNOWN'){try{writeFinal(runtime.manifestPath,{...manifest,status:'ROLLBACK_COMMIT_OUTCOME_UNKNOWN'});}catch{}return{status:'ROLLBACK_COMMIT_OUTCOME_UNKNOWN'};}
   try{writeFinal(runtime.manifestPath,{...manifest,status:'COMMITTED'});}catch{}throw error;
 }finally{await pool.end();}
}
async function executeRollbackReconciliation({env=process.env,readSecret=readMaskedLine,createPool=options=>new Pool(options),readManifest=readProtectedManifest,writeFinal=updateManifest}={}){
 const runtime=validateRuntime(env),manifest=readManifest(runtime.manifestPath,runtime);if(!['ROLLBACK_PREPARED','ROLLBACK_COMMIT_OUTCOME_UNKNOWN'].includes(manifest.status))return{status:'STOP',reason:'ROLLBACK_RECONCILIATION_NOT_ALLOWED'};
 const subject=await readSecret('Google Subject: ');if(!/^[0-9]{1,255}$/.test(subject))throw Error('INVALID_GOOGLE_SUBJECT');
 const pool=createPool({connectionString:runtime.connectionString,max:1,connectionTimeoutMillis:5000});
 try{const client=await pool.connect();try{const result=await reconcileRollbackOutcome(client,{runtime,manifest,subject});const status=result.outcome==='ROLLED_BACK'?'ROLLED_BACK':'COMMITTED';
    try{writeFinal(runtime.manifestPath,{...manifest,status});}catch{return{status:'ROLLBACK_RECONCILIATION_MANIFEST_RECOVERY_REQUIRED',outcome:result.outcome,counts:result.counts};}
    return{status,outcome:result.outcome,counts:result.counts};
   }finally{client.release();}}
 catch{return{status:'STOP',reason:'ROLLBACK_RECONCILIATION_STOP'};}finally{await pool.end();}
}
const action=process.env.SECURE_SEND_FIXTURE_ACTION;
const command=action==='reconcile'?executeReconciliation:action==='rollback'?executeRollback:action==='rollback-reconcile'?executeRollbackReconciliation:executeRegistration;
if(require.main===module)command().then(result=>process.stdout.write(JSON.stringify(result)+'\n')).catch(error=>{
 const safe=/^[A-Z0-9_:]+$/.test(error.message)?error.message:'REGISTRATION_FAILED';process.stdout.write(JSON.stringify({status:'ERROR',reason:safe})+'\n');process.exitCode=1;
});
module.exports={ISSUER,validateRuntime,validateProtectedIdentity,manifestRecord,writePreparedManifest,updateManifest,readProtectedManifest,registerCommercialIdentityFixture,reconcileCommercialIdentityFixture,reconcileRollbackOutcome,executeRegistration,executeReconciliation,executeRollback,executeRollbackReconciliation,readMaskedLine};
