-- Phase 6 formal forward source candidate; isolated PG17 acceptance first.
-- Phase 5-C OFFLINE candidate. After Phase 5-B candidate, isolated PG17 only.
-- Never place in migrations/ or run on GCP. Role pre-created NOLOGIN by
-- isolated bootstrap; no production role/Secret/IAM creation.
CREATE TABLE commercial_subscpay_initial_attempts (
  organization_id uuid PRIMARY KEY,
  order_id text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(organization_id,order_id),
  FOREIGN KEY(organization_id,order_id) REFERENCES commercial_payment_orders(organization_id,order_id)
);
CREATE FUNCTION commercial_subscpay_initial_attempt_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM commercial_payment_orders o JOIN organizations z ON z.id=o.organization_id AND z.status='active'
    WHERE o.organization_id=NEW.organization_id AND o.order_id=NEW.order_id
      AND o.provider='subsc-pay' AND o.environment IN ('test','live') AND o.purpose='initial_contract'
      AND (o.expected_order->>'createdAt')::bigint <= extract(epoch FROM clock_timestamp())*1000
      AND (o.expected_order->>'expiresAt')::bigint > extract(epoch FROM clock_timestamp())*1000
  ) OR EXISTS(SELECT 1 FROM commercial_payment_captures p
      WHERE p.organization_id=NEW.organization_id AND p.purpose='initial_contract') THEN
    RAISE EXCEPTION 'initial attempt not permitted' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER commercial_subscpay_initial_attempt_matches BEFORE INSERT ON commercial_subscpay_initial_attempts
FOR EACH ROW EXECUTE FUNCTION commercial_subscpay_initial_attempt_guard();
CREATE TABLE commercial_subscpay_initial_outcomes (
  organization_id uuid NOT NULL,
  order_id text PRIMARY KEY,
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(organization_id,order_id) REFERENCES commercial_subscpay_initial_attempts(organization_id,order_id),
  CHECK ((jsonb_typeof(result)='object' AND (
    (result->>'status'='HOLD' AND result-ARRAY['status','reason']='{}'::jsonb
      AND result->>'reason' IN ('HTTP_UNKNOWN','FORMAT','ACID_NOT_ASSURED','FIELD_COUNT','PROVIDER_REPORTED_FAILURE',
        'RESULT_OR_ID','ORDER_MISMATCH','AMOUNT_MISMATCH','RECURRING_MISMATCH','SCHEDULE_MISMATCH',
        'TRIAL_MISMATCH','TRANSPORT_UNKNOWN','ORDER_EXPIRED_AFTER_CLAIM'))
    OR
    (result->>'status'='CAPTURE_ACK' AND result-ARRAY['status','gid','acid','cod','subtotal','tax','shipping','total']='{}'::jsonb
      AND result->>'gid'~'^[0-9]{1,160}$' AND result->>'gid'!~'^0+$'
      AND result->>'acid'~'^[0-9]{1,160}$' AND result->>'acid'!~'^0+$'
      AND result->>'cod'~'^[A-Za-z0-9]{1,50}$'
      AND jsonb_typeof(result->'subtotal')='number' AND result->>'subtotal'~'^[0-9]{1,7}$'
      AND jsonb_typeof(result->'tax')='number' AND result->>'tax'~'^[0-9]{1,7}$'
      AND result->'shipping'='0'::jsonb
      AND jsonb_typeof(result->'total')='number' AND result->>'total'~'^[0-9]{1,7}$'
      AND (result->>'total')::numeric=(result->>'subtotal')::numeric+(result->>'tax')::numeric
      AND (result->>'total')::numeric>0)
  )) IS TRUE)
);
CREATE FUNCTION commercial_subscpay_initial_outcome_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE o commercial_payment_orders%ROWTYPE;
BEGIN
  SELECT * INTO o FROM commercial_payment_orders WHERE order_id=NEW.order_id AND organization_id=NEW.organization_id;
  IF NOT FOUND OR (NEW.result->>'status'='CAPTURE_ACK' AND (
    NEW.result->>'cod' IS DISTINCT FROM o.cod OR
    NEW.result->'subtotal' IS DISTINCT FROM o.expected_order->'subtotalYen' OR
    NEW.result->'tax' IS DISTINCT FROM o.expected_order->'taxYen' OR
    NEW.result->'total' IS DISTINCT FROM o.expected_order->'totalYen')) THEN
    RAISE EXCEPTION 'initial ACK order mismatch' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER commercial_subscpay_initial_outcome_matches BEFORE INSERT ON commercial_subscpay_initial_outcomes
FOR EACH ROW EXECUTE FUNCTION commercial_subscpay_initial_outcome_guard();
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['commercial_subscpay_initial_attempts','commercial_subscpay_initial_outcomes'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION commercial_history_append_only()',t||'_immutable',t);
    EXECUTE format('CREATE TRIGGER %I BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION commercial_history_append_only()',t||'_no_truncate',t);
  END LOOP;
END $$;
REVOKE ALL ON commercial_subscpay_initial_attempts,commercial_subscpay_initial_outcomes FROM PUBLIC,
  send_runtime,send_readonly,commercial_staff_readonly,commercial_staff_writer,commercial_customer_admin_writer,commercial_payment_writer;
REVOKE ALL ON FUNCTION commercial_subscpay_initial_attempt_guard(),commercial_subscpay_initial_outcome_guard() FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO commercial_payment_connector;
GRANT SELECT ON commercial_payment_orders TO commercial_payment_connector;
GRANT SELECT(id,status) ON organizations TO commercial_payment_connector;
GRANT SELECT(organization_id,purpose) ON commercial_payment_captures TO commercial_payment_connector;
GRANT SELECT ON commercial_subscpay_initial_attempts,commercial_subscpay_initial_outcomes TO commercial_payment_connector;
GRANT INSERT(organization_id,order_id) ON commercial_subscpay_initial_attempts TO commercial_payment_connector;
GRANT INSERT(organization_id,order_id,result) ON commercial_subscpay_initial_outcomes TO commercial_payment_connector;
-- No UPDATE/DELETE/TRUNCATE/DDL, no enrollment, no payment capture INSERT,
-- no rights writer, no membership/transfer access.
