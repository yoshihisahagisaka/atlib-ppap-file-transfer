import {Pool} from 'pg';
import {receiptRecipientAllowed} from './services/commercialReceiptPdf';

const target='secure_send_staging';
const host='/cloudsql/atlib-secure-send-stg:asia-northeast1:secure-send-stg-db';
const roles={
  CONNECTOR:{group:'commercial_payment_connector',login:'commercial_payment_connector_login',limit:2},
  PAYMENT:{group:'commercial_payment_writer',login:'commercial_payment_writer_login',limit:1},
  RECEIPT:{group:'commercial_receipt_writer',login:'commercial_receipt_writer_login',limit:1},
} as const;
type Kind=keyof typeof roles;
export function phase6Required(name:string):string {
  const value=process.env[name];
  if(!value)throw Error('PHASE6_CONFIG_MISSING:'+name);
  return value;
}
export function phase6PrivateEnabled():boolean {
  const flag=process.env.SECURE_SEND_PHASE6_PRIVATE_LIVE_ENABLED;
  if(flag===undefined||flag==='disabled')return false;
  if(flag!=='enabled'||process.env.NODE_ENV!=='production'||
     process.env.GCP_PROJECT_ID!=='atlib-secure-send-stg')
    throw Error('PHASE6_PRIVATE_CONFIG');
  return true;
}
export function phase6PrivateOrganization():string {
  const value=phase6Required('SECURE_SEND_PHASE6_PRIVATE_ORG_ID');
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value))throw Error('PHASE6_ORG_INVALID');
  return value;
}
export function phase6Merchant():string {
  const value=phase6Required('SECURE_SEND_PHASE6_MERCHANT_ID');
  if(!/^\d{6}$/.test(value))throw Error('PHASE6_MERCHANT_INVALID');
  return value;
}
export function phase6ReceiptRecipients():ReadonlySet<string> {
  const addresses=phase6Required('SECURE_SEND_PHASE6_RECEIPT_ALLOWED_RECIPIENTS').split(',');
  if(addresses.length<2||addresses.length>10||
     addresses.some(x=>x!==x.trim()||!receiptRecipientAllowed(x,'live'))||
     new Set(addresses.map(x=>x.toLowerCase())).size!==addresses.length)
    throw Error('PHASE6_RECEIPT_RECIPIENTS_INVALID');
  return new Set(addresses.map(x=>x.toLowerCase()));
}
// NOLOGIN owns business-object ACL; the dedicated LOGIN inherits that one group.
// PostgreSQL 17 membership: INHERIT TRUE, SET FALSE, ADMIN FALSE.
// No schema changes or GRANT at startup. Verify actual authenticated identity and membership.
export async function openPhase6Pool(kind:Kind):Promise<Pool>{
  const spec=roles[kind];
  const pool=new Pool({host,port:5432,database:target,user:spec.login,
    password:phase6Required('SECURE_SEND_PHASE6_'+kind+'_DB_PASSWORD'),
    max:1,connectionTimeoutMillis:5000,idleTimeoutMillis:30000,
    application_name:'secure-send-phase6-'+kind.toLowerCase()});
  try{
    const c=await pool.connect();
    try{
      await c.query("SET statement_timeout='5s'");
      const r=await c.query(`SELECT current_database() db,
        current_user::text AS role,session_user::text AS login,
        EXISTS(SELECT 1 FROM pg_roles
          WHERE rolname=$1 AND rolcanlogin AND rolinherit AND NOT rolsuper
            AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolreplication AND NOT rolbypassrls
            AND rolconnlimit=$3) AS login_ok,
        EXISTS(SELECT 1 FROM pg_roles
          WHERE rolname=$2 AND NOT rolcanlogin AND NOT rolsuper
            AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolreplication AND NOT rolbypassrls) AS group_ok,
        (SELECT count(*) FROM pg_auth_members m JOIN pg_roles l ON l.oid=m.member
          WHERE l.rolname=$1)=1 AS one_membership,
        EXISTS(SELECT 1 FROM pg_auth_members m JOIN pg_roles l ON l.oid=m.member
          JOIN pg_roles g ON g.oid=m.roleid WHERE l.rolname=$1 AND g.rolname=$2
          AND m.inherit_option AND NOT m.set_option AND NOT m.admin_option) AS membership_ok,
        NOT EXISTS(SELECT 1 FROM pg_auth_members m JOIN pg_roles g ON g.oid=m.member
          WHERE g.rolname=$2) AS group_no_outbound`,[spec.login,spec.group,spec.limit]);
      const v=r.rows[0];
      if(r.rows.length!==1||v?.db!==target||v?.role!==spec.login||v?.login!==spec.login||
        ![v.login_ok,v.group_ok,v.one_membership,v.membership_ok,v.group_no_outbound].every(x=>x===true))
        throw Error('PHASE6_DB_ROLE_BINDING');
      // Confirm key positive/negative privileges, not business data.
      const q=await c.query(`SELECT
        has_table_privilege('public.commercial_payment_captures','INSERT') AS payment,
        has_column_privilege('public.commercial_subscpay_initial_attempts','order_id','INSERT') AS connector,
        has_function_privilege('public.commercial_receipt_work(integer,text)','EXECUTE') AS receipt`);
      const p=q.rows[0];
      if(q.rows.length!==1||p?.payment!==(kind==='PAYMENT')||
        p?.connector!==(kind==='CONNECTOR')||p?.receipt!==(kind==='RECEIPT'))
        throw Error('PHASE6_DB_ROLE_CAPABILITIES');
    }finally{c.release();}
    return pool;
  }catch(e){await pool.end();throw e;}
}

