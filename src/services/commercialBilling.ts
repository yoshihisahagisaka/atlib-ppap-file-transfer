import type { UsageSqlPool, UsageSqlClient } from './pgCommercialUsageStore';
import type { VerifiedIapGoogleIdentity } from '../lib/iapGoogleIdentity';
import { previewCommercialMonthlyPrice, type CommercialPriceVersionId, COMMERCIAL_PRICE_RULES } from '../domain/commercialPricing';
import { AuthorizationDenied } from '../domain/tenantAuthorization';
import { canonicalSha256 } from './commercialAdministration';

async function authorize(client: UsageSqlClient, identity: VerifiedIapGoogleIdentity, permission: string, write: boolean): Promise<void> {
  const functionName = write ? 'commercial_staff_authorized_for_write' : 'commercial_staff_is_authorized';
  const result = await client.query(`SELECT ${functionName}($1,$2,$3) AS allowed`, [identity.issuer, identity.subject, permission]);
  if (result.rows[0]?.allowed !== true) throw new AuthorizationDenied();
}

export interface BillingPreview {
  organizationId: string; billingMonth: string; contractRevision: number; priceVersionId: CommercialPriceVersionId;
  contractedSenderSeats: number; subtotalYen: number; taxExcluded: true; prorationApplied: false;
  statementVersion?: number; approvalReference?: string; operationId?: string;
}

async function previewIn(client: UsageSqlClient, organizationId: string, billingMonth: string): Promise<BillingPreview> {
  const result = await client.query(`SELECT cr.revision,cr.event_type,cr.price_version_id,cr.contracted_sender_seats,cr.monthly_subtotal_yen,p.rules FROM commercial_contract_revisions cr LEFT JOIN commercial_price_versions p ON p.price_version_id=cr.price_version_id WHERE cr.organization_id=$1 AND cr.effective_from<($2::date+INTERVAL '1 month') AND NOT EXISTS(SELECT 1 FROM commercial_contract_schedule_cancellations x WHERE x.organization_id=cr.organization_id AND x.contract_revision=cr.revision) ORDER BY cr.effective_from DESC,cr.revision DESC LIMIT 1`, [organizationId, billingMonth]);
  const row = result.rows[0];
  if (!row || row.event_type === 'ended') throw new Error('BILLING_CONTRACT_NOT_FOUND');
  const priceVersionId = String(row.price_version_id) as CommercialPriceVersionId;
  if (canonicalSha256(row.rules) !== canonicalSha256(COMMERCIAL_PRICE_RULES[priceVersionId])) throw new Error('PRICE_RULE_MISMATCH');
  const value = previewCommercialMonthlyPrice(priceVersionId, Number(row.contracted_sender_seats), { unSpecialEligibilityApproved: true });
  if (value.status !== 'CALCULATED' || value.monthlySubtotalYen !== Number(row.monthly_subtotal_yen)) throw new Error('BILLING_AMOUNT_MISMATCH');
  return { organizationId, billingMonth, contractRevision: Number(row.revision), priceVersionId, contractedSenderSeats: Number(row.contracted_sender_seats), subtotalYen: value.monthlySubtotalYen, taxExcluded: true, prorationApplied: false };
}

export function billingCsv(rows: readonly BillingPreview[]): Buffer {
  const cell = (value: unknown): string => { let text = String(value); if (/^[\s\x00-\x1f]*[=+\-@]/u.test(text)) text = `'${text}`; return `"${text.replace(/"/g, '""')}"`; };
  const lines = [['organization_id', 'billing_month', 'statement_version', 'approval_reference', 'operation_id', 'contract_revision', 'price_version_id', 'contracted_sender_seats', 'subtotal_yen', 'tax_excluded'].map(cell).join(',')];
  for (const row of rows) lines.push([row.organizationId, row.billingMonth, row.statementVersion ?? '', row.approvalReference ?? '', row.operationId ?? '', row.contractRevision, row.priceVersionId, row.contractedSenderSeats, row.subtotalYen, 'true'].map(cell).join(','));
  return Buffer.from(`\ufeff${lines.join('\r\n')}\r\n`, 'utf8');
}

export class CommercialBillingService {
  constructor(private readonly pool: UsageSqlPool) {}

