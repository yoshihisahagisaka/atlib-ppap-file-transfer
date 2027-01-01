-- Phase 6 formal forward source candidate; isolated PG17 acceptance first.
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
  WHERE s.organization_id=p_org AND u.id=p_user AND o.purpose='initial_contract' AND o.environment IN ('test','live');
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
-- The incremental staff grant permits only one explicitly approved initial enrollment.
-- Use SECURITY INVOKER so current_user is the separate connection's role.
CREATE FUNCTION commercial_signup_staff_order_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
  IF current_user='commercial_staff_writer' AND
    (NEW.purpose<>'initial_contract' OR NEW.environment NOT IN ('test','live') OR EXISTS(
      SELECT 1 FROM commercial_payment_orders o WHERE o.organization_id=NEW.organization_id)) THEN
    RAISE EXCEPTION 'only one initial signup order is permitted' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER commercial_signup_staff_order BEFORE INSERT ON commercial_payment_orders
  FOR EACH ROW EXECUTE FUNCTION commercial_signup_staff_order_guard();
CREATE FUNCTION commercial_signup_staff_account_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
  IF current_user='commercial_staff_writer' AND NEW.environment NOT IN ('test','live') THEN
    RAISE EXCEPTION 'invalid signup environment is permitted' USING ERRCODE='23514';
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

-- Independently checked merchant management-screen result, not an HTTP CAPTURE ACK.
-- No raw provider response, card data, credentials or customer email in evidence.
CREATE TABLE public.commercial_live_capture_confirmations (
  order_id text PRIMARY KEY,
  organization_id uuid NOT NULL,
  merchant_id text NOT NULL CHECK(merchant_id ~ '^[0-9]{6}$'),
  gid text NOT NULL CHECK(gid ~ '^[0-9]{1,160}$' AND gid !~ '^0+$'),
  capture jsonb NOT NULL,
  evidence_reference text NOT NULL CHECK(evidence_reference ~ '^[A-Za-z0-9_.:-]{1,160}$'),
  actor_issuer text NOT NULL,
  actor_subject text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(merchant_id,gid),
  FOREIGN KEY(organization_id,order_id) REFERENCES public.commercial_payment_orders(organization_id,order_id)
);
CREATE TRIGGER commercial_live_confirmation_immutable BEFORE UPDATE OR DELETE ON public.commercial_live_capture_confirmations
  FOR EACH ROW EXECUTE FUNCTION public.commercial_history_append_only();
CREATE TRIGGER commercial_live_confirmation_no_truncate BEFORE TRUNCATE ON public.commercial_live_capture_confirmations
  FOR EACH STATEMENT EXECUTE FUNCTION public.commercial_history_append_only();
REVOKE ALL ON public.commercial_live_capture_confirmations FROM PUBLIC,send_runtime,send_readonly,
  commercial_customer_admin_writer,commercial_staff_readonly,commercial_staff_writer,commercial_payment_writer,commercial_payment_connector;
