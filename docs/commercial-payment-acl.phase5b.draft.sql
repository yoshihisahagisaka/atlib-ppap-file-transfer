-- Candidate only. Apply as send_migrator after 015 schema in isolated PostgreSQL.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM commercial_payment_writer;
GRANT USAGE ON SCHEMA public TO commercial_payment_writer;
GRANT SELECT ON commercial_prepaid_accounts,commercial_payment_orders,commercial_payment_captures TO commercial_payment_writer;
GRANT INSERT ON commercial_payment_captures TO commercial_payment_writer;
GRANT SELECT ON commercial_price_versions,commercial_price_eligibility_events TO commercial_payment_writer;
GRANT SELECT ON organizations,commercial_contract_revisions,commercial_entitlement_snapshots,organization_plan_assignments,
  send_usage_periods,send_usage_events,send_usage_outbox TO commercial_payment_writer;
GRANT INSERT ON commercial_contract_revisions,commercial_entitlement_snapshots,organization_plan_assignments,
  send_usage_periods,send_usage_events,send_usage_outbox,audit_logs TO commercial_payment_writer;
GRANT UPDATE(allowance,consumed_bytes,reserved_bytes,extra_bytes) ON send_usage_periods TO commercial_payment_writer;
GRANT UPDATE(payload) ON send_usage_outbox TO commercial_payment_writer;
-- The worker cannot create approved orders, enroll organizations, change membership,
-- mutate captures, charge the provider, read transfers or finalize old billing.
-- An order-insertion/identity-approved enrollment interface is explicitly held until 5-D.
