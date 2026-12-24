-- Phase 6 formal forward source candidate; isolated PG17 acceptance first.
-- Phase 5-F isolated forward candidate. Do not place in shared migrations/.
-- Small, immutable original PDFs are stored in a separate bounded bytea table:
-- no new bucket, GCS permissions/lifecycle, or distributed storage transaction.
-- All outward-facing operations are test-only, not mounted by default.
CREATE TABLE public.commercial_receipt_profiles (
 organization_id uuid PRIMARY KEY REFERENCES public.organizations(id),
 approval jsonb NOT NULL,
 approved_by_issuer text NOT NULL,
 approved_by_subject text NOT NULL,
 approved_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE public.commercial_receipt_documents (
 receipt_id uuid PRIMARY KEY,
 order_id text NOT NULL UNIQUE REFERENCES public.commercial_payment_captures(order_id),
 organization_id uuid NOT NULL REFERENCES public.organizations(id),
 approval jsonb NOT NULL,
 snapshot jsonb NOT NULL,
 approved_by_issuer text NOT NULL,
 approved_by_subject text NOT NULL,
 approved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 issued_date date,
 issued_at timestamptz,
 pdf_bytes bytea,
 pdf_sha256 text,
 CHECK ((pdf_bytes IS NULL AND pdf_sha256 IS NULL AND issued_date IS NULL AND issued_at IS NULL)
 OR (pdf_bytes IS NOT NULL AND pdf_sha256 IS NOT NULL AND issued_date IS NOT NULL AND issued_at IS NOT NULL
     AND octet_length(pdf_bytes) BETWEEN 1000 AND 1048576
     AND substring(pdf_bytes FROM 1 FOR 5)=convert_to('%PDF-','UTF8')
     AND pdf_sha256=encode(sha256(pdf_bytes),'hex')))
);
CREATE TABLE public.commercial_receipt_deliveries (
 operation_id uuid PRIMARY KEY,
 receipt_id uuid NOT NULL REFERENCES public.commercial_receipt_documents(receipt_id),
 recipient_kind text NOT NULL CHECK(recipient_kind IN ('billing','accounting')),
 requested_by uuid REFERENCES public.users(id),
 state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','sending','accepted','unconfirmed')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 started_at timestamptz,
 finished_at timestamptz,
 CHECK((state='queued' AND started_at IS NULL AND finished_at IS NULL)
 OR (state='sending' AND started_at IS NOT NULL AND finished_at IS NULL)
 OR (state IN ('accepted','unconfirmed') AND started_at IS NOT NULL AND finished_at IS NOT NULL))
);
CREATE UNIQUE INDEX commercial_receipt_initial_delivery ON public.commercial_receipt_deliveries(receipt_id,recipient_kind) WHERE requested_by IS NULL;
CREATE INDEX commercial_receipt_customer_page ON public.commercial_receipt_documents(organization_id,approved_at DESC,receipt_id DESC);
-- Only the isolated owner/definer may change state; no raw table grants.
REVOKE ALL ON public.commercial_receipt_profiles,public.commercial_receipt_documents,public.commercial_receipt_deliveries FROM PUBLIC,send_runtime,send_readonly,commercial_customer_admin_writer,commercial_staff_readonly,commercial_staff_writer,commercial_payment_writer,commercial_payment_connector,commercial_receipt_writer;

-- Approve test billing/issuer/tax profile once per enterprise. Staff may not
-- infer addresses from identities. No live path or public configuration route.
CREATE FUNCTION public.commercial_receipt_profile_approve(p_issuer text,p_subject text,p_org uuid,p_approval jsonb)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE existing commercial_receipt_profiles%ROWTYPE; env text;
BEGIN
 IF p_org IS NULL OR NOT coalesce(public.commercial_staff_authorized_for_write(p_issuer,p_subject,'contracts:write'),false) THEN RETURN 'DENIED'; END IF;
 SELECT environment INTO env FROM public.commercial_prepaid_accounts WHERE organization_id=p_org;
 IF NOT FOUND THEN RETURN 'DENIED'; END IF;
 IF jsonb_typeof(p_approval) IS DISTINCT FROM 'object' THEN RETURN 'INVALID_APPROVAL'; END IF;
 IF NOT (p_approval ?& ARRAY['reference','billingName','billingEmail','accountingEmail','issuerName','issuerAddress','registrationNumber','taxRateBps','rounding'])
    OR (SELECT count(*) FROM jsonb_object_keys(p_approval))<>9
    OR NOT coalesce(p_approval->>'reference'~'^[A-Za-z0-9_.:-]{1,160}$',false)
    OR jsonb_typeof(p_approval->'billingEmail') IS DISTINCT FROM 'string'
    OR NOT coalesce(CASE WHEN env='test' THEN p_approval->>'billingEmail'~'^[A-Za-z0-9._+-]{1,64}@example\.invalid$'
      WHEN env='live' THEN length(p_approval->>'billingEmail')<=254 AND p_approval->>'billingEmail'~'^[A-Za-z0-9._+-]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$'
        AND p_approval->>'billingEmail' !~* '\.invalid$' ELSE false END,false)
    OR jsonb_typeof(p_approval->'accountingEmail') IS DISTINCT FROM 'string'
    OR NOT coalesce(CASE WHEN env='test' THEN p_approval->>'accountingEmail'~'^[A-Za-z0-9._+-]{1,64}@example\.invalid$'
      WHEN env='live' THEN length(p_approval->>'accountingEmail')<=254 AND p_approval->>'accountingEmail'~'^[A-Za-z0-9._+-]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$'
        AND p_approval->>'accountingEmail' !~* '\.invalid$' ELSE false END,false)
    OR lower(p_approval->>'billingEmail')=lower(p_approval->>'accountingEmail')
    OR NOT coalesce(CASE WHEN env='test' THEN p_approval->>'registrationNumber'='T0000000000000'
         WHEN env='live' THEN p_approval->>'registrationNumber'='T6010403020290'
           AND p_approval->>'issuerName'='atLIB株式会社' AND p_approval->>'issuerAddress'='〒104-0032 東京都中央区八丁堀4-12-7 明豊パークタワービル3階'
           AND p_approval->'taxRateBps'='1000'::jsonb AND p_approval->>'rounding'='floor'
         ELSE false END,false)
    OR NOT coalesce(p_approval->>'rounding' IN ('floor','ceil','half_up'),false)
    OR jsonb_typeof(p_approval->'taxRateBps') IS DISTINCT FROM 'number'
    OR NOT coalesce(p_approval->>'taxRateBps'~'^[0-9]{1,5}$',false)
    OR EXISTS(SELECT 1 FROM unnest(ARRAY['billingName','issuerName','issuerAddress']) AS x(k)
       WHERE jsonb_typeof(p_approval->x.k) IS DISTINCT FROM 'string' OR NOT coalesce(length(p_approval->>x.k) BETWEEN 1 AND 120,false)
       OR (p_approval->>x.k)~'[[:cntrl:]]' OR btrim(p_approval->>x.k)<>p_approval->>x.k)
 THEN RETURN 'INVALID_APPROVAL'; END IF;
 IF (p_approval->>'taxRateBps')::integer>10000 THEN RETURN 'INVALID_APPROVAL'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('send-usage:'||p_org::text,0));
 IF NOT EXISTS(SELECT 1 FROM public.organizations WHERE id=p_org AND status='active') THEN RETURN 'DENIED'; END IF;
 SELECT * INTO existing FROM public.commercial_receipt_profiles WHERE organization_id=p_org;
 IF FOUND THEN
  IF existing.approval=p_approval THEN RETURN 'ALREADY_APPROVED'; ELSE RETURN 'CONFLICT'; END IF;
 END IF;
 INSERT INTO public.commercial_receipt_profiles(organization_id,approval,approved_by_issuer,approved_by_subject) VALUES(p_org,p_approval,p_issuer,p_subject);
 INSERT INTO public.audit_logs(transfer_id,event,actor,detail) VALUES(NULL,'commercial_receipt_profile_approved',p_subject,jsonb_build_object('organizationId',p_org));
 RETURN 'APPROVED';
