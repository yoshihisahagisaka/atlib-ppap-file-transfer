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
  IF jsonb_typeof(value) IS DISTINCT FROM 'object' OR (SELECT count(*) FROM jsonb_object_keys(value))<>9
    OR NOT (value ?& ARRAY['month','operationId','approvalReference','expectedVersion','environment','projectId','currency','taxTreatment','lines'])
    OR jsonb_typeof(value->'month') IS DISTINCT FROM 'string'
    OR jsonb_typeof(value->'operationId') IS DISTINCT FROM 'string'
    OR jsonb_typeof(value->'approvalReference') IS DISTINCT FROM 'string'
    OR jsonb_typeof(value->'expectedVersion') IS DISTINCT FROM 'number'
    OR value->>'environment' IS DISTINCT FROM 'staging'
    OR value->>'projectId' IS DISTINCT FROM 'atlib-secure-send-stg'
    OR value->>'currency' IS DISTINCT FROM 'JPY'
    OR value->>'taxTreatment' IS DISTINCT FROM 'tax_exclusive'
    OR length(value->>'operationId') NOT BETWEEN 1 AND 160
    OR length(value->>'approvalReference') NOT BETWEEN 1 AND 160
    OR jsonb_typeof(value->'lines') IS DISTINCT FROM 'array'
    OR jsonb_array_length(value->'lines')<>9 THEN RETURN FALSE; END IF;
  FOR line IN SELECT item FROM jsonb_array_elements(value->'lines') item LOOP
    IF jsonb_typeof(line) IS DISTINCT FROM 'object' OR (SELECT count(*) FROM jsonb_object_keys(line))<>6
      OR NOT (line ?& ARRAY['category','sourceRef','status','coverage','amountYen','note'])
      OR jsonb_typeof(line->'category') IS DISTINCT FROM 'string'
      OR jsonb_typeof(line->'sourceRef') IS DISTINCT FROM 'string'
      OR jsonb_typeof(line->'status') IS DISTINCT FROM 'string'
      OR jsonb_typeof(line->'coverage') IS DISTINCT FROM 'string'
      OR jsonb_typeof(line->'amountYen') IS DISTINCT FROM 'string'
      OR jsonb_typeof(line->'note') NOT IN('string','null')
      OR NOT ((line->>'category'=ANY(allowed)) IS TRUE) OR ((line->>'category'=ANY(categories)) IS TRUE)
      OR length(btrim(line->>'sourceRef')) NOT BETWEEN 1 AND 160
      OR NOT ((line->>'status'=ANY(ARRAY['estimate','actual','not_applicable'])) IS TRUE)
      OR NOT ((line->>'coverage'=ANY(ARRAY['full','partial'])) IS TRUE)
      OR NOT ((line->>'amountYen'~'^-?[0-9]{1,13}$') IS TRUE) THEN RETURN FALSE; END IF;
    IF (line->>'amountYen')::numeric NOT BETWEEN -9999999999999 AND 9999999999999 THEN RETURN FALSE; END IF;
    IF line->>'status'='not_applicable' AND NOT (line->>'amountYen'='0' AND line->>'coverage'='full'
      AND jsonb_typeof(line->'note')='string' AND length(btrim(line->>'note')) BETWEEN 1 AND 500) THEN RETURN FALSE; END IF;
    IF jsonb_typeof(line->'note')='string' AND length(line->>'note')>500 THEN RETURN FALSE; END IF;
    categories:=array_append(categories,line->>'category');
  END LOOP;
  RETURN ((SELECT array_agg(x ORDER BY x) FROM unnest(categories)x)=
    (SELECT array_agg(x ORDER BY x) FROM unnest(allowed)x)) IS TRUE;
END $$;

CREATE FUNCTION commercial_cost_payload_total(value JSONB) RETURNS BIGINT
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,public AS $$
  SELECT sum((line->>'amountYen')::bigint) FROM jsonb_array_elements(value->'lines') line
$$;

