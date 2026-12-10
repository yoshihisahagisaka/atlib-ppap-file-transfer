\set ON_ERROR_STOP on
BEGIN READ ONLY;
SET LOCAL statement_timeout = '30s';
SET LOCAL lock_timeout = '5s';

SELECT current_database() = 'secure_send_staging' AS database_ok,
       current_user = 'send_migrator' AS role_ok,
       current_setting('server_version_num')::int BETWEEN 170000 AND 179999 AS postgres17_ok,
       current_setting('transaction_read_only') = 'on' AS read_only_ok;

SELECT pg_get_userbyid(d.datdba) = 'send_migrator' AS database_owner_ok
FROM pg_database d WHERE d.datname = current_database();

SELECT count(*) = 14 AS required_table_count_ok,
       bool_and(pg_get_userbyid(c.relowner) = 'send_migrator') AS required_table_owners_ok
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind = 'r'
  AND c.relname = ANY(ARRAY['organizations','users','user_identities','memberships',
    'transfer_groups','transfers','organization_plan_assignments','send_usage_periods',
    'send_usage_reservations','send_usage_events','send_usage_outbox','send_download_observations',
    'plan_versions','schema_migrations']);

SELECT rolname,
       rolcanlogin AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole
         AND NOT rolinherit AND NOT rolreplication AND NOT rolbypassrls AS restricted_role_ok
FROM pg_roles WHERE rolname IN ('send_migrator','send_runtime') ORDER BY rolname;

SELECT NOT EXISTS (
  SELECT 1 FROM pg_auth_members m
  JOIN pg_roles member_role ON member_role.oid = m.member
  JOIN pg_roles granted_role ON granted_role.oid = m.roleid
  -- Match the approved effective-ACL measurement: neither application role
  -- may inherit another role. Other roles being members of these roles is
  -- not an escalation for send_migrator/send_runtime themselves.
  WHERE member_role.rolname IN ('send_migrator','send_runtime')
) AS role_membership_boundary_ok;

SELECT bool_and(
         has_table_privilege('send_migrator',format('public.%I',t),'SELECT')
     AND has_table_privilege('send_migrator',format('public.%I',t),'INSERT')
     AND has_table_privilege('send_migrator',format('public.%I',t),'UPDATE')
     AND has_table_privilege('send_migrator',format('public.%I',t),'DELETE')
       ) AS fixture_dml_ok
FROM unnest(ARRAY['organizations','users','user_identities','memberships']) AS t;

SELECT bool_and(has_table_privilege('send_migrator',format('public.%I',t),'SELECT')) AS dependency_select_ok
FROM unnest(ARRAY['transfer_groups','transfers','organization_plan_assignments','send_usage_periods',
 'send_usage_reservations','send_usage_events','send_usage_outbox','send_download_observations']) AS t;

SELECT bool_and(
         has_table_privilege('send_migrator',format('public.%I',t),'SELECT')
     AND has_table_privilege('send_migrator',format('public.%I',t),'UPDATE')
       ) AS select_for_update_ok
FROM unnest(ARRAY['organizations','users','user_identities','memberships']) AS t;

SELECT has_table_privilege('send_runtime','public.organizations','SELECT')
   AND has_table_privilege('send_runtime','public.users','SELECT')
   AND has_table_privilege('send_runtime','public.user_identities','SELECT')
   AND has_table_privilege('send_runtime','public.memberships','SELECT')
   AND NOT EXISTS (
     SELECT 1 FROM unnest(ARRAY['organizations','users','user_identities','memberships']) AS t
     WHERE has_table_privilege('send_runtime',format('public.%I',t),'INSERT')
        OR has_table_privilege('send_runtime',format('public.%I',t),'DELETE')
        OR has_table_privilege('send_runtime',format('public.%I',t),'TRUNCATE')
   )
   AND NOT EXISTS (
     SELECT 1 FROM information_schema.columns c
     WHERE c.table_schema='public'
       AND c.table_name=ANY(ARRAY['organizations','users','user_identities','memberships'])
       AND has_column_privilege('send_runtime',format('public.%I',c.table_name),c.column_name,'INSERT')
   )
   AND has_column_privilege('send_runtime','public.organizations','status','UPDATE')
   AND has_column_privilege('send_runtime','public.users','status','UPDATE')
   AND has_column_privilege('send_runtime','public.memberships','status','UPDATE')
   AND NOT EXISTS (
     SELECT 1 FROM information_schema.columns c
     WHERE c.table_schema='public'
       AND c.table_name=ANY(ARRAY['organizations','users','memberships'])
       AND c.column_name<>'status'
       AND has_column_privilege('send_runtime',format('public.%I',c.table_name),c.column_name,'UPDATE')
   )
   AND NOT EXISTS (
     SELECT 1 FROM information_schema.columns c
     WHERE c.table_schema='public' AND c.table_name='user_identities'
       AND has_column_privilege('send_runtime','public.user_identities',c.column_name,'UPDATE')
   )
   AND NOT has_schema_privilege('send_runtime','public','CREATE')
   AND NOT has_table_privilege('send_runtime','public.schema_migrations','SELECT')
   AND NOT has_database_privilege('send_runtime',current_database(),'CREATE') AS runtime_boundary_ok;

ROLLBACK;
