-- Phase 5-D isolated candidate only; apply after Phase 5-C in disposable PG17.
-- Staff approves one new company/initial order. Customer can accept only
-- its own approved immutable terms. No payment/allowance write by customer.
CREATE TABLE commercial_signup_approvals (
  organization_id uuid PRIMARY KEY,
  order_id text NOT NULL UNIQUE,
  operation_id text NOT NULL UNIQUE REFERENCES commercial_admin_operations(operation_id),
  terms_version text NOT NULL CHECK(terms_version~'^[A-Za-z0-9_.:-]{1,160}$'),
  terms_text text NOT NULL CHECK(length(terms_text) BETWEEN 1 AND 12000),
  terms_sha256 text NOT NULL CHECK(terms_sha256=encode(sha256(convert_to(terms_text,'UTF8')),'hex')),
  FOREIGN KEY(organization_id,order_id) REFERENCES commercial_payment_orders(organization_id,order_id)
);
CREATE TABLE commercial_signup_consents (
  organization_id uuid PRIMARY KEY,
  order_id text NOT NULL UNIQUE REFERENCES commercial_signup_approvals(order_id),
  user_id uuid NOT NULL,
  terms_sha256 text NOT NULL CHECK(terms_sha256~'^[0-9a-f]{64}$'),
  accepted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(organization_id,user_id) REFERENCES memberships(organization_id,user_id)
);
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['commercial_signup_approvals','commercial_signup_consents'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION commercial_history_append_only()',t||'_immutable',t);
    EXECUTE format('CREATE TRIGGER %I BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION commercial_history_append_only()',t||'_no_truncate',t);
  END LOOP;
END $$;
-- Exact preapproved initial administrator, not any email or tenant selector.
CREATE FUNCTION commercial_signup_view(p_org uuid,p_user uuid) RETURNS TABLE(
  order_data jsonb, company_name text, approved_email text, terms_version text,
  terms_text text, terms_sha256 text, consented boolean, attempted boolean, committed boolean)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  SELECT o.expected_order,z.name,i.email,s.terms_version,s.terms_text,s.terms_sha256,
    EXISTS(SELECT 1 FROM commercial_signup_consents c WHERE c.organization_id=p_org AND c.order_id=s.order_id AND c.user_id=p_user AND c.terms_sha256=s.terms_sha256),
    EXISTS(SELECT 1 FROM commercial_subscpay_initial_attempts a WHERE a.organization_id=p_org),
    EXISTS(SELECT 1 FROM commercial_payment_captures p WHERE p.organization_id=p_org AND p.order_id=s.order_id AND p.purpose='initial_contract')
  FROM commercial_signup_approvals s JOIN commercial_payment_orders o ON o.organization_id=s.organization_id AND o.order_id=s.order_id
  JOIN commercial_prepaid_accounts a ON a.organization_id=s.organization_id
  JOIN commercial_identity_evidence_consumptions c ON c.approval_reference=a.identity_approval_reference AND c.organization_id=s.organization_id AND c.operation_id=s.operation_id
  JOIN commercial_identity_approval_evidence e ON e.approval_reference=c.approval_reference AND e.organization_id=c.organization_id AND e.user_id=c.user_id AND e.operation_id=c.operation_id AND e.state='approved'
  JOIN organizations z ON z.id=s.organization_id AND z.status='active'
  JOIN users u ON u.id=c.user_id AND u.status='active'
  JOIN memberships m ON m.organization_id=z.id AND m.user_id=u.id AND m.role='admin' AND m.status='active'
  JOIN user_identities i ON i.user_id=u.id AND i.issuer=e.issuer AND i.subject=e.subject AND i.email=e.email
  WHERE s.organization_id=p_org AND u.id=p_user AND o.purpose='initial_contract' AND o.environment='test';
$$;
CREATE FUNCTION commercial_signup_accept(p_org uuid,p_user uuid,p_order text,p_hash text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE v record; n integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('send-usage:'||p_org::text,0));
  SELECT * INTO v FROM commercial_signup_view(p_org,p_user);
  IF NOT FOUND OR v.order_data->>'orderId' IS DISTINCT FROM p_order OR v.terms_sha256 IS DISTINCT FROM p_hash
    OR v.attempted OR v.committed OR (v.order_data->>'expiresAt')::bigint <= extract(epoch FROM clock_timestamp())*1000
    OR (v.order_data->>'createdAt')::bigint > extract(epoch FROM clock_timestamp())*1000 THEN RETURN false; END IF;
  IF v.consented THEN RETURN true; END IF;
  INSERT INTO commercial_signup_consents(organization_id,order_id,user_id,terms_sha256)
    VALUES(p_org,p_order,p_user,p_hash) ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS n=ROW_COUNT;
  RETURN n=1;
END $$;
-- Independently guard the durable claim. A client callback is never a payment proof.
-- With the 5-D candidate installed, all initial claims require the approved applicant's consent.
CREATE FUNCTION commercial_signup_claim_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE v record;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('send-usage:'||NEW.organization_id::text,0));
  SELECT w.* INTO v FROM commercial_signup_consents c
    CROSS JOIN LATERAL commercial_signup_view(c.organization_id,c.user_id) w
    WHERE c.organization_id=NEW.organization_id AND c.order_id=NEW.order_id;
  IF NOT FOUND OR NOT v.consented OR v.attempted OR v.committed
     OR v.order_data->>'orderId' IS DISTINCT FROM NEW.order_id
     OR (v.order_data->>'expiresAt')::bigint <= extract(epoch FROM clock_timestamp())*1000 THEN
    -- Duplicate attempts remain fail closed. Service maps exception to HOLD.
    RAISE EXCEPTION 'approved signup consent required' USING ERRCODE='23514';
  END IF;
  -- Joint purchase eligibility must still be the approved latest effective revision.
  IF v.order_data->>'priceVersionId'='issue-13-un-special-v1' AND NOT EXISTS(
    SELECT 1 FROM commercial_payment_orders o JOIN LATERAL(
      SELECT revision,state,approval_reference FROM commercial_price_eligibility_events
       WHERE organization_id=o.organization_id AND channel='un_special'
       AND effective_from<=(clock_timestamp() AT TIME ZONE 'Asia/Tokyo')::date
       ORDER BY effective_from DESC,revision DESC LIMIT 1) e ON true
    WHERE o.order_id=NEW.order_id AND e.state='approved' AND e.revision=o.eligibility_revision AND e.approval_reference=o.eligibility_approval_reference
  ) THEN RAISE EXCEPTION 'signup eligibility changed' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER commercial_signup_consent_before_claim BEFORE INSERT ON commercial_subscpay_initial_attempts
  FOR EACH ROW EXECUTE FUNCTION commercial_signup_claim_guard();