END $$;

-- Authorized worker reserves a receipt automatically from a committed capture
-- and its separately approved immutable test profile. No per-payment staff action.
CREATE FUNCTION public.commercial_receipt_reserve(p_order text,p_environment text DEFAULT 'test')
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE c commercial_payment_captures%ROWTYPE; o commercial_payment_orders%ROWTYPE;
 profile commercial_receipt_profiles%ROWTYPE; existing commercial_receipt_documents%ROWTYPE;
 p_org uuid; p_id uuid; p_approval jsonb; s jsonb; period jsonb; rate integer; sub bigint; tax bigint; total bigint; exact_tax numeric; expected_tax numeric;
BEGIN
 SELECT * INTO c FROM public.commercial_payment_captures WHERE order_id=p_order AND environment=p_environment AND p_environment IN ('test','live')
 AND verified_capture->>'status'='captured' AND verified_capture->'cancelled'='false'::jsonb AND verified_capture->>'currency'='JPY';
 IF NOT FOUND THEN RETURN jsonb_build_object('status','DENIED'); END IF;
 p_org:=c.organization_id;
 PERFORM pg_advisory_xact_lock(hashtextextended('send-usage:'||p_org::text,0));
 SELECT * INTO existing FROM public.commercial_receipt_documents WHERE order_id=p_order;
 IF FOUND THEN RETURN jsonb_build_object('status','ALREADY_RESERVED','receiptId',existing.receipt_id); END IF;
 SELECT * INTO profile FROM public.commercial_receipt_profiles WHERE organization_id=p_org;
 IF NOT FOUND THEN RETURN jsonb_build_object('status','PROFILE_REQUIRED'); END IF;
 p_approval:=profile.approval; rate:=(p_approval->>'taxRateBps')::integer; p_id:=gen_random_uuid();
 SELECT * INTO o FROM public.commercial_payment_orders WHERE organization_id=p_org AND order_id=p_order;
 IF NOT FOUND THEN RETURN jsonb_build_object('status','DENIED'); END IF;
 sub:=(c.verified_capture->>'subtotalYen')::bigint; tax:=(c.verified_capture->>'taxYen')::bigint; total:=(c.verified_capture->>'totalYen')::bigint;
 IF sub<0 OR tax<0 OR total<=0 OR total>999999999 OR sub+tax<>total THEN RETURN jsonb_build_object('status','INVALID_CAPTURE'); END IF;
 exact_tax:=sub::numeric*rate/10000;
 expected_tax:=CASE p_approval->>'rounding' WHEN 'floor' THEN floor(exact_tax) WHEN 'ceil' THEN ceil(exact_tax) ELSE round(exact_tax) END;
 IF tax<>expected_tax THEN RETURN jsonb_build_object('status','TAX_MISMATCH'); END IF;
 period:=CASE WHEN c.purpose='additional_capacity' THEN o.expected_order->'period' ELSE c.application->'period' END;
 IF NOT coalesce(period->>'periodId'=c.period_id,false) OR NOT coalesce((period->>'startsAt')::bigint < (period->>'endsAt')::bigint,false)
  THEN RETURN jsonb_build_object('status','INVALID_CAPTURE'); END IF;
 s:=jsonb_build_object('receiptId',p_id,'environment',c.environment,'purpose',c.purpose,'capturedAt',c.verified_capture->'capturedAt',
  'startsAt',period->'startsAt','endsAt',period->'endsAt','subtotalYen',sub,'taxYen',tax,'totalYen',total,
  'quantity',CASE WHEN c.purpose='additional_capacity' THEN o.expected_order->'additionalBytes' ELSE o.expected_order->'contractedSenderSeats' END,
  'billingName',p_approval->'billingName','issuerName',p_approval->'issuerName','issuerAddress',p_approval->'issuerAddress',
  'registrationNumber',p_approval->'registrationNumber','taxRateBps',rate,'rounding',p_approval->'rounding');
 INSERT INTO public.commercial_receipt_documents(receipt_id,order_id,organization_id,approval,snapshot,approved_by_issuer,approved_by_subject)
 VALUES(p_id,p_order,p_org,p_approval,s,profile.approved_by_issuer,profile.approved_by_subject);
 INSERT INTO public.audit_logs(transfer_id,event,actor,detail) VALUES(NULL,'commercial_receipt_reserved','receipt-worker',jsonb_build_object('organizationId',p_org,'receiptId',p_id));
 RETURN jsonb_build_object('status','RESERVED','receiptId',p_id);
