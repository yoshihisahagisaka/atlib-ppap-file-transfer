-- PHASE 3-B ACL CANDIDATE ONLY. The role must already exist through a separately approved bootstrap.
-- Never apply this file to a real database without a numbered migration and effective-ACL review.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM commercial_staff_readonly;
GRANT USAGE ON SCHEMA public TO commercial_staff_readonly;
GRANT SELECT(id,name,status,created_at) ON organizations TO commercial_staff_readonly;
GRANT SELECT(organization_id,revision,effective_from,event_type,contracted_sender_seats,price_version_id,technical_plan_id,technical_plan_version,monthly_subtotal_yen) ON commercial_contract_revisions TO commercial_staff_readonly;
GRANT SELECT(organization_id,contract_revision) ON commercial_contract_schedule_cancellations TO commercial_staff_readonly;
GRANT SELECT(price_version_id,channel,currency,tax_treatment,effective_from,rules) ON commercial_price_versions TO commercial_staff_readonly;
GRANT SELECT(organization_id,channel,revision,state,effective_from) ON commercial_price_eligibility_events TO commercial_staff_readonly;
GRANT SELECT(plan_id,version,policy,effective_from) ON commercial_technical_policy_versions TO commercial_staff_readonly;
GRANT SELECT(organization_id,period_id,allowance,consumed_bytes,reserved_bytes,extra_bytes) ON send_usage_periods TO commercial_staff_readonly;
GRANT SELECT(organization_id,billing_month,statement_version,state,approval_reference,operation_id,subtotal_yen,finalized_at) ON commercial_billing_statements TO commercial_staff_readonly;
GRANT SELECT(organization_id,billing_month,statement_version) ON commercial_billing_current_versions TO commercial_staff_readonly;
GRANT SELECT(organization_id,billing_month,statement_version,line_number,contract_revision,description,amount_yen,evidence) ON commercial_billing_statement_lines TO commercial_staff_readonly;
GRANT SELECT(issuer,subject,status) ON staff_principals TO commercial_staff_readonly;
GRANT SELECT(issuer,subject,permission) ON staff_principal_permissions TO commercial_staff_readonly;
GRANT EXECUTE ON FUNCTION commercial_staff_is_authorized(TEXT,TEXT,TEXT) TO commercial_staff_readonly;
-- No user identity, transfer token, OTP, object name, signed URL, audit detail, DML, schema CREATE or role membership.
