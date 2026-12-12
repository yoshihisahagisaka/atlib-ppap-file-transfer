'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),cp=require('node:child_process');
const root=path.resolve(__dirname,'../..'),manifest=JSON.parse(fs.readFileSync(path.join(root,'docs/secure-send-commercial-admin-migration-manifest.phase4c.json'),'utf8'));
function stop(code){throw new Error(code);}
if(manifest.status!=='FORMAL_CANDIDATE_NOT_APPROVED_FOR_REAL_DATABASE'||manifest.entries.length!==1||manifest.requiredExistingLedger.length!==12)stop('MANIFEST_SCOPE_INVALID');
const entry=manifest.entries[0];if(entry.ledgerName!=='014_commercial_admin_dashboard_costs.sql'||entry.path!=='docs/commercial-admin-dashboard-costs.phase4c.draft.sql')stop('ENTRY_INVALID');
const full=path.resolve(root,entry.path);if(!full.startsWith(root+path.sep)||full.includes(`${path.sep}migrations${path.sep}`))stop('SHARED_RUNNER_PATH_FORBIDDEN');
const bytes=fs.readFileSync(full),sha=crypto.createHash('sha256').update(bytes).digest('hex'),blob=cp.execFileSync('git',['hash-object','--no-filters',entry.path],{cwd:root,encoding:'utf8'}).trim();
if(bytes.length!==entry.bytes||sha!==entry.sha256||blob!==entry.gitBlob)stop('MANIFEST_MISMATCH');
if(fs.readdirSync(path.join(root,'migrations')).some(name=>/^014_/.test(name)))stop('COMMERCIAL_MIGRATION_IN_SHARED_RUNNER');
console.log(JSON.stringify({status:'PASS',ledgerName:entry.ledgerName,sha256:sha,sharedRunner:'isolated'}));
