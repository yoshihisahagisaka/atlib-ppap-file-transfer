-- Phase 6 formal forward source candidate; isolated PG17 acceptance first.
-- Phase 5-B candidate; DO NOT put in shared migrations/ or apply to Cloud SQL.
-- Run as send_migrator, in the dedicated commercial upgrade transaction.
-- Requires 011-014; payment writer bootstrap is a separate privileged prerequisite.
CREATE TABLE commercial_prepaid_accounts (
  organization_id uuid PRIMARY KEY REFERENCES organizations(id),
  binding_id text NOT NULL UNIQUE CHECK(binding_id ~ '^[A-Za-z0-9_.:-]{1,110}$'),
  provider text NOT NULL CHECK(provider='subsc-pay'),
  environment text NOT NULL CHECK(environment IN ('test','live')),
  merchant_id text NOT NULL CHECK(merchant_id ~ '^[A-Za-z0-9_.:-]{1,160}$'),
  identity_approval_reference text NOT NULL UNIQUE REFERENCES commercial_identity_evidence_consumptions(approval_reference),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(organization_id,provider,environment,merchant_id)
);
CREATE TABLE commercial_payment_orders (
  order_id text PRIMARY KEY CHECK(order_id ~ '^[A-Za-z0-9_.:-]{1,160}$'),
  organization_id uuid NOT NULL,
  provider text NOT NULL,
  environment text NOT NULL,
  merchant_id text NOT NULL,
  purpose text NOT NULL CHECK(purpose IN ('initial_contract','renewal','additional_capacity')),
  cod text NOT NULL CHECK(cod ~ '^[A-Za-z0-9]{1,50}$'),
  expected_order jsonb NOT NULL,
  approval_reference text NOT NULL CHECK(length(btrim(approval_reference))>0),
  eligibility_revision integer,
  eligibility_approval_reference text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(organization_id,order_id),
  FOREIGN KEY(organization_id,provider,environment,merchant_id) REFERENCES commercial_prepaid_accounts(organization_id,provider,environment,merchant_id),
  CHECK((expected_order->>'orderId'=order_id AND expected_order->>'organizationId'=organization_id::text
    AND expected_order->>'provider'=provider AND expected_order->>'environment'=environment
    AND expected_order->>'merchantId'=merchant_id AND expected_order->>'purpose'=purpose
    AND expected_order->>'cod'=cod AND jsonb_typeof(expected_order)='object') IS TRUE)
);
CREATE UNIQUE INDEX commercial_payment_order_cod ON commercial_payment_orders(provider,environment,merchant_id,cod) WHERE purpose<>'renewal';
CREATE UNIQUE INDEX commercial_payment_renewal_order ON commercial_payment_orders(organization_id,(expected_order->'period'->>'periodId')) WHERE purpose='renewal';
CREATE TABLE commercial_payment_captures (
  order_id text PRIMARY KEY,
  organization_id uuid NOT NULL,
  provider text NOT NULL,
  environment text NOT NULL,
  merchant_id text NOT NULL,
  gid text NOT NULL CHECK(gid ~ '^[A-Za-z0-9_.:-]{1,160}$'),
  purpose text NOT NULL CHECK(purpose IN ('initial_contract','renewal','additional_capacity')),
  period_id text NOT NULL,
  verified_capture jsonb NOT NULL,
  application jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(provider,environment,merchant_id,gid),
  FOREIGN KEY(organization_id,order_id) REFERENCES commercial_payment_orders(organization_id,order_id),
  FOREIGN KEY(organization_id,provider,environment,merchant_id) REFERENCES commercial_prepaid_accounts(organization_id,provider,environment,merchant_id),
  CHECK((verified_capture->>'provider'=provider AND verified_capture->>'environment'=environment
    AND verified_capture->>'merchantId'=merchant_id AND verified_capture->>'gid'=gid
    AND verified_capture->>'status'='captured' AND verified_capture->'cancelled'='false'::jsonb
    AND application->>'orderId'=order_id AND application->>'periodId'=period_id
    AND ((purpose='additional_capacity' AND application->>'kind'='extra' AND (application->>'bytes')::bigint>0)
      OR (purpose<>'additional_capacity' AND application->>'kind'='base' AND application->'allowance'->>'organizationId'=organization_id::text
        AND application->'allowance'->>'sourceOrderId'=order_id AND application->'allowance'->>'periodId'=period_id
        AND application->'allowance'->'sendingEnabled'='true'::jsonb))) IS TRUE)
);
CREATE UNIQUE INDEX commercial_payment_initial_capture ON commercial_payment_captures(organization_id) WHERE purpose='initial_contract';
CREATE UNIQUE INDEX commercial_payment_base_period ON commercial_payment_captures(organization_id,period_id) WHERE purpose<>'additional_capacity';
CREATE UNIQUE INDEX commercial_payment_recurring_binding ON commercial_payment_captures(provider,environment,merchant_id,(verified_capture->>'recurringId')) WHERE purpose='initial_contract';
CREATE FUNCTION commercial_payment_capture_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE o commercial_payment_orders%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('send-usage:'||NEW.organization_id::text,0));
  SELECT * INTO o FROM commercial_payment_orders WHERE organization_id=NEW.organization_id AND order_id=NEW.order_id;
  IF NOT FOUND OR (o.provider,o.environment,o.merchant_id,o.purpose) IS DISTINCT FROM
      (NEW.provider,NEW.environment,NEW.merchant_id,NEW.purpose)
    OR NEW.verified_capture->>'cod' IS DISTINCT FROM o.cod
    OR NEW.verified_capture->'subtotalYen' IS DISTINCT FROM o.expected_order->'subtotalYen'
    OR NEW.verified_capture->'taxYen' IS DISTINCT FROM o.expected_order->'taxYen'
    OR NEW.verified_capture->'totalYen' IS DISTINCT FROM o.expected_order->'totalYen'
    OR NEW.verified_capture->>'currency' IS DISTINCT FROM 'JPY'
    OR o.expected_order->>'currency' IS DISTINCT FROM 'JPY'
    OR (NEW.purpose='additional_capacity' AND (NEW.application->'bytes' IS DISTINCT FROM o.expected_order->'additionalBytes'
      OR NEW.period_id IS DISTINCT FROM o.expected_order->'period'->>'periodId'
      OR NEW.verified_capture->'recurringId' IS DISTINCT FROM 'null'::jsonb))
    OR (NEW.purpose<>'additional_capacity' AND (NEW.application->'allowance'->'contractedSenders' IS DISTINCT FROM o.expected_order->'contractedSenderSeats'
      OR NEW.application->'allowance'->'plan' IS DISTINCT FROM o.expected_order->'plan'
      OR NEW.application->'allowance'->'sourceRevision' IS DISTINCT FROM '1'::jsonb
      OR NEW.application->>'recurringId' IS DISTINCT FROM NEW.verified_capture->>'recurringId'
      OR NOT coalesce(NEW.verified_capture->>'recurringId'~'^[A-Za-z0-9_.:-]{1,160}$',false)))
    OR (NEW.purpose='renewal' AND (NEW.application->'period' IS DISTINCT FROM o.expected_order->'period'
      OR NEW.verified_capture->'recurringId' IS DISTINCT FROM o.expected_order->'recurringId')) THEN
    RAISE EXCEPTION 'verified capture does not match approved order' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER commercial_payment_capture_matches_order BEFORE INSERT ON commercial_payment_captures FOR EACH ROW EXECUTE FUNCTION commercial_payment_capture_guard();

