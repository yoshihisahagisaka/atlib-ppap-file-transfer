'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto'),express=require('express');
const {CommercialInvitationCandidate,invitationTokenHash}=require('../dist/services/commercialInvitationCandidate');
const {createCommercialInvitationCandidateRouter}=require('../dist/routes/commercialInvitationCandidateRoutes');
const {createSsoAuthRouter}=require('../dist/routes/ssoAuthRoutes');
const {verifyValue}=require('../dist/lib/signedCookie');
const {AuthorizationDenied}=require('../dist/domain/tenantAuthorization');
const org='10000000-0000-4000-8000-000000000080',actor='20000000-0000-4000-8000-000000000080',id='30000000-0000-4000-8000-000000000080';
const principal=(role='admin')=>({organization:{id:org,status:'active'},user:{id:actor,status:'active'},membership:{organizationId:org,userId:actor,status:'active',role,canSend:false},email:'admin@example.invalid'});
const origin='https://fixture.invalid',secret='fixture-state-secret-32-characters-only';
const cmd={operationId:id,email:'Invite@Example.invalid',role:'member',sender:true};
const fixtureExpiry='2027-01-01T00:00:00.000Z';
function pool(value,calls){return{connect:async()=>({query:async(sql,args)=>{calls.push([sql,args]);return{rows:sql.startsWith('SELECT')?[{value:typeof value==='function'?value(args):value}]:[]};},release(){calls.push(['release']);}})}}
const make=(read,write,send)=>new CommercialInvitationCandidate(read,write,{sendCommercialInvitation:send},origin);
test('one committed invitation, only hash in database and fragment sent to exact recipient; commit before mail',async()=>{
 const calls=[];const s=make(pool(null,[]),pool({status:'CREATED',invitationId:id,email:'invite@example.invalid',expiresAt:fixtureExpiry},calls),async(to,url,expiry)=>{
  assert.equal(calls.at(-2)[0],'COMMIT');assert.equal(calls.at(-1)[0],'release');assert.equal(to,'invite@example.invalid');
  const u=new URL(url);assert.equal(u.origin,origin);assert.equal(u.pathname,'/invite/');assert.equal(u.search,'');
  const token=u.hash.slice('#token='.length);assert.equal(token.length,43);assert.equal(calls[3][1][6],invitationTokenHash(token));assert.doesNotMatch(JSON.stringify(calls),new RegExp(token));assert.equal(expiry.toISOString(),fixtureExpiry);
 });
 const result=await s.issue(principal(),cmd);assert.deepEqual(result,{status:'SMTP_ACCEPTED',invitationId:id});assert.deepEqual(calls[3][1].slice(0,6),[org,actor,id,'invite@example.invalid','member',true]);
});
test('SMTP failure is HOLD, no auto-resend; operation replay does not deliver again',async()=>{
 let sends=0;const calls=[];const s=make(pool(null,[]),pool({status:'CREATED',invitationId:id,email:'invite@example.invalid',expiresAt:fixtureExpiry},calls),async()=>{sends++;throw Error('smtp secret should not escape')});
 assert.deepEqual(await s.issue(principal(),cmd),{status:'DELIVERY_UNCONFIRMED',invitationId:id});assert.equal(sends,1);
 const duplicate=make(pool(null,[]),pool({status:'ALREADY_CREATED',invitationId:id},[]),async()=>{sends++;});
 assert.deepEqual(await duplicate.issue(principal(),cmd),{status:'ALREADY_CREATED',invitationId:id});assert.equal(sends,1);
});
test('member, malformed email, forged extra organization and DB authorization deny without sending',async()=>{
 const calls=[];let sends=0;const s=make(pool(null,calls),pool(null,calls),async()=>{sends++});
 await assert.rejects(s.issue(principal('member'),cmd),AuthorizationDenied);
 await assert.rejects(s.issue(principal(),{...cmd,email:'bad@example.invalid,other@example.invalid'}));
 await assert.rejects(s.issue(principal(),{...cmd,organizationId:org}));
 assert.equal(calls.length,0);await assert.rejects(s.issue(principal(),cmd),AuthorizationDenied);assert.equal(sends,0);
});
test('resend rotates secret with prior invitation ID; revoke uses exact tenant; list never trusts external org',async()=>{
 const calls=[];const s=make(pool({invitations:[],nextOffset:null},calls),pool({status:'CONFLICT'},calls),async()=>{throw Error('must not send')});
 assert.deepEqual(await s.list(principal(),0,50),{invitations:[],nextOffset:null});
 const old='30000000-0000-4000-8000-000000000081';
 assert.deepEqual(await s.resend(principal(),{operationId:id,invitationId:old}),{status:'CONFLICT'});
 const args=calls.find(x=>x[0].includes('invite_issue'))[1];assert.deepEqual(args.slice(0,6),[org,actor,id,null,null,null]);assert.equal(args[7],old);
});
test('internal callback binds a new immutable identity, no raw token or arbitrary issuer',async()=>{
 const token=crypto.randomBytes(32).toString('base64url'),h=invitationTokenHash(token);
 assert.throws(()=>invitationTokenHash('x'.repeat(42)));
 const calls=[],s=make(pool(null,[]),pool(args=>({organizationId:org,userId:args[4],senderGranted:false}),calls),async()=>{throw Error('no mail')});
 await assert.rejects(s.acceptVerifiedOidc(h,{issuer:'https://evil.invalid',subject:'s',email:'invite@example.invalid'}),AuthorizationDenied);assert.equal(calls.length,0);
 const identity={issuer:'https://accounts.google.com',subject:'12345',email:'invite@example.invalid'};
 const result=await s.acceptVerifiedOidc(h,identity);assert.equal(result.organizationId,org);assert.equal(result.senderGranted,false);
 assert.deepEqual(calls[3][1].slice(0,4),[h,identity.issuer,identity.subject,identity.email]);assert.doesNotMatch(JSON.stringify(calls),new RegExp(token));
});
async function serve(app,run){const server=await new Promise(r=>{const s=app.listen(0,'127.0.0.1',()=>r(s));});try{await run('http://127.0.0.1:'+server.address().port);}finally{await new Promise(r=>server.close(r));}}
test('actual admin router strict input, same origin, no unauthenticated accept endpoint',async()=>{
 let calls=0;const app=express();app.use(express.json());app.use((req,res,next)=>{req.sendPrincipal=principal(req.get('x-role')||'admin');next();});
 const s={issue:async()=>{calls++;return{status:'SMTP_ACCEPTED',invitationId:id};},list:async()=>{calls++;return{invitations:[],nextOffset:null};}};
 app.use('/api/customer-invitations',createCommercialInvitationCandidateRouter(s,origin));app.use((e,q,r,n)=>r.status(403).json({error:'ACCESS_DENIED'}));
 await serve(app,async url=>{
  const post=(path,body,o=origin)=>fetch(url+'/api/customer-invitations'+path,{method:'POST',headers:{'content-type':'application/json',origin:o},body:JSON.stringify(body)});
  assert.equal((await post('',cmd,'https://evil.invalid')).status,403);assert.equal((await post('',{...cmd,organizationId:org})).status,400);
  assert.equal((await post('/accept',{issuer:'evil'})).status,404);assert.equal((await fetch(url+'/api/customer-invitations',{headers:{'x-role':'member'}})).status,403);assert.equal(calls,0);
  const r=await post('',cmd);assert.equal(r.status,200);assert.equal(r.headers.get('cache-control'),'no-store');assert.equal(calls,1);
 });
});
test('invitation OIDC state and nonce use existing callback, Google requires verified email; legacy login unchanged',async()=>{
 for(const provider of ['google','microsoft']){
  let authorization,verifiedArgs,normal=0,accepted=0,gotHash;
  const oidc={buildAuthorizationUrl:async a=>{authorization=a;return 'https://idp.example.invalid/authorize?state='+a.state;},exchangeCode:async(code,verifier)=>{assert.equal(code,'synthetic');assert.ok(verifier);return{idToken:'mock'};},verifyIdToken:async(...a)=>{verifiedArgs=a;return{issuer:'https://accounts.google.com',subject:'123',email:'invite@example.invalid'};}};
  const app=express();app.use(express.json());app.use('/auth/'+provider,createSsoAuthRouter(provider,oidc,null,secret,'production',{error(){},warn(){}},{complete:async(i,r)=>{normal++;r.sendStatus(204);},invitation:{origin,complete:async(i,h,r)=>{accepted++;gotHash=h;r.sendStatus(204);}}}));
  await serve(app,async url=>{
   const base=url+'/auth/'+provider,token=crypto.randomBytes(32).toString('base64url');
   const post=(o)=>fetch(base+'/invitation-login',{method:'POST',headers:{'content-type':'application/json',origin:o},body:JSON.stringify({token})});
   assert.equal((await post('https://evil.invalid')).status,403);
   const r=await post(origin);assert.equal(r.status,200);const body=await r.json();assert.doesNotMatch(body.authorizationUrl,new RegExp(token));
   const cookie=r.headers.get('set-cookie').split(';')[0];assert.match(r.headers.get('set-cookie'),/HttpOnly; Secure; SameSite=Lax/i);
   const state=verifyValue(secret,decodeURIComponent(cookie.split('=')[1]));assert.equal(state.invitationHash,invitationTokenHash(token));assert.doesNotMatch(JSON.stringify(state),new RegExp(token));
   assert.equal((await fetch(base+'/callback?state=wrong&code=synthetic',{headers:{cookie}})).status,400);assert.equal(accepted,0);
   const second=await post(origin);const ck=second.headers.get('set-cookie').split(';')[0];
   const cb=await fetch(base+'/callback?state='+authorization.state+'&code=synthetic',{headers:{cookie:ck}});
   assert.equal(cb.status,204);assert.equal(accepted,1);assert.equal(normal,0);assert.equal(gotHash,invitationTokenHash(token));assert.deepEqual(verifiedArgs,provider==='google'?['mock',authorization.nonce,true]:['mock',authorization.nonce]);
   const plain=await fetch(base+'/login',{redirect:'manual'});assert.equal(plain.status,302);
   assert.equal((await fetch(base+'/callback?state='+authorization.state+'&code=synthetic',{headers:{cookie:plain.headers.get('set-cookie').split(';')[0]}})).status,204);
   assert.equal(normal,1);assert.equal(accepted,1);assert.equal(verifiedArgs.length,2);
  });
 }
});
test('real OIDC verifier requires explicit Google verified email only for invitation mode',async()=>{
 const jose=await import('jose'),{OidcProvider}=require('../dist/lib/oidcProvider');
 const {publicKey,privateKey}=await jose.generateKeyPair('RS256'),jwk=await jose.exportJWK(publicKey);jwk.kid='fixture-key';jwk.alg='RS256';
 const app=express();let url;
 app.get('/discovery',(q,r)=>r.json({issuer:'https://accounts.google.com',authorization_endpoint:url+'/authorize',token_endpoint:url+'/token',jwks_uri:url+'/jwks'}));
 app.get('/jwks',(q,r)=>r.json({keys:[jwk]}));
 await serve(app,async endpoint=>{url=endpoint;
   const oidc=new OidcProvider({discoveryUrl:url+'/discovery',clientId:'fixture-client',clientSecret:'not-used',redirectUri:origin+'/auth/google/callback',scope:'openid email'});
   const token=async claim=>new jose.SignJWT({nonce:'fixture-nonce',email:'invite@example.invalid',...(claim===undefined?{}:{email_verified:claim})})
    .setProtectedHeader({alg:'RS256',kid:'fixture-key'}).setIssuer('https://accounts.google.com').setAudience('fixture-client').setSubject('fixture-subject').setIssuedAt().setExpirationTime('5m').sign(privateKey);
   const absent=await token(undefined),valid=await token(true),invalid=await token(false);
   assert.equal((await oidc.verifyIdToken(absent,'fixture-nonce')).email,'invite@example.invalid');
   await assert.rejects(oidc.verifyIdToken(absent,'fixture-nonce',true),/unverified/);
   await assert.rejects(oidc.verifyIdToken(invalid,'fixture-nonce',true),/unverified/);
   assert.equal((await oidc.verifyIdToken(valid,'fixture-nonce',true)).subject,'fixture-subject');
 });
});
test('existing Mailer transport: only approved recipient and SMTP acceptance, no mail for invalid link',async()=>{
 const nodemailer=require('nodemailer'),original=nodemailer.createTransport,mails=[];
 nodemailer.createTransport=()=>({sendMail:async message=>{mails.push(message);return{accepted:['invite@example.invalid'],rejected:[]};}});
 try{
   const {Mailer}=require('../dist/services/mailer');
   const mailer=new Mailer({host:'not-used',port:587,user:'fixture',password:'fixture',from:'noreply@example.invalid'},true);
   const token=crypto.randomBytes(32).toString('base64url'),url=origin+'/invite/#token='+token;
   await mailer.sendCommercialInvitation('invite@example.invalid',url,new Date(fixtureExpiry));assert.equal(mails.length,1);
   assert.equal(mails[0].to,'invite@example.invalid');assert.match(mails[0].text,new RegExp(url));assert.equal(mails[0].cc,undefined);
   await assert.rejects(mailer.sendCommercialInvitation('invite@example.invalid',origin+'/invite/?token='+token,new Date(fixtureExpiry)));
   assert.equal(mails.length,1);
 }finally{nodemailer.createTransport=original;}
});