CREATE TABLE commercial_monthly_cost_snapshots(
  month DATE NOT NULL CHECK(month=date_trunc('month',month)::date),
  version INTEGER NOT NULL CHECK(version>0), operation_id TEXT NOT NULL UNIQUE,
  approval_reference TEXT NOT NULL CHECK(length(btrim(approval_reference))>0),
  payload JSONB NOT NULL CHECK(commercial_cost_payload_valid(payload) IS TRUE),
  total_yen BIGINT NOT NULL,
  canonical_sha256 CHAR(64) NOT NULL CHECK(canonical_sha256~'^[0-9a-f]{64}$'),
  actor_issuer TEXT NOT NULL, actor_subject TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY(month,version),
  FOREIGN KEY(actor_issuer,actor_subject) REFERENCES staff_principals(issuer,subject),
  CHECK((payload->>'month'=to_char(month,'YYYY-MM')) IS TRUE),
  CHECK(((payload->>'operationId')=operation_id) IS TRUE),
  CHECK(((payload->>'approvalReference')=approval_reference) IS TRUE),
  CHECK(((payload->>'expectedVersion')::integer=version-1) IS TRUE),
  CHECK((total_yen=commercial_cost_payload_total(payload)) IS TRUE),
  CHECK((canonical_sha256=encode(sha256(convert_to(payload::text,'UTF8')),'hex')) IS TRUE)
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
  statements AS(SELECT s.* FROM commercial_billing_current_versions v JOIN commercial_billing_statements s USING(organization_id,billing_month,statement_version)
    WHERE v.billing_month=p_month AND s.state IN('finalized','corrected')),
  actual AS(SELECT count(*) count,COALESCE(sum(subtotal_yen),0) amount FROM statements),
  completeness AS(SELECT
    (SELECT count(*) FROM active a WHERE NOT EXISTS(SELECT 1 FROM statements s JOIN commercial_billing_statement_lines l
      USING(organization_id,billing_month,statement_version) WHERE s.organization_id=a.organization_id AND l.contract_revision=a.revision)) unfinalized,
    (SELECT count(*) FROM statements s WHERE NOT EXISTS(SELECT 1 FROM commercial_billing_statement_lines l
      JOIN commercial_contract_revisions cr ON cr.organization_id=l.organization_id AND cr.revision=l.contract_revision
      WHERE l.organization_id=s.organization_id AND l.billing_month=s.billing_month AND l.statement_version=s.statement_version)) exceptions),
  channels AS(SELECT pv.channel,COALESCE(sum(s.subtotal_yen),0) amount FROM statements s
    JOIN commercial_billing_statement_lines l USING(organization_id,billing_month,statement_version)
    JOIN commercial_contract_revisions cr ON cr.organization_id=l.organization_id AND cr.revision=l.contract_revision
    JOIN commercial_price_versions pv ON pv.price_version_id=cr.price_version_id GROUP BY pv.channel),
  estimate_channels AS(SELECT pv.channel,COALESCE(sum(a.monthly_subtotal_yen),0) amount FROM active a
    JOIN commercial_price_versions pv ON pv.price_version_id=a.price_version_id GROUP BY pv.channel),
  usage_rows AS(SELECT organization_id,consumed_bytes,reserved_bytes,(allowance->>'baseQuotaBytes')::bigint+extra_bytes applied
    FROM send_usage_periods WHERE period_id=to_char(p_month,'YYYY-MM')),
  usage AS(SELECT COALESCE(sum(consumed_bytes),0) used,COALESCE(sum(reserved_bytes),0) reserved,
    COALESCE(sum(applied),0) applied,count(*) organizations FROM usage_rows),
  usage_coverage AS(SELECT
    (SELECT count(*) FROM active a WHERE NOT EXISTS(SELECT 1 FROM usage_rows u WHERE u.organization_id=a.organization_id)) missing,
    (SELECT count(*) FROM usage_rows u WHERE NOT EXISTS(SELECT 1 FROM active a WHERE a.organization_id=u.organization_id)) extra),
  cost AS(SELECT jsonb_build_object('version',version,'operationId',operation_id,'approvalReference',approval_reference,
    'payload',payload,'totalYen',total_yen::text,'canonicalSha256',canonical_sha256,'createdAt',created_at) snapshot
    FROM commercial_monthly_cost_snapshots WHERE month=p_month ORDER BY version DESC LIMIT 1)
  SELECT jsonb_build_object('activeContracts',(SELECT count(*) FROM active)::text,
    'contractedSenderSeats',(SELECT COALESCE(sum(contracted_sender_seats),0) FROM active)::text,
    'estimatedRevenue',(SELECT COALESCE(sum(monthly_subtotal_yen),0) FROM active)::text,
    'actualCount',(SELECT count FROM actual)::text,'actualRevenue',(SELECT amount FROM actual)::text,
    'unfinalizedContracts',(SELECT unfinalized FROM completeness)::text,'billingExceptions',(SELECT exceptions FROM completeness)::text,
    'actualRevenueGeneral',COALESCE((SELECT amount FROM channels WHERE channel='general'),0)::text,
    'actualRevenueUnSpecial',COALESCE((SELECT amount FROM channels WHERE channel='un_special'),0)::text,
    'estimatedRevenueGeneral',COALESCE((SELECT amount FROM estimate_channels WHERE channel='general'),0)::text,
    'estimatedRevenueUnSpecial',COALESCE((SELECT amount FROM estimate_channels WHERE channel='un_special'),0)::text,
    'usedBytes',usage.used::text,'reservedBytes',usage.reserved::text,'appliedCapacityBytes',usage.applied::text,
    'usageOrganizations',usage.organizations::text,
    'usageCoverageStatus',CASE WHEN (SELECT count(*) FROM active)=0 THEN 'not_applicable'
      WHEN usage.organizations=0 THEN 'unknown'
      WHEN (SELECT missing FROM usage_coverage)=0 AND (SELECT extra FROM usage_coverage)=0 THEN 'full' ELSE 'partial' END,
    'fullMonthCapacityBytes',((SELECT COALESCE(sum(contracted_sender_seats),0) FROM active)*5000000000::bigint)::text,
    'activeSenders',CASE WHEN p_month=date_trunc('month',CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Tokyo')::date
      THEN (SELECT count(*) FROM memberships m JOIN organizations o ON o.id=m.organization_id
        JOIN users u ON u.id=m.user_id WHERE o.status='active' AND u.status='active' AND m.status='active' AND m.can_send)::text ELSE NULL END,
    'notifications',(SELECT count(*) FROM transfer_groups g WHERE g.organization_id IS NOT NULL
      AND g.notified_at>=month_start AND g.notified_at<month_end AND EXISTS(SELECT 1 FROM audit_logs accepted
        JOIN audit_logs started ON started.id::text=accepted.detail->>'attemptId' AND started.group_id=g.id
          AND started.event='notification_started' AND started.actor='system'
        WHERE accepted.group_id=g.id AND accepted.event='notification_accepted' AND accepted.actor='system'))::text,
    'costSnapshot',(SELECT snapshot FROM cost)) INTO result FROM usage;
  RETURN result;
END $$;

CREATE FUNCTION commercial_staff_reconcile_cost_snapshot(p_issuer TEXT,p_subject TEXT,p_operation_id TEXT,p_month DATE,p_sha256 TEXT)
RETURNS TEXT LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE snapshot commercial_monthly_cost_snapshots%ROWTYPE;
BEGIN
  IF NOT commercial_staff_is_authorized(p_issuer,p_subject,'costs:write') THEN
    RAISE EXCEPTION 'STAFF_ACCESS_DENIED' USING ERRCODE='42501';
  END IF;
  SELECT * INTO snapshot FROM commercial_monthly_cost_snapshots WHERE operation_id=p_operation_id;
  IF NOT FOUND THEN RETURN 'ABSENT'; END IF;
  IF snapshot.actor_issuer=p_issuer AND snapshot.actor_subject=p_subject AND snapshot.month=p_month
    AND snapshot.canonical_sha256=p_sha256 THEN RETURN 'COMMITTED'; END IF;
  RETURN 'STOP';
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
REVOKE ALL ON FUNCTION commercial_cost_snapshots_immutable() FROM PUBLIC;
REVOKE ALL ON FUNCTION commercial_staff_dashboard(TEXT,TEXT,DATE) FROM PUBLIC;
REVOKE ALL ON FUNCTION commercial_staff_write_cost_snapshot(TEXT,TEXT,DATE,TEXT,TEXT,INTEGER,JSONB,TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION commercial_staff_reconcile_cost_snapshot(TEXT,TEXT,TEXT,DATE,TEXT) FROM PUBLIC;
REVOKE ALL ON commercial_monthly_cost_snapshots FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commercial_staff_dashboard(TEXT,TEXT,DATE) TO commercial_staff_readonly;
GRANT EXECUTE ON FUNCTION commercial_staff_write_cost_snapshot(TEXT,TEXT,DATE,TEXT,TEXT,INTEGER,JSONB,TEXT) TO commercial_staff_writer;
GRANT EXECUTE ON FUNCTION commercial_staff_reconcile_cost_snapshot(TEXT,TEXT,TEXT,DATE,TEXT) TO commercial_staff_writer;
