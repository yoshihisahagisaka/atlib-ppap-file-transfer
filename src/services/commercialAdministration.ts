import { createHash } from 'crypto';
import type { Allowance } from '../domain/commercialUsage';
import { identifier, requireValue } from '../domain/commercialUsage';
import { assertCustomerAdmin, type TenantContext, AuthorizationDenied } from '../domain/tenantAuthorization';
import { previewCommercialMonthlyPrice, type CommercialPriceVersionId } from '../domain/commercialPricing';
import type { VerifiedIapGoogleIdentity } from '../lib/iapGoogleIdentity';
import { PgCommercialUsageStore, type UsageSqlPool, type UsageSqlClient } from './pgCommercialUsageStore';
import { CommercialUsageService } from './commercialUsageService';

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`;
  return JSON.stringify(value);
}
export function canonicalSha256(value: unknown): string { return createHash('sha256').update(canonical(value)).digest('hex'); }

async function authorizeStaff(client: UsageSqlClient, identity: VerifiedIapGoogleIdentity, permission: string, lock: boolean): Promise<void> {
  const functionName = lock ? 'commercial_staff_authorized_for_write' : 'commercial_staff_is_authorized';
  const result = await client.query(`SELECT ${functionName}($1,$2,$3) AS allowed`, [identity.issuer, identity.subject, permission]);
  if (result.rows[0]?.allowed !== true) throw new AuthorizationDenied();
}

export interface ContractProvisionCommand {
  operationId: string;
  approvalReference: string;
  canonicalSha256: string;
  organization: { id: string; name: string };
  initialAdmin: { userId: string; issuer: string; subject: string; email: string };
  contract: {
    revision: number; effectiveFrom: string; eventType: 'activated' | 'changed'; contractedSenderSeats: number;
    priceVersionId: string; salesChannelId?:string; eligibilityRevision: number | null; eligibilityApprovalReference: string | null;
    technicalPlanId: string; technicalPlanVersion: string; monthlySubtotalYen: number;
  };
  snapshot: {
    periodId: string; sourceOrderId: string; sourceRevision: number; technicalPolicy: Record<string, unknown>;
    fullMonthCapacityBytes: number; canonicalPayload: Record<string, unknown>;
  };
  allowance: Allowance;
}

export interface ContractScheduleCommand {
  operationId: string; approvalReference: string; canonicalSha256: string; organizationId: string;
  contract: ContractProvisionCommand['contract'] | { revision: number; effectiveFrom: string; eventType: 'ended'; contractedSenderSeats: null; priceVersionId: null; salesChannelId?:null; eligibilityRevision: null; eligibilityApprovalReference: null; technicalPlanId: null; technicalPlanVersion: null; monthlySubtotalYen: null };
  snapshot?: ContractProvisionCommand['snapshot'];
}

export interface IdentityRegistrationCommand {
  operationId: string; approvalReference: string; canonicalSha256: string; organizationId: string;
  userId: string; issuer: 'https://accounts.google.com'; subject: string; email: string; role: 'admin' | 'member';
}

export function contractCommandHash(command: ContractProvisionCommand): string {
  const { canonicalSha256: _hash, ...payload } = command;
  return canonicalSha256(payload);
}

function monthBounds(effectiveFrom: string): { startsAt: number; endsAt: number; effectiveDateAt: number; periodId: string } {
  requireValue(/^\d{4}-\d{2}-\d{2}$/.test(effectiveFrom), 'EFFECTIVE_DATE_REQUIRED');
  const year = Number(effectiveFrom.slice(0, 4)), month = Number(effectiveFrom.slice(5, 7));
  const periodId = effectiveFrom.slice(0, 7), startsAt = Date.parse(`${periodId}-01T00:00:00+09:00`), effectiveDateAt = Date.parse(`${effectiveFrom}T00:00:00+09:00`);
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  const endsAt = Date.parse(`${nextYear}-${String(nextMonth).padStart(2, '0')}-01T00:00:00+09:00`);
  requireValue(Number.isSafeInteger(startsAt) && Number.isSafeInteger(endsAt) && Number.isSafeInteger(effectiveDateAt), 'INVALID_EFFECTIVE_DATE');
  return { startsAt, endsAt, effectiveDateAt, periodId };
}
function jstDateFromMs(value: number): string { return new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Tokyo',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(value)); }

function entitlementPayload(command: ContractProvisionCommand): Record<string, unknown> {
  return {
    organizationId: command.organization.id,
    contractRevision: command.contract.revision,
    periodId: command.snapshot.periodId,
    sourceOrderId: command.snapshot.sourceOrderId,
    sourceRevision: command.snapshot.sourceRevision,
    priceVersionId: command.contract.priceVersionId,
    eligibilityApprovalReference: command.contract.eligibilityApprovalReference,
    effectiveFrom: command.contract.effectiveFrom,
    technicalPlanId: command.contract.technicalPlanId,
    technicalPlanVersion: command.contract.technicalPlanVersion,
    technicalPolicy: command.snapshot.technicalPolicy,
    contractedSenderSeats: command.contract.contractedSenderSeats,
    monthlySubtotalYen: command.contract.monthlySubtotalYen,
    fullMonthCapacityBytes: command.snapshot.fullMonthCapacityBytes,
  };
}

function validateAllowance(command: ContractProvisionCommand, jstToday: string, nowMs: number): Record<string, unknown> {
  const bounds = monthBounds(command.contract.effectiveFrom);
  requireValue(command.contract.effectiveFrom === jstToday, 'CONTRACT_START_MUST_BE_TODAY');
  requireValue(command.snapshot.periodId === bounds.periodId, 'PERIOD_MISMATCH');
  requireValue(command.snapshot.sourceOrderId === command.allowance.sourceOrderId && command.snapshot.sourceRevision === command.allowance.sourceRevision, 'ALLOWANCE_SOURCE_MISMATCH');
  requireValue(command.allowance.organizationId === command.organization.id && command.allowance.periodId === bounds.periodId, 'ALLOWANCE_SCOPE_MISMATCH');
  requireValue(command.allowance.startsAt === bounds.startsAt && command.allowance.endsAt === bounds.endsAt && command.allowance.effectiveAt >= bounds.effectiveDateAt && command.allowance.effectiveAt <= nowMs, 'ALLOWANCE_PERIOD_MISMATCH');
  requireValue(command.allowance.contractedSenders === command.contract.contractedSenderSeats, 'ALLOWANCE_SEAT_MISMATCH');
  requireValue(command.allowance.baseQuotaBytes === command.contract.contractedSenderSeats * 5_000_000_000, 'ALLOWANCE_CAPACITY_MISMATCH');
  requireValue(command.allowance.sendingEnabled === true, 'ALLOWANCE_MUST_ENABLE_CURRENT_CONTRACT');
  requireValue(command.allowance.plan.id === command.contract.technicalPlanId && command.allowance.plan.version === command.contract.technicalPlanVersion, 'ALLOWANCE_PLAN_MISMATCH');
  requireValue(command.allowance.plan.bytesPerContractedSender === 5_000_000_000, 'ALLOWANCE_UNIT_CAPACITY_MISMATCH');
  requireValue(canonicalSha256(command.allowance.plan) === canonicalSha256(command.snapshot.technicalPolicy), 'TECHNICAL_POLICY_MISMATCH');
  const payload = entitlementPayload(command);
  requireValue(canonicalSha256(payload) === canonicalSha256(command.snapshot.canonicalPayload), 'SNAPSHOT_PAYLOAD_MISMATCH');
  return payload;
}

async function customerTransaction<T>(pool: UsageSqlPool, organizationId: string, work: (client: UsageSqlClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    await client.query("SET LOCAL statement_timeout='15s'");
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`send-usage:${organizationId}`]);
    const value = await work(client);
    await client.query('COMMIT');
    return value;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { /* Preserve the original error. */ }
    throw error;
  } finally { client.release(); }
}

async function reauthorizeCustomerAdmin(client: UsageSqlClient, actor: TenantContext): Promise<void> {
  const result = await client.query(`SELECT commercial_customer_admin_authorized_for_write($1,$2) AS allowed`, [actor.organization.id, actor.user.id]);
  if (result.rows[0]?.allowed !== true) throw new AuthorizationDenied();
}

async function currentSendingState(client: UsageSqlClient, organizationId: string, nowMs: number): Promise<{ periodId: string; senderLimit: number }> {
  const result = await client.query(`SELECT p.period_id,v.sender_limit FROM send_usage_periods p JOIN organization_plan_assignments a ON a.organization_id=p.organization_id JOIN plan_versions v ON v.plan_id=a.plan_id AND v.version=a.version JOIN LATERAL(SELECT event_type,technical_plan_id,technical_plan_version,contracted_sender_seats FROM commercial_contract_revisions c WHERE c.organization_id=p.organization_id AND c.effective_from<=(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Tokyo')::date AND NOT EXISTS(SELECT 1 FROM commercial_contract_schedule_cancellations x WHERE x.organization_id=c.organization_id AND x.contract_revision=c.revision) ORDER BY c.effective_from DESC,c.revision DESC LIMIT 1)c ON true WHERE p.organization_id=$1 AND (p.allowance->>'startsAt')::bigint<=$2 AND (p.allowance->>'endsAt')::bigint>$2 AND (p.allowance->>'sendingEnabled')::boolean=true AND c.event_type<>'ended' AND c.technical_plan_id=a.plan_id AND c.technical_plan_version=a.version AND c.contracted_sender_seats=v.sender_limit AND (p.allowance->>'contractedSenders')::int=v.sender_limit`, [organizationId, nowMs]);
  const row = result.rows[0];
  requireValue(row && result.rows.length === 1, 'ACTIVE_ALLOWANCE_NOT_FOUND');
  return { periodId: String(row.period_id), senderLimit: Number(row.sender_limit) };
}

export class CommercialAdministrationService {
  constructor(private readonly pool: UsageSqlPool, private readonly store: PgCommercialUsageStore, private readonly usage: CommercialUsageService) {}

  async registerCatalog(identity:VerifiedIapGoogleIdentity,command:Record<string,unknown>):Promise<'COMMITTED'|'ALREADY_COMMITTED'> {
    const client=await this.pool.connect();
    try {
      const response=await client.query('SELECT commercial_staff_register_catalog($1,$2,$3::jsonb) AS status',[identity.issuer,identity.subject,JSON.stringify(command)]);
      const status=response.rows[0]?.status;
      if(response.rows.length!==1||(status!=='COMMITTED'&&status!=='ALREADY_COMMITTED'))throw Error('CATALOG_OUTCOME_UNKNOWN');
      return status;
    } finally { client.release(); }
  }

  async provisionContract(identity: VerifiedIapGoogleIdentity, command: ContractProvisionCommand, jstToday: string, nowMs = Date.now()): Promise<'COMMITTED' | 'ALREADY_COMMITTED'> {
    identifier(command.operationId); identifier(command.organization.id);
    requireValue(contractCommandHash(command) === command.canonicalSha256, 'COMMAND_HASH_MISMATCH');
    const payload = validateAllowance(command, jstToday, nowMs);
    return this.store.transactionWithClient(command.organization.id, command.allowance.periodId, async (client, tx) => {
      await authorizeStaff(client, identity, 'organizations:write', true);
      await authorizeStaff(client, identity, 'contracts:write', true);
      const old = await client.query(`SELECT organization_id,kind,canonical_sha256,actor_issuer,actor_subject FROM commercial_admin_operations WHERE operation_id=$1`, [command.operationId]);
      if (old.rows[0]) {
        const row = old.rows[0];
        requireValue(row.organization_id === command.organization.id && row.kind === 'organization_contract' && row.actor_issuer === identity.issuer && row.actor_subject === identity.subject && row.canonical_sha256 === command.canonicalSha256, 'IDEMPOTENCY_CONFLICT');
        return 'ALREADY_COMMITTED';
      }
      const evidence = await client.query(`SELECT 1 FROM commercial_identity_approval_evidence e WHERE approval_reference=$1 AND organization_id=$2 AND operation_id=$3 AND user_id=$4 AND issuer=$5 AND subject=$6 AND email=$7 AND state='approved' AND NOT EXISTS(SELECT 1 FROM commercial_identity_evidence_consumptions c WHERE c.approval_reference=e.approval_reference)`, [command.approvalReference, command.organization.id, command.operationId, command.initialAdmin.userId, command.initialAdmin.issuer, command.initialAdmin.subject, command.initialAdmin.email]);
      requireValue(evidence.rows.length === 1, 'IDENTITY_EVIDENCE_REQUIRED');
      await client.query(`INSERT INTO organizations(id,name,status) VALUES($1,$2,'active') ON CONFLICT(id) DO NOTHING`, [command.organization.id, command.organization.name]);
      const org = await client.query('SELECT name,status FROM organizations WHERE id=$1 FOR UPDATE', [command.organization.id]);
      requireValue(org.rows[0]?.name === command.organization.name && org.rows[0]?.status === 'active', 'ORGANIZATION_CONFLICT');
      await client.query(`INSERT INTO users(id,status) VALUES($1,'active') ON CONFLICT(id) DO NOTHING`, [command.initialAdmin.userId]);
      const user = await client.query('SELECT status FROM users WHERE id=$1 FOR UPDATE', [command.initialAdmin.userId]);
      requireValue(user.rows[0]?.status === 'active', 'INITIAL_ADMIN_INACTIVE');
      await client.query(`INSERT INTO user_identities(issuer,subject,user_id,email) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [command.initialAdmin.issuer, command.initialAdmin.subject, command.initialAdmin.userId, command.initialAdmin.email]);
      await client.query(`INSERT INTO memberships(organization_id,user_id,role,status,can_send) VALUES($1,$2,'admin','active',false) ON CONFLICT DO NOTHING`, [command.organization.id, command.initialAdmin.userId]);
      const identityRows = await client.query(`SELECT 1 FROM user_identities i JOIN memberships m ON m.user_id=i.user_id JOIN users u ON u.id=i.user_id WHERE i.issuer=$1 AND i.subject=$2 AND i.user_id=$3 AND i.email=$4 AND m.organization_id=$5 AND m.role='admin' AND m.status='active' AND m.can_send=false AND u.status='active'`, [command.initialAdmin.issuer, command.initialAdmin.subject, command.initialAdmin.userId, command.initialAdmin.email, command.organization.id]);
      requireValue(identityRows.rows.length === 1, 'INITIAL_ADMIN_CONFLICT');
      const approved = await client.query(`SELECT p.sender_limit,pr.rules,pr.channel,m.requires_eligibility FROM plan_versions p JOIN commercial_price_versions pr ON pr.price_version_id=$2 JOIN commercial_price_plans m ON m.plan_id=pr.channel WHERE p.plan_id=$1 AND p.version=$3`, [command.contract.technicalPlanId, command.contract.priceVersionId, command.contract.technicalPlanVersion]);
      const approvedRow = approved.rows[0];
      requireValue(approvedRow && Number(approvedRow.sender_limit) === command.contract.contractedSenderSeats, 'PLAN_SEAT_MISMATCH');
      requireValue(approved.rows.length === 1 && approvedRow.rules != null && typeof approvedRow.requires_eligibility === 'boolean', 'PRICE_VERSION_NOT_APPROVED');
      const priceRuleId = command.contract.priceVersionId as CommercialPriceVersionId;
      const approvedPrice = previewCommercialMonthlyPrice(priceRuleId, command.contract.contractedSenderSeats, { rules:approvedRow.rules,eligibilityRequired:approvedRow.requires_eligibility as boolean,unSpecialEligibilityApproved: true });
      requireValue(approvedPrice.status === 'CALCULATED', 'PRICE_VERSION_NOT_APPROVED');
      const eligibility = command.contract.eligibilityRevision === null ? null : (await client.query(`SELECT state,approval_reference FROM commercial_price_eligibility_events WHERE organization_id=$1 AND channel=$3 AND revision=$2`, [command.organization.id, command.contract.eligibilityRevision,approvedRow.channel])).rows[0];
      const price = previewCommercialMonthlyPrice(priceRuleId, command.contract.contractedSenderSeats, { rules:approvedRow.rules,eligibilityRequired:approvedRow.requires_eligibility as boolean,unSpecialEligibilityApproved: eligibility?.state === 'approved' });
      requireValue(price.status === 'CALCULATED' && price.monthlySubtotalYen === command.contract.monthlySubtotalYen, 'CONTRACT_AMOUNT_MISMATCH');
      requireValue((command.contract.eligibilityApprovalReference ?? null) === (eligibility?.approval_reference ?? null), 'ELIGIBILITY_REFERENCE_MISMATCH');
      const active = await client.query(`SELECT count(*)::int AS count FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.organization_id=$1 AND m.status='active' AND m.can_send=true AND u.status='active'`, [command.organization.id]);
      requireValue(Number(active.rows[0]?.count ?? 0) <= command.contract.contractedSenderSeats, 'ACTIVE_SENDERS_EXCEED_CONTRACT');
      await client.query(`INSERT INTO commercial_contract_revisions(organization_id,revision,approval_reference,effective_from,event_type,contracted_sender_seats,price_version_id,eligibility_revision,technical_plan_id,technical_plan_version,monthly_subtotal_yen,sales_channel_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`, [command.organization.id, command.contract.revision, command.approvalReference, command.contract.effectiveFrom, command.contract.eventType, command.contract.contractedSenderSeats, command.contract.priceVersionId, command.contract.eligibilityRevision, command.contract.technicalPlanId, command.contract.technicalPlanVersion, command.contract.monthlySubtotalYen,command.contract.salesChannelId??null]);
      await client.query(`INSERT INTO commercial_entitlement_snapshots(organization_id,contract_revision,period_id,canonical_payload,canonical_sha256,source_order_id,source_revision,price_version_id,eligibility_approval_reference,effective_from,technical_plan_id,technical_plan_version,technical_policy,contracted_sender_seats,monthly_subtotal_yen,full_month_capacity_bytes) SELECT $1,$2,$3,$4::jsonb,encode(sha256(convert_to($4::jsonb::text,'UTF8')),'hex'),$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15`, [command.organization.id, command.contract.revision, command.snapshot.periodId, payload, command.snapshot.sourceOrderId, command.snapshot.sourceRevision, command.contract.priceVersionId, command.contract.eligibilityApprovalReference, command.contract.effectiveFrom, command.contract.technicalPlanId, command.contract.technicalPlanVersion, command.snapshot.technicalPolicy, command.contract.contractedSenderSeats, command.contract.monthlySubtotalYen, command.snapshot.fullMonthCapacityBytes]);
      await client.query(`INSERT INTO organization_plan_assignments(organization_id,plan_id,version) VALUES($1,$2,$3) ON CONFLICT(organization_id) DO UPDATE SET plan_id=EXCLUDED.plan_id,version=EXCLUDED.version`, [command.organization.id, command.contract.technicalPlanId, command.contract.technicalPlanVersion]);
      await this.usage.applyAllowanceInTransaction(identity.subject, command.allowance, tx);
      await client.query(`INSERT INTO audit_logs(transfer_id,event,actor,detail) VALUES(NULL,'commercial_contract_applied',$1,$2)`, [identity.subject, { organizationId: command.organization.id, operationId: command.operationId, contractRevision: command.contract.revision }]);
      await client.query(`INSERT INTO commercial_admin_operations(operation_id,organization_id,kind,canonical_sha256,actor_issuer,actor_subject,approval_reference) VALUES($1,$2,'organization_contract',$3,$4,$5,$6)`, [command.operationId, command.organization.id, command.canonicalSha256, identity.issuer, identity.subject, command.approvalReference]);
      await client.query(`INSERT INTO commercial_identity_evidence_consumptions(approval_reference,organization_id,user_id,operation_id) VALUES($1,$2,$3,$4)`, [command.approvalReference, command.organization.id, command.initialAdmin.userId, command.operationId]);
      return 'COMMITTED';
    });
  }

  async scheduleContract(identity: VerifiedIapGoogleIdentity, command: ContractScheduleCommand, jstToday: string): Promise<'COMMITTED' | 'ALREADY_COMMITTED'> {
    identifier(command.operationId); identifier(command.organizationId);
    const { canonicalSha256: _hash, ...body } = command;
    requireValue(canonicalSha256(body) === command.canonicalSha256, 'COMMAND_HASH_MISMATCH');
    requireValue(command.contract.effectiveFrom > jstToday, 'FUTURE_EFFECTIVE_DATE_REQUIRED');
    requireValue(command.contract.effectiveFrom.endsWith('-01'), 'MONTH_BOUNDARY_REQUIRED');
    requireValue((command.contract.eventType === 'ended') === (command.snapshot === undefined), 'SNAPSHOT_REQUIREMENT_MISMATCH');
    return customerTransaction(this.pool, command.organizationId, async client => {
      await authorizeStaff(client, identity, 'contracts:write', true);
      const old = await client.query(`SELECT organization_id,kind,canonical_sha256,actor_issuer,actor_subject FROM commercial_admin_operations WHERE operation_id=$1`, [command.operationId]);
      if (old.rows[0]) { const row=old.rows[0]; requireValue(row.organization_id===command.organizationId&&row.kind==='contract_schedule'&&row.canonical_sha256===command.canonicalSha256&&row.actor_issuer===identity.issuer&&row.actor_subject===identity.subject,'IDEMPOTENCY_CONFLICT'); return 'ALREADY_COMMITTED'; }
      const c=command.contract;
      await client.query(`INSERT INTO commercial_contract_revisions(organization_id,revision,approval_reference,effective_from,event_type,contracted_sender_seats,price_version_id,eligibility_revision,technical_plan_id,technical_plan_version,monthly_subtotal_yen,sales_channel_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,[command.organizationId,c.revision,command.approvalReference,c.effectiveFrom,c.eventType,c.contractedSenderSeats,c.priceVersionId,c.eligibilityRevision,c.technicalPlanId,c.technicalPlanVersion,c.monthlySubtotalYen,c.salesChannelId??null]);
      if(command.snapshot && c.eventType!=='ended') {
        const payload={organizationId:command.organizationId,contractRevision:c.revision,periodId:command.snapshot.periodId,sourceOrderId:command.snapshot.sourceOrderId,sourceRevision:command.snapshot.sourceRevision,priceVersionId:c.priceVersionId,eligibilityApprovalReference:c.eligibilityApprovalReference,effectiveFrom:c.effectiveFrom,technicalPlanId:c.technicalPlanId,technicalPlanVersion:c.technicalPlanVersion,technicalPolicy:command.snapshot.technicalPolicy,contractedSenderSeats:c.contractedSenderSeats,monthlySubtotalYen:c.monthlySubtotalYen,fullMonthCapacityBytes:command.snapshot.fullMonthCapacityBytes};
        requireValue(canonicalSha256(payload)===canonicalSha256(command.snapshot.canonicalPayload),'SNAPSHOT_PAYLOAD_MISMATCH');
        await client.query(`INSERT INTO commercial_entitlement_snapshots(organization_id,contract_revision,period_id,canonical_payload,canonical_sha256,source_order_id,source_revision,price_version_id,eligibility_approval_reference,effective_from,technical_plan_id,technical_plan_version,technical_policy,contracted_sender_seats,monthly_subtotal_yen,full_month_capacity_bytes) SELECT $1,$2,$3,$4::jsonb,encode(sha256(convert_to($4::jsonb::text,'UTF8')),'hex'),$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15`,[command.organizationId,c.revision,command.snapshot.periodId,payload,command.snapshot.sourceOrderId,command.snapshot.sourceRevision,c.priceVersionId,c.eligibilityApprovalReference,c.effectiveFrom,c.technicalPlanId,c.technicalPlanVersion,command.snapshot.technicalPolicy,c.contractedSenderSeats,c.monthlySubtotalYen,command.snapshot.fullMonthCapacityBytes]);
      }
      await client.query(`INSERT INTO audit_logs(transfer_id,event,actor,detail) VALUES(NULL,'commercial_contract_scheduled',$1,$2)`,[identity.subject,{organizationId:command.organizationId,operationId:command.operationId,contractRevision:c.revision,eventType:c.eventType}]);
      await client.query(`INSERT INTO commercial_admin_operations(operation_id,organization_id,kind,canonical_sha256,actor_issuer,actor_subject,approval_reference) VALUES($1,$2,'contract_schedule',$3,$4,$5,$6)`,[command.operationId,command.organizationId,command.canonicalSha256,identity.issuer,identity.subject,command.approvalReference]);
      return 'COMMITTED';
    });
  }

  async cancelScheduledContract(identity: VerifiedIapGoogleIdentity, command: {operationId:string;approvalReference:string;canonicalSha256:string;organizationId:string;contractRevision:number}): Promise<'COMMITTED'|'ALREADY_COMMITTED'> {
    const {canonicalSha256:_hash,...body}=command; requireValue(canonicalSha256(body)===command.canonicalSha256,'COMMAND_HASH_MISMATCH');
    return customerTransaction(this.pool,command.organizationId,async client=>{ await authorizeStaff(client,identity,'contracts:write',true); const old=await client.query(`SELECT * FROM commercial_admin_operations WHERE operation_id=$1`,[command.operationId]); if(old.rows[0]){const row=old.rows[0];requireValue(row.organization_id===command.organizationId&&row.kind==='contract_cancel'&&row.canonical_sha256===command.canonicalSha256&&row.actor_issuer===identity.issuer&&row.actor_subject===identity.subject,'IDEMPOTENCY_CONFLICT');return 'ALREADY_COMMITTED';} await client.query(`INSERT INTO commercial_contract_schedule_cancellations(organization_id,contract_revision,approval_reference) VALUES($1,$2,$3)`,[command.organizationId,command.contractRevision,command.approvalReference]); await client.query(`INSERT INTO commercial_admin_operations(operation_id,organization_id,kind,canonical_sha256,actor_issuer,actor_subject,approval_reference) VALUES($1,$2,'contract_cancel',$3,$4,$5,$6)`,[command.operationId,command.organizationId,command.canonicalSha256,identity.issuer,identity.subject,command.approvalReference]); return 'COMMITTED';});
  }

  async registerApprovedIdentity(identity: VerifiedIapGoogleIdentity, command: IdentityRegistrationCommand): Promise<'COMMITTED'|'ALREADY_COMMITTED'> {
    const {canonicalSha256:_hash,...body}=command; requireValue(canonicalSha256(body)===command.canonicalSha256,'COMMAND_HASH_MISMATCH');
    return customerTransaction(this.pool,command.organizationId,async client=>{
      await authorizeStaff(client,identity,'organizations:write',true);
      const old=await client.query(`SELECT * FROM commercial_admin_operations WHERE operation_id=$1`,[command.operationId]);
      if(old.rows[0]){const row=old.rows[0];requireValue(row.organization_id===command.organizationId&&row.kind==='identity_register'&&row.canonical_sha256===command.canonicalSha256&&row.actor_issuer===identity.issuer&&row.actor_subject===identity.subject,'IDEMPOTENCY_CONFLICT');return 'ALREADY_COMMITTED';}
      const evidence=await client.query(`SELECT 1 FROM commercial_identity_approval_evidence e WHERE e.approval_reference=$1 AND e.organization_id=$2 AND e.operation_id=$3 AND e.user_id=$4 AND e.issuer=$5 AND e.subject=$6 AND e.email=$7 AND e.state='approved' AND NOT EXISTS(SELECT 1 FROM commercial_identity_evidence_consumptions c WHERE c.approval_reference=e.approval_reference)`,[command.approvalReference,command.organizationId,command.operationId,command.userId,command.issuer,command.subject,command.email]);
      requireValue(evidence.rows.length===1,'IDENTITY_EVIDENCE_REQUIRED');
      await client.query(`INSERT INTO users(id,status) VALUES($1,'active')`,[command.userId]);
      await client.query(`INSERT INTO user_identities(issuer,subject,user_id,email) VALUES($1,$2,$3,$4)`,[command.issuer,command.subject,command.userId,command.email]);
      await client.query(`INSERT INTO memberships(organization_id,user_id,role,status,can_send) VALUES($1,$2,$3,'active',false)`,[command.organizationId,command.userId,command.role]);
      await client.query(`INSERT INTO commercial_identity_evidence_consumptions VALUES($1,$2,$3,$4,now())`,[command.approvalReference,command.organizationId,command.userId,command.operationId]);
      await client.query(`INSERT INTO commercial_admin_operations(operation_id,organization_id,kind,canonical_sha256,actor_issuer,actor_subject,approval_reference) VALUES($1,$2,'identity_register',$3,$4,$5,$6)`,[command.operationId,command.organizationId,command.canonicalSha256,identity.issuer,identity.subject,command.approvalReference]); return 'COMMITTED';
    });
  }

  async applyMonthlyContract(identity: VerifiedIapGoogleIdentity, command:{operationId:string;approvalReference:string;canonicalSha256:string;organizationId:string;effectiveDate:string}, nowMs=Date.now()):Promise<'COMMITTED'|'ALREADY_COMMITTED'> {
    const {canonicalSha256:_hash,...body}=command;
    requireValue(canonicalSha256(body)===command.canonicalSha256,'COMMAND_HASH_MISMATCH');
    const bounds=monthBounds(command.effectiveDate);
    requireValue(command.effectiveDate===`${bounds.periodId}-01`,'MONTH_BOUNDARY_REQUIRED');
    requireValue(jstDateFromMs(nowMs)===command.effectiveDate,'MONTHLY_APPLY_DATE_MISMATCH');
    return this.store.transactionWithClient(command.organizationId,bounds.periodId,async(client,tx)=>{
      await authorizeStaff(client,identity,'contracts:write',true);
      const old=await client.query(`SELECT * FROM commercial_admin_operations WHERE operation_id=$1`,[command.operationId]);
      if(old.rows[0]){const previous=old.rows[0];requireValue(previous.organization_id===command.organizationId&&previous.kind==='contract_monthly_apply'&&previous.canonical_sha256===command.canonicalSha256&&previous.actor_issuer===identity.issuer&&previous.actor_subject===identity.subject,'IDEMPOTENCY_CONFLICT');return 'ALREADY_COMMITTED';}
      const already=await client.query(`SELECT commercial_monthly_apply_exists($1,$2) AS value`,[command.organizationId,command.effectiveDate]);
      requireValue(already.rows[0]?.value===false,'MONTH_ALREADY_APPLIED_CONFLICT');
      const result=await client.query(`SELECT c.*,s.source_order_id,s.source_revision,s.technical_policy,s.full_month_capacity_bytes FROM commercial_contract_revisions c LEFT JOIN commercial_entitlement_snapshots s ON s.organization_id=c.organization_id AND s.contract_revision=c.revision WHERE c.organization_id=$1 AND c.effective_from<=$2 AND NOT EXISTS(SELECT 1 FROM commercial_contract_schedule_cancellations x WHERE x.organization_id=c.organization_id AND x.contract_revision=c.revision) ORDER BY c.effective_from DESC,c.revision DESC LIMIT 1`,[command.organizationId,command.effectiveDate]);
      const row=result.rows[0] as (Record<string,unknown>&{technical_policy:Allowance['plan']})|undefined;
      if(!row || result.rows.length!==1) throw new Error('ACTIVE_CONTRACT_NOT_FOUND');
      if(row.event_type==='ended'){
        const stopped=await client.query(`SELECT commercial_staff_stop_senders($1,$2,$3) AS count`,[identity.issuer,identity.subject,command.organizationId]);
        await client.query(`INSERT INTO audit_logs(transfer_id,event,actor,detail) VALUES(NULL,'commercial_contract_ended',$1,$2)`,[identity.subject,{organizationId:command.organizationId,operationId:command.operationId,contractRevision:row.revision,effectiveDate:command.effectiveDate,stoppedSenders:Number(stopped.rows[0]?.count??0)}]);
      } else {
        requireValue(row.technical_policy!==null&&row.source_order_id!==null,'APPROVED_SNAPSHOT_NOT_FOUND');
        const active=await client.query(`SELECT count(*)::int count FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.organization_id=$1 AND m.status='active' AND m.can_send=true AND u.status='active'`,[command.organizationId]);
        requireValue(Number(active.rows[0]?.count??0)<=Number(row.contracted_sender_seats),'ACTIVE_SENDERS_EXCEED_CONTRACT');
        const allowance:Allowance={organizationId:command.organizationId,periodId:bounds.periodId,startsAt:bounds.startsAt,endsAt:bounds.endsAt,contractedSenders:Number(row.contracted_sender_seats),baseQuotaBytes:Number(row.full_month_capacity_bytes),sourceOrderId:String(row.source_order_id),sourceRevision:Number(row.source_revision),effectiveAt:bounds.effectiveDateAt,sendingEnabled:true,plan:row.technical_policy};
        await client.query(`INSERT INTO organization_plan_assignments(organization_id,plan_id,version) VALUES($1,$2,$3) ON CONFLICT(organization_id) DO UPDATE SET plan_id=EXCLUDED.plan_id,version=EXCLUDED.version`,[command.organizationId,row.technical_plan_id,row.technical_plan_version]);
        await this.usage.applyAllowanceInTransaction(identity.subject,allowance,tx);
        await client.query(`INSERT INTO audit_logs(transfer_id,event,actor,detail) VALUES(NULL,'commercial_contract_monthly_applied',$1,$2)`,[identity.subject,{organizationId:command.organizationId,operationId:command.operationId,contractRevision:row.revision,effectiveDate:command.effectiveDate}]);
      }
      await client.query(`INSERT INTO commercial_admin_operations(operation_id,organization_id,kind,canonical_sha256,actor_issuer,actor_subject,approval_reference) VALUES($1,$2,'contract_monthly_apply',$3,$4,$5,$6)`,[command.operationId,command.organizationId,command.canonicalSha256,identity.issuer,identity.subject,command.approvalReference]); return 'COMMITTED';
    });
  }

  async reconcileOperation(identity: VerifiedIapGoogleIdentity, operationId: string, organizationId: string, kind: string, hash: string): Promise<'COMMITTED' | 'NOT_COMMITTED' | 'STOP'> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await authorizeStaff(client, identity, kind === 'billing_finalize' ? 'billing:finalize' : 'contracts:write', false);
      const result = await client.query(`SELECT organization_id,kind,canonical_sha256,actor_issuer,actor_subject FROM commercial_admin_operations WHERE operation_id=$1`, [operationId]);
      await client.query('COMMIT');
      if (!result.rows[0]) return 'NOT_COMMITTED';
      const row = result.rows[0];
      return row.organization_id === organizationId && row.kind === kind && row.canonical_sha256 === hash && row.actor_issuer === identity.issuer && row.actor_subject === identity.subject ? 'COMMITTED' : 'STOP';
    } catch (error) { try { await client.query('ROLLBACK'); } catch {} throw error; } finally { client.release(); }
  }

  async setSenderPermission(actor: TenantContext, targetUserId: string, enabled: boolean, operationId: string, suppliedHash: string, nowMs = Date.now()): Promise<'COMMITTED' | 'ALREADY_COMMITTED'> {
    assertCustomerAdmin(actor); identifier(operationId);
    const payload = { kind: 'sender_permission', organizationId: actor.organization.id, actorUserId: actor.user.id, targetUserId, enabled };
    const hash = canonicalSha256(payload); requireValue(hash === suppliedHash, 'COMMAND_HASH_MISMATCH');
    return customerTransaction(this.pool, actor.organization.id, async client => {
      await reauthorizeCustomerAdmin(client, actor);
      const old = await client.query(`SELECT organization_id,actor_user_id,kind,canonical_sha256 FROM commercial_customer_operations WHERE operation_id=$1`, [operationId]);
      if (old.rows[0]) {
        const row = old.rows[0];
        requireValue(row.organization_id === actor.organization.id && row.actor_user_id === actor.user.id && row.kind === 'sender_permission' && row.canonical_sha256 === hash, 'IDEMPOTENCY_CONFLICT');
        return 'ALREADY_COMMITTED';
      }
      const state = enabled ? await currentSendingState(client, actor.organization.id, nowMs) : null;
      const target = await client.query(`SELECT m.can_send FROM memberships m WHERE m.organization_id=$1 AND m.user_id=$2 AND m.status='active' AND EXISTS(SELECT 1 FROM users u WHERE u.id=m.user_id AND u.status='active')`, [actor.organization.id, targetUserId]);
      if (!target.rows[0]) throw new AuthorizationDenied();
      if (enabled && target.rows[0].can_send !== true) {
        const count = await client.query(`SELECT count(*)::int AS active FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.organization_id=$1 AND m.status='active' AND m.can_send=true AND u.status='active'`, [actor.organization.id]);
        requireValue(Number(count.rows[0]?.active ?? 0) < state!.senderLimit, 'SENDER_LIMIT_REACHED');
      }
      const changed = await client.query('SELECT commercial_customer_set_sender($1,$2,$3,$4) AS changed', [actor.organization.id, actor.user.id, targetUserId, enabled]);
      requireValue(changed.rows[0]?.changed === true, 'TARGET_NOT_AVAILABLE');
      await client.query(`INSERT INTO audit_logs(transfer_id,event,actor,detail) VALUES(NULL,'commercial_sender_permission_changed',$1,$2)`, [actor.user.id, { ...payload, operationId, periodId: state?.periodId ?? null }]);
      await client.query(`INSERT INTO commercial_customer_operations(operation_id,organization_id,actor_user_id,kind,canonical_sha256) VALUES($1,$2,$3,'sender_permission',$4)`, [operationId, actor.organization.id, actor.user.id, hash]);
      return 'COMMITTED';
    });
  }

  async suspendMember(actor: TenantContext, targetUserId: string, operationId: string, suppliedHash: string): Promise<'COMMITTED' | 'ALREADY_COMMITTED'> {
    assertCustomerAdmin(actor); identifier(operationId);
    const payload = { kind: 'membership', organizationId: actor.organization.id, actorUserId: actor.user.id, targetUserId, status: 'suspended', canSend: false };
    const hash = canonicalSha256(payload); requireValue(hash === suppliedHash, 'COMMAND_HASH_MISMATCH');
    return customerTransaction(this.pool, actor.organization.id, async client => {
      await reauthorizeCustomerAdmin(client, actor);
      const old = await client.query(`SELECT organization_id,actor_user_id,kind,canonical_sha256 FROM commercial_customer_operations WHERE operation_id=$1`, [operationId]);
      if (old.rows[0]) {
        const row = old.rows[0];
        requireValue(row.organization_id === actor.organization.id && row.actor_user_id === actor.user.id && row.kind === 'membership' && row.canonical_sha256 === hash, 'IDEMPOTENCY_CONFLICT');
        return 'ALREADY_COMMITTED';
      }
      const target = await client.query('SELECT role,status FROM memberships WHERE organization_id=$1 AND user_id=$2', [actor.organization.id, targetUserId]);
      const row = target.rows[0]; if (!row) throw new AuthorizationDenied();
      if (row.role === 'admin' && row.status === 'active') {
        const admins = await client.query(`SELECT count(*)::int AS count FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.organization_id=$1 AND m.role='admin' AND m.status='active' AND u.status='active'`, [actor.organization.id]);
        requireValue(Number(admins.rows[0]?.count ?? 0) > 1, 'LAST_ACTIVE_ADMIN');
      }
      const changed = await client.query('SELECT commercial_customer_suspend_member($1,$2,$3) AS changed', [actor.organization.id, actor.user.id, targetUserId]);
      requireValue(changed.rows[0]?.changed === true, 'TARGET_NOT_AVAILABLE');
      await client.query(`INSERT INTO audit_logs(transfer_id,event,actor,detail) VALUES(NULL,'commercial_membership_suspended',$1,$2)`, [actor.user.id, { ...payload, operationId }]);
      await client.query(`INSERT INTO commercial_customer_operations(operation_id,organization_id,actor_user_id,kind,canonical_sha256) VALUES($1,$2,$3,'membership',$4)`, [operationId, actor.organization.id, actor.user.id, hash]);
      return 'COMMITTED';
    });
  }
}
