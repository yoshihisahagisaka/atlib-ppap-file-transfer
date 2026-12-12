import { Router } from 'express';
import { z } from 'zod';
import { asyncRoute } from '../lib/asyncRoute';
import { staffAuthentication } from './commercialStaffRoutes';
import type { CommercialAdministrationService, ContractProvisionCommand, ContractScheduleCommand, IdentityRegistrationCommand } from '../services/commercialAdministration';
import type { CommercialBillingService } from '../services/commercialBilling';
import type { VerifiedIapGoogleIdentity } from '../lib/iapGoogleIdentity';
import type { CommercialDashboardService, CostWrite } from '../services/commercialDashboard';

const id = z.string().min(1).max(160), uuid = z.string().uuid(), hash = z.string().regex(/^[0-9a-f]{64}$/), date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const sender = z.object({ targetUserId: uuid, enabled: z.boolean(), operationId: id, canonicalSha256: hash }).strict();
const suspend = z.object({ targetUserId: uuid, operationId: id, canonicalSha256: hash }).strict();
const contract = z.object({
  operationId: id, approvalReference: id, canonicalSha256: hash,
  organization: z.object({ id: uuid, name: z.string().min(1).max(200) }).strict(),
  initialAdmin: z.object({ userId: uuid, issuer: z.literal('https://accounts.google.com'), subject: id, email: z.string().email().max(255) }).strict(),
  contract: z.object({ revision: z.number().int().positive(), effectiveFrom: date, eventType: z.enum(['activated', 'changed']), contractedSenderSeats: z.number().int().positive().max(50), priceVersionId: id, eligibilityRevision: z.number().int().positive().nullable(), eligibilityApprovalReference: id.nullable(), technicalPlanId: id, technicalPlanVersion: id, monthlySubtotalYen: z.number().int().nonnegative() }).strict(),
  snapshot: z.object({ periodId: id, sourceOrderId: id, sourceRevision: z.number().int().positive(), technicalPolicy: z.record(z.unknown()), fullMonthCapacityBytes: z.number().int().positive(), canonicalPayload: z.record(z.unknown()) }).strict(),
  allowance: z.object({ organizationId: uuid, periodId: id, startsAt: z.number().int().nonnegative(), endsAt: z.number().int().positive(), contractedSenders: z.number().int().positive(), baseQuotaBytes: z.number().int().positive(), sourceOrderId: id, sourceRevision: z.number().int().positive(), effectiveAt: z.number().int().nonnegative(), sendingEnabled: z.boolean(), plan: z.object({ id, version: id, bytesPerContractedSender: z.number().int().positive(), maxFileBytes: z.number().int().positive(), warningPercent: z.number().int().min(1).max(99), reservationTtlMs: z.number().int().positive(), retentionDays: z.number().int().positive(), downloadWindowMs: z.number().int().positive(), downloadAlertBytes: z.number().int().positive(), countingMode: z.literal('received_bytes') }).strict() }).strict()
}).strict();

function jstDate(now = new Date()): string { return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now); }
function sameOrigin(origin: string) { return (req: import('express').Request, res: import('express').Response, next: import('express').NextFunction): void => { if (req.method !== 'GET' && (req.get('origin') !== origin || (req.get('sec-fetch-site') !== undefined && req.get('sec-fetch-site') !== 'same-origin'))) { res.status(403).json({ error: 'ORIGIN_DENIED' }); return; } next(); }; }

export function createCustomerAdministrationRouter(service: CommercialAdministrationService, origin: string): Router {
  const router = Router(); router.use(sameOrigin(origin));
  router.post('/sender-permission', asyncRoute(async (req, res) => { const parsed = sender.safeParse(req.body); if (!parsed.success) { res.status(400).json({ error: 'INVALID_REQUEST' }); return; } res.json({ status: await service.setSenderPermission(req.sendPrincipal!, parsed.data.targetUserId, parsed.data.enabled, parsed.data.operationId, parsed.data.canonicalSha256) }); }));
  router.post('/suspend-member', asyncRoute(async (req, res) => { const parsed = suspend.safeParse(req.body); if (!parsed.success) { res.status(400).json({ error: 'INVALID_REQUEST' }); return; } res.json({ status: await service.suspendMember(req.sendPrincipal!, parsed.data.targetUserId, parsed.data.operationId, parsed.data.canonicalSha256) }); }));
  return router;
}