-- A capture cannot commit alone. The transaction must leave the associated
-- period, immutable usage event and (for base periods) entitlement snapshot.
CREATE FUNCTION commercial_payment_capture_complete() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE expected_extra numeric;
BEGIN
  SELECT coalesce(sum((application->>'bytes')::bigint),0) INTO expected_extra FROM commercial_payment_captures
    WHERE organization_id=NEW.organization_id AND period_id=NEW.period_id AND purpose='additional_capacity';
  IF (SELECT count(*) FROM audit_logs WHERE event='commercial_payment_applied' AND actor='payment-worker'
        AND detail->>'organizationId'=NEW.organization_id::text AND detail->>'orderId'=NEW.order_id
        AND detail->>'periodId'=NEW.period_id AND detail->>'purpose'=NEW.purpose)<>1
    OR NOT EXISTS(SELECT 1 FROM send_usage_periods WHERE organization_id=NEW.organization_id
       AND period_id=NEW.period_id AND extra_bytes::numeric=expected_extra)
    OR (NEW.purpose='additional_capacity' AND NOT EXISTS(SELECT 1 FROM send_usage_events e
      WHERE e.organization_id=NEW.organization_id AND e.period_id=NEW.period_id AND e.event_id='grant:'||NEW.order_id
        AND e.payload->>'kind'='extra_capacity_granted' AND e.payload->'data'->>'requestId'=NEW.order_id
        AND e.payload->'data'->'bytes'=NEW.application->'bytes'))
    OR (NEW.purpose<>'additional_capacity' AND (
      NOT EXISTS(SELECT 1 FROM send_usage_periods WHERE organization_id=NEW.organization_id AND period_id=NEW.period_id AND allowance=NEW.application->'allowance')
      OR NOT EXISTS(SELECT 1 FROM send_usage_events e WHERE e.organization_id=NEW.organization_id AND e.period_id=NEW.period_id
        AND e.event_id='allowance:'||NEW.order_id||':1' AND e.payload->>'kind'='allowance_applied'
        AND e.payload->'data'=NEW.application->'allowance')
      OR NOT EXISTS(SELECT 1 FROM commercial_entitlement_snapshots WHERE organization_id=NEW.organization_id AND period_id=NEW.period_id AND source_order_id=NEW.order_id AND source_revision=1))) THEN
    RAISE EXCEPTION 'capture and entitlement must commit together' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER commercial_payment_capture_complete_gate AFTER INSERT ON commercial_payment_captures
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION commercial_payment_capture_complete();

