-- Isolated forward candidate only. Never apply to shared migrations or Cloud SQL.
-- Existing canonical payment/contract/usage tables are read, never duplicated.
CREATE FUNCTION commercial_customer_contract_view(p_org uuid,p_actor uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE result jsonb;
BEGIN
  SELECT jsonb_build_object(
    'companyName',o.name,
    'current',CASE WHEN c.revision IS NULL THEN NULL ELSE jsonb_build_object(
      'effectiveFrom',to_char(c.effective_from,'YYYY-MM-DD'),'eventType',c.event_type,
      'contractedSenderSeats',c.contracted_sender_seats,'monthlySubtotalYen',c.monthly_subtotal_yen) END,
    'scheduled',CASE WHEN f.revision IS NULL THEN NULL ELSE jsonb_build_object(
      'effectiveFrom',to_char(f.effective_from,'YYYY-MM-DD'),'eventType',f.event_type,
      'contractedSenderSeats',f.contracted_sender_seats,'monthlySubtotalYen',f.monthly_subtotal_yen) END)
  INTO result FROM public.organizations o
  JOIN public.memberships m ON m.organization_id=o.id AND m.user_id=p_actor AND m.role='admin' AND m.status='active'
  JOIN public.users u ON u.id=m.user_id AND u.status='active'
  LEFT JOIN LATERAL (SELECT r.* FROM public.commercial_contract_revisions r
    WHERE r.organization_id=o.id AND r.effective_from<=(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Tokyo')::date
    AND NOT EXISTS(SELECT 1 FROM public.commercial_contract_schedule_cancellations x WHERE x.organization_id=r.organization_id AND x.contract_revision=r.revision)
    ORDER BY r.effective_from DESC,r.revision DESC LIMIT 1) c ON true
  LEFT JOIN LATERAL (SELECT r.* FROM public.commercial_contract_revisions r
    WHERE r.organization_id=o.id AND r.effective_from>(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Tokyo')::date
    AND NOT EXISTS(SELECT 1 FROM public.commercial_contract_schedule_cancellations x WHERE x.organization_id=r.organization_id AND x.contract_revision=r.revision)
    ORDER BY r.effective_from,r.revision LIMIT 1) f ON true
  WHERE o.id=p_org AND o.status='active';
  RETURN result;
END $$;

-- A capture is historical evidence of a verified, committed capture, NOT a live
-- assertion that no subsequent refund/chargeback has occurred. No raw provider data.
CREATE FUNCTION commercial_customer_payment_history(p_org uuid,p_actor uuid,p_offset integer,p_limit integer)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE result jsonb;
BEGIN
  IF p_offset IS NULL OR p_offset<0 OR p_offset>1000000 OR p_limit IS NULL OR p_limit<1 OR p_limit>100 THEN
    RAISE EXCEPTION 'invalid page' USING ERRCODE='22023';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM public.organizations o JOIN public.memberships m ON m.organization_id=o.id
     JOIN public.users u ON u.id=m.user_id WHERE o.id=p_org AND m.user_id=p_actor AND m.role='admin'
     AND o.status='active' AND m.status='active' AND u.status='active') THEN RETURN NULL; END IF;
  WITH page AS (
    SELECT p.order_id,p.purpose,p.environment,(p.verified_capture->>'capturedAt')::bigint AS captured_at,
      (p.verified_capture->>'subtotalYen')::bigint AS subtotal_yen,
      (p.verified_capture->>'taxYen')::bigint AS tax_yen,
      (p.verified_capture->>'totalYen')::bigint AS total_yen
    FROM public.commercial_payment_captures p WHERE p.organization_id=p_org
    ORDER BY captured_at DESC,p.order_id DESC LIMIT p_limit+1 OFFSET p_offset
  ), numbered AS (SELECT *,row_number() OVER(ORDER BY captured_at DESC,order_id DESC) AS n FROM page)
  SELECT jsonb_build_object('payments',COALESCE(jsonb_agg(jsonb_build_object(
    'purpose',purpose,'environment',environment,'capturedAt',captured_at,'subtotalYen',subtotal_yen,
    'taxYen',tax_yen,'totalYen',total_yen) ORDER BY n) FILTER(WHERE n<=p_limit),'[]'::jsonb),
    'nextOffset',CASE WHEN count(*)>p_limit THEN p_offset+p_limit ELSE NULL END)
  INTO result FROM numbered;
  RETURN result;
END $$;

-- Reuse existing organization lock, live DB admin authorization, membership
-- operation ledger, and audit schema. Role is separate from can_send.
CREATE FUNCTION commercial_customer_change_role(p_org uuid,p_actor uuid,p_target uuid,p_role text,p_operation text,p_hash text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE old_operation public.commercial_customer_operations%ROWTYPE; old_role text; expected_hash text;
BEGIN
  IF p_org IS NULL OR p_actor IS NULL OR p_target IS NULL OR p_role IS NULL OR p_role NOT IN ('admin','member')
    OR p_operation IS NULL OR p_operation!~'^[A-Za-z0-9_.:-]{1,160}$' OR p_hash IS NULL OR p_hash!~'^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid command' USING ERRCODE='22023';
  END IF;
  -- Match canonicalSha256: keys sorted, strings JSON quoted, no whitespace.
  expected_hash:=encode(sha256(convert_to(
    '{"actorUserId":'||to_json(p_actor::text)::text||',"kind":"membership_role","organizationId":'||to_json(p_org::text)::text||
    ',"role":'||to_json(p_role)::text||',"targetUserId":'||to_json(p_target::text)::text||'}','UTF8')),'hex');
  IF p_hash<>expected_hash THEN RAISE EXCEPTION 'command hash mismatch' USING ERRCODE='22023'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('send-usage:'||p_org::text,0));
  IF NOT public.commercial_customer_admin_authorized_for_write(p_org,p_actor) THEN RETURN 'DENIED'; END IF;
  SELECT * INTO old_operation FROM public.commercial_customer_operations WHERE operation_id=p_operation;
  IF FOUND THEN
    IF old_operation.organization_id=p_org AND old_operation.actor_user_id=p_actor
      AND old_operation.kind='membership' AND old_operation.canonical_sha256=p_hash THEN RETURN 'ALREADY_COMMITTED'; END IF;
    RETURN 'CONFLICT';
  END IF;
  SELECT m.role INTO old_role FROM public.memberships m JOIN public.users u ON u.id=m.user_id
    WHERE m.organization_id=p_org AND m.user_id=p_target AND m.status='active' AND u.status='active' FOR UPDATE OF m,u;
  IF NOT FOUND THEN RETURN 'DENIED'; END IF;
  IF old_role='admin' AND p_role='member' AND (SELECT count(*) FROM public.memberships m JOIN public.users u ON u.id=m.user_id
    WHERE m.organization_id=p_org AND m.role='admin' AND m.status='active' AND u.status='active')<=1 THEN RETURN 'LAST_ACTIVE_ADMIN'; END IF;
  UPDATE public.memberships SET role=p_role WHERE organization_id=p_org AND user_id=p_target;
  INSERT INTO public.audit_logs(transfer_id,event,actor,detail) VALUES(NULL,'commercial_membership_role_changed',p_actor::text,
    jsonb_build_object('organizationId',p_org,'actorUserId',p_actor,'targetUserId',p_target,'previousRole',old_role,'role',p_role,'operationId',p_operation));
  INSERT INTO public.commercial_customer_operations(operation_id,organization_id,actor_user_id,kind,canonical_sha256)
    VALUES(p_operation,p_org,p_actor,'membership',p_hash);
  RETURN 'COMMITTED';
END $$;
REVOKE ALL ON FUNCTION commercial_customer_contract_view(uuid,uuid),commercial_customer_payment_history(uuid,uuid,integer,integer),
  commercial_customer_change_role(uuid,uuid,uuid,text,text,text) FROM PUBLIC,send_runtime,send_readonly,commercial_staff_readonly,
  commercial_staff_writer,commercial_customer_admin_writer,commercial_payment_writer,commercial_payment_connector;
GRANT EXECUTE ON FUNCTION commercial_customer_contract_view(uuid,uuid),commercial_customer_payment_history(uuid,uuid,integer,integer) TO send_runtime;
GRANT EXECUTE ON FUNCTION commercial_customer_change_role(uuid,uuid,uuid,text,text,text) TO commercial_customer_admin_writer;