REVOKE ALL ON commercial_signup_approvals,commercial_signup_consents FROM PUBLIC,send_runtime,send_readonly,commercial_staff_readonly,commercial_staff_writer,commercial_customer_admin_writer,commercial_payment_writer,commercial_payment_connector;
REVOKE ALL ON FUNCTION commercial_signup_view(uuid,uuid),commercial_signup_accept(uuid,uuid,text,text),commercial_signup_claim_guard() FROM PUBLIC;
-- Existing staff writer owns enrollment/approval; never grant to customer/connector/payment writer.
GRANT SELECT,INSERT ON commercial_prepaid_accounts,commercial_payment_orders,commercial_signup_approvals TO commercial_staff_writer;
GRANT EXECUTE ON FUNCTION commercial_signup_view(uuid,uuid),commercial_signup_accept(uuid,uuid,text,text) TO commercial_customer_admin_writer;
-- The incremental staff grant is intentionally for test initial enrollment only.
-- Use SECURITY INVOKER so current_user is the separate connection's role.
CREATE FUNCTION commercial_signup_staff_order_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
  IF current_user='commercial_staff_writer' AND
    (NEW.purpose<>'initial_contract' OR NEW.environment<>'test' OR EXISTS(
      SELECT 1 FROM commercial_payment_orders o WHERE o.organization_id=NEW.organization_id)) THEN
    RAISE EXCEPTION 'only one test initial signup order is permitted' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER commercial_signup_staff_order BEFORE INSERT ON commercial_payment_orders
  FOR EACH ROW EXECUTE FUNCTION commercial_signup_staff_order_guard();
CREATE FUNCTION commercial_signup_staff_account_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
  IF current_user='commercial_staff_writer' AND NEW.environment<>'test' THEN
    RAISE EXCEPTION 'only test signup enrollment is permitted' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER commercial_signup_staff_account BEFORE INSERT ON commercial_prepaid_accounts
  FOR EACH ROW EXECUTE FUNCTION commercial_signup_staff_account_guard();
CREATE FUNCTION commercial_signup_staff_order_complete() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
  IF current_user='commercial_staff_writer' AND NOT EXISTS(
    SELECT 1 FROM commercial_signup_approvals s
    WHERE s.organization_id=NEW.organization_id AND s.order_id=NEW.order_id) THEN
    RAISE EXCEPTION 'signup approval must commit with initial order' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER commercial_signup_staff_order_complete_gate AFTER INSERT ON commercial_payment_orders
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION commercial_signup_staff_order_complete();
REVOKE ALL ON FUNCTION commercial_signup_staff_order_guard(),commercial_signup_staff_account_guard(),commercial_signup_staff_order_complete() FROM PUBLIC;
