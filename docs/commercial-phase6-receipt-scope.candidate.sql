-- UNNUMBERED FORWARD CANDIDATE. Do not apply to staging or production.
-- Reuses 020 receipt discovery; run only in an explicitly authorized isolated PG17
-- as send_migrator, inside the existing migration transaction. No ledger change here.
CREATE FUNCTION public.commercial_receipt_work_scoped(p_limit integer,p_org uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 IF p_org IS NULL OR p_limit IS NULL OR p_limit<1 OR p_limit>100 THEN RAISE EXCEPTION 'invalid receipt scope or batch' USING ERRCODE='22023'; END IF;
 RETURN jsonb_build_object('reserve',coalesce((SELECT jsonb_agg(order_id ORDER BY created_at,order_id) FROM
  (SELECT c.order_id,c.created_at FROM public.commercial_payment_captures c JOIN public.commercial_receipt_profiles p ON p.organization_id=c.organization_id
   WHERE c.organization_id=p_org AND c.environment='live' AND NOT EXISTS(SELECT 1 FROM public.commercial_receipt_documents d WHERE d.order_id=c.order_id) ORDER BY c.created_at,c.order_id LIMIT p_limit) pending),'[]'::jsonb),
 'render',coalesce((SELECT jsonb_agg(receipt_id ORDER BY approved_at,receipt_id) FROM
  (SELECT receipt_id,approved_at FROM public.commercial_receipt_documents WHERE organization_id=p_org AND pdf_bytes IS NULL AND snapshot->>'environment'='live' ORDER BY approved_at,receipt_id LIMIT p_limit) r),'[]'::jsonb),
 'deliver',coalesce((SELECT jsonb_agg(operation_id ORDER BY created_at,operation_id) FROM
  (SELECT operation_id,created_at FROM public.commercial_receipt_deliveries x WHERE state='queued' AND EXISTS(SELECT 1 FROM public.commercial_receipt_documents d WHERE d.receipt_id=x.receipt_id AND d.organization_id=p_org AND d.snapshot->>'environment'='live') ORDER BY created_at,operation_id LIMIT p_limit) x),'[]'::jsonb));
END $$;
REVOKE ALL ON FUNCTION public.commercial_receipt_work_scoped(integer,uuid)
 FROM PUBLIC,send_runtime,send_readonly,commercial_customer_admin_writer,commercial_staff_readonly,commercial_staff_writer,commercial_payment_writer,commercial_payment_connector,commercial_receipt_writer;
GRANT EXECUTE ON FUNCTION public.commercial_receipt_work_scoped(integer,uuid) TO commercial_receipt_writer;
