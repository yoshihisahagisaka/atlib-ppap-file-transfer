import type {Config} from './config';
import type {UsageSqlPool} from './services/pgCommercialUsageStore';
// Default off; this flag does not enable payment, receipt workers or public access.
export function privateManagementEnabled(value:string|undefined,config:Config,hasWritePool:boolean):boolean {
  if(value===undefined||value==='disabled')return false;
  if(value!=='enabled'||config.nodeEnv!=='production'||!config.commercial||!hasWritePool||
     config.gcpProjectId!=='atlib-secure-send-stg'||config.db.name!=='secure_send_staging'||
     config.db.user!=='send_runtime')throw Error('PRIVATE_MANAGEMENT_CONFIG');
  const origin=new URL(config.commercial.origin);
  if(origin.protocol!=='https:'||origin.origin!==config.commercial.origin)throw Error('PRIVATE_MANAGEMENT_CONFIG');
  return true;
}
const readFunctions=['public.commercial_customer_contract_view(uuid,uuid)',
  'public.commercial_customer_contract_change_context(uuid,uuid)',
  'public.commercial_customer_payment_history(uuid,uuid,integer,integer)',
  'public.commercial_customer_invite_list(uuid,uuid,integer,integer)'];
const writeFunctions=['public.commercial_customer_change_role(uuid,uuid,uuid,text,text,text)',
  'public.commercial_customer_invite_issue(uuid,uuid,uuid,text,text,boolean,text,uuid)',
  'public.commercial_customer_invite_revoke(uuid,uuid,uuid,uuid)',
  'public.commercial_customer_invite_accept(text,text,text,text,uuid,uuid)'];
/** Metadata only. Refuse to serve if a required routine or separation is absent.
 * No schema changes, grants, credentials, provider calls or stored business data. */
export async function assertPrivateManagementDatabase(read:UsageSqlPool,write:UsageSqlPool):Promise<void>{
  if(read===write)throw Error('PRIVATE_MANAGEMENT_POOL_SEPARATION');
  for(const [pool,role,allowed,denied] of [
    [read,'send_runtime',readFunctions,writeFunctions],
    [write,'commercial_customer_admin_writer',writeFunctions,readFunctions],
  ] as const){
    const client=await pool.connect();
    try{
      const {rows}=await client.query(`SELECT current_database() AS db,current_user AS role,
        NOT EXISTS (SELECT 1 FROM unnest($1::text[]) name
          LEFT JOIN pg_proc p ON p.oid=to_regprocedure(name)
          WHERE p.oid IS NULL OR NOT p.prosecdef OR
            p.proowner<>(SELECT oid FROM pg_roles WHERE rolname='send_migrator') OR NOT has_function_privilege(p.oid,'EXECUTE')) AS permitted,
        NOT EXISTS (SELECT 1 FROM unnest($2::text[]) name
          WHERE coalesce(has_function_privilege(to_regprocedure(name),'EXECUTE'),false)) AS separated`,[allowed,denied]);
      if(rows.length!==1||rows[0]?.db!=='secure_send_staging'||rows[0]?.role!==role||
          rows[0]?.permitted!==true||rows[0]?.separated!==true)throw Error('PRIVATE_MANAGEMENT_DB_CAPABILITIES');
    }finally{client.release();}
  }
}

const staffOperationsFunctions=['public.commercial_staff_capture_dashboard(text,text,date)',
  'public.commercial_staff_prepaid_companies(text,text,integer,integer)',
  'public.commercial_staff_prepaid_detail(text,text,uuid,integer,integer)'];
export function privateStaffOperationsEnabled(value:string|undefined,nodeEnv:string|undefined,
  target:string,readRole:string,writeRole:string,audience:string):boolean {
  if(value===undefined||value==='disabled')return false;
  if(value!=='enabled'||nodeEnv!=='production'||target!=='secure_send_staging'||
     readRole!=='commercial_staff_readonly'||writeRole!=='commercial_staff_writer'||
     !audience.startsWith('/projects/747923289662/'))throw Error('PRIVATE_STAFF_OPERATIONS_CONFIG');
  return true;
}
/** Test-labelled projected data only; never activates a live payment or document worker. */
export async function assertPrivateStaffOperationsDatabase(read:UsageSqlPool,write:UsageSqlPool):Promise<void>{
  if(read===write)throw Error('PRIVATE_STAFF_POOL_SEPARATION');
  // Reuse exact function identities; the existing staff read role alone must
  // hold these projection grants. No new table grant or DB change at startup.
  for(const [pool,role,expected] of [[read,'commercial_staff_readonly',true],
    [write,'commercial_staff_writer',false]] as const){
    const c=await pool.connect();
    try{
      const r=await c.query(`SELECT current_database() AS db,current_user AS role,
        NOT EXISTS (SELECT 1 FROM unnest($1::text[]) name
          LEFT JOIN pg_proc p ON p.oid=to_regprocedure(name)
          WHERE p.oid IS NULL OR NOT p.prosecdef OR p.proowner<>(SELECT oid FROM pg_roles WHERE rolname='send_migrator')
          OR has_function_privilege(p.oid,'EXECUTE') IS DISTINCT FROM $2::boolean) AS allowed`,[staffOperationsFunctions,expected]);
      if(r.rows.length!==1||r.rows[0]?.db!=='secure_send_staging'||r.rows[0]?.role!==role||
         r.rows[0]?.allowed!==true)throw Error('PRIVATE_STAFF_OPERATIONS_DB_CAPABILITIES');
    }finally{c.release();}
  }
}