END $$;

CREATE FUNCTION public.commercial_receipt_render_input(p_id uuid,p_environment text DEFAULT 'test')
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT jsonb_build_object('snapshot',d.snapshot,'issuedDate',to_char(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Tokyo','YYYY-MM-DD'))
 FROM public.commercial_receipt_documents d WHERE d.receipt_id=p_id AND d.pdf_bytes IS NULL AND d.snapshot->>'environment'=p_environment AND p_environment IN ('test','live')
$$;

-- Save bytes and both initial notification intents atomically. Concurrent rendering
-- cannot overwrite the first artifact. A failed PDF cannot cause a payment retry.
CREATE FUNCTION public.commercial_receipt_finalize(p_id uuid,p_date date,p_pdf bytea,p_sha text,p_environment text DEFAULT 'test')
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE d commercial_receipt_documents%ROWTYPE;
BEGIN
 SELECT * INTO d FROM public.commercial_receipt_documents WHERE receipt_id=p_id AND snapshot->>'environment'=p_environment AND p_environment IN ('test','live') FOR UPDATE;
 IF NOT FOUND THEN RETURN 'DENIED'; END IF;
 IF d.pdf_bytes IS NOT NULL THEN RETURN 'ALREADY_ISSUED'; END IF;
 IF p_date IS DISTINCT FROM (clock_timestamp() AT TIME ZONE 'Asia/Tokyo')::date
   OR p_pdf IS NULL OR octet_length(p_pdf) NOT BETWEEN 1000 AND 1048576
   OR substring(p_pdf FROM 1 FOR 5)<>convert_to('%PDF-','UTF8')
   OR p_sha IS DISTINCT FROM encode(sha256(p_pdf),'hex') THEN RETURN 'INVALID_PDF'; END IF;
 UPDATE public.commercial_receipt_documents SET issued_date=p_date,issued_at=clock_timestamp(),pdf_bytes=p_pdf,pdf_sha256=p_sha WHERE receipt_id=p_id;
 INSERT INTO public.commercial_receipt_deliveries(operation_id,receipt_id,recipient_kind)
 VALUES(gen_random_uuid(),p_id,'billing'),(gen_random_uuid(),p_id,'accounting');
 INSERT INTO public.audit_logs(transfer_id,event,actor,detail) VALUES(NULL,'commercial_receipt_issued','receipt-worker',jsonb_build_object('organizationId',d.organization_id,'receiptId',p_id,'sha256',p_sha));
 RETURN 'ISSUED';
END $$;

CREATE FUNCTION public.commercial_receipt_work(p_limit integer,p_environment text DEFAULT 'test')
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 IF p_limit IS NULL OR p_limit<1 OR p_limit>100 THEN RAISE EXCEPTION 'invalid receipt batch' USING ERRCODE='22023'; END IF;
 RETURN jsonb_build_object('reserve',coalesce((SELECT jsonb_agg(order_id ORDER BY created_at,order_id) FROM
  (SELECT c.order_id,c.created_at FROM public.commercial_payment_captures c JOIN public.commercial_receipt_profiles p ON p.organization_id=c.organization_id
   WHERE c.environment=p_environment AND p_environment IN ('test','live') AND NOT EXISTS(SELECT 1 FROM public.commercial_receipt_documents d WHERE d.order_id=c.order_id) ORDER BY c.created_at,c.order_id LIMIT p_limit) pending),'[]'::jsonb),
 'render',coalesce((SELECT jsonb_agg(receipt_id ORDER BY approved_at,receipt_id) FROM
  (SELECT receipt_id,approved_at FROM public.commercial_receipt_documents WHERE pdf_bytes IS NULL AND snapshot->>'environment'=p_environment AND p_environment IN ('test','live') ORDER BY approved_at,receipt_id LIMIT p_limit) r),'[]'::jsonb),
 'deliver',coalesce((SELECT jsonb_agg(operation_id ORDER BY created_at,operation_id) FROM
  (SELECT operation_id,created_at FROM public.commercial_receipt_deliveries x WHERE state='queued' AND p_environment IN ('test','live') AND EXISTS(SELECT 1 FROM public.commercial_receipt_documents d WHERE d.receipt_id=x.receipt_id AND d.snapshot->>'environment'=p_environment) ORDER BY created_at,operation_id LIMIT p_limit) x),'[]'::jsonb));
END $$;

-- Claim once, commit before SMTP. Never automatically reset a sending/unconfirmed row.
CREATE FUNCTION public.commercial_receipt_claim(p_operation uuid,p_environment text DEFAULT 'test')
RETURNS TABLE(receipt_id uuid,recipient text,pdf_bytes bytea,pdf_sha256 text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 RETURN QUERY WITH claimed AS (
  UPDATE public.commercial_receipt_deliveries x SET state='sending',started_at=clock_timestamp()
  WHERE x.operation_id=p_operation AND x.state='queued' AND p_environment IN ('test','live') AND EXISTS(SELECT 1 FROM public.commercial_receipt_documents d WHERE d.receipt_id=x.receipt_id AND d.snapshot->>'environment'=p_environment AND d.pdf_bytes IS NOT NULL) RETURNING x.receipt_id,x.recipient_kind
 )
 SELECT d.receipt_id,CASE WHEN c.recipient_kind='billing' THEN d.approval->>'billingEmail' ELSE d.approval->>'accountingEmail' END,
 d.pdf_bytes,d.pdf_sha256 FROM claimed c JOIN public.commercial_receipt_documents d ON d.receipt_id=c.receipt_id WHERE d.pdf_bytes IS NOT NULL;
END $$;
CREATE FUNCTION public.commercial_receipt_finish(p_operation uuid,p_state text,p_environment text DEFAULT 'test')
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 IF p_state IS NULL OR p_state NOT IN ('accepted','unconfirmed') THEN RETURN false; END IF;
 UPDATE public.commercial_receipt_deliveries SET state=p_state,finished_at=clock_timestamp() WHERE operation_id=p_operation AND state='sending' AND p_environment IN ('test','live') AND EXISTS(SELECT 1 FROM public.commercial_receipt_documents d WHERE d.receipt_id=commercial_receipt_deliveries.receipt_id AND d.snapshot->>'environment'=p_environment);
 RETURN FOUND;
END $$;

-- Repeat the existing customer tenant/admin gate at the database boundary.
CREATE FUNCTION public.commercial_receipt_customer_admin(p_org uuid,p_actor uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT EXISTS(SELECT 1 FROM public.organizations o JOIN public.memberships m ON m.organization_id=o.id
 JOIN public.users u ON u.id=m.user_id WHERE o.id=p_org AND m.user_id=p_actor AND o.status='active'
 AND m.role='admin' AND m.status='active' AND u.status='active')
$$;
CREATE FUNCTION public.commercial_receipt_list(p_org uuid,p_actor uuid,p_offset integer,p_limit integer)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE result jsonb;
BEGIN
 IF NOT public.commercial_receipt_customer_admin(p_org,p_actor) THEN RETURN NULL; END IF;
 IF p_offset IS NULL OR p_offset<0 OR p_offset>1000000 OR p_limit IS NULL OR p_limit<1 OR p_limit>100 THEN RAISE EXCEPTION 'invalid page' USING ERRCODE='22023'; END IF;
 WITH page AS (SELECT d.receipt_id,d.issued_date,d.snapshot,d.approved_at,
    (SELECT x.state FROM public.commercial_receipt_deliveries x WHERE x.receipt_id=d.receipt_id AND x.recipient_kind='billing'
    ORDER BY x.created_at DESC,x.operation_id DESC LIMIT 1) AS delivery
  FROM public.commercial_receipt_documents d WHERE d.organization_id=p_org AND d.pdf_bytes IS NOT NULL
  ORDER BY d.approved_at DESC,d.receipt_id DESC LIMIT p_limit+1 OFFSET p_offset),
 n AS (SELECT *,row_number() OVER(ORDER BY approved_at DESC,receipt_id DESC) rn FROM page)
 SELECT jsonb_build_object('receipts',coalesce(jsonb_agg(jsonb_build_object('receiptId',receipt_id,'issuedDate',issued_date,
  'capturedAt',snapshot->'capturedAt','purpose',snapshot->'purpose','totalYen',snapshot->'totalYen','delivery',delivery)
  ORDER BY rn) FILTER(WHERE rn<=p_limit),'[]'::jsonb),'nextOffset',CASE WHEN count(*)>p_limit THEN p_offset+p_limit ELSE NULL END)
 INTO result FROM n;
 RETURN result;
END $$;
CREATE FUNCTION public.commercial_receipt_read(p_org uuid,p_actor uuid,p_id uuid)
RETURNS TABLE(pdf_bytes bytea,pdf_sha256 text) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT d.pdf_bytes,d.pdf_sha256 FROM public.commercial_receipt_documents d WHERE d.organization_id=p_org
 AND d.receipt_id=p_id AND d.pdf_bytes IS NOT NULL AND public.commercial_receipt_customer_admin(p_org,p_actor)
$$;
CREATE FUNCTION public.commercial_receipt_resend(p_org uuid,p_actor uuid,p_id uuid,p_operation uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE d commercial_receipt_documents%ROWTYPE; prior commercial_receipt_deliveries%ROWTYPE; latest text;
BEGIN
 IF p_operation IS NULL OR p_org IS NULL THEN RETURN 'DENIED'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('send-usage:'||p_org::text,0));
 IF NOT public.commercial_receipt_customer_admin(p_org,p_actor) THEN RETURN 'DENIED'; END IF;
 SELECT * INTO d FROM public.commercial_receipt_documents WHERE organization_id=p_org AND receipt_id=p_id AND pdf_bytes IS NOT NULL FOR UPDATE;
 IF NOT FOUND THEN RETURN 'DENIED'; END IF;
 SELECT * INTO prior FROM public.commercial_receipt_deliveries WHERE operation_id=p_operation;
 IF FOUND THEN
  IF prior.receipt_id=p_id AND prior.requested_by=p_actor AND prior.recipient_kind='billing' THEN RETURN 'ALREADY_QUEUED'; END IF;
  RETURN 'CONFLICT';
 END IF;
 SELECT state INTO latest FROM public.commercial_receipt_deliveries WHERE receipt_id=p_id AND recipient_kind='billing' ORDER BY created_at DESC,operation_id DESC LIMIT 1;
 IF latest IS DISTINCT FROM 'accepted' THEN RETURN 'HOLD'; END IF;
 IF (SELECT count(*) FROM public.commercial_receipt_deliveries WHERE receipt_id=p_id AND requested_by IS NOT NULL AND created_at>clock_timestamp()-interval '24 hours')>=5 THEN RETURN 'RATE_LIMIT'; END IF;
 INSERT INTO public.commercial_receipt_deliveries(operation_id,receipt_id,recipient_kind,requested_by) VALUES(p_operation,p_id,'billing',p_actor);
 INSERT INTO public.audit_logs(transfer_id,event,actor,detail) VALUES(NULL,'commercial_receipt_resend_queued',p_actor::text,jsonb_build_object('organizationId',p_org,'receiptId',p_id,'operationId',p_operation));
 RETURN 'QUEUED';
END $$;

REVOKE ALL ON FUNCTION public.commercial_receipt_profile_approve(text,text,uuid,jsonb),public.commercial_receipt_reserve(text,text),public.commercial_receipt_render_input(uuid,text),
 public.commercial_receipt_finalize(uuid,date,bytea,text,text),public.commercial_receipt_work(integer,text),public.commercial_receipt_claim(uuid,text),
 public.commercial_receipt_finish(uuid,text,text),public.commercial_receipt_customer_admin(uuid,uuid),public.commercial_receipt_list(uuid,uuid,integer,integer),
 public.commercial_receipt_read(uuid,uuid,uuid),public.commercial_receipt_resend(uuid,uuid,uuid,uuid)
 FROM PUBLIC,send_runtime,send_readonly,commercial_customer_admin_writer,commercial_staff_readonly,commercial_staff_writer,commercial_payment_writer,commercial_payment_connector,commercial_receipt_writer;
GRANT USAGE ON SCHEMA public TO commercial_receipt_writer;
GRANT EXECUTE ON FUNCTION public.commercial_receipt_profile_approve(text,text,uuid,jsonb) TO commercial_staff_writer;
GRANT EXECUTE ON FUNCTION public.commercial_receipt_reserve(text,text),public.commercial_receipt_render_input(uuid,text),public.commercial_receipt_finalize(uuid,date,bytea,text,text),
 public.commercial_receipt_work(integer,text),public.commercial_receipt_claim(uuid,text),public.commercial_receipt_finish(uuid,text,text) TO commercial_receipt_writer;
GRANT EXECUTE ON FUNCTION public.commercial_receipt_list(uuid,uuid,integer,integer),public.commercial_receipt_read(uuid,uuid,uuid) TO send_runtime;
GRANT EXECUTE ON FUNCTION public.commercial_receipt_resend(uuid,uuid,uuid,uuid) TO commercial_customer_admin_writer;

CREATE FUNCTION public.commercial_receipt_immutable_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'receipt deletion prohibited' USING ERRCODE='23514'; END IF;
 IF OLD.pdf_bytes IS NOT NULL OR NEW.pdf_bytes IS NULL OR
   (NEW.receipt_id,NEW.order_id,NEW.organization_id,NEW.approval,NEW.snapshot,NEW.approved_by_issuer,NEW.approved_by_subject,NEW.approved_at)
   IS DISTINCT FROM
   (OLD.receipt_id,OLD.order_id,OLD.organization_id,OLD.approval,OLD.snapshot,OLD.approved_by_issuer,OLD.approved_by_subject,OLD.approved_at)
 THEN RAISE EXCEPTION 'receipt immutable' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER commercial_receipt_immutable BEFORE UPDATE OR DELETE ON public.commercial_receipt_documents
FOR EACH ROW EXECUTE FUNCTION public.commercial_receipt_immutable_guard();
REVOKE ALL ON FUNCTION public.commercial_receipt_immutable_guard() FROM PUBLIC,send_runtime,send_readonly,commercial_customer_admin_writer,commercial_staff_readonly,commercial_staff_writer,commercial_payment_writer,commercial_payment_connector,commercial_receipt_writer;

CREATE FUNCTION public.commercial_receipt_profile_immutable_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
 RAISE EXCEPTION 'receipt profile immutable in isolated candidate' USING ERRCODE='23514';
END $$;
CREATE TRIGGER commercial_receipt_profile_immutable BEFORE UPDATE OR DELETE ON public.commercial_receipt_profiles
FOR EACH ROW EXECUTE FUNCTION public.commercial_receipt_profile_immutable_guard();
REVOKE ALL ON FUNCTION public.commercial_receipt_profile_immutable_guard() FROM PUBLIC,send_runtime,send_readonly,commercial_customer_admin_writer,commercial_staff_readonly,commercial_staff_writer,commercial_payment_writer,commercial_payment_connector,commercial_receipt_writer;

REVOKE ALL ON public.commercial_live_capture_confirmations FROM commercial_receipt_writer;
