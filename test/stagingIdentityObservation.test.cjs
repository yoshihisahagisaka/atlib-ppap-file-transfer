'use strict';
const {test,before}=require('node:test');
const assert=require('node:assert/strict');
const express=require('express');
const {generateKeyPair,exportJWK,SignJWT,createLocalJWKSet}=require('jose');

const now=Date.now(),expiresAt=now+10*60*1000;
const operator={email:'operator@example.invalid',hostedDomain:'example.invalid'};
const observationOrigin='https://identity-observe---secure-send-upload-stg.example.run.app';
let routes,verify,privateKey,otherPrivateKey;

before(async()=>{
 routes=require('../dist/routes/stagingIdentityObservationRoutes');
 const identity=require('../dist/lib/iapGoogleIdentity');
 const pair=await generateKeyPair('ES256'),other=await generateKeyPair('ES256');
 privateKey=pair.privateKey;otherPrivateKey=other.privateKey;
 const jwk=await exportJWK(pair.publicKey);jwk.kid='fixture-key';jwk.alg='ES256';jwk.use='sig';
 const assertionVerifier=identity.createIapGoogleIdentityVerifier(createLocalJWKSet({keys:[jwk]}));
 verify=(headers,audience,allowed)=>identity.verifyIapGoogleIdentityFromHeaders(headers,audience,allowed,assertionVerifier);
});

async function http(app,run){const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));try{await run(`http://127.0.0.1:${server.address().port}`);}finally{await new Promise(r=>server.close(r));}}
function app(config,clock=()=>now){const x=express();routes.mountStagingIdentityObservation(x,config,verify,clock);x.use((_q,r)=>r.sendStatus(404));return x;}
function env(extra={}){return{SECURE_SEND_STAGING_IDENTITY_OBSERVATION:'enabled',GCP_PROJECT_ID:routes.STAGING_PROJECT_ID,K_SERVICE:routes.STAGING_UPLOAD_SERVICE,SECURE_SEND_STAGING_IDENTITY_OBSERVATION_EXPIRES_AT:new Date(expiresAt).toISOString(),SECURE_SEND_STAGING_IDENTITY_OBSERVATION_OPERATOR_EMAIL:operator.email,SECURE_SEND_STAGING_IDENTITY_OBSERVATION_OPERATOR_HD:operator.hostedDomain,SECURE_SEND_STAGING_IDENTITY_OBSERVATION_ORIGIN:observationOrigin,...extra};}
function browserHeaders(extra={}){return{origin:observationOrigin,'sec-fetch-site':'same-origin',...extra};}
async function assertion(overrides={},key=privateKey){const issued=Math.floor(now/1000);return new SignJWT({identity_source:'GOOGLE',email:operator.email,hd:operator.hostedDomain,sub:'accounts.google.com:123456789012345678901',...overrides}).setProtectedHeader({alg:'ES256',kid:'fixture-key'}).setIssuer(overrides.iss||'https://cloud.google.com/iap').setAudience(overrides.aud||routes.STAGING_IAP_AUDIENCE).setIssuedAt(overrides.iat??issued).setExpirationTime(overrides.exp??issued+600).sign(key);}

test('feature is absent by default and non-staging activation fails startup validation',async()=>{
 assert.equal(routes.readStagingIdentityObservationConfig({},true,now),undefined);
 await http(app(undefined),async url=>assert.equal((await fetch(url+routes.STAGING_IDENTITY_OBSERVATION_PATH,{method:'POST'})).status,404));
 for(const bad of [env({GCP_PROJECT_ID:'production'}),env({K_SERVICE:'other-service'})])
  assert.throws(()=>routes.readStagingIdentityObservationConfig(bad,true,now),/environment mismatch/);
 assert.throws(()=>routes.readStagingIdentityObservationConfig(env({GCP_PROJECT_ID:undefined}),true,now),/environment mismatch/);
 assert.throws(()=>routes.readStagingIdentityObservationConfig(env({K_SERVICE:undefined}),true,now),/environment mismatch/);
 assert.throws(()=>routes.readStagingIdentityObservationConfig(env({SECURE_SEND_STAGING_IDENTITY_OBSERVATION:'yes'}),true,now),/Invalid/);
 assert.throws(()=>routes.readStagingIdentityObservationConfig(env(),false,now),/environment mismatch/);
 for(const origin of [undefined,'http://identity-observe.example','https://identity-observe.example/path','https://user@identity-observe.example'])
  assert.throws(()=>routes.readStagingIdentityObservationConfig(env({SECURE_SEND_STAGING_IDENTITY_OBSERVATION_ORIGIN:origin}),true,now),/origin/);
});

