-- Isolated catalog-only postflight. Does not grant privileges or mutate data.
DO $phase6$
DECLARE n integer;
BEGIN
  IF current_database() <> 'secure_send_staging' OR current_user <> 'send_migrator'
     OR current_setting('server_version_num')::integer / 10000 <> 17 THEN
    RAISE EXCEPTION 'PHASE6_POSTFLIGHT_IDENTITY';
  END IF;
  SELECT count(*) INTO n FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace s ON s.oid=c.relnamespace
    WHERE s.nspname='public' AND c.relkind='r'
      AND c.relname::text=ANY(ARRAY['commercial_prepaid_accounts','commercial_payment_orders','commercial_payment_captures','commercial_subscpay_initial_attempts','commercial_subscpay_initial_outcomes','commercial_signup_approvals','commercial_signup_consents','commercial_customer_invitations','commercial_customer_invitation_ends','commercial_receipt_profiles','commercial_receipt_documents','commercial_receipt_deliveries','commercial_live_capture_confirmations'])
      AND c.relowner='send_migrator'::regrole;
  IF n <> 13 THEN RAISE EXCEPTION 'PHASE6_TABLE_OWNER'; END IF;
  WITH expected(name,definer) AS (VALUES
    ('commercial_payment_capture_guard',true),
    ('commercial_payment_capture_complete',true),
    ('commercial_prepaid_enrollment_guard',true),
    ('commercial_prepaid_allowance_guard',true),
    ('commercial_prepaid_revision_guard',true),
    ('commercial_prepaid_snapshot_guard',true),
    ('commercial_prepaid_legacy_billing_guard',true),
    ('commercial_subscpay_initial_attempt_guard',true),
    ('commercial_subscpay_initial_outcome_guard',true),
    ('commercial_signup_view',true),
    ('commercial_signup_accept',true),
    ('commercial_signup_claim_guard',true),
    ('commercial_signup_staff_order_guard',false),
    ('commercial_signup_staff_account_guard',false),
    ('commercial_signup_staff_order_complete',false),
    ('commercial_customer_contract_view',true),
    ('commercial_customer_payment_history',true),
    ('commercial_customer_change_role',true),
    ('commercial_customer_invite_issue',true),
    ('commercial_customer_invite_revoke',true),
    ('commercial_customer_invite_list',true),
    ('commercial_customer_invite_accept',true),
    ('commercial_receipt_profile_approve',true),
    ('commercial_receipt_reserve',true),
    ('commercial_receipt_render_input',true),
    ('commercial_receipt_finalize',true),
    ('commercial_receipt_work',true),
    ('commercial_receipt_claim',true),
    ('commercial_receipt_finish',true),
    ('commercial_receipt_customer_admin',true),
    ('commercial_receipt_list',true),
    ('commercial_receipt_read',true),
    ('commercial_receipt_resend',true),
    ('commercial_receipt_immutable_guard',false),
    ('commercial_receipt_profile_immutable_guard',false),
    ('commercial_staff_capture_dashboard',true),
    ('commercial_staff_prepaid_companies',true),
    ('commercial_staff_prepaid_detail',true),
    ('commercial_staff_confirm_live_capture',true),
    ('commercial_live_capture_confirmation_guard',true))
  SELECT count(*) INTO n FROM expected e
    JOIN pg_catalog.pg_proc p ON p.proname::text=e.name
    JOIN pg_catalog.pg_namespace s ON s.oid=p.pronamespace
    WHERE s.nspname='public' AND p.proowner='send_migrator'::regrole
      AND p.prosecdef=e.definer AND 'search_path=pg_catalog, public'=ANY(p.proconfig)
      AND NOT EXISTS (SELECT FROM pg_catalog.aclexplode(coalesce(p.proacl,pg_catalog.acldefault('f',p.proowner))) a
        WHERE a.grantee=0 AND a.privilege_type='EXECUTE');
  IF n <> 40 THEN RAISE EXCEPTION 'PHASE6_ROUTINE_ACL'; END IF;
  -- All new raw commercial data is behind definer routines for these roles.
  IF EXISTS (SELECT FROM unnest(ARRAY['commercial_prepaid_accounts','commercial_payment_orders','commercial_payment_captures','commercial_subscpay_initial_attempts','commercial_subscpay_initial_outcomes','commercial_signup_approvals','commercial_signup_consents','commercial_customer_invitations','commercial_customer_invitation_ends','commercial_receipt_profiles','commercial_receipt_documents','commercial_receipt_deliveries','commercial_live_capture_confirmations']) t(name)
    CROSS JOIN unnest(ARRAY['send_runtime','send_readonly','commercial_customer_admin_writer','commercial_staff_readonly']) r(name)
    WHERE pg_catalog.has_table_privilege(r.name, 'public.'||t.name,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      OR pg_catalog.has_any_column_privilege(r.name, 'public.'||t.name,'SELECT,INSERT,UPDATE,REFERENCES'))
  THEN RAISE EXCEPTION 'PHASE6_RAW_TABLE_ACL'; END IF;
  IF EXISTS (SELECT FROM unnest(ARRAY['public.commercial_customer_contract_view(uuid,uuid)','public.commercial_customer_payment_history(uuid,uuid,integer,integer)','public.commercial_customer_invite_list(uuid,uuid,integer,integer)']) f(name)
    WHERE NOT pg_catalog.has_function_privilege('send_runtime',f.name,'EXECUTE')
       OR pg_catalog.has_function_privilege('commercial_customer_admin_writer',f.name,'EXECUTE'))
  THEN RAISE EXCEPTION 'PHASE6_ROUTINE_MATRIX'; END IF;
  IF EXISTS (SELECT FROM unnest(ARRAY['public.commercial_customer_change_role(uuid,uuid,uuid,text,text,text)','public.commercial_customer_invite_issue(uuid,uuid,uuid,text,text,boolean,text,uuid)','public.commercial_customer_invite_revoke(uuid,uuid,uuid,uuid)','public.commercial_customer_invite_accept(text,text,text,text,uuid,uuid)']) f(name)
    WHERE NOT pg_catalog.has_function_privilege('commercial_customer_admin_writer',f.name,'EXECUTE')
       OR pg_catalog.has_function_privilege('send_runtime',f.name,'EXECUTE'))
  THEN RAISE EXCEPTION 'PHASE6_ROUTINE_MATRIX'; END IF;
  IF EXISTS (SELECT FROM unnest(ARRAY['public.commercial_staff_capture_dashboard(text,text,date)','public.commercial_staff_prepaid_companies(text,text,integer,integer)','public.commercial_staff_prepaid_detail(text,text,uuid,integer,integer)']) f(name)
    WHERE NOT pg_catalog.has_function_privilege('commercial_staff_readonly',f.name,'EXECUTE')
       OR pg_catalog.has_function_privilege('commercial_staff_writer',f.name,'EXECUTE'))
  THEN RAISE EXCEPTION 'PHASE6_ROUTINE_MATRIX'; END IF;
  IF NOT pg_catalog.has_function_privilege('commercial_staff_writer','public.commercial_staff_confirm_live_capture(text,text,uuid,text,text,jsonb)','EXECUTE')
    OR EXISTS(SELECT FROM unnest(ARRAY['send_runtime','send_readonly','commercial_staff_readonly','commercial_customer_admin_writer','commercial_payment_writer','commercial_payment_connector','commercial_receipt_writer']) r(name)
       WHERE pg_catalog.has_function_privilege(r.name,'public.commercial_staff_confirm_live_capture(text,text,uuid,text,text,jsonb)','EXECUTE'))
    OR EXISTS(SELECT FROM unnest(ARRAY['commercial_staff_writer','commercial_payment_writer','commercial_payment_connector','commercial_receipt_writer']) r(name)
       WHERE pg_catalog.has_table_privilege(r.name,'public.commercial_live_capture_confirmations','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         OR pg_catalog.has_any_column_privilege(r.name,'public.commercial_live_capture_confirmations','SELECT,INSERT,UPDATE,REFERENCES'))
  THEN RAISE EXCEPTION 'PHASE6_MANUAL_CONFIRMATION_ACL'; END IF;
END
$phase6$;
