-- PHASE 3-C ACL CANDIDATE ONLY. Roles/functions are created only by a future approved bootstrap/migration.
-- Staff and customer write credentials must never be assigned to the public Upload runtime interchangeably.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM commercial_staff_writer,commercial_customer_admin_writer;
GRANT USAGE ON SCHEMA public TO commercial_staff_writer,commercial_customer_admin_writer;
GRANT EXECUTE ON FUNCTION commercial_staff_authorized_for_write(TEXT,TEXT,TEXT) TO commercial_staff_writer;
GRANT EXECUTE ON FUNCTION commercial_staff_is_authorized(TEXT,TEXT,TEXT) TO commercial_staff_writer;
GRANT EXECUTE ON FUNCTION commercial_staff_stop_senders(TEXT,TEXT,UUID) TO commercial_staff_writer;
GRANT EXECUTE ON FUNCTION commercial_monthly_apply_exists(UUID,DATE) TO commercial_staff_writer;
GRANT EXECUTE ON FUNCTION commercial_customer_admin_authorized_for_write(UUID,UUID) TO commercial_customer_admin_writer;
GRANT EXECUTE ON FUNCTION commercial_customer_set_sender(UUID,UUID,UUID,BOOLEAN) TO commercial_customer_admin_writer;
GRANT EXECUTE ON FUNCTION commercial_customer_suspend_member(UUID,UUID,UUID) TO commercial_customer_admin_writer;
GRANT SELECT ON commercial_identity_approval_evidence,commercial_identity_evidence_consumptions TO commercial_staff_writer;
GRANT INSERT ON commercial_identity_evidence_consumptions TO commercial_staff_writer;
GRANT SELECT,INSERT ON organizations,users,user_identities,memberships TO commercial_staff_writer;
GRANT UPDATE(status) ON organizations,users,memberships TO commercial_staff_writer;
GRANT SELECT,INSERT ON commercial_contract_revisions,commercial_contract_schedule_cancellations,commercial_entitlement_snapshots,commercial_admin_operations TO commercial_staff_writer;
GRANT SELECT,INSERT ON organization_plan_assignments,send_usage_periods TO commercial_staff_writer;
GRANT UPDATE(plan_id,version) ON organization_plan_assignments TO commercial_staff_writer;
GRANT UPDATE(allowance,consumed_bytes,reserved_bytes,extra_bytes) ON send_usage_periods TO commercial_staff_writer;
GRANT SELECT ON send_usage_reservations,send_usage_outbox TO commercial_staff_writer;
GRANT SELECT,INSERT ON send_usage_events TO commercial_staff_writer;
GRANT INSERT ON audit_logs TO commercial_staff_writer;
GRANT SELECT ON plan_versions,commercial_price_versions,commercial_price_eligibility_events,commercial_technical_policy_versions TO commercial_staff_writer;
GRANT SELECT ON organizations,users,memberships,organization_plan_assignments,plan_versions TO commercial_customer_admin_writer;
GRANT SELECT ON commercial_contract_revisions,commercial_contract_schedule_cancellations,send_usage_periods TO commercial_customer_admin_writer;
GRANT INSERT,SELECT ON commercial_customer_operations TO commercial_customer_admin_writer;
GRANT INSERT ON audit_logs TO commercial_customer_admin_writer;
GRANT SELECT,INSERT ON commercial_billing_statements TO commercial_staff_writer;
GRANT SELECT ON commercial_billing_current_versions TO commercial_staff_writer;
GRANT UPDATE(state,finalized_at,approval_reference,operation_id) ON commercial_billing_statements TO commercial_staff_writer;
GRANT SELECT,INSERT ON commercial_billing_statement_lines TO commercial_staff_writer;
-- No DELETE/TRUNCATE, staff self-grant, user identity read for customer, transfer token, OTP, storage secret or audit-detail bulk read.
