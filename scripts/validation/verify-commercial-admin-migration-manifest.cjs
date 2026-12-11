'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),cp=require('node:child_process');
const root=path.resolve(__dirname,'../..'),manifestPath=path.join(root,'docs/secure-send-commercial-admin-migration-manifest.phase4a.json');
const manifest=JSON.parse(fs.readFileSync(manifestPath,'utf8'));
function stop(code){throw new Error(code);}
if(manifest.status!=='FORMAL_CANDIDATE_NOT_APPROVED_FOR_REAL_DATABASE'||manifest.entries.length!==3)stop('MANIFEST_SCOPE_INVALID');
for(const entry of [manifest.roleBootstrap,...manifest.entries]){
 if(entry===manifest.roleBootstrap&&entry.path!=='docs/commercial-admin-role-bootstrap.phase4a.sql')stop('ROLE_BOOTSTRAP_PATH_INVALID');
 if(entry!==manifest.roleBootstrap&&!/^(011|012|013)_[a-z0-9_]+\.sql$/.test(entry.ledgerName))stop('LEDGER_NAME_INVALID');
 const full=path.resolve(root,entry.path);if(!full.startsWith(root+path.sep)||full.includes(`${path.sep}migrations${path.sep}`))stop('SHARED_RUNNER_PATH_FORBIDDEN');
 const bytes=fs.readFileSync(full),sha=crypto.createHash('sha256').update(bytes).digest('hex'),blob=cp.execFileSync('git',['hash-object','--no-filters',entry.path],{cwd:root,encoding:'utf8'}).trim();
 if(bytes.length!==entry.bytes||sha!==entry.sha256||blob!==entry.gitBlob)stop(`MANIFEST_MISMATCH:${entry.ledgerName??'role-bootstrap'}`);
}
const shared=fs.readdirSync(path.join(root,'migrations')).filter(name=>name.endsWith('.sql'));
if(shared.some(name=>/^(011|012|013)_/.test(name)))stop('COMMERCIAL_MIGRATION_IN_SHARED_RUNNER');
console.log(JSON.stringify({status:'PASS',entries:manifest.entries.map(({ledgerName,sha256})=>({ledgerName,sha256})),sharedRunner:'isolated'}));

