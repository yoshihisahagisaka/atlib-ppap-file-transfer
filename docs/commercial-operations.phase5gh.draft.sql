-- Phase 5-G/H isolated candidate. No production migration, new role, raw-table grant or writes.
-- Payment history is a historical test capture, not net revenue or a live refund assertion.
CREATE FUNCTION public.commercial_staff_capture_dashboard(p_issuer text,p_subject text,p_month date)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE result jsonb; clock_ms bigint:=floor(extract(epoch FROM CURRENT_TIMESTAMP)*1000)::bigint;
BEGIN
 IF NOT coalesce(public.commercial_staff_is_authorized(p_issuer,p_subject,'dashboard:read'),false) THEN RETURN NULL; END IF;
 IF p_month IS NULL OR p_month<>date_trunc('month',p_month)::date OR p_month < DATE '2000-01-01'
    OR p_month>date_trunc('month',CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Tokyo')::date THEN
  RAISE EXCEPTION 'invalid month' USING ERRCODE='22023';
 END IF;
 WITH months AS (
   SELECT d::date AS month_start FROM generate_series(p_month::timestamp - interval '5 months',p_month::timestamp,interval '1 month') d
 ), totals AS (
   SELECT m.month_start,count(c.order_id)::text AS captures,
     coalesce(sum((c.verified_capture->>'subtotalYen')::numeric),0)::text AS subtotal,
     coalesce(sum((c.verified_capture->>'taxYen')::numeric),0)::text AS tax,
     coalesce(sum((c.verified_capture->>'totalYen')::numeric),0)::text AS total
   FROM months m LEFT JOIN public.commercial_payment_captures c
     ON c.environment='test' AND c.verified_capture->>'currency'='JPY'
     AND c.verified_capture->>'status'='captured' AND c.verified_capture->'cancelled'='false'::jsonb
     AND (c.verified_capture->>'capturedAt')::bigint>=extract(epoch FROM (m.month_start::timestamp AT TIME ZONE 'Asia/Tokyo'))*1000
     AND (c.verified_capture->>'capturedAt')::bigint<extract(epoch FROM ((m.month_start+interval '1 month') AT TIME ZONE 'Asia/Tokyo'))*1000
   GROUP BY m.month_start
 ), active_period AS (
   SELECT u.organization_id,(u.allowance->>'contractedSenders')::bigint seats,
     (u.allowance->>'baseQuotaBytes')::numeric+u.extra_bytes capacity,u.consumed_bytes,u.reserved_bytes
   FROM public.send_usage_periods u
   JOIN public.commercial_prepaid_accounts a ON a.organization_id=u.organization_id AND a.environment='test'
   JOIN public.organizations o ON o.id=u.organization_id AND o.status='active'
   JOIN public.commercial_payment_captures c ON c.organization_id=u.organization_id AND c.period_id=u.period_id AND c.environment='test' AND c.purpose<>'additional_capacity'
   WHERE (u.allowance->>'startsAt')::bigint<=clock_ms AND (u.allowance->>'endsAt')::bigint>clock_ms
     AND u.allowance->'sendingEnabled'='true'::jsonb
 ), active_usage AS (
   SELECT count(*)::text AS active_companies,coalesce(sum(seats),0)::text AS seats,
     coalesce(sum(capacity),0)::text AS capacity,coalesce(sum(consumed_bytes),0)::text AS consumed,
     coalesce(sum(reserved_bytes),0)::text AS reserved FROM active_period
 ), senders AS (
   SELECT count(*)::text AS n FROM public.memberships m
   JOIN public.users u ON u.id=m.user_id AND u.status='active'
   JOIN active_period p ON p.organization_id=m.organization_id
   WHERE m.status='active' AND m.can_send=true
 )
 SELECT jsonb_build_object('environment','test','month',to_char(p_month,'YYYY-MM'),
  'series',(SELECT jsonb_agg(jsonb_build_object('month',to_char(month_start,'YYYY-MM'),
      'captures',captures,'subtotalYen',subtotal,'taxYen',tax,'totalYen',total) ORDER BY month_start) FROM totals),
  'current',jsonb_build_object('activeCompanies',a.active_companies,'contractedSenderSeats',a.seats,
      'activeSenders',s.n,'capacityBytes',a.capacity,'consumedBytes',a.consumed,'reservedBytes',a.reserved),
  'refundStatus','unknown','systemCostYen',NULL,'systemCostStatus','unknown','profitYen',NULL)
 INTO result FROM active_usage a CROSS JOIN senders s;
 RETURN result;
END $$;

CREATE FUNCTION public.commercial_staff_prepaid_companies(p_issuer text,p_subject text,p_offset integer,p_limit integer)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE result jsonb;
BEGIN
 IF NOT coalesce(public.commercial_staff_is_authorized(p_issuer,p_subject,'organizations:read'),false) THEN RETURN NULL; END IF;
 IF p_offset IS NULL OR p_offset<0 OR p_offset>1000000 OR p_limit IS NULL OR p_limit<1 OR p_limit>100 THEN
  RAISE EXCEPTION 'invalid page' USING ERRCODE='22023';
 END IF;
 WITH page AS (
  SELECT o.id,o.name,o.status,o.created_at FROM public.organizations o
  JOIN public.commercial_prepaid_accounts a ON a.organization_id=o.id AND a.environment='test'
  ORDER BY o.created_at,o.id LIMIT p_limit+1 OFFSET p_offset
 ), numbered AS (SELECT *,row_number() OVER(ORDER BY created_at,id) AS n FROM page)
 SELECT jsonb_build_object('companies',coalesce(jsonb_agg(jsonb_build_object('id',id,'name',name,'status',status) ORDER BY n)
   FILTER(WHERE n<=p_limit),'[]'::jsonb),'nextOffset',CASE WHEN count(*)>p_limit THEN p_offset+p_limit ELSE NULL END)
 INTO result FROM numbered;
 RETURN result;
END $$;

CREATE FUNCTION public.commercial_staff_prepaid_detail(p_issuer text,p_subject text,p_org uuid,p_offset integer,p_limit integer)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE result jsonb; clock_ms bigint:=floor(extract(epoch FROM CURRENT_TIMESTAMP)*1000)::bigint;
BEGIN
 IF NOT coalesce(public.commercial_staff_is_authorized(p_issuer,p_subject,'organizations:read'),false) THEN RETURN NULL; END IF;
 IF p_org IS NULL OR p_offset IS NULL OR p_offset<0 OR p_offset>1000000 OR p_limit IS NULL OR p_limit<1 OR p_limit>100 THEN
  RAISE EXCEPTION 'invalid page' USING ERRCODE='22023';
 END IF;
 -- Authenticated staff may read a limited company projection; no subject/email/token/gid/merchant/PDF bytes.
 WITH company AS (
  SELECT o.id,o.name,o.status FROM public.organizations o JOIN public.commercial_prepaid_accounts a
    ON a.organization_id=o.id AND a.environment='test' WHERE o.id=p_org
 ), active_period AS (
  SELECT u.* FROM public.send_usage_periods u JOIN company o ON o.id=u.organization_id
   JOIN public.commercial_payment_captures c ON c.organization_id=u.organization_id AND c.period_id=u.period_id AND c.environment='test' AND c.purpose<>'additional_capacity'
   WHERE (u.allowance->>'startsAt')::bigint<=clock_ms AND (u.allowance->>'endsAt')::bigint>clock_ms
 ), page AS (
  SELECT c.order_id,c.purpose,(c.verified_capture->>'capturedAt')::bigint captured_at,
    (c.verified_capture->>'subtotalYen')::bigint subtotal,(c.verified_capture->>'taxYen')::bigint tax,
    (c.verified_capture->>'totalYen')::bigint total,
    CASE WHEN d.receipt_id IS NULL THEN 'not_reserved' WHEN d.issued_at IS NULL THEN 'reserved' ELSE 'issued' END receipt,
    (SELECT v.state FROM public.commercial_receipt_deliveries v
      WHERE v.receipt_id=d.receipt_id AND v.recipient_kind='billing' ORDER BY v.created_at DESC,v.operation_id DESC LIMIT 1) delivery
  FROM company o JOIN public.commercial_payment_captures c ON c.organization_id=o.id AND c.environment='test'
  LEFT JOIN public.commercial_receipt_documents d ON d.order_id=c.order_id AND d.organization_id=c.organization_id
  WHERE c.verified_capture->>'currency'='JPY' AND c.verified_capture->>'status'='captured'
    AND c.verified_capture->'cancelled'='false'::jsonb
  ORDER BY captured_at DESC,c.order_id DESC LIMIT p_limit+1 OFFSET p_offset
 ), numbered AS (SELECT *,row_number() OVER(ORDER BY captured_at DESC,order_id DESC) AS n FROM page)
 SELECT jsonb_build_object('companyName',o.name,'status',o.status,
  'activePeriod',(SELECT jsonb_build_object('startsAt',(u.allowance->>'startsAt')::bigint,'endsAt',(u.allowance->>'endsAt')::bigint,
    'seats',(u.allowance->>'contractedSenders')::bigint,'enabled',u.allowance->'sendingEnabled',
    'capacityBytes',((u.allowance->>'baseQuotaBytes')::numeric+u.extra_bytes)::text,
    'consumedBytes',u.consumed_bytes::text,'reservedBytes',u.reserved_bytes::text) FROM active_period u),
  'activeMembers',(SELECT count(*)::int FROM public.memberships m JOIN public.users u ON u.id=m.user_id
    WHERE m.organization_id=o.id AND m.status='active' AND u.status='active'),
  'activeSenders',(SELECT count(*)::int FROM public.memberships m JOIN public.users u ON u.id=m.user_id
    WHERE m.organization_id=o.id AND m.status='active' AND u.status='active' AND m.can_send=true),
  'receiptProfileApproved',EXISTS(SELECT 1 FROM public.commercial_receipt_profiles r WHERE r.organization_id=o.id),
  'awaitingCapture',(SELECT count(*)::int FROM public.commercial_payment_orders po
    WHERE po.organization_id=o.id AND po.environment='test' AND NOT EXISTS(SELECT 1 FROM public.commercial_payment_captures c WHERE c.order_id=po.order_id)),
  'holdAttempts',(SELECT count(*)::int FROM public.commercial_subscpay_initial_attempts a
    JOIN public.commercial_payment_orders po ON po.order_id=a.order_id AND po.organization_id=a.organization_id AND po.environment='test'
    WHERE a.organization_id=o.id AND NOT EXISTS(SELECT 1 FROM public.commercial_payment_captures c WHERE c.order_id=a.order_id)),
  'payments',(SELECT coalesce(jsonb_agg(jsonb_build_object('purpose',purpose,'capturedAt',captured_at,'subtotalYen',subtotal,
     'taxYen',tax,'totalYen',total,'receipt',receipt,'delivery',delivery) ORDER BY n) FILTER(WHERE n<=p_limit),'[]'::jsonb) FROM numbered),
  'nextOffset',(SELECT CASE WHEN count(*)>p_limit THEN p_offset+p_limit ELSE NULL END FROM numbered),
  'refundStatus','unknown')
 INTO result FROM company o;
 RETURN result;
END $$;

REVOKE ALL ON FUNCTION public.commercial_staff_capture_dashboard(text,text,date),public.commercial_staff_prepaid_companies(text,text,integer,integer),public.commercial_staff_prepaid_detail(text,text,uuid,integer,integer)
 FROM PUBLIC,send_runtime,send_readonly,commercial_customer_admin_writer,commercial_staff_writer,commercial_payment_writer,commercial_payment_connector,commercial_receipt_writer;
GRANT EXECUTE ON FUNCTION public.commercial_staff_capture_dashboard(text,text,date),public.commercial_staff_prepaid_companies(text,text,integer,integer),public.commercial_staff_prepaid_detail(text,text,uuid,integer,integer)
 TO commercial_staff_readonly;
