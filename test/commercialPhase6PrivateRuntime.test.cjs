const test=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {phase6PrivateEnabled,phase6PrivateOrganization,privateSdkPolicy,phase6ReceiptRecipients}=require('../dist/commercialPhase6Runtime.js');
const {privateSignupCsp,privateSignupHtml}=require('../dist/commercialPhase6Integration.js');
function env(values,body){
 const old=Object.fromEntries(Object.keys(values).map(k=>[k,process.env[k]]));
 try{for(const [k,v] of Object.entries(values)){if(v===undefined)delete process.env[k];else process.env[k]=v;}body();}
 finally{for(const [k,v] of Object.entries(old)){if(v===undefined)delete process.env[k];else process.env[k]=v;}}
}
test('default disabled; explicit staging production flag and one organization only',()=>{
 env({SECURE_SEND_PHASE6_PRIVATE_LIVE_ENABLED:undefined},()=>assert.equal(phase6PrivateEnabled(),false));
 env({SECURE_SEND_PHASE6_PRIVATE_LIVE_ENABLED:'enabled',NODE_ENV:'production',GCP_PROJECT_ID:'other'},()=>assert.throws(phase6PrivateEnabled));
 env({SECURE_SEND_PHASE6_PRIVATE_LIVE_ENABLED:'enabled',NODE_ENV:'production',GCP_PROJECT_ID:'atlib-secure-send-stg',SECURE_SEND_PHASE6_PRIVATE_ORG_ID:'00000000-0000-4000-8000-000000000001'},()=>{
  assert.equal(phase6PrivateEnabled(),true);
  assert.equal(phase6PrivateOrganization(),'00000000-0000-4000-8000-000000000001');
 });
 env({SECURE_SEND_PHASE6_PRIVATE_ORG_ID:undefined},()=>assert.throws(phase6PrivateOrganization));
});
test('merchant checkout CSP is explicit; issuer HTTPS only, fixed XHR, rejects wildcard, exact capture form, invalid timeout and extra keys',()=>{
 const base={totalFlowMs:90000,frameOrigins:['https://issuer.example.invalid'],connectOrigins:[],formSources:['https://issuer.example.invalid/challenge']};
 const p=privateSdkPolicy(JSON.stringify(base));
 const csp=privateSignupCsp(p);
 assert.match(csp,/frame-src https:\/\/credit\.j-payment\.co\.jp https:\/\/issuer\.example\.invalid/);
 assert.match(csp,/form-action https:\/\/issuer\.example\.invalid\/challenge/);
 const html=privateSignupHtml(readFileSync('public/commercial-signup-candidate/index.html','utf8'),p);
 assert.match(html,/data-phase6-flow-timeout-ms="90000"/);
 assert.match(html,/EMV3DSAdapter\.js/);
 assert.match(html,/id="mainform" method="POST" action="\/signup-candidate\/"/);
 const dynamic=privateSdkPolicy(JSON.stringify({...base,frameOrigins:['https:'],connectOrigins:['https://robotpayment.as1.gpayments.net'],formSources:['https:']}));
 const policy=privateSignupCsp(dynamic);
 assert.match(policy,/frame-src https:\/\/credit\.j-payment\.co\.jp https:;/);
 assert.match(policy,/connect-src 'self' https:\/\/credit\.j-payment\.co\.jp https:\/\/robotpayment\.as1\.gpayments\.net;/);
 assert.match(policy,/form-action https:;/);
 assert.match(policy,/script-src 'self' https:\/\/credit\.j-payment\.co\.jp 'unsafe-inline';/);
 for(const x of [{...base,connectOrigins:['https:']},{...base,frameOrigins:['https:','https://issuer.example.invalid']},{...base,formSources:['http:']}])assert.throws(()=>privateSdkPolicy(JSON.stringify(x)));

 for(const x of [{...base,totalFlowMs:0},{...base,frameOrigins:['https://*.example.invalid']},{...base,formSources:['https://credit.j-payment.co.jp/gateway/gateway_token.aspx']},{...base,connectOrigins:['http://issuer.example.invalid']},{...base,extra:true}])assert.throws(()=>privateSdkPolicy(JSON.stringify(x)));
});
test('receipt private recipient policy requires explicit distinct real addresses; no send',()=>{
 for(const value of [undefined,'a@example.invalid,b@example.invalid','a@example.com,A@example.com','a@example.com'])env({SECURE_SEND_PHASE6_RECEIPT_ALLOWED_RECIPIENTS:value},()=>assert.throws(phase6ReceiptRecipients));
 env({SECURE_SEND_PHASE6_RECEIPT_ALLOWED_RECIPIENTS:'a@example.com,b@example.com'},()=>assert.deepEqual([...phase6ReceiptRecipients()],['a@example.com','b@example.com']));
});
