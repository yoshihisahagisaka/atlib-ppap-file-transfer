import type { Express, Response } from 'express';
import { resolve } from 'path';
import type { CommercialInvitationCandidate } from './services/commercialInvitationCandidate';
import type { CommercialIdentityRepository, VerifiedIdentity } from './services/commercialIdentity';
import { createCommercialInvitationCandidateRouter } from './routes/commercialInvitationCandidateRoutes';
import { SEND_SESSION_COOKIE, type SendSession } from './middleware/commercialSession';
import { setCookie } from './lib/cookies';
import { signValue } from './lib/signedCookie';
import { createRateLimiter } from './middleware/rateLimit';

export function invitationSsoHooks(service:CommercialInvitationCandidate,identities:CommercialIdentityRepository,origin:string,secret:string,nodeEnv:string){
  if(new URL(origin).origin!==origin||!origin.startsWith('https://')||secret.length<32)throw Error('INVITATION_INTEGRATION_CONFIG');
  return {origin,complete:async(identity:VerifiedIdentity,inviteHash:string,res:Response)=>{
    const accepted=await service.acceptVerifiedOidc(inviteHash,identity);
    const principal=await identities.resolve(identity,accepted.organizationId);
    if(principal.user.id!==accepted.userId)throw Error('INVITATION_IDENTITY_MISMATCH');
    // Exact existing commercial session contract and cookie. No email-based login fallback.
    const session:SendSession={audience:'secure-send',identity,expiresAt:Date.now()+3600000};
    setCookie(res,SEND_SESSION_COOKIE,signValue(secret,session),{maxAgeSeconds:3600,secure:nodeEnv==='production'});
    res.setHeader('Cache-Control','no-store');
    res.redirect('/');
  }};
}

/** Phase 6 explicit integration ONLY. No automatic mount or config change in this candidate.
    Caller supplies only providers that already have the existing configured OIDC routes. */
export function mountCommercialInvitationLanding(app:Express,providers:readonly ('google'|'microsoft')[]){
  if(!providers.length||providers.some(p=>p!=='google'&&p!=='microsoft'))throw Error('INVITATION_PROVIDERS_REQUIRED');
  const root=resolve(__dirname,'../public/commercial-invitation-candidate');
  const headers=(res:Response)=>{
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('X-Robots-Tag','noindex, nofollow');
    res.setHeader('Content-Security-Policy',"default-src 'none';script-src 'self';style-src 'self';connect-src 'self';base-uri 'none';frame-ancestors 'none';form-action 'none'");
  };
  app.get('/invite/',(_req,res)=>{headers(res);res.sendFile(resolve(root,'index.html'));});
  app.get('/invite/invite.js',(_req,res)=>{headers(res);res.sendFile(resolve(root,'invite.js'));});
  app.get('/invite/invite.css',(_req,res)=>{headers(res);res.sendFile(resolve(root,'invite.css'));});
  app.get('/invite/providers',(_req,res)=>{headers(res);res.json({providers});});
}
/** Must be placed after commercialSession and before /api fallback, as other management routes. */
export function mountCommercialInvitationAdmin(app:Express,service:CommercialInvitationCandidate,origin:string){
  app.use('/api/customer-invitations',createRateLimiter({windowMs:60000,maxRequests:30}),createCommercialInvitationCandidateRouter(service,origin));
}
