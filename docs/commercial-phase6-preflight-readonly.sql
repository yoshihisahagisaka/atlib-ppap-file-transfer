-- Draft only. Execute through the already approved commercial SELECT-only route
-- after integration contract approval. No role/credential provisioning here.
-- psql -X -v ON_ERROR_STOP=1, with existing approved connection; never print DSN.
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '15s';
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, public;

-- Only metadata and counts; no customer/credential/payment values.
SELECT jsonb_build_object('db',current_database(),'role',current_user,
 'postgresMajor',current_setting('server_version_num')::int/10000,
 'maxConnections',current_setting('max_connections')::int,
 'reservedConnections',current_setting('superuser_reserved_connections')::int,
 'databaseBytes',pg_database_size(current_database()),
 'allClientConnections',(SELECT count(*) FROM pg_stat_activity WHERE backend_type='client backend'),
 'targetClientConnections',(SELECT count(*) FROM pg_stat_activity WHERE backend_type='client backend' AND datname=current_database()))
 AS database_capacity;

WITH expected AS (SELECT ARRAY[
 '001_init.sql','002_transfer_groups.sql','003_sender_name.sql','004_group_download.sql',
 '006_recipient_cc.sql','007_tenant_foundation.sql','008_commercial_transfer_connection.sql',
 '009_commercial_usage.sql','010_validation_runtime_acl.sql','011_commercial_admin_schema.sql',
 '012_commercial_admin_staff_read_acl.sql','013_commercial_admin_write_acl.sql',
 '014_commercial_admin_dashboard_costs.sql']::text[] AS files),
 observed AS (SELECT count(*) AS n,array_agg(filename::text ORDER BY filename COLLATE "C") AS files
 FROM public.schema_migrations)
 SELECT jsonb_build_object('count',n,'exact014',observed.files=expected.files,
 'filenames',observed.files,'hasChecksumColumn',EXISTS(
 SELECT 1 FROM information_schema.columns WHERE table_schema='public'
 AND table_name='schema_migrations' AND column_name IN ('sha256','checksum')))
 AS migration_ledger FROM expected CROSS JOIN observed;

-- Baseline attributes and inheritance edges; candidate roles should be absent
-- until formal bootstrap is authorized. No LOGIN secrets/passwords read.
WITH roles AS (SELECT oid,rolname,rolcanlogin,rolsuper,rolcreatedb,rolcreaterole,
 rolreplication,rolbypassrls,rolinherit FROM pg_roles WHERE rolname IN
 ('send_migrator','send_runtime','commercial_staff_readonly','commercial_staff_writer',
 'commercial_customer_admin_writer','commercial_payment_writer','commercial_payment_connector',
 'commercial_receipt_writer'))
 SELECT jsonb_agg(jsonb_build_object('role',r.rolname,'login',r.rolcanlogin,'super',r.rolsuper,
 'createDb',r.rolcreatedb,'createRole',r.rolcreaterole,'replication',r.rolreplication,
 'bypassRls',r.rolbypassrls,'inherit',r.rolinherit,
 'memberOfCount',(SELECT count(*) FROM pg_auth_members m WHERE m.member=r.oid),
 'membersCount',(SELECT count(*) FROM pg_auth_members m WHERE m.roleid=r.oid))
 ORDER BY r.rolname) AS role_metadata FROM roles r;

-- Counts only; no account, invite, transfer ID or email addresses.
SELECT jsonb_build_object('organizationsByStatus',(
 SELECT jsonb_object_agg(status,n) FROM (SELECT status,count(*) n FROM public.organizations GROUP BY status)x),
 'membershipsByStatus',(SELECT jsonb_object_agg(status,n) FROM
 (SELECT status,count(*) n FROM public.memberships GROUP BY status)x),
 'activeSenders',(SELECT count(*) FROM public.memberships WHERE status='active' AND can_send),
 'transferGroups',(SELECT count(*) FROM public.transfer_groups)) AS state_counts;

-- The original application grants are not changed. Routine metadata helps
-- detect prior unexpected application/collisions without reading stored data.
SELECT jsonb_agg(jsonb_build_object('name',p.proname,
 'identityArgs',pg_get_function_identity_arguments(p.oid),
 'owner',pg_get_userbyid(p.proowner),'securityDefiner',p.prosecdef,
 'publicExecute',EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
 WHERE a.grantee=0 AND a.privilege_type='EXECUTE'))
 ORDER BY p.proname,pg_get_function_identity_arguments(p.oid)) AS routine_metadata
 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
 WHERE n.nspname='public' AND (
 p.proname LIKE 'commercial_customer_%' OR p.proname LIKE 'commercial_staff_%' OR
 p.proname LIKE 'commercial_receipt_%' OR p.proname LIKE 'commercial_payment_%' OR
 p.proname LIKE 'commercial_subscpay_%');
ROLLBACK;
