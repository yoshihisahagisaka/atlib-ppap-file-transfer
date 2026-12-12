-- PHASE 4-C FORMAL CANDIDATE ONLY. Shared migrations/ and real databases must not apply this file.
ALTER TABLE staff_principal_permissions DROP CONSTRAINT staff_principal_permissions_permission_check;
ALTER TABLE staff_principal_permissions ADD CONSTRAINT staff_principal_permissions_permission_check
  CHECK(permission IN ('organizations:read','billing:preview','organizations:write','contracts:write',
    'billing:finalize','dashboard:read','costs:write'));

CREATE FUNCTION commercial_cost_payload_valid(value JSONB) RETURNS BOOLEAN
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,public AS $$
DECLARE line JSONB; categories TEXT[]:=ARRAY[]::TEXT[];
  allowed CONSTANT TEXT[]:=ARRAY['cloud_sql','cloud_run','storage','network','registry',
    'secret_manager','logging_monitoring','mail','other'];
BEGIN
  IF jsonb_typeof(value)<>'object' OR jsonb_typeof(value->'lines')<>'array'
    OR jsonb_array_length(value->'lines')<>9 THEN RETURN FALSE; END IF;
  FOR line IN SELECT item FROM jsonb_array_elements(value->'lines') item LOOP
    IF jsonb_typeof(line)<>'object' OR NOT (line ?& ARRAY['category','sourceRef','status','coverage','amountYen'])
      OR line->>'category'<>ALL(allowed) OR line->>'category'=ANY(categories)
      OR length(btrim(line->>'sourceRef'))=0
      OR line->>'status' NOT IN('estimate','actual','not_applicable')
      OR line->>'coverage' NOT IN('full','partial')
      OR COALESCE(line->>'amountYen','') !~ '^-?[0-9]+$'
      OR (line->>'status'='not_applicable' AND line->>'amountYen'<>'0') THEN RETURN FALSE; END IF;
    categories:=array_append(categories,line->>'category');
  END LOOP;
  RETURN (SELECT array_agg(x ORDER BY x) FROM unnest(categories)x)=
    (SELECT array_agg(x ORDER BY x) FROM unnest(allowed)x);
END $$;

CREATE FUNCTION commercial_cost_payload_total(value JSONB) RETURNS BIGINT
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,public AS $$
  SELECT sum((line->>'amountYen')::bigint) FROM jsonb_array_elements(value->'lines') line
$$;

CREATE TABLE commercial_monthly_cost_snapshots(
  month DATE NOT NULL CHECK(month=date_trunc('month',month)::date),
  version INTEGER NOT NULL CHECK(version>0), operation_id TEXT NOT NULL UNIQUE,
  approval_reference TEXT NOT NULL CHECK(length(btrim(approval_reference))>0),
  payload JSONB NOT NULL CHECK(commercial_cost_payload_valid(payload)),
  total_yen BIGINT NOT NULL,
  canonical_sha256 CHAR(64) NOT NULL CHECK(canonical_sha256~'^[0-9a-f]{64}$'),
  actor_issuer TEXT NOT NULL, actor_subject TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY(month,version),
  FOREIGN KEY(actor_issuer,actor_subject) REFERENCES staff_principals(issuer,subject),
  CHECK(payload->>'month'=to_char(month,'YYYY-MM')),
  CHECK((payload->>'operationId')=operation_id),
  CHECK((payload->>'approvalReference')=approval_reference),
  CHECK((payload->>'expectedVersion')::integer=version-1),
  CHECK(total_yen=commercial_cost_payload_total(payload)),
  CHECK(canonical_sha256=encode(sha256(convert_to(payload::text,'UTF8')),'hex'))
);

CREATE FUNCTION commercial_cost_snapshots_immutable() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'IMMUTABLE_COST_SNAPSHOT' USING ERRCODE='55000'; END $$;
CREATE TRIGGER commercial_cost_snapshots_immutable BEFORE UPDATE OR DELETE ON commercial_monthly_cost_snapshots
  FOR EACH ROW EXECUTE FUNCTION commercial_cost_snapshots_immutable();
