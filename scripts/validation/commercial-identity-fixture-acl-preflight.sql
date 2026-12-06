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

SELECT bool_and(has_table_privilege('send_migrator',format('public.%I',t),'SELECT,INSERT,UPDATE,DELETE')) AS fixture_dml_ok
FROM unnest(ARRAY['organizations','users','user_identities','memberships']) AS t;

SELECT bool_and(has_table_privilege('send_migrator',format('public.%I',t),'SELECT')) AS dependency_select_ok
FROM unnest(ARRAY['transfer_groups','transfers','organization_plan_assignments','send_usage_periods',
 'send_usage_reservations','send_usage_events','send_usage_outbox','send_download_observations']) AS t;

SELECT has_table_privilege('send_migrator','public.organizations','SELECT,UPDATE')
   AND has_table_privilege('send_migrator','public.users','SELECT,UPDATE')
   AND has_table_privilege('send_migrator','public.memberships','SELECT,UPDATE')
   AND has_table_privilege('send_migrator','public.user_identities','SELECT,UPDATE') AS select_for_update_ok;

SELECT has_table_privilege('send_runtime','public.organizations','SELECT')
   AND has_table_privilege('send_runtime','public.users','SELECT')
   AND has_table_privilege('send_runtime','public.user_identities','SELECT')
   AND has_table_privilege('send_runtime','public.memberships','SELECT')
   AND NOT has_table_privilege('send_runtime','public.organizations','INSERT,DELETE')
   AND NOT has_table_privilege('send_runtime','public.users','INSERT,DELETE')
   AND NOT has_table_privilege('send_runtime','public.user_identities','INSERT,UPDATE,DELETE')
   AND NOT has_table_privilege('send_runtime','public.memberships','INSERT,DELETE')
   AND NOT has_schema_privilege('send_runtime','public','CREATE')
   AND NOT has_database_privilege('send_runtime',current_database(),'CREATE') AS runtime_boundary_ok;

ROLLBACK;
