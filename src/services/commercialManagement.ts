import type { UsageSqlPool } from './pgCommercialUsageStore';
import type { SendPrincipal } from './commercialIdentity';
import { assertCustomerAdmin } from '../domain/tenantAuthorization';

export interface CommercialManagementUser {
  userId: string;
  role: 'admin' | 'member';
  membershipStatus: 'invited' | 'active' | 'suspended';
  userStatus: 'active' | 'suspended';
  canSend: boolean;
  createdAt: string;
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
          m.role,m.status AS membership_status,m.can_send
        FROM memberships m JOIN users u ON u.id=m.user_id
        WHERE m.organization_id=$1
        ORDER BY u.created_at,u.id LIMIT $2 OFFSET $3`, [principal.organization.id, limit + 1, offset]));
    } finally { client.release(); }
    const page = rows.slice(0, limit).map((row: Record<string, unknown>) => ({
      userId: String(row.user_id),
      role: row.role as 'admin' | 'member',
      membershipStatus: row.membership_status as 'invited' | 'active' | 'suspended',
      userStatus: row.user_status as 'active' | 'suspended',
      canSend: row.can_send === true,
      createdAt: new Date(row.created_at as string | number | Date).toISOString(),
    }));
    return { users: page, nextOffset: rows.length > limit ? offset + limit : null };
  }
}