-- A capture is the durable receipt source. Delivery/accounting processing is a later phase,
-- never another payment operation. No new billing or notification worker in 5-B.

CREATE FUNCTION commercial_prepaid_enrollment_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('send-usage:'||NEW.organization_id::text,0));
  IF EXISTS(SELECT 1 FROM commercial_contract_revisions WHERE organization_id=NEW.organization_id)
     OR EXISTS(SELECT 1 FROM send_usage_periods WHERE organization_id=NEW.organization_id)
     OR EXISTS(SELECT 1 FROM organization_plan_assignments WHERE organization_id=NEW.organization_id)
     OR EXISTS(SELECT 1 FROM commercial_billing_statements WHERE organization_id=NEW.organization_id)
     OR EXISTS(SELECT 1 FROM memberships WHERE organization_id=NEW.organization_id AND can_send)
     OR NOT EXISTS(SELECT 1 FROM commercial_identity_evidence_consumptions c
       JOIN commercial_identity_approval_evidence e USING(approval_reference)
       JOIN memberships m ON m.organization_id=c.organization_id AND m.user_id=c.user_id
       JOIN organizations o ON o.id=m.organization_id JOIN users u ON u.id=m.user_id
       JOIN user_identities i ON i.user_id=e.user_id AND i.issuer=e.issuer AND i.subject=e.subject AND i.email=e.email
       WHERE c.operation_id=e.operation_id AND c.approval_reference=NEW.identity_approval_reference AND c.organization_id=NEW.organization_id
       AND e.organization_id=c.organization_id AND e.user_id=c.user_id AND e.state='approved'
       AND m.role='admin' AND m.status='active' AND o.status='active' AND u.status='active') THEN
    RAISE EXCEPTION 'prepaid enrollment requires unused approved organization' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER commercial_prepaid_enrollment BEFORE INSERT ON commercial_prepaid_accounts FOR EACH ROW EXECUTE FUNCTION commercial_prepaid_enrollment_guard();

-- Preserve old monthly accounts. Prepaid account has NO entitlement without a matched capture.
-- The same paid allowance is allowed on reserve/complete/cleanup updates; exact extra sum
-- blocks legacy manual extra grants even under existing staff/runtime privileges.
CREATE FUNCTION commercial_prepaid_allowance_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE expected jsonb; expected_extra numeric;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('send-usage:'||NEW.organization_id::text,0));
  IF NOT EXISTS(SELECT 1 FROM commercial_prepaid_accounts WHERE organization_id=NEW.organization_id) THEN RETURN NEW; END IF;
  SELECT application->'allowance' INTO expected FROM commercial_payment_captures
    WHERE organization_id=NEW.organization_id AND period_id=NEW.period_id AND purpose<>'additional_capacity';
  SELECT coalesce(sum((application->>'bytes')::bigint),0) INTO expected_extra FROM commercial_payment_captures
    WHERE organization_id=NEW.organization_id AND period_id=NEW.period_id AND purpose='additional_capacity';
  IF expected IS NULL OR expected IS DISTINCT FROM NEW.allowance OR expected_extra IS DISTINCT FROM NEW.extra_bytes::numeric THEN
    RAISE EXCEPTION 'verified prepaid entitlement required' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER commercial_prepaid_allowance BEFORE INSERT OR UPDATE ON send_usage_periods FOR EACH ROW EXECUTE FUNCTION commercial_prepaid_allowance_guard();

