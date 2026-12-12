'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const root=path.resolve(__dirname,'..');

test('Phase 3-A schema stays outside migrations and models tenant-qualified immutable history',()=>{
  const relative='docs/commercial-admin-billing-schema.phase3a.draft.sql';
  const sql=fs.readFileSync(path.join(root,relative),'utf8');
  const manifest=fs.readFileSync(path.join(root,'docs/secure-send-validation-migration-manifest-20261018.json'),'utf8');
  assert.equal(manifest.includes(relative),false);
  assert.match(sql,/REVIEW CANDIDATE ONLY/);assert.match(sql,/PRIMARY KEY \(organization_id,revision\)/);
  assert.match(sql,/FOREIGN KEY \(organization_id,contract_revision\)/);
  assert.match(sql,/commercial_contract_revisions_monotonic/);assert.doesNotMatch(sql,/EXCLUDE USING gist|CREATE EXTENSION btree_gist/);
  assert.match(sql,/full_month_capacity_bytes=contracted_sender_seats\*5000000000/);
  assert.match(sql,/commercial_contract_revisions_append_only/);assert.match(sql,/commercial_billing_statements_state_guard/);
  assert.match(sql,/commercial_billing_lines_preview_only/);assert.match(sql,/commercial_billing_statements_preview_insert/);
  assert.match(sql,/canonical_payload/);assert.match(sql,/source_order_id,source_revision/);
  assert.doesNotMatch(sql,/GRANT .* TO send_runtime/i);
});

test('staff candidate is independent, unmounted and safely renders explicit read-only data',()=>{
 const html=fs.readFileSync(path.join(root,'public/commercial-staff-candidate/index.html'),'utf8');
 const js=fs.readFileSync(path.join(root,'public/commercial-staff-candidate/staff.js'),'utf8');
 const upload=fs.readFileSync(path.join(root,'src/upload-server.ts'),'utf8');
 assert.match(html,/Content-Security-Policy/);assert.match(js,/textContent/);assert.doesNotMatch(js,/innerHTML|document\.write/);
 assert.equal(upload.includes('commercial-staff-candidate'),false);
});

test('Phase 3-C write lane and ACL stay unmounted and outside the fixed migration ledger',()=>{
 const manifest=fs.readFileSync(path.join(root,'docs/secure-send-validation-migration-manifest-20261018.json'),'utf8');
 const server=fs.readFileSync(path.join(root,'src/upload-server.ts'),'utf8');
 const acl=fs.readFileSync(path.join(root,'docs/commercial-admin-write-acl.phase3c.draft.sql'),'utf8');
 for(const name of ['commercial-admin-write-acl.phase3c.draft.sql','commercial-admin-billing-schema.phase3a.draft.sql'])assert.equal(manifest.includes(name),false);
 assert.equal(server.includes('commercialAdministrationRoutes'),false);assert.match(acl,/REVOKE ALL/);
 assert.doesNotMatch(acl,/GRANT .*DELETE|GRANT .*TRUNCATE|GRANT .*user_identities.*commercial_customer_admin_writer/i);
});

test('management UI candidate is unmounted, responsive, CSP restricted and uses safe DOM construction',()=>{
  const html=fs.readFileSync(path.join(root,'public/commercial-management-candidate/index.html'),'utf8');
  const js=fs.readFileSync(path.join(root,'public/commercial-management-candidate/management.js'),'utf8');
  const css=fs.readFileSync(path.join(root,'public/commercial-management-candidate/management.css'),'utf8');
  const server=fs.readFileSync(path.join(root,'src/upload-server.ts'),'utf8');
  assert.match(html,/Content-Security-Policy/);assert.match(html,/connect-src 'self'/);assert.doesNotMatch(html,/<script(?![^>]*src=)/);
  assert.match(js,/textContent/);assert.doesNotMatch(js,/innerHTML|insertAdjacentHTML|document\.write/);
  assert.match(css,/@media\(max-width:540px\)/);assert.equal(server.includes('commercial-management-candidate'),false);
});
