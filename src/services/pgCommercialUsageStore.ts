import { identifier, integer, requireValue, validatePlan } from '../domain/commercialUsage';
import type { Period, Reservation, UsageEvent, Notice, DownloadObservation } from '../domain/commercialUsage';
import type { UsageStore, UsageTransaction } from './commercialUsageStore';

export interface UsageSqlClient {
  query(sql: string, parameters?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  release(): void;
}
export interface UsageSqlPool { connect(): Promise<UsageSqlClient>; }
export type UsageTransactionPrecondition =
  (client: UsageSqlClient, organizationId: string, periodId: string) => Promise<void>;
export interface UsageTransactionOptions {
  lockTimeoutMs?: number;
  statementTimeoutMs?: number;
}
function payload<T>(rows: Record<string, unknown>[]): T | null { return rows[0] ? rows[0].payload as T : null; }

/** All reads/writes include trusted org and period. Advisory lock covers initial creation too. */
export class PgCommercialUsageStore implements UsageStore {
  private pool: UsageSqlPool; private precondition?: UsageTransactionPrecondition;
  private options: UsageTransactionOptions;
  constructor(pool: UsageSqlPool, precondition?: UsageTransactionPrecondition, options: UsageTransactionOptions = {}) {
    this.pool = pool; this.precondition = precondition; this.options = options;
  }
  async transaction<T>(org: string, periodId: string, work: (tx: UsageTransaction) => Promise<T>): Promise<T> {
    return this.transactionWithClient(org,periodId,(_client,tx)=>work(tx));
  }
  /** Approved administration candidates can add contract writes on this exact connection/transaction. */
  async transactionWithClient<T>(org:string,periodId:string,
    work:(client:UsageSqlClient,tx:UsageTransaction)=>Promise<T>):Promise<T>{
    identifier(org); identifier(periodId); const c = await this.pool.connect();
    try {
      await c.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      if (this.options.lockTimeoutMs) {
        integer(this.options.lockTimeoutMs, 'LOCK_TIMEOUT_MS', 1);
        await c.query(`SET LOCAL lock_timeout='${this.options.lockTimeoutMs}ms'`);
      }
      if (this.options.statementTimeoutMs) {
        integer(this.options.statementTimeoutMs, 'STATEMENT_TIMEOUT_MS', 1);
        await c.query(`SET LOCAL statement_timeout='${this.options.statementTimeoutMs}ms'`);
      }
      // Serialize all periods of one org to protect global transfer uniqueness and allowance updates.
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`send-usage:${org}`]);
      // Operational adapters may add a narrow, fail-closed target/provenance
      // check under the same transaction and organization lock. Existing
      // application callers omit this hook and retain their prior behavior.
      if (this.precondition) await this.precondition(c, org, periodId);
      const q = (sql: string, args: unknown[] = []) => c.query(sql, [org, periodId, ...args]);
      const read = async <V>(table: string, keyColumn: string, key: string): Promise<V | null> =>
        payload<V>((await q(`SELECT payload FROM ${table} WHERE organization_id=$1 AND period_id=$2 AND ${keyColumn}=$3`, [key])).rows);
      const tx: UsageTransaction = {
        transferScope: async (groupId, transferId, userId) => {
          // This lock is also required by approved membership/organization writers.
          const row = (await c.query(`SELECT t.id,t.organization_id,t.sender_user_id,t.group_id,t.storage_object,
            t.created_at,g.expires_at FROM organizations o
            JOIN memberships m ON m.organization_id=o.id JOIN users u ON u.id=m.user_id
            JOIN transfers t ON t.organization_id=o.id AND t.sender_user_id=u.id
            JOIN transfer_groups g ON g.organization_id=t.organization_id AND g.id=t.group_id
            WHERE o.id=$1 AND u.id=$2 AND t.id=$3 AND g.id=$4 AND g.sender_user_id=u.id
              AND o.status='active' AND u.status='active' AND m.status='active' AND m.can_send=true
              AND g.revoked_at IS NULL AND g.expires_at>now()
            FOR SHARE OF o,m,u,g,t`, [org,userId,transferId,groupId])).rows[0];
          return row ? { organizationId: String(row.organization_id), senderUserId: String(row.sender_user_id),
            groupId: String(row.group_id), transferId: String(row.id), objectName: String(row.storage_object),
            createdAt: new Date(row.created_at as string).getTime(), accessExpiresAt: new Date(row.expires_at as string).getTime() } : null;
        },
        commitTransfer: async r => {
          const result = await c.query(`UPDATE transfers SET size_bytes=$4,storage_generation=$5,
            status='scanning',uploaded_at=now() WHERE organization_id=$1 AND id=$2 AND sender_user_id=$3
            AND status='pending_upload' RETURNING id`, [org,r.transferId,r.senderUserId,r.bytes,r.generation]);
          requireValue(result.rows.length === 1, 'TRANSFER_NOT_PENDING');
        },
        overlapsOtherPeriod: async (startsAt,endsAt) => (await q(`SELECT 1 FROM send_usage_periods WHERE organization_id=$1 AND period_id<>$2
          AND (allowance->>'startsAt')::BIGINT < $3 AND (allowance->>'endsAt')::BIGINT > $4 LIMIT 1`,[endsAt,startsAt])).rows.length > 0,
        period: async () => {
          const row = (await q('SELECT allowance, consumed_bytes, reserved_bytes, extra_bytes FROM send_usage_periods WHERE organization_id=$1 AND period_id=$2')).rows[0];
          if (!row) return null;
          const a = row.allowance as Period;
          requireValue(a.organizationId === org && a.periodId === periodId, 'PERSISTENCE_SCOPE_MISMATCH'); validatePlan(a.plan);
          return { ...a, consumedBytes: integer(Number(row.consumed_bytes), 'CONSUMED'), reservedBytes: integer(Number(row.reserved_bytes), 'RESERVED'), extraBytes: integer(Number(row.extra_bytes), 'EXTRA') };
        },
        savePeriod: async p => {
          requireValue(p.organizationId === org && p.periodId === periodId, 'PERSISTENCE_SCOPE_MISMATCH');
          const { consumedBytes, reservedBytes, extraBytes, ...allowance } = p;
          await q(`INSERT INTO send_usage_periods(organization_id,period_id,allowance,consumed_bytes,reserved_bytes,extra_bytes)
            VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(organization_id,period_id) DO UPDATE SET
            allowance=EXCLUDED.allowance,consumed_bytes=EXCLUDED.consumed_bytes,reserved_bytes=EXCLUDED.reserved_bytes,extra_bytes=EXCLUDED.extra_bytes`,
          [JSON.stringify(allowance), integer(consumedBytes,'CONSUMED'), integer(reservedBytes,'RESERVED'), integer(extraBytes,'EXTRA')]);
        },
        reservation: id => read<Reservation>('send_usage_reservations','reservation_id',id),
        saveReservation: async r => {
          requireValue(r.organizationId === org && r.periodId === periodId, 'PERSISTENCE_SCOPE_MISMATCH');
          await q(`INSERT INTO send_usage_reservations(organization_id,period_id,reservation_id,transfer_id,object_name,payload)
            VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(organization_id,period_id,reservation_id) DO UPDATE SET payload=EXCLUDED.payload`,
          [r.id,r.transferId,r.objectName,JSON.stringify(r)]);
        },
        event: id => read<UsageEvent>('send_usage_events','event_id',id),
        appendEvent: async e => { await q('INSERT INTO send_usage_events(organization_id,period_id,event_id,payload) VALUES($1,$2,$3,$4)',[e.id,JSON.stringify(e)]); },
        notice: id => read<Notice>('send_usage_outbox','notice_id',id),
        saveNotice: async n => { await q(`INSERT INTO send_usage_outbox(organization_id,period_id,notice_id,payload)
          VALUES($1,$2,$3,$4) ON CONFLICT(organization_id,period_id,notice_id) DO UPDATE SET payload=EXCLUDED.payload`,[n.id,JSON.stringify(n)]); },
        observation: id => read<DownloadObservation>('send_download_observations','observation_id',id),
        insertObservation: async o => {
          requireValue(o.organizationId === org && o.periodId === periodId, 'PERSISTENCE_SCOPE_MISMATCH');
          const p = await tx.period(); requireValue(p, 'ALLOWANCE_NOT_CONFIGURED');
          const window = `${o.kind}:${Math.floor(o.at / p.plan.downloadWindowMs)}`;
          await q('INSERT INTO send_download_observations(organization_id,period_id,observation_id,window_key,bytes,payload) VALUES($1,$2,$3,$4,$5,$6)',[o.id,window,integer(o.bytes,'OBSERVED_BYTES'),JSON.stringify(o)]);
        },
        windowBytes: async window => {
          const row = (await q('SELECT COALESCE(sum(bytes),0)::text AS total FROM send_download_observations WHERE organization_id=$1 AND period_id=$2 AND window_key=$3',[window])).rows[0];
          return integer(Number(row?.total), 'WINDOW_BYTES');
        },
      };
      const result = await work(c,tx); await c.query('COMMIT'); return result;
    } catch (e) { try { await c.query('ROLLBACK'); } catch { /* Preserve the originating failure. */ } throw e; } finally { c.release(); }
  }
}