  async preview(identity: VerifiedIapGoogleIdentity, organizationId: string, billingMonth: string): Promise<BillingPreview> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await authorize(client, identity, 'billing:preview', false);
      const value = await previewIn(client, organizationId, billingMonth);
      await client.query('COMMIT'); return value;
    } catch (error) { try { await client.query('ROLLBACK'); } catch {} throw error; } finally { client.release(); }
  }

  async currentCsv(identity: VerifiedIapGoogleIdentity, organizationId: string, billingMonth: string): Promise<Buffer> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await authorize(client, identity, 'billing:preview', false);
      const result = await client.query(`SELECT s.organization_id,to_char(s.billing_month,'YYYY-MM-DD') AS billing_month,s.statement_version,s.approval_reference,s.operation_id,s.subtotal_yen,l.contract_revision,l.evidence FROM commercial_billing_current_versions v JOIN commercial_billing_statements s ON s.organization_id=v.organization_id AND s.billing_month=v.billing_month AND s.statement_version=v.statement_version JOIN commercial_billing_statement_lines l ON l.organization_id=s.organization_id AND l.billing_month=s.billing_month AND l.statement_version=s.statement_version WHERE s.organization_id=$1 AND s.billing_month=$2::date AND s.state IN('finalized','corrected') AND l.line_number=1`, [organizationId, billingMonth]);
      const row = result.rows[0]; if (!row || result.rows.length !== 1) throw new Error('FINAL_BILLING_NOT_FOUND');
      const evidence = row.evidence as Record<string, unknown>;
      const csv = billingCsv([{ organizationId: String(row.organization_id), billingMonth: String(row.billing_month), statementVersion: Number(row.statement_version), approvalReference: String(row.approval_reference), operationId: String(row.operation_id), contractRevision: Number(row.contract_revision), priceVersionId: String(evidence.priceVersionId) as CommercialPriceVersionId, contractedSenderSeats: Number(evidence.contractedSenderSeats), subtotalYen: Number(row.subtotal_yen), taxExcluded: true, prorationApplied: false }]);
      await client.query('COMMIT'); return csv;
    } catch (error) { try { await client.query('ROLLBACK'); } catch {} throw error; } finally { client.release(); }
  }

  async finalize(identity: VerifiedIapGoogleIdentity, input: { organizationId: string; billingMonth: string; operationId: string; approvalReference: string; correctsVersion?: number }, jstToday: string): Promise<'COMMITTED' | 'ALREADY_COMMITTED'> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
      await authorize(client, identity, 'billing:finalize', true);
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('commercial-billing:'||$1||':'||$2,0))`, [input.organizationId, input.billingMonth]);
      const hash = canonicalSha256(input);
      const old = await client.query(`SELECT organization_id,kind,canonical_sha256,actor_issuer,actor_subject FROM commercial_admin_operations WHERE operation_id=$1`, [input.operationId]);
      if (old.rows[0]) {
        const row = old.rows[0];
        if (row.organization_id !== input.organizationId || row.kind !== 'billing_finalize' || row.canonical_sha256 !== hash || row.actor_issuer !== identity.issuer || row.actor_subject !== identity.subject) throw new Error('IDEMPOTENCY_CONFLICT');
        await client.query('COMMIT'); return 'ALREADY_COMMITTED';
      }
      const ended = await client.query(`SELECT ($1::date+INTERVAL '1 month')::date<=$2::date AS ended`, [input.billingMonth, jstToday]);
      if (ended.rows[0]?.ended !== true) throw new Error('BILLING_MONTH_NOT_ENDED');
      const value = await previewIn(client, input.organizationId, input.billingMonth);
      const current = await client.query('SELECT statement_version FROM commercial_billing_current_versions WHERE organization_id=$1 AND billing_month=$2', [input.organizationId, input.billingMonth]);
      const currentVersion = current.rows[0]?.statement_version == null ? null : Number(current.rows[0].statement_version);
      const version = currentVersion === null ? 1 : currentVersion + 1;
      const state = currentVersion === null ? 'finalized' : 'corrected';
      if (state === 'corrected' && input.correctsVersion !== currentVersion) throw new Error('CORRECTION_TARGET_NOT_CURRENT');
      if (state === 'finalized' && input.correctsVersion !== undefined) throw new Error('UNEXPECTED_CORRECTION');
      await client.query(`INSERT INTO commercial_billing_statements(organization_id,billing_month,statement_version,state,corrects_statement_version,subtotal_yen) VALUES($1,$2,$3,'preview',$4,$5)`, [input.organizationId, input.billingMonth, version, input.correctsVersion ?? null, value.subtotalYen]);
      await client.query(`INSERT INTO commercial_billing_statement_lines(organization_id,billing_month,statement_version,line_number,contract_revision,description,amount_yen,evidence) VALUES($1,$2,$3,1,$4,'monthly contract',$5,$6)`, [input.organizationId, input.billingMonth, version, value.contractRevision, value.subtotalYen, { priceVersionId: value.priceVersionId, contractedSenderSeats: value.contractedSenderSeats, prorationApplied: false, taxExcluded: true }]);
      await client.query(`UPDATE commercial_billing_statements SET state=$4,finalized_at=now(),approval_reference=$5,operation_id=$6 WHERE organization_id=$1 AND billing_month=$2 AND statement_version=$3`, [input.organizationId, input.billingMonth, version, state, input.approvalReference, input.operationId]);
      await client.query(`INSERT INTO commercial_admin_operations(operation_id,organization_id,kind,canonical_sha256,actor_issuer,actor_subject,approval_reference) VALUES($1,$2,'billing_finalize',$3,$4,$5,$6)`, [input.operationId, input.organizationId, hash, identity.issuer, identity.subject, input.approvalReference]);
      await client.query('COMMIT'); return 'COMMITTED';
    } catch (error) { try { await client.query('ROLLBACK'); } catch {} throw error; } finally { client.release(); }
  }
}
