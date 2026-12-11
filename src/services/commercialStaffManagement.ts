import type { UsageSqlPool } from './pgCommercialUsageStore';
import { previewCommercialMonthlyPrice, type CommercialPriceVersionId } from '../domain/commercialPricing';
import type { VerifiedIapGoogleIdentity } from '../lib/iapGoogleIdentity';

export type StaffPermission = 'organizations:read' | 'billing:preview';
export interface CommercialStaffPrincipal { identity: VerifiedIapGoogleIdentity; permissions: ReadonlySet<StaffPermission>; }

export class CommercialStaffRepository {
  constructor(private readonly pool: UsageSqlPool) {}
  async authorize(identity: VerifiedIapGoogleIdentity, required: StaffPermission): Promise<CommercialStaffPrincipal> {
    const client=await this.pool.connect();
    try {
      const {rows}=await client.query(`SELECT p.permission FROM staff_principals s
        JOIN staff_principal_permissions p ON p.issuer=s.issuer AND p.subject=s.subject
        WHERE s.issuer=$1 AND s.subject=$2 AND s.status='active'`,[identity.issuer,identity.subject]);
      const permissions=new Set(rows.map(r=>String(r.permission) as StaffPermission));
      if(!permissions.has(required)) throw new Error('STAFF_ACCESS_DENIED');
      return {identity,permissions};
    } finally { client.release(); }
  }
}

export class CommercialStaffManagementService {
  constructor(private readonly pool: UsageSqlPool) {}
  async organizations(offset:number,limit:number) {
    if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>100)throw new Error('INVALID_PAGE');
    const client=await this.pool.connect();try{
      const {rows}=await client.query(`SELECT o.id,o.name,o.status,
        c.revision,c.effective_from,c.event_type,c.contracted_sender_seats,c.price_version_id,
        u.period_id,u.consumed_bytes,u.reserved_bytes,u.extra_bytes
        FROM organizations o
        LEFT JOIN LATERAL (SELECT revision,effective_from,event_type,contracted_sender_seats,price_version_id
          FROM commercial_contract_revisions WHERE organization_id=o.id ORDER BY effective_from DESC,revision DESC LIMIT 1) c ON true
        LEFT JOIN LATERAL (SELECT period_id,consumed_bytes,reserved_bytes,extra_bytes FROM send_usage_periods
          WHERE organization_id=o.id ORDER BY period_id DESC LIMIT 1) u ON true
        ORDER BY o.created_at,o.id LIMIT $1 OFFSET $2`,[limit+1,offset]);
      return {organizations:rows.slice(0,limit),nextOffset:rows.length>limit?offset+limit:null};
    }finally{client.release();}
  }
  async preview(organizationId:string,priceVersionId:CommercialPriceVersionId,contractedSenderSeats:number){
    const client=await this.pool.connect();try{
      const {rows}=await client.query(`SELECT EXISTS(SELECT 1 FROM commercial_price_eligibility_events e
        WHERE e.organization_id=$1 AND e.channel='un_special' AND e.effective_from<=CURRENT_DATE) AS has_record,
        (SELECT e.state='approved' FROM commercial_price_eligibility_events e
          WHERE e.organization_id=$1 AND e.channel='un_special' AND e.effective_from<=CURRENT_DATE ORDER BY e.revision DESC LIMIT 1) AS approved`,[organizationId]);
      return previewCommercialMonthlyPrice(priceVersionId,contractedSenderSeats,
        {unSpecialEligibilityApproved:rows[0]?.has_record===true&&rows[0]?.approved===true});
    }finally{client.release();}
  }
}
