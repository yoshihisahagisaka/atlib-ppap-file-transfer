import { Router, type Express } from 'express';
import {
  verifyIapGoogleIdentityFromHeaders,
  type AllowedIapOperator,
  type VerifiedIapGoogleIdentity,
} from '../lib/iapGoogleIdentity';

export const STAGING_IDENTITY_OBSERVATION_PATH = '/__staging/identity-observe';
export const STAGING_PROJECT_ID = 'atlib-secure-send-stg';
export const STAGING_UPLOAD_SERVICE = 'secure-send-upload-stg';
export const STAGING_IAP_AUDIENCE =
  '/projects/747923289662/locations/asia-northeast1/services/secure-send-upload-stg';
const MAX_WINDOW_MS = 30 * 60 * 1000;

export interface StagingIdentityObservationConfig {
  expiresAt: number;
  expectedOrigin: string;
  operator: AllowedIapOperator;
}

type HeaderVerifier = (
  headers: Record<string, string | string[] | undefined>,
  expectedAudience: string,
  operator: AllowedIapOperator,
) => Promise<VerifiedIapGoogleIdentity>;

export function readStagingIdentityObservationConfig(
  env: NodeJS.ProcessEnv,
  commercialMode: boolean,
  now = Date.now(),
): StagingIdentityObservationConfig | undefined {
  const flag = env.SECURE_SEND_STAGING_IDENTITY_OBSERVATION;
  if (flag === undefined || flag === 'disabled') return undefined;
  if (flag !== 'enabled') throw new Error('Invalid SECURE_SEND_STAGING_IDENTITY_OBSERVATION');
  if (!commercialMode || env.GCP_PROJECT_ID !== STAGING_PROJECT_ID || env.K_SERVICE !== STAGING_UPLOAD_SERVICE) {
    throw new Error('Staging identity observation environment mismatch');
  }
  const expiresAt = Date.parse(env.SECURE_SEND_STAGING_IDENTITY_OBSERVATION_EXPIRES_AT ?? '');
  if (!Number.isFinite(expiresAt) || expiresAt <= now || expiresAt - now > MAX_WINDOW_MS) {
    throw new Error('Invalid staging identity observation window');
  }
  const email = env.SECURE_SEND_STAGING_IDENTITY_OBSERVATION_OPERATOR_EMAIL?.trim().toLowerCase();
  if (!email || !/^[^\s@]+@[^\s@]+$/.test(email)) {
    throw new Error('Missing staging identity observation operator');
  }
  const hostedDomain = env.SECURE_SEND_STAGING_IDENTITY_OBSERVATION_OPERATOR_HD?.trim().toLowerCase();
  const configuredOrigin = env.SECURE_SEND_STAGING_IDENTITY_OBSERVATION_ORIGIN?.trim();
  let expectedOrigin: string;
  try {
    const parsed = new URL(configuredOrigin ?? '');
    if (parsed.protocol !== 'https:' || parsed.origin !== configuredOrigin || parsed.username || parsed.password) {
      throw new Error('invalid origin');
    }
    expectedOrigin = parsed.origin;
  } catch {
    throw new Error('Invalid staging identity observation origin');
  }
  return { expiresAt, expectedOrigin, operator: { email, ...(hostedDomain ? { hostedDomain } : {}) } };
}

export function createStagingIdentityObservationRouter(
  config: StagingIdentityObservationConfig,
  verifyHeaders: HeaderVerifier = verifyIapGoogleIdentityFromHeaders,
  now: () => number = Date.now,
) {
  const router = Router();
  router.post('/', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (now() >= config.expiresAt) {
      res.status(403).json({ error: 'IDENTITY_OBSERVATION_DENIED' }); return;
    }
    const origin = req.get('origin');
    const fetchSite = req.get('sec-fetch-site');
    if (origin !== config.expectedOrigin || (fetchSite !== undefined && fetchSite !== 'same-origin')) {
      res.status(403).json({ error: 'IDENTITY_OBSERVATION_DENIED' }); return;
    }
    try {
      const identity = await verifyHeaders(req.headers, STAGING_IAP_AUDIENCE, config.operator);
      res.status(200).json(identity);
    } catch {
      res.status(403).json({ error: 'IDENTITY_OBSERVATION_DENIED' });
    }
  });
  return router;
}

export function mountStagingIdentityObservation(
  app: Express,
  config: StagingIdentityObservationConfig | undefined,
  verifyHeaders?: HeaderVerifier,
  now?: () => number,
): void {
  if (!config) return;
  app.use(STAGING_IDENTITY_OBSERVATION_PATH,
    createStagingIdentityObservationRouter(config, verifyHeaders, now));
}
