import type { UsageSqlPool } from './pgCommercialUsageStore';
import type { SendPrincipal } from './commercialIdentity';
import { assertCustomerAdmin } from '../domain/tenantAuthorization';
import { AuthorizationDenied } from '../domain/tenantAuthorization';

export interface CommercialManagementUser {
  userId: string;
  role: 'admin' | 'member';
  membershipStatus: 'invited' | 'active' | 'suspended';
  userStatus: 'active' | 'suspended';
  canSend: boolean;
  createdAt: string;
  emails: string[];
}

export class CommercialManagementService {
  constructor(private readonly pool: UsageSqlPool) {}

  async users(principal: SendPrincipal, offset: number, limit: number): Promise<{ users: CommercialManagementUser[]; nextOffset: number | null }> {
    assertCustomerAdmin(principal);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new Error('INVALID_PAGE');
    }
    const client = await this.pool.connect();
    let rows: Record<string, unknown>[];
    try {
      ({ rows } = await client.query(`SELECT u.id AS user_id,u.status AS user_status,u.created_at,
          m.role,m.status AS membership_status,m.can_send,
          COALESCE(array_agg(DISTINCT i.email ORDER BY i.email) FILTER (WHERE i.email IS NOT NULL),'{}') AS emails
        FROM memberships m JOIN users u ON u.id=m.user_id
        LEFT JOIN user_identities i ON i.user_id=u.id
        WHERE m.organization_id=$1 AND EXISTS (
          SELECT 1 FROM memberships actor_m JOIN users actor_u ON actor_u.id=actor_m.user_id
          JOIN organizations actor_o ON actor_o.id=actor_m.organization_id
          WHERE actor_m.organization_id=$1 AND actor_m.user_id=$2 AND actor_m.role='admin'
            AND actor_m.status='active' AND actor_u.status='active' AND actor_o.status='active')
        GROUP BY u.id,u.status,u.created_at,m.role,m.status,m.can_send
        ORDER BY u.created_at,u.id LIMIT $3 OFFSET $4`,
      [principal.organization.id, principal.user.id, limit + 1, offset]));
      if (rows.length === 0) {
        const { rows: authorization } = await client.query(`SELECT EXISTS(
          SELECT 1 FROM memberships m JOIN users u ON u.id=m.user_id JOIN organizations o ON o.id=m.organization_id
          WHERE m.organization_id=$1 AND m.user_id=$2 AND m.role='admin' AND m.status='active'
            AND u.status='active' AND o.status='active') AS allowed`,[principal.organization.id,principal.user.id]);
        if (authorization[0]?.allowed !== true) throw new AuthorizationDenied();
      }
    } finally { client.release(); }
    const page = rows.slice(0, limit).map((row: Record<string, unknown>) => ({
      userId: String(row.user_id),
      role: row.role as 'admin' | 'member',
      membershipStatus: row.membership_status as 'invited' | 'active' | 'suspended',
      userStatus: row.user_status as 'active' | 'suspended',
      canSend: row.can_send === true,
      createdAt: new Date(row.created_at as string | number | Date).toISOString(),
      emails: Array.isArray(row.emails) ? row.emails.map(String) : [],
    }));
    return { users: page, nextOffset: rows.length > limit ? offset + limit : null };
  }
}
