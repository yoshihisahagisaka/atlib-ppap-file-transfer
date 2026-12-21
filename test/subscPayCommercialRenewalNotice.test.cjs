const {test}=require('node:test');
const assert=require('node:assert/strict');
const {parseSubscPayRenewalNotice:parse}=require('../dist/lib/subscPayCommercialRenewalNotice.js');
const good='gid=123&rst=1&cod=Demo1&acid=456&am=1500&tx=150&sf=0&id=EXAMPLE&ps=SECRET_EXAMPLE&ec=';
test('documented standard success is only review, no secrets or inferred dates',()=>{
 const r=parse(good);
 assert.deepEqual(r,{status:'REVIEW_REQUIRED',ref:{gid:'123',acid:'456',cod:'Demo1'},result:'SUCCESS_REPORTED',amounts:{subtotalYen:1500,taxYen:150,totalYen:1650}});
 assert(!JSON.stringify(r).includes('SECRET_EXAMPLE'));
 assert(!('capturedAt' in r));assert(!('merchantId' in r));
});
test('failure retry is provider information; never a charge instruction',()=>{
 for(const [n,label] of [[2,'FAILED_STOPPED'],[3,'FAILED_RETRY_PLANNED'],[5,'TRIAL_FAILED_RETRY_PLANNED']]){
   assert.equal(parse(good.replace('rst=1','rst='+n)).result,label);
 }
});
test('stop without amounts is reported, not a refund',()=>{
 assert.deepEqual(parse('gid=123&rst=4&cod=Demo1&acid=456&ec='),{status:'REVIEW_REQUIRED',ref:{gid:'123',acid:'456',cod:'Demo1'},result:'STOPPED',amounts:null});
});
test('ambiguous, malformed, unknown field, duplicate encoded key all hold',()=>{
 for(const x of [good+'&gid=777',good+'&%67id=123',good+'&capturedAt=10',good+'&aid=111111',good+'&x=%QZ',good.replace('acid=456','acid=0'),good.replace('rst=1','rst=9'),good.replace('cod=Demo1','cod=../foo')])assert.equal(parse(x).status,'HOLD');
});
test('inconsistent or absent amount, nonzero shipping, error and zero total all hold',()=>{
 for(const x of [good.replace('&tx=150',''),good.replace('sf=0','sf=1'),good.replace('am=1500','am=-1'),good.replace('ec=','ec=ER001'),good.replace('am=1500&tx=150','am=0&tx=0'),good.replace('&am=1500&tx=150&sf=0','')])assert.equal(parse(x).status,'HOLD');
});
test('oversized body and non-text reject, no HTTP or grant',()=>{
 for(const x of [null,{},Buffer.from(good),good+'&ps='+('x'.repeat(4096))])assert.deepEqual(parse(x),{status:'HOLD',reason:'RENEWAL_NOTICE_INVALID'});
});
