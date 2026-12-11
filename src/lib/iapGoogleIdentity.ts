import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';

export const IAP_JWK_URL = 'https://www.gstatic.com/iap/verify/public_key-jwk';
export const IAP_ISSUER = 'https://cloud.google.com/iap';
const GOOGLE_SUBJECT_PREFIX = 'accounts.google.com:';
const MAX_IAP_LIFETIME_SECONDS = 10 * 60 + 2 * 30;
const remoteIapKeys = createRemoteJWKSet(new URL(IAP_JWK_URL));

export interface AllowedIapOperator {
  email: string;
  hostedDomain?: string;
}

export interface VerifiedIapGoogleIdentity {
  issuer: 'https://accounts.google.com';
  subject: string;
}

export interface VerifiedIapGoogleAssertion extends VerifiedIapGoogleIdentity {
  email: string;
  hostedDomain?: string;
}

type VerifyIapGoogleIdentity = (
  assertion: string,
  expectedAudience: string,
  allowedOperator: AllowedIapOperator,
) => Promise<VerifiedIapGoogleIdentity>;
type VerifyIapGoogleAssertion = (assertion: string, expectedAudience: string) => Promise<VerifiedIapGoogleAssertion>;

function reject(): never { throw new Error('IAP_IDENTITY_REJECTED'); }

export function createIapGoogleAssertionVerifier(keys: JWTVerifyGetKey): VerifyIapGoogleAssertion {
  return async (assertion, expectedAudience) => {
    if (!assertion || !expectedAudience) reject();
    try {
      const { payload, protectedHeader } = await jwtVerify(assertion, keys, {
        algorithms: ['ES256'],
        issuer: IAP_ISSUER,
        audience: expectedAudience,
        requiredClaims: ['iat', 'exp', 'sub'],
        clockTolerance: 30,
        maxTokenAge: '10m',
      });
      if (protectedHeader.alg !== 'ES256' || !protectedHeader.kid) reject();
      if (!Number.isSafeInteger(payload.iat) || !Number.isSafeInteger(payload.exp) ||
          payload.exp! <= payload.iat! || payload.exp! - payload.iat! > MAX_IAP_LIFETIME_SECONDS) reject();
      if (payload.identity_source !== 'GOOGLE' || payload.gcip !== undefined ||
          payload.workforce_identity !== undefined) reject();
      const email = typeof payload.email === 'string' ? payload.email.toLowerCase() : '';
      if (!email || !/^[^\s@]+@[^\s@]+$/.test(email)) reject();
      if (typeof payload.sub !== 'string' || !payload.sub.startsWith(GOOGLE_SUBJECT_PREFIX)) reject();
      const subject = payload.sub.slice(GOOGLE_SUBJECT_PREFIX.length);
      if (!/^[0-9]{1,255}$/.test(subject)) reject();
      return { issuer: 'https://accounts.google.com', subject, email,
        ...(typeof payload.hd === 'string' ? { hostedDomain: payload.hd } : {}) };
    } catch { reject(); }
  };
}

export function createIapGoogleIdentityVerifier(keys: JWTVerifyGetKey): VerifyIapGoogleIdentity {
  const verifyAssertion = createIapGoogleAssertionVerifier(keys);
  return async (assertion, expectedAudience, allowedOperator) => {
    if (!allowedOperator?.email) reject();
    const identity = await verifyAssertion(assertion, expectedAudience);
    if (identity.email !== allowedOperator.email.toLowerCase()) reject();
    if (allowedOperator.hostedDomain !== undefined && identity.hostedDomain !== allowedOperator.hostedDomain) reject();
    return { issuer: identity.issuer, subject: identity.subject };
  };
}

export const verifyIapGoogleIdentity = createIapGoogleIdentityVerifier(remoteIapKeys);
export const verifyIapGoogleAssertion = createIapGoogleAssertionVerifier(remoteIapKeys);

export async function verifyIapGoogleIdentityFromHeaders(
  headers: Record<string, string | string[] | undefined>,
  expectedAudience: string,
  allowedOperator: AllowedIapOperator,
  verify: VerifyIapGoogleIdentity = verifyIapGoogleIdentity,
): Promise<VerifiedIapGoogleIdentity> {
  const value = headers['x-goog-iap-jwt-assertion'];
  if (typeof value !== 'string') reject();
  return verify(value, expectedAudience, allowedOperator);
}
