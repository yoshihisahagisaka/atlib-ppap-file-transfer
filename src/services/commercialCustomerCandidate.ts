import type { UsageSqlPool } from './pgCommercialUsageStore';
import type { SendPrincipal } from './commercialIdentity';
import { assertCustomerAdmin, AuthorizationDenied } from '../domain/tenantAuthorization';
import { identifier, requireValue } from '../domain/commercialUsage';
import { canonicalSha256 } from './commercialAdministration';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export type MemberRole = 'admin'|'member';
export type RoleResult = 'COMMITTED'|'ALREADY_COMMITTED'|'CONFLICT'|'LAST_ACTIVE_ADMIN';
export class CommercialCustomerCandidate {
  constructor(private readonly readPool: UsageSqlPool, private readonly writePool: UsageSqlPool | null) {}
  private async read(actor: SendPrincipal, sql: string, tail: unknown[] = []): Promise<unknown> {
    assertCustomerAdmin(actor);
    const client = await this.readPool.connect();
    try {
      const {rows} = await client.query(sql,[actor.organization.id,actor.user.id,...tail]);
      if(rows.length!==1 || rows[0]?.value==null) throw new AuthorizationDenied();
      return rows[0].value;
    } finally { client.release(); }
  }
  contract(actor: SendPrincipal): Promise<unknown> {
    return this.read(actor,'SELECT commercial_customer_contract_view($1,$2) AS value');
  }
  async payments(actor: SendPrincipal,offset:number,limit:number): Promise<unknown> {
    assertCustomerAdmin(actor);
    requireValue(Number.isSafeInteger(offset)&&offset>=0&&offset<=1000000&&Number.isSafeInteger(limit)&&limit>=1&&limit<=100,'INVALID_PAGE');
    return this.read(actor,'SELECT commercial_customer_payment_history($1,$2,$3,$4) AS value',[offset,limit]);
  }
  async role(actor:SendPrincipal,targetUserId:string,role:MemberRole,operationId:string,suppliedHash:string):Promise<RoleResult> {
    assertCustomerAdmin(actor); identifier(operationId);
    requireValue(uuid.test(targetUserId)&& (role==='admin'||role==='member'),'INVALID_REQUEST');
    const hash=canonicalSha256({kind:'membership_role',organizationId:actor.organization.id,actorUserId:actor.user.id,targetUserId,role});
    requireValue(hash===suppliedHash,'COMMAND_HASH_MISMATCH');
    if(!this.writePool)throw new AuthorizationDenied();
    const client=await this.writePool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
      await client.query("SET LOCAL statement_timeout='15s'");
      await client.query("SET LOCAL lock_timeout='5s'");
      const {rows}=await client.query('SELECT commercial_customer_change_role($1,$2,$3,$4,$5,$6) AS value',
        [actor.organization.id,actor.user.id,targetUserId,role,operationId,hash]);
      const result=rows[0]?.value;
      if(result==='DENIED')throw new AuthorizationDenied();
      if(result!=='COMMITTED'&&result!=='ALREADY_COMMITTED'&&result!=='LAST_ACTIVE_ADMIN'&&result!=='CONFLICT')throw Error('ROLE_RESULT_UNKNOWN');
      await client.query('COMMIT');
      return result;
    }catch(error){try{await client.query('ROLLBACK');}catch{}throw error;}finally{client.release();}
  }
}
