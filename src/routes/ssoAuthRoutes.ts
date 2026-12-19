import { Router, type Response } from 'express';
import { invitationTokenHash } from '../services/commercialInvitationCandidate';
import type { VerifiedIdentity } from '../services/commercialIdentity';
import type pino from 'pino';
import type { OidcProvider } from '../lib/oidcProvider';
import type { SsoVerifyRepo } from '../services/ssoVerifyRepo';
import { generateCodeVerifier, codeChallengeFromVerifier, generateOpaqueValue } from '../lib/pkce';
import { setCookie, clearCookie, parseCookies } from '../lib/cookies';
import { signValue, verifyValue } from '../lib/signedCookie';
import {
  SSO_STATE_COOKIE,
  SSO_SESSION_COOKIE,
  SSO_STATE_TTL_SECONDS,
  SSO_SESSION_TTL_SECONDS,
  type SsoStateCookiePayload,
  type SsoSessionCookiePayload,
} from '../lib/ssoSessionCookie';
import { provisionUser } from '../services/jitProvisioning';
import type { SsoProvider } from '../domain/ssoVerify';

/**
 * Google/Microsoftどちらにも使う共通ルーター。sso-verify-server.tsから
 * `/auth/google`・`/auth/microsoft`としてprovider毎に2回マウントする想定。
 * state/nonce/PKCE code_verifierはCloud Runの複数インスタンス化に耐えるよう、
 * サーバー側に保持せずHMAC署名Cookieに載せて往復させる(src/lib/signedCookie.ts)。
 */
export function createSsoAuthRouter(
  provider: SsoProvider,
  oidc: OidcProvider,
  repo: SsoVerifyRepo | null,
  sessionSecret: string,
  nodeEnv: string,
  logger: pino.Logger,
  commercial?: { complete(identity: VerifiedIdentity, res: Response): Promise<void>;
    invitation?: { origin: string; complete(identity: VerifiedIdentity, inviteHash: string, res: Response): Promise<void> } },
) {
  const router = Router();
  const secureCookies = nodeEnv === 'production';

  async function begin(res: Response, invitationHash?: string): Promise<string> {
    const state = generateOpaqueValue();
    const nonce = generateOpaqueValue();
    const codeVerifier = generateCodeVerifier();
    const codeChallenge = codeChallengeFromVerifier(codeVerifier);

    const statePayload: SsoStateCookiePayload = { state, nonce, codeVerifier, provider, issuedAt: Date.now(), ...(invitationHash ? {invitationHash} : {}) };
    setCookie(res, SSO_STATE_COOKIE, signValue(sessionSecret, statePayload), {
      maxAgeSeconds: SSO_STATE_TTL_SECONDS,
      secure: secureCookies,
    });

    return oidc.buildAuthorizationUrl({ state, nonce, codeChallenge });
  }

  router.get('/login', async (_req, res) => {
    try {
      res.redirect(await begin(res));
    } catch (err) {
      logger.error({ err, provider }, 'Failed to build OIDC authorization URL');
      res.status(500).send('SSO configuration error. Check server logs.');
    }
  });
  // Feature is absent unless explicitly supplied by the isolated integration.
  // No query string for the invitation secret. GET/link scanners cannot accept it.
  if (commercial?.invitation) {
    const invitation = commercial.invitation;
    router.post('/invitation-login', async (req, res) => {
      res.setHeader('Cache-Control','no-store');
      if (req.get('origin')!==invitation.origin || (req.get('sec-fetch-site')!==undefined && req.get('sec-fetch-site')!=='same-origin')) {
        res.status(403).json({error:'ORIGIN_DENIED'}); return;
      }
      const body: unknown = req.body;
      if (!body || typeof body!=='object' || Array.isArray(body) || Object.keys(body).length!==1 || !('token' in body) || typeof body.token!=='string') {
        res.status(400).json({error:'INVALID_INVITATION'}); return;
      }
      try { res.json({authorizationUrl:await begin(res,invitationTokenHash(body.token))}); }
      catch { clearCookie(res,SSO_STATE_COOKIE); res.status(400).json({error:'INVITATION_LOGIN_FAILED'}); }
    });
  }

  router.get('/callback', async (req, res) => {
    const rawState = parseCookies(req)[SSO_STATE_COOKIE];
    clearCookie(res, SSO_STATE_COOKIE);

    const stateCookie = rawState ? verifyValue<SsoStateCookiePayload>(sessionSecret, rawState) : null;
    if (!stateCookie || stateCookie.provider !== provider || (commercial &&
      (!stateCookie.issuedAt || stateCookie.issuedAt > Date.now() || Date.now()-stateCookie.issuedAt > SSO_STATE_TTL_SECONDS*1000))) {
      res.status(400).send('ログイン試行が見つからないか期限切れです。もう一度お試しください。');
      return;
    }

    const returnedState = typeof req.query.state === 'string' ? req.query.state : undefined;
    if (!returnedState || returnedState !== stateCookie.state) {
      res.status(400).send('state不一致。CSRFの疑いがあるため中断しました。');
      return;
    }

    const code = typeof req.query.code === 'string' ? req.query.code : undefined;
    if (!code) {
      const errorParam = typeof req.query.error === 'string' ? req.query.error : 'unknown_error';
      if (commercial) res.status(400).type('text/plain').send('ログインが完了しませんでした。');
      else res.status(400).send(`ログインが完了しませんでした(${errorParam})。`);
      return;
    }

    try {
      const { idToken } = await oidc.exchangeCode(code, stateCookie.codeVerifier);
      // Existing non-invitation logins retain their verified-token semantics.
      // Google invite additionally requires its explicit verified email claim.
      const inviteHash = stateCookie.invitationHash;
      if (inviteHash!==undefined && (!commercial?.invitation || !/^[0-9a-f]{64}$/.test(inviteHash))) throw Error('INVITATION_STATE_INVALID');
      const identity = inviteHash!==undefined && provider==='google'
        ? await oidc.verifyIdToken(idToken, stateCookie.nonce, true)
        : await oidc.verifyIdToken(idToken, stateCookie.nonce);
      if (inviteHash!==undefined) { await commercial!.invitation!.complete(identity, inviteHash, res); return; }
      if (commercial) { await commercial.complete(identity, res); return; }
      const { email } = identity;
      if (!repo) throw new Error('Provisioning repository missing');
      const result = await provisionUser(repo, email, provider);

      const sessionPayload: SsoSessionCookiePayload = { email, provider, result };
      setCookie(res, SSO_SESSION_COOKIE, signValue(sessionSecret, sessionPayload), {
        maxAgeSeconds: SSO_SESSION_TTL_SECONDS,
        secure: secureCookies,
      });
      res.redirect('/sso-verify/');
    } catch (err) {
      logger.warn({ provider }, 'OIDC callback processing failed');
      res.status(401).send('ログインに失敗しました。もう一度お試しください。');
    }
  });

  return router;
}