type AssertionVerifier = (assertion: string, audience: string) => Promise<VerifiedIapGoogleIdentity & { email?: string }>;
export function createStaffWriteRouter(service: CommercialAdministrationService, billing: CommercialBillingService, billingRead: CommercialBillingService, audience: string, origin: string, verify?: AssertionVerifier, now: () => number = Date.now, dashboard?: CommercialDashboardService): Router {
  const router = Router(); router.use(staffAuthentication(audience, verify)); router.use(sameOrigin(origin));
  router.post('/contracts', asyncRoute(async (req, res) => { const parsed = contract.safeParse(req.body); if (!parsed.success) { res.status(400).json({ error: 'INVALID_REQUEST' }); return; } const clock=now(); res.json({ status: await service.provisionContract(req.staffIdentity!, parsed.data as ContractProvisionCommand, jstDate(new Date(clock)),clock) }); }));
  const schedule=z.object({operationId:id,approvalReference:id,canonicalSha256:hash,organizationId:uuid,contract:z.object({revision:z.number().int().positive(),effectiveFrom:date,eventType:z.enum(['changed','ended']),contractedSenderSeats:z.number().int().positive().max(50).nullable(),priceVersionId:id.nullable(),eligibilityRevision:z.number().int().positive().nullable(),eligibilityApprovalReference:id.nullable(),technicalPlanId:id.nullable(),technicalPlanVersion:id.nullable(),monthlySubtotalYen:z.number().int().nonnegative().nullable()}).strict(),snapshot:contract.shape.snapshot.optional()}).strict();
  router.post('/contracts/schedule',asyncRoute(async(req,res)=>{const parsed=schedule.safeParse(req.body);if(!parsed.success){res.status(400).json({error:'INVALID_REQUEST'});return;}res.json({status:await service.scheduleContract(req.staffIdentity!,parsed.data as ContractScheduleCommand,jstDate(new Date(now()))) });}));
  router.post('/contracts/cancel',asyncRoute(async(req,res)=>{const parsed=z.object({operationId:id,approvalReference:id,canonicalSha256:hash,organizationId:uuid,contractRevision:z.number().int().positive()}).strict().safeParse(req.body);if(!parsed.success){res.status(400).json({error:'INVALID_REQUEST'});return;}res.json({status:await service.cancelScheduledContract(req.staffIdentity!,parsed.data)});}));
  router.post('/contracts/monthly-apply',asyncRoute(async(req,res)=>{const parsed=z.object({operationId:id,approvalReference:id,canonicalSha256:hash,organizationId:uuid,effectiveDate:date}).strict().safeParse(req.body);if(!parsed.success){res.status(400).json({error:'INVALID_REQUEST'});return;}res.json({status:await service.applyMonthlyContract(req.staffIdentity!,parsed.data,now())});}));
  router.post('/identities',asyncRoute(async(req,res)=>{const parsed=z.object({operationId:id,approvalReference:id,canonicalSha256:hash,organizationId:uuid,userId:uuid,issuer:z.literal('https://accounts.google.com'),subject:id,email:z.string().email().max(255),role:z.enum(['admin','member'])}).strict().safeParse(req.body);if(!parsed.success){res.status(400).json({error:'INVALID_REQUEST'});return;}res.json({status:await service.registerApprovedIdentity(req.staffIdentity!,parsed.data as IdentityRegistrationCommand)});}));
  router.post('/billing/finalize', asyncRoute(async (req, res) => { const parsed = z.object({ organizationId: uuid, billingMonth: date, operationId: id, approvalReference: id, correctsVersion: z.number().int().positive().optional() }).strict().safeParse(req.body); if (!parsed.success) { res.status(400).json({ error: 'INVALID_REQUEST' }); return; } res.json({ status: await billing.finalize(req.staffIdentity!, parsed.data, jstDate(new Date(now()))) }); }));
  router.get('/billing/:organizationId/:billingMonth.csv', asyncRoute(async (req, res) => { const parsed = z.object({ organizationId: uuid, billingMonth: date }).safeParse(req.params); if (!parsed.success) { res.status(400).json({ error: 'INVALID_REQUEST' }); return; } const csv = await billingRead.currentCsv(req.staffIdentity!, parsed.data.organizationId, parsed.data.billingMonth); res.type('text/csv; charset=utf-8').send(csv); }));
  if(dashboard) router.post('/costs/monthly',asyncRoute(async(req,res)=>{const parsed=z.object({month:z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),operationId:id,approvalReference:id,expectedVersion:z.number().int().nonnegative(),lines:z.array(z.object({category:z.enum(['dnsfilter','cloud','mail','operations','other']),amountYen:z.string().regex(/^\d+$/),note:z.string().max(500).nullable()}).strict()).min(1).max(9),canonicalSha256:hash}).strict().safeParse(req.body);if(!parsed.success){res.status(400).json({error:'INVALID_REQUEST'});return;}res.json({status:await dashboard.writeCost(req.staffIdentity!,parsed.data as CostWrite)});}));
  return router;
}