CREATE TRIGGER commercial_cost_snapshots_no_truncate BEFORE TRUNCATE ON commercial_monthly_cost_snapshots
  FOR EACH STATEMENT EXECUTE FUNCTION commercial_cost_snapshots_immutable();

CREATE FUNCTION commercial_staff_dashboard(p_issuer TEXT,p_subject TEXT,p_month DATE)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE month_start TIMESTAMPTZ; month_end TIMESTAMPTZ;
  result JSONB;
BEGIN
  IF NOT commercial_staff_is_authorized(p_issuer,p_subject,'dashboard:read') THEN
    RAISE EXCEPTION 'STAFF_ACCESS_DENIED' USING ERRCODE='42501';
  END IF;
  IF p_month<>date_trunc('month',p_month)::date
    OR p_month>date_trunc('month',CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Tokyo')::date THEN
    RAISE EXCEPTION 'INVALID_DASHBOARD_MONTH' USING ERRCODE='22023';
  END IF;
  month_start:=(p_month::timestamp AT TIME ZONE 'Asia/Tokyo');
  month_end:=((p_month+INTERVAL '1 month')::timestamp AT TIME ZONE 'Asia/Tokyo');
  WITH contracts AS(
    SELECT DISTINCT ON(cr.organization_id)cr.* FROM commercial_contract_revisions cr
    WHERE cr.effective_from<=LEAST((p_month+INTERVAL '1 month'-INTERVAL '1 day')::date,(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Tokyo')::date)
      AND NOT EXISTS(SELECT 1 FROM commercial_contract_schedule_cancellations x
        WHERE x.organization_id=cr.organization_id AND x.contract_revision=cr.revision)
    ORDER BY cr.organization_id,cr.effective_from DESC,cr.revision DESC
  ), active AS(SELECT * FROM contracts WHERE event_type<>'ended'),
  actual AS(SELECT count(*) count,COALESCE(sum(s.subtotal_yen),0) amount
    FROM commercial_billing_current_versions v JOIN commercial_billing_statements s USING(organization_id,billing_month,statement_version)
    WHERE v.billing_month=p_month AND s.state IN('finalized','corrected')),
  usage AS(SELECT COALESCE(sum(consumed_bytes),0) used,COALESCE(sum(reserved_bytes),0) reserved,
    COALESCE(sum((allowance->>'baseQuotaBytes')::bigint),0) applied FROM send_usage_periods WHERE period_id=to_char(p_month,'YYYY-MM')),
  entitlement AS(SELECT COALESCE(sum(full_month_capacity_bytes),0) capacity FROM commercial_entitlement_snapshots WHERE period_id=to_char(p_month,'YYYY-MM')),
  cost AS(SELECT jsonb_build_object('version',version,'operationId',operation_id,'approvalReference',approval_reference,
    'payload',payload,'totalYen',total_yen::text,'canonicalSha256',canonical_sha256,'createdAt',created_at) snapshot
    FROM commercial_monthly_cost_snapshots WHERE month=p_month ORDER BY version DESC LIMIT 1)
  SELECT jsonb_build_object('activeContracts',(SELECT count(*) FROM active)::text,
    'contractedSenderSeats',(SELECT COALESCE(sum(contracted_sender_seats),0) FROM active)::text,
    'estimatedRevenue',(SELECT COALESCE(sum(monthly_subtotal_yen),0) FROM active)::text,
    'actualCount',(SELECT count FROM actual)::text,'actualRevenue',(SELECT amount FROM actual)::text,
    'usedBytes',usage.used::text,'reservedBytes',usage.reserved::text,'appliedCapacityBytes',usage.applied::text,
    'fullMonthCapacityBytes',entitlement.capacity::text,
    'activeSenders',CASE WHEN p_month=date_trunc('month',CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Tokyo')::date
      THEN (SELECT count(*) FROM memberships WHERE status='active' AND can_send)::text ELSE NULL END,
    'notifications',(SELECT count(*) FROM transfer_groups WHERE notified_at>=month_start AND notified_at<month_end)::text,
    'costSnapshot',(SELECT snapshot FROM cost)) INTO result FROM usage,entitlement;
  RETURN result;
END $$;

CREATE FUNCTION commercial_staff_write_cost_snapshot(p_issuer TEXT,p_subject TEXT,p_month DATE,
  p_operation_id TEXT,p_approval_reference TEXT,p_expected_version INTEGER,p_payload JSONB,p_sha256 TEXT)
RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE old commercial_monthly_cost_snapshots%ROWTYPE; current_version INTEGER; calculated_sha TEXT;
BEGIN
  IF NOT commercial_staff_authorized_for_write(p_issuer,p_subject,'costs:write') THEN
    RAISE EXCEPTION 'STAFF_ACCESS_DENIED' USING ERRCODE='42501';
  END IF;
  IF p_month<>date_trunc('month',p_month)::date
    OR p_month>date_trunc('month',CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Tokyo')::date
    OR p_expected_version<0 OR length(btrim(p_operation_id))=0 OR length(btrim(p_approval_reference))=0
    OR NOT commercial_cost_payload_valid(p_payload) THEN
    RAISE EXCEPTION 'INVALID_COST_COMMAND' USING ERRCODE='22023';
  END IF;
  calculated_sha:=encode(sha256(convert_to(p_payload::text,'UTF8')),'hex');
  IF calculated_sha<>p_sha256 THEN RAISE EXCEPTION 'COST_HASH_MISMATCH' USING ERRCODE='22023'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('commercial-cost:'||p_month::text,0));
  SELECT * INTO old FROM commercial_monthly_cost_snapshots WHERE operation_id=p_operation_id;
  IF FOUND THEN
    IF old.month=p_month AND old.actor_issuer=p_issuer AND old.actor_subject=p_subject
      AND old.approval_reference=p_approval_reference AND old.canonical_sha256=p_sha256
      AND old.payload=p_payload THEN RETURN 'ALREADY_COMMITTED'; END IF;
    RAISE EXCEPTION 'COST_IDEMPOTENCY_CONFLICT' USING ERRCODE='23505';
  END IF;
  SELECT COALESCE(max(version),0) INTO current_version FROM commercial_monthly_cost_snapshots WHERE month=p_month;
  IF current_version<>p_expected_version THEN RAISE EXCEPTION 'COST_VERSION_CONFLICT' USING ERRCODE='40001'; END IF;
  INSERT INTO commercial_monthly_cost_snapshots(month,version,operation_id,approval_reference,payload,total_yen,
    canonical_sha256,actor_issuer,actor_subject)
  SELECT p_month,current_version+1,p_operation_id,p_approval_reference,p_payload,
    sum((line->>'amountYen')::bigint),p_sha256,p_issuer,p_subject FROM jsonb_array_elements(p_payload->'lines') line;
  INSERT INTO audit_logs(transfer_id,event,actor,detail) VALUES(NULL,'commercial_cost_snapshot_committed',p_subject,
    jsonb_build_object('month',to_char(p_month,'YYYY-MM'),'version',current_version+1,'operationId',p_operation_id));
  RETURN 'COMMITTED';
END $$;

REVOKE ALL ON FUNCTION commercial_cost_payload_valid(JSONB) FROM PUBLIC;
REVOKE ALL ON FUNCTION commercial_cost_payload_total(JSONB) FROM PUBLIC;
REVOKE ALL ON FUNCTION commercial_staff_dashboard(TEXT,TEXT,DATE) FROM PUBLIC;
REVOKE ALL ON FUNCTION commercial_staff_write_cost_snapshot(TEXT,TEXT,DATE,TEXT,TEXT,INTEGER,JSONB,TEXT) FROM PUBLIC;
REVOKE ALL ON commercial_monthly_cost_snapshots FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commercial_staff_dashboard(TEXT,TEXT,DATE) TO commercial_staff_readonly;
GRANT EXECUTE ON FUNCTION commercial_staff_write_cost_snapshot(TEXT,TEXT,DATE,TEXT,TEXT,INTEGER,JSONB,TEXT) TO commercial_staff_writer;
GRANT SELECT ON commercial_monthly_cost_snapshots TO commercial_staff_readonly,commercial_staff_writer;
