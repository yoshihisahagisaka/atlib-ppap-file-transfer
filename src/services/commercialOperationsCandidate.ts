import type { VerifiedIapGoogleIdentity } from '../lib/iapGoogleIdentity';
import type { UsageSqlPool } from './pgCommercialUsageStore';
import { validateDashboardMonth } from './commercialDashboard';
import type { StaffPermission } from './commercialStaffManagement';

export const operationsPermissions: readonly StaffPermission[] = [
  'dashboard:read','organizations:read','billing:preview','organizations:write','contracts:write','billing:finalize','costs:write'
];
const page=(offset:number,limit:number)=>{
  if(!Number.isSafeInteger(offset)||offset<0||offset>1000000||!Number.isSafeInteger(limit)||limit<1||limit>100)throw Error('INVALID_PAGE');
};
/** Read-only, isolated, test-capture projection. No payment/receipt worker or legacy monthly writes. */
export class CommercialOperationsCandidate {
  constructor(private readonly pool:UsageSqlPool,private readonly now:()=>number=Date.now){}
  private async value(identity:VerifiedIapGoogleIdentity,sql:string,args:unknown[]) {
    if(identity.issuer!=='https://accounts.google.com'||!/^\d{1,255}$/.test(identity.subject))throw Error('STAFF_ACCESS_DENIED');
    const client=await this.pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await client.query("SET LOCAL statement_timeout='15s'");
      const r=await client.query(sql,[identity.issuer,identity.subject,...args]);
      if(r.rows.length!==1)throw Error('PROJECTION_UNAVAILABLE');
      const v=r.rows[0]?.value;
      await client.query('COMMIT');
      return v;
    } catch(e){try{await client.query('ROLLBACK');}catch{}throw e;} finally{client.release();}
  }
  async permissions(identity:VerifiedIapGoogleIdentity):Promise<StaffPermission[]> {
    const v=await this.value(identity,`SELECT coalesce(jsonb_agg(p ORDER BY p) FILTER(WHERE public.commercial_staff_is_authorized($1,$2,p)), '[]'::jsonb) AS value FROM unnest($3::text[]) p`,[operationsPermissions]);
    if(!Array.isArray(v)||v.some(p=>!operationsPermissions.includes(p)))throw Error('PROJECTION_UNAVAILABLE');
    if(!v.includes('dashboard:read')&&!v.includes('organizations:read'))throw Error('STAFF_ACCESS_DENIED');
    return v as StaffPermission[];
  }
  async dashboard(identity:VerifiedIapGoogleIdentity,month:string) {
    validateDashboardMonth(month,this.now());
    if(month<'2000-01')throw Error('INVALID_MONTH');
    const v=await this.value(identity,'SELECT public.commercial_staff_capture_dashboard($1,$2,$3::date) AS value',[month+'-01']);
    if(v===null)throw Error('STAFF_ACCESS_DENIED'); return v;
  }
  async companies(identity:VerifiedIapGoogleIdentity,offset:number,limit:number) {
    page(offset,limit);
    const v=await this.value(identity,'SELECT public.commercial_staff_prepaid_companies($1,$2,$3::integer,$4::integer) AS value',[offset,limit]);
    if(v===null)throw Error('STAFF_ACCESS_DENIED');return v;
  }
  async detail(identity:VerifiedIapGoogleIdentity,organizationId:string,offset:number,limit:number) {
    page(offset,limit);
    if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(organizationId))throw Error('INVALID_ORGANIZATION');
    const v=await this.value(identity,'SELECT public.commercial_staff_prepaid_detail($1,$2,$3::uuid,$4::integer,$5::integer) AS value',[organizationId,offset,limit]);
    // Null means unauthorized or missing/out-of-scope; do not reveal which.
    if(v===null)throw Error('STAFF_ACCESS_DENIED');return v;
  }
}