CREATE FUNCTION public.commercial_staff_confirm_live_capture(p_issuer text,p_subject text,p_org uuid,p_order text,p_reference text,p_facts jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE o commercial_payment_orders%ROWTYPE; prior commercial_live_capture_confirmations%ROWTYPE;
  ack jsonb; normalized jsonb; now_ms bigint; k text;
BEGIN
 IF NOT coalesce(public.commercial_staff_authorized_for_write(p_issuer,p_subject,'contracts:write'),false)
    OR p_issuer IS DISTINCT FROM 'https://accounts.google.com' OR NOT coalesce(p_subject ~ '^[0-9]{1,255}$',false)
    OR p_org IS NULL OR NOT coalesce(p_order ~ '^[A-Za-z0-9_.:-]{1,160}$',false)
    OR NOT coalesce(p_reference ~ '^[A-Za-z0-9_.:-]{1,160}$',false)
 THEN RETURN NULL; END IF;
 IF jsonb_typeof(p_facts) IS DISTINCT FROM 'object' THEN RETURN NULL; END IF;
 IF NOT (p_facts ?& ARRAY['provider','environment','merchantId','cod','gid','recurringId','status','cancelled','currency',
    'subtotalYen','taxYen','totalYen','shippingYen','capturedAt','confirmedInitialEndsAt'])
    OR (SELECT count(*) FROM jsonb_object_keys(p_facts))<>15 THEN RETURN NULL; END IF;
 FOREACH k IN ARRAY ARRAY['subtotalYen','taxYen','totalYen','capturedAt','confirmedInitialEndsAt'] LOOP
  IF jsonb_typeof(p_facts->k) IS DISTINCT FROM 'number' OR NOT coalesce(p_facts->>k ~ '^[0-9]{1,15}$',false)
     THEN RETURN NULL; END IF;
 END LOOP;
 -- Only the existing initial HTTP capture is enabled by this adapter. Renewal,
 -- capacity purchases, unknown ACK and refunds remain HOLD pending their own proven flows.
 IF p_facts->>'provider' IS DISTINCT FROM 'subsc-pay' OR p_facts->>'environment' IS DISTINCT FROM 'live'
    OR EXISTS(SELECT 1 FROM unnest(ARRAY['provider','environment','merchantId','cod','gid','recurringId','status','currency']) AS fields(name) WHERE jsonb_typeof(p_facts->fields.name) IS DISTINCT FROM 'string')
    OR p_facts->>'status' IS DISTINCT FROM 'captured' OR p_facts->'cancelled' IS DISTINCT FROM 'false'::jsonb
    OR p_facts->>'currency' IS DISTINCT FROM 'JPY' OR p_facts->'shippingYen' IS DISTINCT FROM '0'::jsonb
    OR jsonb_typeof(p_facts->'gid') IS DISTINCT FROM 'string'
    OR NOT coalesce(p_facts->>'gid' ~ '^[0-9]{1,160}$' AND p_facts->>'gid' !~ '^0+$',false)
    OR jsonb_typeof(p_facts->'recurringId') IS DISTINCT FROM 'string'
    OR NOT coalesce(p_facts->>'recurringId' ~ '^[0-9]{1,160}$' AND p_facts->>'recurringId' !~ '^0+$',false)
 THEN RETURN NULL; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('send-usage:'||p_org::text,0));
 SELECT po.* INTO o FROM public.commercial_payment_orders po JOIN public.organizations z ON z.id=po.organization_id AND z.status='active'
 WHERE po.organization_id=p_org AND po.order_id=p_order AND po.environment='live' AND po.purpose='initial_contract';
 IF NOT FOUND THEN RETURN NULL; END IF;
 now_ms:=floor(extract(epoch FROM clock_timestamp())*1000)::bigint;
 IF p_facts->>'merchantId' IS DISTINCT FROM o.merchant_id OR p_facts->>'cod' IS DISTINCT FROM o.cod
    OR p_facts->'subtotalYen' IS DISTINCT FROM o.expected_order->'subtotalYen'
    OR p_facts->'taxYen' IS DISTINCT FROM o.expected_order->'taxYen'
    OR p_facts->'totalYen' IS DISTINCT FROM o.expected_order->'totalYen'
    OR (p_facts->>'capturedAt')::bigint < (o.expected_order->>'createdAt')::bigint
    OR (p_facts->>'capturedAt')::bigint >= (o.expected_order->>'expiresAt')::bigint
    OR (p_facts->>'capturedAt')::bigint > now_ms
    OR (p_facts->>'confirmedInitialEndsAt')::bigint IS DISTINCT FROM
      (extract(epoch FROM ((date_trunc('day',to_timestamp((p_facts->>'capturedAt')::double precision/1000) AT TIME ZONE 'Asia/Tokyo')+interval '1 month') AT TIME ZONE 'Asia/Tokyo'))*1000)::bigint
 THEN RETURN NULL; END IF;
 SELECT a.result INTO ack FROM public.commercial_subscpay_initial_outcomes a
 WHERE a.organization_id=p_org AND a.order_id=p_order;
 IF NOT FOUND OR ack->>'status' IS DISTINCT FROM 'CAPTURE_ACK'
    OR ack->>'gid' IS DISTINCT FROM p_facts->>'gid' OR ack->>'acid' IS DISTINCT FROM p_facts->>'recurringId'
    OR ack->>'cod' IS DISTINCT FROM o.cod OR ack->'subtotal' IS DISTINCT FROM p_facts->'subtotalYen'
    OR ack->'tax' IS DISTINCT FROM p_facts->'taxYen' OR ack->'total' IS DISTINCT FROM p_facts->'totalYen'
    OR ack->'shipping' IS DISTINCT FROM '0'::jsonb
    OR NOT EXISTS(SELECT 1 FROM public.commercial_signup_consents s JOIN public.commercial_signup_approvals a
      ON a.organization_id=s.organization_id AND a.order_id=s.order_id AND a.terms_sha256=s.terms_sha256
      WHERE s.organization_id=p_org AND s.order_id=p_order)
 THEN RETURN NULL; END IF;
 normalized:=p_facts-'shippingYen';
 SELECT * INTO prior FROM public.commercial_live_capture_confirmations WHERE order_id=p_order;
 IF FOUND THEN
  IF prior.organization_id=p_org AND (prior.capture-'verifiedAt')=normalized AND prior.evidence_reference=p_reference
    THEN RETURN prior.capture; END IF;
  RETURN NULL;
 END IF;
 IF now_ms >= (p_facts->>'confirmedInitialEndsAt')::bigint THEN RETURN NULL; END IF;
 normalized:=normalized||jsonb_build_object('verifiedAt',now_ms);
 INSERT INTO public.commercial_live_capture_confirmations(order_id,organization_id,merchant_id,gid,capture,evidence_reference,actor_issuer,actor_subject)
 VALUES(p_order,p_org,o.merchant_id,p_facts->>'gid',normalized,p_reference,p_issuer,p_subject);
 INSERT INTO public.audit_logs(transfer_id,event,actor,detail)
 VALUES(NULL,'commercial_live_capture_confirmed',p_subject,jsonb_build_object('organizationId',p_org,'orderId',p_order,'reference',p_reference));
 RETURN normalized;
END $$;
REVOKE ALL ON FUNCTION public.commercial_staff_confirm_live_capture(text,text,uuid,text,text,jsonb) FROM PUBLIC,send_runtime,
 send_readonly,commercial_customer_admin_writer,commercial_staff_readonly,commercial_payment_writer,commercial_payment_connector;
GRANT EXECUTE ON FUNCTION public.commercial_staff_confirm_live_capture(text,text,uuid,text,text,jsonb) TO commercial_staff_writer;
CREATE FUNCTION public.commercial_live_capture_confirmation_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 IF NEW.environment='live' AND NOT EXISTS (
   SELECT 1 FROM public.commercial_live_capture_confirmations v
   WHERE v.order_id=NEW.order_id AND v.organization_id=NEW.organization_id AND v.merchant_id=NEW.merchant_id
      AND v.gid=NEW.gid AND v.capture=NEW.verified_capture)
 THEN RAISE EXCEPTION 'independent live confirmation required' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER commercial_live_capture_confirmation_gate BEFORE INSERT ON public.commercial_payment_captures
 FOR EACH ROW EXECUTE FUNCTION public.commercial_live_capture_confirmation_guard();
REVOKE ALL ON FUNCTION public.commercial_live_capture_confirmation_guard() FROM PUBLIC;
