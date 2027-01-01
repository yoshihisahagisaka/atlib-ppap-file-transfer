'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const {validateDashboardMonth,dashboardCanonicalSha256,CommercialDashboardService,COST_CATEGORIES}=require('../dist/services/commercialDashboard');
const identity={issuer:'https://cloud.google.com/iap',subject:'accounts.google.com:1'};

test('month and canonical cost input are strict',()=>{
  assert.doesNotThrow(()=>validateDashboardMonth('2026-12',Date.parse('2026-12-12T00:00:00Z')));
  assert.throws(()=>validateDashboardMonth('2027-01',Date.parse('2026-12-12T00:00:00Z')),/FUTURE_MONTH/);
  assert.equal(dashboardCanonicalSha256({b:2,a:1}),dashboardCanonicalSha256({a:1,b:2}));
  assert.equal(dashboardCanonicalSha256({amountYen:'-1200',note:'請求書「12月」',sourceRef:'返金'}),'dbac742097150044e362f4fe943954370df48cae9ddf4199296b819f8951a626');
  assert.equal(COST_CATEGORIES.length,9);
});

test('dashboard preserves unknown/not-applicable and decimal strings',async()=>{
  const queries=[];
  const client={query:async(sql)=>{queries.push(sql);if(sql.includes('commercial_staff_dashboard'))return {rows:[{dashboard:{activeContracts:'0',contractedSenderSeats:'0',estimatedRevenue:'0',actualCount:'0',actualRevenue:'0',unfinalizedContracts:'0',billingExceptions:'0',revenueByChannel:[{channelId:'general',channelName:'一般（直販）',estimated:'0',actual:'0',captured:'0',activeContracts:'0',contractedSenderSeats:'0'},{channelId:'referral',channelName:'紹介',estimated:'0',actual:'0',captured:'0',activeContracts:'0',contractedSenderSeats:'0'}],actualRevenueGeneral:'0',actualRevenueUnSpecial:'0',estimatedRevenueGeneral:'0',estimatedRevenueUnSpecial:'0',usedBytes:'0',reservedBytes:'0',appliedCapacityBytes:'0',usageOrganizations:'0',usageCoverageStatus:'not_applicable',fullMonthCapacityBytes:'0',activeSenders:'0',notifications:'0',costSnapshot:null}}]};return {rows:[]};},release(){}};
  const pool={connect:async()=>client};
  const result=await new CommercialDashboardService(pool,pool,()=>Date.parse('2026-12-12T00:00:00Z')).dashboard(identity,'2026-12');
  assert.deepEqual(result.revenue,{value:'0',status:'not_applicable',coverage:'full'});
  assert.equal(result.channelBreakdown[1].channelId,'referral');
  assert.deepEqual(result.cost,{value:null,status:'unknown',coverage:'none'});
  assert.deepEqual(result.profit,{value:null,status:'unknown',coverage:'none'});
  assert.match(queries[0],/REPEATABLE READ READ ONLY/);
});

test('Phase 4-C assets expose protected UI and exact candidate boundary',()=>{
  const sql=fs.readFileSync('docs/commercial-admin-dashboard-costs.phase4c.draft.sql','utf8');
  assert.match(sql,/FORMAL CANDIDATE ONLY/);assert.match(sql,/staff_principal_permissions/);assert.doesNotMatch(sql,/commercial_staff_permissions/);
  assert.doesNotMatch(sql,/ALTER DEFAULT PRIVILEGES|ON ALL TABLES/);
  const html=fs.readFileSync('public/commercial-staff-candidate/index.html','utf8');assert.match(html,/\/assets\/staff\.css/);assert.match(html,/cost-csv/);assert.match(html,/approved-command-form/);assert.match(html,/billing-corrects-version/);assert.match(html,/billing-csv/);
  const staff=fs.readFileSync('public/commercial-staff-candidate/staff.js','utf8');assert.doesNotThrow(()=>new Function(staff));assert.ok(staff.includes('!/^-?\\d{1,13}$/.test'));assert.match(staff,/crypto\.randomUUID\(\)/);assert.match(staff,/canonicalSha256\(body\)/);assert.match(staff,/pgSha256\(payload\)/);
  const customer=fs.readFileSync('public/commercial-upload/commercial.js','utf8');assert.match(customer,/customer-admin-panel/);assert.match(customer,/api\/customer-admin\/sender-permission/);
  const docker=fs.readFileSync('Dockerfile.staging.admin','utf8');assert.match(docker,/USER node/);assert.match(docker,/dist\/commercial-admin-server\.js/);
});