test('invalid or expired observation windows fail closed',()=>{
 assert.throws(()=>routes.readStagingIdentityObservationConfig(env({SECURE_SEND_STAGING_IDENTITY_OBSERVATION_EXPIRES_AT:new Date(now-1).toISOString()}),true,now),/window/);
 assert.throws(()=>routes.readStagingIdentityObservationConfig(env({SECURE_SEND_STAGING_IDENTITY_OBSERVATION_EXPIRES_AT:new Date(now+31*60*1000).toISOString()}),true,now),/window/);
});

test('verified operator receives only issuer and subject with non-cacheable response',async()=>{
 const config=routes.readStagingIdentityObservationConfig(env(),true,now);
 await http(app(config),async url=>{
  const response=await fetch(url+routes.STAGING_IDENTITY_OBSERVATION_PATH,{method:'POST',headers:browserHeaders({'x-goog-iap-jwt-assertion':await assertion()})});
  assert.equal(response.status,200);assert.deepEqual(await response.json(),{issuer:'https://accounts.google.com',subject:'123456789012345678901'});
  assert.equal(response.headers.get('cache-control'),'no-store');assert.equal(response.headers.get('referrer-policy'),'no-referrer');
  assert.equal(response.headers.get('access-control-allow-origin'),null);
 });
});

for(const [name,extra] of [
 ['missing Origin',{'sec-fetch-site':'same-origin'}],
 ['mismatched Origin',{origin:'https://other.example','sec-fetch-site':'same-origin'}],
 ['insecure Origin',{origin:'http://identity-observe.example','sec-fetch-site':'same-origin'}],
 ['cross-site Fetch Metadata',{origin:observationOrigin,'sec-fetch-site':'cross-site'}],
])test('route rejects '+name,async()=>{
 const config=routes.readStagingIdentityObservationConfig(env(),true,now);
 await http(app(config),async url=>{
  const response=await fetch(url+routes.STAGING_IDENTITY_OBSERVATION_PATH,{method:'POST',headers:{...extra,'x-goog-iap-jwt-assertion':await assertion()}});
  assert.equal(response.status,403);assert.deepEqual(await response.json(),{error:'IDENTITY_OBSERVATION_DENIED'});
 });
});

for(const [name,headers] of [
 ['missing JWT',async()=>({})],
 ['unsigned spoof',async()=>({'x-goog-authenticated-user-id':'accounts.google.com:123456789012345678901'})],
 ['invalid signature',async()=>({'x-goog-iap-jwt-assertion':await assertion({},otherPrivateKey)})],
 ['invalid issuer',async()=>({'x-goog-iap-jwt-assertion':await assertion({iss:'https://evil.invalid'})})],
 ['invalid audience',async()=>({'x-goog-iap-jwt-assertion':await assertion({aud:'other'})})],
 ['unapproved operator',async()=>({'x-goog-iap-jwt-assertion':await assertion({email:'other@example.invalid'})})],
 ['workforce identity',async()=>({'x-goog-iap-jwt-assertion':await assertion({identity_source:'WORKFORCE_IDENTITY',sub:'sts.google.com:opaque',workforce_identity:{iam_principal:'fixture'}})})],
])test('route rejects '+name+' without claim disclosure',async()=>{
 const config=routes.readStagingIdentityObservationConfig(env(),true,now);
 await http(app(config),async url=>{
  const response=await fetch(url+routes.STAGING_IDENTITY_OBSERVATION_PATH,{method:'POST',headers:browserHeaders(await headers())});
  assert.equal(response.status,403);assert.deepEqual(await response.json(),{error:'IDENTITY_OBSERVATION_DENIED'});
 });
});

test('mounted route rejects after window expiry and performs no DB operation or logging',async()=>{
 const config=routes.readStagingIdentityObservationConfig(env(),true,now),calls=[];
 const originals={};for(const method of ['log','info','warn','error']){originals[method]=console[method];console[method]=(...args)=>calls.push(args);}
 try{await http(app(config,()=>expiresAt),async url=>assert.equal((await fetch(url+routes.STAGING_IDENTITY_OBSERVATION_PATH,{method:'POST',headers:browserHeaders({'x-goog-iap-jwt-assertion':await assertion()})})).status,403));}
 finally{for(const method of Object.keys(originals))console[method]=originals[method];}
 assert.deepEqual(calls,[]);
 assert.doesNotMatch(require('node:fs').readFileSync(require('node:path').join(__dirname,'../src/routes/stagingIdentityObservationRoutes.ts'),'utf8'),/\b(?:Pool|query|INSERT|UPDATE|DELETE)\b/);
});
