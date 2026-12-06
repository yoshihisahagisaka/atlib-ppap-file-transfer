'use strict';

const fs=require('node:fs'),path=require('node:path');
const {Pool}=require('pg');
// The operational runner uses a fixed Git SHA and its verified `npm run build`
// output. Loading dist also avoids relying on experimental TypeScript loaders.
const {CommercialUsageService}=require('../../dist/services/commercialUsageService.js');
const {PgCommercialUsageStore}=require('../../dist/services/pgCommercialUsageStore.js');
const {canActivateSender}=require('../../dist/domain/tenantAuthorization.js');
const {validateRuntime:validateIdentityRuntime,readProtectedManifest,updateManifest}=require('./commercial-identity-fixture-register.cjs');

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STATES=['PREPARED','ALLOWANCE_OUTCOME_UNKNOWN','ALLOWANCE_COMMITTED','ACTIVATION_COMMIT_OUTCOME_UNKNOWN','ACTIVE','STOP_COMMIT_OUTCOME_UNKNOWN','STOPPED'];
const EXACT={projectId:'atlib-secure-send-stg',database:'secure_send_staging',role:'send_migrator'};
function fail(code){throw Error(code);}
function required(v,name,max=512){if(typeof v!=='string'||!v||v.length>max)fail('INVALID_'+name);return v;}
function same(a,b){const canonical=v=>Array.isArray(v)?'['+v.map(canonical)+']':v&&typeof v==='object'?'{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}':JSON.stringify(v);return canonical(a)===canonical(b);}
function protectedJson(file){const full=path.resolve(required(file,'FILE'));const stat=fs.statSync(full);if(!stat.isFile()||(process.platform!=='win32'&&(stat.mode&0o077)!==0))fail('INSECURE_PROTECTED_FILE');let value;try{value=JSON.parse(fs.readFileSync(full,'utf8'));}catch{fail('INVALID_PROTECTED_FILE');}return{full,value};}
function validateSnapshot(value,fixture,runtime){
 if(value.version!==1||value.environment!=='staging'||value.projectId!==EXACT.projectId||value.database!==EXACT.database||value.dbRole!==EXACT.role)fail('INVALID_STAGING_TARGET');
 for(const key of ['operationId','approvalReference','organizationId','userId','periodId','sourceOrderId','planId','planVersion'])required(value[key],key.toUpperCase(),200);
 if(value.operationId!==fixture.operationId||value.approvalReference!==fixture.approvalReference||value.organizationId!==fixture.organizationId||value.userId!==fixture.userId)fail('FIXTURE_SCOPE_MISMATCH');
 if(!UUID.test(value.operationId)||!UUID.test(value.organizationId)||!UUID.test(value.userId))fail('INVALID_UUID');
 if(value.contractedSenders!==1||value.senderLimit!==1||value.baseQuotaBytes!==5_000_000_000||value.warningPercent!==80||value.retentionDays!==7||value.sendingEnabled!==true||value.countingMode!=='received_bytes'||!Number.isSafeInteger(value.sourceRevision)||value.sourceRevision<1)fail('UNAPPROVED_FIXED_POLICY');
 for(const key of ['startsAt','endsAt','effectiveAt','maxFileBytes','reservationTtlMs','downloadWindowMs','downloadAlertBytes'])if(!Number.isSafeInteger(value[key])||value[key]<=0)fail('MISSING_APPROVED_'+key.toUpperCase());
 if(value.startsAt>=value.endsAt||value.effectiveAt<value.startsAt||value.effectiveAt>=value.endsAt||value.maxFileBytes>value.baseQuotaBytes)fail('INVALID_APPROVED_POLICY');
 return value;
}
function validateRuntime(env){
 const base=validateIdentityRuntime(env);if(base.dbRole!==EXACT.role)fail('INVALID_DB_ROLE');
 const snapshot=protectedJson(env.SECURE_SEND_USAGE_SNAPSHOT_PATH),result=path.resolve(required(env.SECURE_SEND_USAGE_MANIFEST_PATH,'USAGE_MANIFEST_PATH'));
 if(snapshot.full===result)fail('MANIFEST_PATH_CONFLICT');return{...base,snapshotPath:snapshot.full,resultPath:result,snapshot:snapshot.value};
}
function readUsageManifest(file,runtime){const {value}=protectedJson(file),s=runtime.snapshot;if(value.version!==1||!STATES.includes(value.status)||['operationId','approvalReference','organizationId','userId','periodId','sourceOrderId','sourceRevision','planId','planVersion'].some(k=>value[k]!==s[k]))fail('INVALID_USAGE_MANIFEST');return value;}
function writeNew(file,value){fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});const fd=fs.openSync(file,'wx',0o600);try{fs.writeFileSync(fd,JSON.stringify(value,null,2)+'\n');fs.fsyncSync(fd);}finally{fs.closeSync(fd);}fs.chmodSync(file,0o600);}
async function assertTarget(c){const r=(await c.query("SELECT current_database() database,current_user role,current_setting('server_version_num')::int version")).rows[0];if(r.database!==EXACT.database||r.role!==EXACT.role||Number(r.version)<170000||Number(r.version)>=180000)fail('INVALID_DATABASE_TARGET');}
async function inspect(c,s,fixture){
 const q=await c.query(`SELECT o.status organization_status,o.created_at organization_created_at,u.status user_status,u.created_at user_created_at,
  m.role,m.status membership_status,m.can_send,
  (SELECT count(*)::int FROM memberships mx JOIN users ux ON ux.id=mx.user_id WHERE mx.organization_id=o.id AND mx.status='active' AND ux.status='active' AND mx.can_send) active_senders,
  (SELECT count(*)::int FROM memberships mx WHERE mx.organization_id=o.id) organization_memberships,
  (SELECT count(*)::int FROM memberships mx WHERE mx.user_id=u.id) user_memberships
 FROM organizations o JOIN memberships m ON m.organization_id=o.id JOIN users u ON u.id=m.user_id
 WHERE o.id=$1 AND u.id=$2`,[s.organizationId,s.userId]);
 if(q.rowCount!==1)fail('FIXTURE_NOT_FOUND');const r=q.rows[0];
 if(r.organization_status!=='active'||r.user_status!=='active'||r.role!=='member'||r.membership_status!=='active'||r.organization_memberships!==1||r.user_memberships!==1||new Date(r.organization_created_at).toISOString()!==fixture.organizationCreatedAt||new Date(r.user_created_at).toISOString()!==fixture.userCreatedAt)fail('FIXTURE_PRECONDITION_FAILED');
 const period=(await c.query('SELECT allowance,consumed_bytes::text,reserved_bytes::text,extra_bytes::text FROM send_usage_periods WHERE organization_id=$1 AND period_id=$2',[s.organizationId,s.periodId])).rows;
 const event=(await c.query('SELECT payload FROM send_usage_events WHERE organization_id=$1 AND period_id=$2 AND event_id=$3',[s.organizationId,s.periodId,`allowance:${s.sourceOrderId}:${s.sourceRevision}`])).rows;
 const assignment=(await c.query('SELECT plan_id,version FROM organization_plan_assignments WHERE organization_id=$1',[s.organizationId])).rows;
 const audit=(await c.query("SELECT detail FROM audit_logs WHERE event='commercial_fixture_sender_state' AND detail->>'operationId'=$1 ORDER BY created_at",[s.operationId])).rows;
 return{...r,period,event,assignment,audit};
}
function allowance(s){return{organizationId:s.organizationId,periodId:s.periodId,startsAt:s.startsAt,endsAt:s.endsAt,contractedSenders:s.contractedSenders,baseQuotaBytes:s.baseQuotaBytes,sourceOrderId:s.sourceOrderId,sourceRevision:s.sourceRevision,effectiveAt:s.effectiveAt,sendingEnabled:s.sendingEnabled,plan:{id:s.planId,version:s.planVersion,bytesPerContractedSender:5_000_000_000,maxFileBytes:s.maxFileBytes,warningPercent:80,reservationTtlMs:s.reservationTtlMs,retentionDays:7,downloadWindowMs:s.downloadWindowMs,downloadAlertBytes:s.downloadAlertBytes,countingMode:'received_bytes'}};}
function exactAllowance(state,s,requireUnused=true){if(state.period.length!==1||state.event.length!==1)return false;const p=state.period[0],e=state.event[0],usageValid=['consumed_bytes','reserved_bytes','extra_bytes'].every(k=>/^\d+$/.test(String(p[k])));return usageValid&&(!requireUnused||(p.consumed_bytes==='0'&&p.reserved_bytes==='0'&&p.extra_bytes==='0'))&&same(p.allowance,allowance(s))&&e.payload?.kind==='allowance_applied'&&same(e.payload?.data,allowance(s));}
async function applyApprovedAllowance(pool,s){const service=new CommercialUsageService(new PgCommercialUsageStore(pool),{now:()=>Date.now(),newId:()=>{fail('UNUSED_ID');},transfer:async()=>null,metadata:async()=>null,deleteGeneration:async()=>{},uploadClosed:async()=>false});await service.applyAllowance({actorId:s.operationId,permissions:['allowance:apply']},allowance(s));}
async function setSender(c,s,enabled){let phase='before';try{await c.query('BEGIN ISOLATION LEVEL SERIALIZABLE');phase='transaction';await assertTarget(c);await c.query("SELECT pg_advisory_xact_lock(hashtextextended('send-usage:'||$1,0))",[s.organizationId]);
  const org=await c.query("SELECT id FROM organizations WHERE id=$1 AND status='active' FOR UPDATE",[s.organizationId]);const member=await c.query("SELECT m.can_send FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.organization_id=$1 AND m.user_id=$2 AND m.status='active' AND u.status='active' FOR UPDATE OF m,u",[s.organizationId,s.userId]);if(org.rowCount!==1||member.rowCount!==1)fail('FIXTURE_PRECONDITION_FAILED');
  const count=Number((await c.query("SELECT count(*)::int n FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.organization_id=$1 AND m.status='active' AND u.status='active' AND m.can_send",[s.organizationId])).rows[0].n);
  const persisted={period:(await c.query('SELECT allowance,consumed_bytes::text,reserved_bytes::text,extra_bytes::text FROM send_usage_periods WHERE organization_id=$1 AND period_id=$2 FOR UPDATE',[s.organizationId,s.periodId])).rows,event:(await c.query('SELECT payload FROM send_usage_events WHERE organization_id=$1 AND period_id=$2 AND event_id=$3',[s.organizationId,s.periodId,`allowance:${s.sourceOrderId}:${s.sourceRevision}`])).rows};
  // Activation starts from an unused fixture. Stop must remain available after
  // real usage and preserves all usage/history rows.
  if(!exactAllowance(persisted,s,enabled))fail('ALLOWANCE_NOT_CONFIRMED');
  if(enabled){if(member.rows[0].can_send===true)fail('SENDER_ALREADY_ACTIVE');if(!canActivateSender(count,{planId:s.planId,version:s.planVersion,senderLimit:s.senderLimit}))fail('SENDER_LIMIT_REACHED');
   await c.query('INSERT INTO plan_versions(plan_id,version,sender_limit) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[s.planId,s.planVersion,s.senderLimit]);const plan=(await c.query('SELECT sender_limit FROM plan_versions WHERE plan_id=$1 AND version=$2',[s.planId,s.planVersion])).rows[0];if(Number(plan?.sender_limit)!==s.senderLimit)fail('PLAN_VERSION_CONFLICT');
   await c.query('INSERT INTO organization_plan_assignments(organization_id,plan_id,version) VALUES($1,$2,$3)',[s.organizationId,s.planId,s.planVersion]);
  }else if(member.rows[0].can_send!==true)fail('SENDER_NOT_ACTIVE');
  await c.query('UPDATE memberships SET can_send=$3 WHERE organization_id=$1 AND user_id=$2',[s.organizationId,s.userId,enabled]);
  await c.query("INSERT INTO audit_logs(event,actor,detail) VALUES('commercial_fixture_sender_state',$1,$2)",[s.operationId,JSON.stringify({operationId:s.operationId,organizationId:s.organizationId,userId:s.userId,canSend:enabled,approvalReference:s.approvalReference})]);
  phase='commit-sent';await c.query('COMMIT');phase='committed';return{canSend:enabled,activeSenders:enabled?count+1:count-1};
 }catch(e){if(phase==='commit-sent')fail(enabled?'ACTIVATION_COMMIT_OUTCOME_UNKNOWN':'STOP_COMMIT_OUTCOME_UNKNOWN');if(phase==='transaction')try{await c.query('ROLLBACK');}catch{}throw e;}}
async function reconcile(c,s,fixture){await c.query('BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY');try{await assertTarget(c);const state=await inspect(c,s,fixture);await c.query('ROLLBACK');const a=exactAllowance(state,s,false),unused=exactAllowance(state,s,true),assigned=state.assignment.length===1&&state.assignment[0].plan_id===s.planId&&state.assignment[0].version===s.planVersion;const activated=state.can_send===true&&state.active_senders===1&&assigned&&state.audit.some(x=>x.detail?.canSend===true);const stopped=state.can_send===false&&state.active_senders===0&&assigned&&state.audit.some(x=>x.detail?.canSend===false);if(a&&activated)return'ACTIVE';if(a&&stopped)return'STOPPED';if(unused&&state.can_send===false&&state.active_senders===0&&state.assignment.length===0)return'ALLOWANCE_COMMITTED';if(!a&&state.period.length===0&&state.event.length===0&&state.can_send===false&&state.assignment.length===0)return'PREPARED';fail('RECONCILIATION_STOP');}catch(e){try{await c.query('ROLLBACK');}catch{}throw e;}}
async function execute({env=process.env,createPool=o=>new Pool(o)}={}){const runtime=validateRuntime(env),fixture=readProtectedManifest(runtime.manifestPath,runtime);if(fixture.status!=='COMMITTED')return{status:'STOP',reason:'IDENTITY_FIXTURE_NOT_COMMITTED'};const s=validateSnapshot(runtime.snapshot,fixture,runtime);let manifest;try{manifest=readUsageManifest(runtime.resultPath,runtime);}catch(e){if(e.code!=='ENOENT')throw e;manifest={version:1,status:'PREPARED',...Object.fromEntries(['operationId','approvalReference','organizationId','userId','periodId','sourceOrderId','sourceRevision','planId','planVersion'].map(k=>[k,s[k]]))};writeNew(runtime.resultPath,manifest);}
 const pool=createPool({connectionString:runtime.connectionString,max:2,connectionTimeoutMillis:5000});try{const action=env.SECURE_SEND_USAGE_ACTION||'prepare';if(action==='reconcile'){const c=await pool.connect();try{const status=await reconcile(c,s,fixture);updateManifest(runtime.resultPath,{...manifest,status});return{status};}finally{c.release();}}
  if(action==='prepare'){if(manifest.status!=='PREPARED')return{status:'STOP',reason:'ACTION_NOT_ALLOWED'};try{await applyApprovedAllowance(pool,s);}catch{try{updateManifest(runtime.resultPath,{...manifest,status:'ALLOWANCE_OUTCOME_UNKNOWN'});}catch{}return{status:'ALLOWANCE_OUTCOME_UNKNOWN'};}try{updateManifest(runtime.resultPath,{...manifest,status:'ALLOWANCE_COMMITTED'});return{status:'ALLOWANCE_COMMITTED'};}catch{return{status:'ALLOWANCE_MANIFEST_RECOVERY_REQUIRED'};}}
  if(action==='activate'||action==='stop'){const requiredState=action==='activate'?'ALLOWANCE_COMMITTED':'ACTIVE';if(manifest.status!==requiredState)return{status:'STOP',reason:'ACTION_NOT_ALLOWED'};const c=await pool.connect();try{let status;try{await setSender(c,s,action==='activate');status=action==='activate'?'ACTIVE':'STOPPED';}catch(e){status=e.message.includes('COMMIT_OUTCOME_UNKNOWN')?e.message:null;if(!status)throw e;try{updateManifest(runtime.resultPath,{...manifest,status});}catch{}return{status};}try{updateManifest(runtime.resultPath,{...manifest,status});return{status};}catch{return{status:`${status}_MANIFEST_RECOVERY_REQUIRED`};}}finally{c.release();}}
  return{status:'STOP',reason:'UNKNOWN_ACTION'};
 }finally{await pool.end();}}
if(require.main===module)execute().then(r=>process.stdout.write(JSON.stringify(r)+'\n')).catch(e=>{process.stdout.write(JSON.stringify({status:'ERROR',reason:/^[A-Z0-9_]+$/.test(e.message)?e.message:'PROVISION_FAILED'})+'\n');process.exitCode=1;});
module.exports={validateSnapshot,allowance,exactAllowance,inspect,applyApprovedAllowance,setSender,reconcile,execute};
