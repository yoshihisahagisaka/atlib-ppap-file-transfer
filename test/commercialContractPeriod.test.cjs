'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {contractLocalDate,contractAnniversaryAt,contractPeriod,validateContractPeriod}=require('../dist/domain/commercialContractPeriod');
const at=s=>Date.parse(s);
const initial={bindingId:'binding-1',sequence:1,anchorLocalDate:'2026-12-13',initialCapturedAt:at('2026-12-13T15:30:00+09:00'),confirmedEndsAt:at('2027-01-13T00:00:00+09:00')};
test('JST date crosses at 15:00 UTC',()=>{
 assert.equal(contractLocalDate(at('2026-12-12T14:59:59.999Z')),'2026-12-12');
 assert.equal(contractLocalDate(at('2026-12-12T15:00:00Z')),'2026-12-13');
});
test('initial period starts at capture, ends at confirmed anniversary',()=>{
 const p=contractPeriod(initial);assert.equal(p.startsAt,initial.initialCapturedAt);assert.equal(p.endsAt,initial.confirmedEndsAt);assert.equal(p.periodId,'contract:binding-1:1');
});
test('renewal periods are contiguous and anchored, not fixed 30-day intervals',()=>{
 const first=contractPeriod(initial);
 const next=contractPeriod({...initial,sequence:2,confirmedEndsAt:at('2027-02-13T00:00:00+09:00')});
 const third=contractPeriod({...initial,sequence:3,confirmedEndsAt:at('2027-03-13T00:00:00+09:00')});
 assert.equal(first.endsAt,next.startsAt);assert.equal(next.endsAt,third.startsAt);assert.equal((next.endsAt-next.startsAt)/86400000,31);assert.equal((third.endsAt-third.startsAt)/86400000,28);
});
test('leap-year February and anchors 1–28 remain calendar based',()=>{
 for(let day=1;day<=28;day++){const d=String(day).padStart(2,'0');assert.equal(contractAnniversaryAt(`2028-01-${d}`,1),at(`2028-02-${d}T00:00:00+09:00`));}
 assert.equal((contractAnniversaryAt('2028-02-28',1)-contractAnniversaryAt('2028-02-28',0))/86400000,29);
});
test('SSG010 simulator: 29/30/31 anchors clamp February and restore original day',()=>{
 const cases=[['2027-01-29',['2027-02-28','2027-03-29','2027-04-29']],['2027-01-30',['2027-02-28','2027-03-30','2027-04-30']],['2027-01-31',['2027-02-28','2027-03-31','2027-04-30','2027-05-31']],['2028-01-31',['2028-02-29','2028-03-31','2028-04-30']]];
 for(const [anchor, dates] of cases) for(const [i,date] of dates.entries())assert.equal(contractAnniversaryAt(anchor,i+1),at(`${date}T00:00:00+09:00`));
});
test('SSG010 simulator: leap-year restoration and following common year',()=>{
 for(const [day,date] of [[29,'2028-02-29'],[30,'2028-02-29'],[31,'2028-02-29']])assert.equal(contractAnniversaryAt(`2027-01-${day}`,13),at(`${date}T00:00:00+09:00`));
 assert.equal(contractAnniversaryAt('2028-01-31',13),at('2029-02-28T00:00:00+09:00'));
 assert.equal(contractAnniversaryAt('2028-01-31',14),at('2029-03-31T00:00:00+09:00'));
});
test('late-month contract periods stay contiguous, preserve anchor and reject drift',()=>{
 const x={...initial,anchorLocalDate:'2027-01-31',initialCapturedAt:at('2027-01-31T12:00:00+09:00'),confirmedEndsAt:at('2027-02-28T00:00:00+09:00')};
 const p=contractPeriod(x),q=contractPeriod({...x,sequence:2,confirmedEndsAt:at('2027-03-31T00:00:00+09:00')});
 assert.equal(p.endsAt,q.startsAt);assert.equal(q.anchorLocalDate,'2027-01-31');
 assert.throws(()=>contractPeriod({...x,sequence:2,confirmedEndsAt:at('2027-03-28T00:00:00+09:00')}),/CONTRACT_PERIOD_BOUNDARY_MISMATCH/);
});
test('invalid calendar dates and offset rejected',()=>{
 for(const d of ['2026-02-29','2026-04-31','2026-13-01','2026-1-01','2026-12-00'])assert.throws(()=>contractAnniversaryAt(d,0),/INVALID_CONTRACT_DATE/);
 for(const n of [-1,1.5,Infinity,Number.MAX_SAFE_INTEGER])assert.throws(()=>contractAnniversaryAt('2026-12-13',n));
});
test('provider-boundary mismatch and wrong first anchor rejected',()=>{
 assert.throws(()=>contractPeriod({...initial,confirmedEndsAt:initial.confirmedEndsAt+1}),/CONTRACT_PERIOD_BOUNDARY_MISMATCH/);
 assert.throws(()=>contractPeriod({...initial,initialCapturedAt:at('2026-12-14T00:00:00+09:00')}),/CONTRACT_ANCHOR_MISMATCH/);
});
test('persisted period validation rejects altered boundaries and IDs',()=>{
 const p=contractPeriod(initial);assert.deepEqual(validateContractPeriod(p),p);
 for(const patch of [{periodId:'contract:other:1'},{startsAt:p.startsAt+1},{endsAt:p.endsAt+1}])assert.throws(()=>validateContractPeriod({...p,...patch}));
});