-- A prepaid first revision is tied to its verified initial capture; 5-B has no
-- contract changes/endings adapter. Legacy month-schedule routes cannot alter prepaid contracts.
CREATE FUNCTION commercial_prepaid_revision_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('send-usage:'||NEW.organization_id::text,0));
  IF NOT EXISTS(SELECT 1 FROM commercial_prepaid_accounts WHERE organization_id=NEW.organization_id) THEN RETURN NEW; END IF;
  IF NEW.revision<>1 OR NEW.event_type<>'activated' OR NOT EXISTS(
    SELECT 1 FROM commercial_payment_captures p JOIN commercial_payment_orders o USING(order_id)
    WHERE p.organization_id=NEW.organization_id AND o.organization_id=NEW.organization_id AND p.purpose='initial_contract'
      AND NEW.approval_reference=o.approval_reference
      AND NEW.price_version_id=o.expected_order->>'priceVersionId'
      AND NEW.contracted_sender_seats=(o.expected_order->>'contractedSenderSeats')::integer
      AND NEW.monthly_subtotal_yen=(o.expected_order->>'subtotalYen')::bigint
      AND NEW.eligibility_revision IS NOT DISTINCT FROM o.eligibility_revision
      AND NEW.technical_plan_id=o.expected_order->'plan'->>'id'
      AND NEW.technical_plan_version=o.expected_order->'plan'->>'version'
      AND NEW.effective_from=(to_timestamp((p.verified_capture->>'capturedAt')::double precision/1000) AT TIME ZONE 'Asia/Tokyo')::date
  ) THEN RAISE EXCEPTION 'prepaid revision requires verified initial capture' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER commercial_00_prepaid_revision BEFORE INSERT ON commercial_contract_revisions FOR EACH ROW EXECUTE FUNCTION commercial_prepaid_revision_guard();

CREATE FUNCTION commercial_prepaid_snapshot_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('send-usage:'||NEW.organization_id::text,0));
  IF NOT EXISTS(SELECT 1 FROM commercial_prepaid_accounts WHERE organization_id=NEW.organization_id) THEN RETURN NEW; END IF;
  IF NOT EXISTS(SELECT 1 FROM commercial_payment_captures p JOIN commercial_payment_orders o USING(order_id)
    WHERE p.organization_id=NEW.organization_id AND o.organization_id=NEW.organization_id AND p.purpose<>'additional_capacity'
      AND p.period_id=NEW.period_id AND p.order_id=NEW.source_order_id AND NEW.source_revision=1
      AND NEW.contract_revision=(o.expected_order->>'contractRevision')::integer
      AND NEW.full_month_capacity_bytes=(p.application->'allowance'->>'baseQuotaBytes')::bigint) THEN
    RAISE EXCEPTION 'prepaid snapshot requires verified capture' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER commercial_prepaid_snapshot BEFORE INSERT ON commercial_entitlement_snapshots FOR EACH ROW EXECUTE FUNCTION commercial_prepaid_snapshot_guard();

CREATE FUNCTION commercial_prepaid_legacy_billing_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('send-usage:'||NEW.organization_id::text,0));
  IF EXISTS(SELECT 1 FROM commercial_prepaid_accounts WHERE organization_id=NEW.organization_id) THEN
    RAISE EXCEPTION 'prepaid accounts cannot use legacy monthly billing' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER commercial_prepaid_legacy_billing BEFORE INSERT OR UPDATE ON commercial_billing_statements FOR EACH ROW EXECUTE FUNCTION commercial_prepaid_legacy_billing_guard();

-- Append-only financial records, reuse existing history guard. TRUNCATE is also denied.
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['commercial_prepaid_accounts','commercial_payment_orders','commercial_payment_captures'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION commercial_history_append_only()',t||'_immutable',t);
    EXECUTE format('CREATE TRIGGER %I BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION commercial_history_append_only()',t||'_no_truncate',t);
  END LOOP;
END $$;
REVOKE ALL ON commercial_prepaid_accounts,commercial_payment_orders,commercial_payment_captures FROM PUBLIC,send_runtime,send_readonly,commercial_staff_readonly,commercial_staff_writer,commercial_customer_admin_writer;
REVOKE ALL ON FUNCTION commercial_prepaid_enrollment_guard(),commercial_prepaid_allowance_guard(),commercial_prepaid_revision_guard(),commercial_prepaid_snapshot_guard(),commercial_prepaid_legacy_billing_guard(),commercial_payment_capture_guard(),commercial_payment_capture_complete() FROM PUBLIC;
-- Role grants deferred until the trusted order ingress / verified adapter contract is fixed;
-- DO NOT grant payment fact insertion to staff or ordinary sender.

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

-- Approved live standard-rate tax: one floor rounding per billed total.
ALTER TABLE commercial_payment_orders ADD CONSTRAINT commercial_live_order_tax CHECK ((environment <> 'live' OR (
  jsonb_typeof(expected_order->'subtotalYen')='number' AND expected_order->>'subtotalYen' ~ '^[0-9]{1,7}$'
  AND jsonb_typeof(expected_order->'taxYen')='number' AND expected_order->>'taxYen' ~ '^[0-9]{1,7}$'
  AND jsonb_typeof(expected_order->'totalYen')='number' AND expected_order->>'totalYen' ~ '^[0-9]{1,7}$'
  AND (expected_order->>'taxYen')::numeric=floor((expected_order->>'subtotalYen')::numeric/10)
  AND (expected_order->>'totalYen')::numeric=(expected_order->>'subtotalYen')::numeric+(expected_order->>'taxYen')::numeric
  AND (expected_order->>'totalYen')::numeric>0
)) IS TRUE);
