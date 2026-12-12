import express = require('express');
import type { ErrorRequestHandler, Express, RequestHandler } from 'express';
import type { UsageSqlPool } from './services/pgCommercialUsageStore';
import { PgCommercialUsageStore } from './services/pgCommercialUsageStore';
import { CommercialUsageService } from './services/commercialUsageService';
import { CommercialStaffManagementService } from './services/commercialStaffManagement';
import { CommercialAdministrationService } from './services/commercialAdministration';
import { CommercialBillingService } from './services/commercialBilling';
import { createCommercialStaffRouter } from './routes/commercialStaffRoutes';
import { createCustomerAdministrationRouter, createStaffWriteRouter } from './routes/commercialAdministrationRoutes';
import { AuthorizationDenied } from './domain/tenantAuthorization';
import { CommercialDashboardService } from './services/commercialDashboard';

export interface CommercialAdministrationCandidateOptions {
  staffReadPool: UsageSqlPool;
  staffWritePool: UsageSqlPool;
  customerWritePool: UsageSqlPool;
  customerAuthentication: RequestHandler;
  expectedIapAudience: string;
  expectedOrigin: string;
  verifyStaffAssertion?: Parameters<typeof createCommercialStaffRouter>[3];
  now?: () => number;
  onError?: (error: unknown) => void;
}

/** Isolated composition candidate. No production server imports or mounts this function. */
export function createCommercialAdministrationCandidateApp(options: CommercialAdministrationCandidateOptions): Express {
  const origin = new URL(options.expectedOrigin);
  if (origin.protocol !== 'https:' || origin.origin !== options.expectedOrigin || origin.username || origin.password) throw new Error('ADMIN_ORIGIN_REQUIRED');
  const now = options.now ?? Date.now;
  const usage = new CommercialUsageService(new PgCommercialUsageStore(options.staffWritePool), {
    now, newId: () => { throw new Error('NOT_AVAILABLE_IN_ADMIN_CANDIDATE'); }, transfer: async () => null,
    metadata: async () => null, deleteGeneration: async () => {}, uploadClosed: async () => false
  });
  const staffAdministration = new CommercialAdministrationService(options.staffWritePool, new PgCommercialUsageStore(options.staffWritePool, undefined, { lockTimeoutMs: 5_000, statementTimeoutMs: 15_000 }), usage);
  const customerAdministration = new CommercialAdministrationService(options.customerWritePool, new PgCommercialUsageStore(options.customerWritePool, undefined, { lockTimeoutMs: 5_000, statementTimeoutMs: 15_000 }), usage);
  const billing = new CommercialBillingService(options.staffWritePool);
  const billingRead = new CommercialBillingService(options.staffReadPool);
  const dashboard = new CommercialDashboardService(options.staffReadPool, options.staffWritePool, now);
  const attempts = new Map<string, { window: number; count: number }>();
  const rateLimit: RequestHandler = (req, res, next) => { const key = req.ip || 'unknown', window = Math.floor(now() / 60_000), old = attempts.get(key), value = old?.window === window ? old : { window, count: 0 }; value.count += 1; attempts.set(key, value); if (value.count > 120) { res.status(429).json({ error: 'RATE_LIMITED' }); return; } next(); };
  const app = express(); app.disable('x-powered-by');
  app.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); res.setHeader('Pragma', 'no-cache'); next(); });
  app.use(rateLimit); app.use(express.json({ limit: '16kb', strict: true }));
  app.use('/api/staff', createCommercialStaffRouter(new CommercialStaffManagementService(options.staffReadPool), options.expectedIapAudience, options.expectedOrigin, options.verifyStaffAssertion, dashboard));
  app.use('/api/staff-write', createStaffWriteRouter(staffAdministration, billing, billingRead, options.expectedIapAudience, options.expectedOrigin, options.verifyStaffAssertion, now, dashboard));
  app.use('/api/customer-admin', options.customerAuthentication, createCustomerAdministrationRouter(customerAdministration, options.expectedOrigin));
  app.use((_req, res) => res.status(404).json({ error: 'NOT_FOUND' }));
  const errors: ErrorRequestHandler = (error, _req, res, _next) => {
    options.onError?.(error);
    const sqlCode=(error as {code?:string})?.code,code=error instanceof Error?error.message:'';
    if (error instanceof AuthorizationDenied||sqlCode==='42501'||code==='ACCESS_DENIED'||code==='STAFF_ACCESS_DENIED') { res.status(403).json({ error: 'ACCESS_DENIED' }); return; }
    if (sqlCode==='40001'||sqlCode==='23505'||/CONFLICT|MISMATCH|LIMIT|LAST_ACTIVE_ADMIN|NOT_FOUND|NOT_APPLICABLE|NOT_ENDED|REQUIRED/.test(code)) { res.status(409).json({ error: 'ADMIN_CONFLICT' }); return; }
    if (/^INVALID_|FUTURE_MONTH/.test(code)||sqlCode==='22023') { res.status(400).json({error:'INVALID_REQUEST'}); return; }
    res.status(500).json({ error: 'ADMIN_REQUEST_FAILED' });
  };
  app.use(errors); return app;
}