// Explicit deploy-time merchant contract. The checkout may opt into the HTTPS
// scheme for issuer-controlled frames/forms; never for scripts or XHR. No mock timeout.
// totalFlowMs may be populated only if Owner confirms a single bounded overall deadline.
export type PrivateSdkPolicy=Readonly<{totalFlowMs:number;frameOrigins:readonly string[];connectOrigins:readonly string[];formSources:readonly string[]}>;
export function privateSdkPolicy(raw:string):PrivateSdkPolicy {
  const p:unknown=JSON.parse(raw);
  if(!p||typeof p!=='object'||Array.isArray(p))throw Error('PHASE6_SDK_POLICY_INVALID');
  const x=p as Record<string,unknown>;
  if(Object.keys(x).sort().join(',')!=='connectOrigins,formSources,frameOrigins,totalFlowMs'||
    typeof x.totalFlowMs!=='number'||!Number.isSafeInteger(x.totalFlowMs)||x.totalFlowMs<1||x.totalFlowMs>2147483647)
    throw Error('PHASE6_SDK_POLICY_INVALID');
  const sources=(v:unknown,form:boolean,issuerDynamic=false):string[]=>{
    if(!Array.isArray(v)||v.length>32)throw Error('PHASE6_SDK_POLICY_INVALID');
    const result:string[]=[];
    for(const value of v){
      if(typeof value!=='string'||!/^[A-Za-z0-9:/._~-]+$/.test(value))throw Error('PHASE6_SDK_POLICY_INVALID');
      // Only the exact HTTPS scheme, and only as the sole configured issuer source.
      if(value==='https:'){
        if(!issuerDynamic||v.length!==1)throw Error('PHASE6_SDK_POLICY_INVALID');
        result.push(value);continue;
      }
      const u=new URL(value);
      if(u.protocol!=='https:'||u.username||u.password||u.port||u.search||u.hash||
        (form?(u.origin+u.pathname!==value||u.pathname==='/'||u.pathname.endsWith('/')||
           /gateway_token\.aspx/i.test(u.pathname)):u.origin!==value))
        throw Error('PHASE6_SDK_POLICY_INVALID');
      if(result.includes(value))throw Error('PHASE6_SDK_POLICY_INVALID');
      result.push(value);
    }
    return result;
  };
  return {totalFlowMs:x.totalFlowMs,frameOrigins:sources(x.frameOrigins,false,true),
    connectOrigins:sources(x.connectOrigins,false),formSources:sources(x.formSources,true,true)};
}
