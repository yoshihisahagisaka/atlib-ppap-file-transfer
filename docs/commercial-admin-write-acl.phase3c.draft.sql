-- PHASE 3-C ACL CANDIDATE ONLY. Roles/functions are created only by a future approved bootstrap/migration.
-- Staff and customer write credentials must never be assigned to the public Upload runtime interchangeably.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM commercial_staff_writer,commercial_customer_admin_writer;
GRANT USAGE ON SCHEMA public TO commercial_staff_writer,commercial_customer_admin_writer;
GRANT SELECT ON staff_principals,staff_principal_permissions TO commercial_staff_writer;
GRANT SELECT,INSERT ON organizations,users,user_identities,memberships TO commercial_staff_writer;
GRANT UPDATE(status) ON organizations,users,memberships TO commercial_staff_writer;
GRANT SELECT,INSERT ON commercial_contract_revisions,commercial_contract_schedule_cancellations,commercial_entitlement_snapshots,commercial_admin_operations TO commercial_staff_writer;
GRANT SELECT,INSERT,UPDATE ON organization_plan_assignments,send_usage_periods,send_usage_reservations,send_usage_outbox TO commercial_staff_writer;
GRANT SELECT,INSERT ON send_usage_events TO commercial_staff_writer;
GRANT INSERT ON audit_logs TO commercial_staff_writer;
GRANT SELECT ON plan_versions,commercial_price_versions,commercial_price_eligibility_events TO commercial_staff_writer;
GRANT SELECT ON organizations,users,memberships,organization_plan_assignments,plan_versions TO commercial_customer_admin_writer;
GRANT UPDATE(status,can_send,role) ON memberships TO commercial_customer_admin_writer;
GRANT INSERT,SELECT ON commercial_customer_operations TO commercial_customer_admin_writer;
GRANT INSERT ON audit_logs TO commercial_customer_admin_writer;
GRANT SELECT,INSERT,UPDATE ON commercial_billing_statements,commercial_billing_current_versions TO commercial_staff_writer;
GRANT SELECT,INSERT ON commercial_billing_statement_lines TO commercial_staff_writer;
-- No DELETE/TRUNCATE, staff self-grant, user identity read for customer, transfer token, OTP, storage secret or audit-detail bulk read.
