'use strict';
const {test,before}=require('node:test');
const assert=require('node:assert/strict');
const {generateKeyPair,exportJWK,SignJWT,createLocalJWKSet}=require('jose');

const audience='/projects/747923289662/locations/asia-northeast1/services/secure-send-upload-stg';
const operator={email:'operator@example.invalid',hostedDomain:'example.invalid'};
const googleSubject='123456789012345678901';
let privateKey,otherPrivateKey,verify,verifyAssertion,fromHeaders;

before(async()=>{
 const pair=await generateKeyPair('ES256'),other=await generateKeyPair('ES256');
 privateKey=pair.privateKey;otherPrivateKey=other.privateKey;
 const jwk=await exportJWK(pair.publicKey);jwk.kid='fixture-iap-key';jwk.alg='ES256';jwk.use='sig';
 const lib=require('../dist/lib/iapGoogleIdentity');
 verify=lib.createIapGoogleIdentityVerifier(createLocalJWKSet({keys:[jwk]}));
 verifyAssertion=lib.createIapGoogleAssertionVerifier(createLocalJWKSet({keys:[jwk]}));
 fromHeaders=(headers)=>lib.verifyIapGoogleIdentityFromHeaders(headers,audience,operator,verify);
});

async function assertion(overrides={},key=privateKey,header={alg:'ES256',kid:'fixture-iap-key'}){
 const now=Math.floor(Date.now()/1000);
 const claims={identity_source:'GOOGLE',email:operator.email,hd:operator.hostedDomain,
  sub:'accounts.google.com:'+googleSubject,...overrides};
 return new SignJWT(claims).setProtectedHeader(header).setIssuer(claims.iss||'https://cloud.google.com/iap')
  .setAudience(claims.aud||audience).setIssuedAt(claims.iat??now).setExpirationTime(claims.exp??now+600).sign(key);
}

test('verified Google IAP assertion normalizes only the signed Google subject',async()=>{
 assert.deepEqual(await verify(await assertion(),audience,operator),{issuer:'https://accounts.google.com',subject:googleSubject});
});
test('staff verifier returns only signed Google identity attributes before database authorization',async()=>{
 const value=await verifyAssertion(await assertion(),audience);
 assert.deepEqual(value,{issuer:'https://accounts.google.com',subject:googleSubject,email:operator.email,hostedDomain:operator.hostedDomain});
});

for(const [name,make] of [
 ['invalid signature',()=>assertion({},otherPrivateKey)],
 ['invalid issuer',()=>assertion({iss:'https://evil.invalid'})],
 ['audience mismatch',()=>assertion({aud:'other-audience'})],
 ['expired token',()=>{const n=Math.floor(Date.now()/1000);return assertion({iat:n-700,exp:n-100});}],
 ['future issued-at',()=>{const n=Math.floor(Date.now()/1000);return assertion({iat:n+120,exp:n+300});}],
 ['abnormal lifetime',()=>{const n=Math.floor(Date.now()/1000);return assertion({iat:n,exp:n+661});}],
 ['unapproved operator',()=>assertion({email:'other@example.invalid'})],
 ['workforce identity',()=>assertion({identity_source:'WORKFORCE_IDENTITY',sub:'sts.google.com:opaque',workforce_identity:{iam_principal:'principal://fixture'}})],
 ['invalid subject prefix',()=>assertion({sub:googleSubject})],
 ['invalid subject characters',()=>assertion({sub:'accounts.google.com:not-a-google-id'})],
])test('rejects '+name+' without disclosing assertion claims',async()=>{
 const token=await make();
 await assert.rejects(verify(token,audience,operator),error=>error.message==='IAP_IDENTITY_REJECTED'&&!error.message.includes(token)&&!error.message.includes(googleSubject));
});

test('unsigned compatibility headers cannot bypass the signed assertion requirement',async()=>{
 await assert.rejects(fromHeaders({'x-goog-authenticated-user-id':'accounts.google.com:'+googleSubject,
  'x-goog-authenticated-user-email':'accounts.google.com:'+operator.email}),/IAP_IDENTITY_REJECTED/);
});

test('verification emits no token, subject or email through console logging',async()=>{
 const calls=[];const methods=['log','info','warn','error'];const originals={};
 for(const method of methods){originals[method]=console[method];console[method]=(...args)=>calls.push(args);}
 try{await assert.rejects(verify(await assertion({aud:'wrong'}),audience,operator));}
 finally{for(const method of methods)console[method]=originals[method];}
 assert.deepEqual(calls,[]);
});
