-- PHASE 3-B REVIEW CANDIDATE ONLY. Not referenced by migrations/ or the validation manifest.
-- No seed, DDL execution, role creation, invoice finalization or production authorization is included.
-- Point-in-time history uses monotonic append-only events; btree_gist is not required.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

CREATE TABLE staff_principals (
  issuer TEXT NOT NULL, subject TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active','suspended')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (issuer,subject)
);
CREATE TABLE staff_principal_permissions (
  issuer TEXT NOT NULL, subject TEXT NOT NULL,
  permission TEXT NOT NULL CHECK (permission IN ('organizations:read','billing:preview','organizations:write','contracts:write','billing:finalize')),
  PRIMARY KEY (issuer,subject,permission),
  FOREIGN KEY (issuer,subject) REFERENCES staff_principals(issuer,subject)
);

CREATE TABLE commercial_identity_approval_evidence (
  approval_reference TEXT PRIMARY KEY CHECK(length(btrim(approval_reference))>0),
  organization_id UUID NOT NULL, operation_id TEXT NOT NULL UNIQUE,
  user_id UUID NOT NULL, issuer TEXT NOT NULL CHECK(issuer='https://accounts.google.com'),
  subject TEXT NOT NULL, email TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN('approved','revoked')),
  approved_at TIMESTAMPTZ NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(issuer,subject), UNIQUE(user_id)
);
CREATE TABLE commercial_identity_evidence_consumptions (
  approval_reference TEXT PRIMARY KEY REFERENCES commercial_identity_approval_evidence(approval_reference),
  organization_id UUID NOT NULL REFERENCES organizations(id), user_id UUID NOT NULL REFERENCES users(id),
  operation_id TEXT NOT NULL UNIQUE, consumed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE commercial_price_versions (
  price_version_id TEXT PRIMARY KEY,
  channel TEXT NOT NULL CHECK (channel IN ('general','un_special')),
  currency TEXT NOT NULL CHECK (currency='JPY'),
  tax_treatment TEXT NOT NULL CHECK (tax_treatment='tax_exclusive'),
  approved_reference TEXT NOT NULL CHECK (length(btrim(approved_reference))>0),
  approved_at TIMESTAMPTZ NOT NULL, effective_from DATE NOT NULL,
  rules JSONB NOT NULL,
  rules_sha256 CHAR(64) NOT NULL CHECK (rules_sha256~'^[0-9a-f]{64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE(channel,effective_from),
  CHECK (rules_sha256=encode(sha256(convert_to(rules::text,'UTF8')),'hex'))
);
CREATE TABLE commercial_price_eligibility_events (
  organization_id UUID NOT NULL REFERENCES organizations(id),
  channel TEXT NOT NULL CHECK(channel='un_special'), revision INTEGER NOT NULL CHECK(revision>0),
  state TEXT NOT NULL CHECK(state IN ('approved','revoked')),
  approval_reference TEXT NOT NULL CHECK(length(btrim(approval_reference))>0),
  effective_from DATE NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY(organization_id,channel,revision), UNIQUE(organization_id,channel,effective_from)
);
CREATE TABLE commercial_technical_policy_versions (
  plan_id TEXT NOT NULL, version TEXT NOT NULL, policy JSONB NOT NULL,
  policy_sha256 CHAR(64) NOT NULL CHECK(policy_sha256~'^[0-9a-f]{64}$'),
  approval_reference TEXT NOT NULL CHECK(length(btrim(approval_reference))>0),
  effective_from DATE NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY(plan_id,version), FOREIGN KEY(plan_id,version) REFERENCES plan_versions(plan_id,version),
  CHECK(policy_sha256=encode(sha256(convert_to(policy::text,'UTF8')),'hex'))
);
CREATE TABLE commercial_contract_revisions (
  organization_id UUID NOT NULL REFERENCES organizations(id), revision INTEGER NOT NULL CHECK (revision>0),
  approval_reference TEXT NOT NULL CHECK(length(btrim(approval_reference))>0), effective_from DATE NOT NULL,
  event_type TEXT NOT NULL CHECK(event_type IN ('activated','changed','ended')),
  contracted_sender_seats INTEGER, price_version_id TEXT REFERENCES commercial_price_versions(price_version_id),
  eligibility_revision INTEGER, technical_plan_id TEXT, technical_plan_version TEXT, monthly_subtotal_yen BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id,revision), UNIQUE (organization_id,approval_reference),
  FOREIGN KEY (technical_plan_id,technical_plan_version) REFERENCES plan_versions(plan_id,version),
  CHECK (((event_type='ended' AND contracted_sender_seats IS NULL AND price_version_id IS NULL
      AND eligibility_revision IS NULL AND technical_plan_id IS NULL AND technical_plan_version IS NULL AND monthly_subtotal_yen IS NULL)
    OR (event_type<>'ended' AND contracted_sender_seats>0 AND price_version_id IS NOT NULL
      AND technical_plan_id IS NOT NULL AND technical_plan_version IS NOT NULL AND monthly_subtotal_yen IS NOT NULL
      AND monthly_subtotal_yen>=0)) IS TRUE)
);
CREATE TABLE commercial_contract_schedule_cancellations (
  organization_id UUID NOT NULL, contract_revision INTEGER NOT NULL,
  approval_reference TEXT NOT NULL CHECK(length(btrim(approval_reference))>0),
  cancelled_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY(organization_id,contract_revision),
  FOREIGN KEY(organization_id,contract_revision) REFERENCES commercial_contract_revisions(organization_id,revision)
);

CREATE TABLE commercial_entitlement_snapshots (
  organization_id UUID NOT NULL, contract_revision INTEGER NOT NULL, period_id TEXT NOT NULL,
  canonical_payload JSONB NOT NULL,
  canonical_sha256 CHAR(64) NOT NULL CHECK (canonical_sha256~'^[0-9a-f]{64}$'),
  source_order_id TEXT NOT NULL, source_revision INTEGER NOT NULL CHECK (source_revision>0),
  price_version_id TEXT NOT NULL REFERENCES commercial_price_versions(price_version_id),
  eligibility_approval_reference TEXT, effective_from DATE NOT NULL,
  technical_plan_id TEXT NOT NULL, technical_plan_version TEXT NOT NULL, technical_policy JSONB NOT NULL,
  contracted_sender_seats INTEGER NOT NULL CHECK (contracted_sender_seats>0),
  monthly_subtotal_yen BIGINT NOT NULL CHECK(monthly_subtotal_yen>=0),
  full_month_capacity_bytes BIGINT NOT NULL CHECK (full_month_capacity_bytes>0), created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id,contract_revision,period_id), UNIQUE (organization_id,source_order_id,source_revision),
  FOREIGN KEY (organization_id,contract_revision) REFERENCES commercial_contract_revisions(organization_id,revision),
  FOREIGN KEY (technical_plan_id,technical_plan_version) REFERENCES plan_versions(plan_id,version),
  CHECK (canonical_sha256=encode(sha256(convert_to(canonical_payload::text,'UTF8')),'hex')),
  CHECK ((canonical_payload->>'organizationId'=organization_id::text
    AND (canonical_payload->>'contractRevision')::integer=contract_revision
    AND canonical_payload->>'periodId'=period_id
    AND canonical_payload->>'sourceOrderId'=source_order_id
    AND (canonical_payload->>'sourceRevision')::integer=source_revision
    AND canonical_payload->>'priceVersionId'=price_version_id
    AND canonical_payload->>'eligibilityApprovalReference' IS NOT DISTINCT FROM eligibility_approval_reference
    AND (canonical_payload->>'effectiveFrom')::date=effective_from
    AND canonical_payload->>'technicalPlanId'=technical_plan_id
    AND canonical_payload->>'technicalPlanVersion'=technical_plan_version
    AND canonical_payload->'technicalPolicy'=technical_policy
    AND (canonical_payload->>'contractedSenderSeats')::integer=contracted_sender_seats
    AND (canonical_payload->>'monthlySubtotalYen')::bigint=monthly_subtotal_yen
    AND (canonical_payload->>'fullMonthCapacityBytes')::bigint=full_month_capacity_bytes) IS TRUE),
  CHECK (full_month_capacity_bytes=contracted_sender_seats*5000000000::BIGINT)
);

CREATE TABLE commercial_billing_statements (
  organization_id UUID NOT NULL REFERENCES organizations(id),
  billing_month DATE NOT NULL CHECK (billing_month=date_trunc('month',billing_month)::date),
  statement_version INTEGER NOT NULL CHECK (statement_version>0),
  state TEXT NOT NULL DEFAULT 'preview' CHECK (state IN ('preview','finalized','corrected')),
  corrects_statement_version INTEGER, approval_reference TEXT, operation_id TEXT UNIQUE,
  subtotal_yen BIGINT NOT NULL CHECK (subtotal_yen>=0), finalized_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (organization_id,billing_month,statement_version),
  FOREIGN KEY(organization_id,billing_month,corrects_statement_version)
    REFERENCES commercial_billing_statements(organization_id,billing_month,statement_version),
  CHECK ((state='preview' AND finalized_at IS NULL AND approval_reference IS NULL)
    OR (state<>'preview' AND finalized_at IS NOT NULL AND approval_reference IS NOT NULL))
);
CREATE TABLE commercial_billing_current_versions (
  organization_id UUID NOT NULL, billing_month DATE NOT NULL, statement_version INTEGER NOT NULL,
  PRIMARY KEY(organization_id,billing_month),
  FOREIGN KEY(organization_id,billing_month,statement_version)
    REFERENCES commercial_billing_statements(organization_id,billing_month,statement_version)
);
CREATE TABLE commercial_admin_operations (
  operation_id TEXT PRIMARY KEY, organization_id UUID NOT NULL REFERENCES organizations(id),
  kind TEXT NOT NULL CHECK(kind IN ('organization_contract','contract_schedule','contract_cancel','contract_monthly_apply','identity_register','membership','billing_finalize')),
  canonical_sha256 CHAR(64) NOT NULL CHECK(canonical_sha256~'^[0-9a-f]{64}$'),
  actor_issuer TEXT NOT NULL, actor_subject TEXT NOT NULL, approval_reference TEXT NOT NULL,
  completed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY(actor_issuer,actor_subject) REFERENCES staff_principals(issuer,subject)
);
CREATE TABLE commercial_customer_operations (
  operation_id TEXT PRIMARY KEY, organization_id UUID NOT NULL, actor_user_id UUID NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('membership','sender_permission')),
  canonical_sha256 CHAR(64) NOT NULL CHECK(canonical_sha256~'^[0-9a-f]{64}$'),
  completed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY(organization_id,actor_user_id) REFERENCES memberships(organization_id,user_id)
);
CREATE TABLE commercial_billing_statement_lines (
  organization_id UUID NOT NULL, billing_month DATE NOT NULL, statement_version INTEGER NOT NULL,
  line_number INTEGER NOT NULL CHECK (line_number>0), contract_revision INTEGER NOT NULL,
  description TEXT NOT NULL, amount_yen BIGINT NOT NULL, evidence JSONB NOT NULL,
  PRIMARY KEY (organization_id,billing_month,statement_version,line_number),
  FOREIGN KEY (organization_id,billing_month,statement_version)
    REFERENCES commercial_billing_statements(organization_id,billing_month,statement_version),
  FOREIGN KEY (organization_id,contract_revision) REFERENCES commercial_contract_revisions(organization_id,revision)
);

CREATE FUNCTION commercial_history_append_only() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Commercial history is append-only' USING ERRCODE='55000'; END;
$$;
CREATE TRIGGER commercial_price_versions_append_only BEFORE UPDATE OR DELETE ON commercial_price_versions FOR EACH ROW EXECUTE FUNCTION commercial_history_append_only();
CREATE TRIGGER commercial_identity_evidence_append_only BEFORE UPDATE OR DELETE ON commercial_identity_approval_evidence FOR EACH ROW EXECUTE FUNCTION commercial_history_append_only();
CREATE TRIGGER commercial_identity_consumptions_append_only BEFORE UPDATE OR DELETE ON commercial_identity_evidence_consumptions FOR EACH ROW EXECUTE FUNCTION commercial_history_append_only();
CREATE TRIGGER commercial_technical_policy_append_only BEFORE UPDATE OR DELETE ON commercial_technical_policy_versions FOR EACH ROW EXECUTE FUNCTION commercial_history_append_only();
CREATE TRIGGER commercial_price_eligibility_append_only BEFORE UPDATE OR DELETE ON commercial_price_eligibility_events FOR EACH ROW EXECUTE FUNCTION commercial_history_append_only();
CREATE TRIGGER commercial_contract_cancellations_append_only BEFORE UPDATE OR DELETE ON commercial_contract_schedule_cancellations FOR EACH ROW EXECUTE FUNCTION commercial_history_append_only();
CREATE TRIGGER commercial_contract_revisions_append_only BEFORE UPDATE OR DELETE ON commercial_contract_revisions FOR EACH ROW EXECUTE FUNCTION commercial_history_append_only();
CREATE TRIGGER commercial_entitlement_snapshots_append_only BEFORE UPDATE OR DELETE ON commercial_entitlement_snapshots FOR EACH ROW EXECUTE FUNCTION commercial_history_append_only();
CREATE TRIGGER commercial_billing_statement_lines_append_only BEFORE UPDATE OR DELETE ON commercial_billing_statement_lines FOR EACH ROW EXECUTE FUNCTION commercial_history_append_only();
CREATE TRIGGER commercial_admin_operations_append_only BEFORE UPDATE OR DELETE ON commercial_admin_operations FOR EACH ROW EXECUTE FUNCTION commercial_history_append_only();
CREATE TRIGGER commercial_customer_operations_append_only BEFORE UPDATE OR DELETE ON commercial_customer_operations FOR EACH ROW EXECUTE FUNCTION commercial_history_append_only();
CREATE TRIGGER commercial_price_versions_no_truncate BEFORE TRUNCATE ON commercial_price_versions FOR EACH STATEMENT EXECUTE FUNCTION commercial_history_append_only();
CREATE TRIGGER commercial_contract_revisions_no_truncate BEFORE TRUNCATE ON commercial_contract_revisions FOR EACH STATEMENT EXECUTE FUNCTION commercial_history_append_only();
CREATE TRIGGER commercial_entitlement_snapshots_no_truncate BEFORE TRUNCATE ON commercial_entitlement_snapshots FOR EACH STATEMENT EXECUTE FUNCTION commercial_history_append_only();
CREATE TRIGGER commercial_billing_statements_no_truncate BEFORE TRUNCATE ON commercial_billing_statements FOR EACH STATEMENT EXECUTE FUNCTION commercial_history_append_only();
CREATE TRIGGER commercial_billing_lines_no_truncate BEFORE TRUNCATE ON commercial_billing_statement_lines FOR EACH STATEMENT EXECUTE FUNCTION commercial_history_append_only();

CREATE FUNCTION commercial_monotonic_event_guard() RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE last_date DATE; last_revision INTEGER; price commercial_price_versions%ROWTYPE;
  eligibility commercial_price_eligibility_events%ROWTYPE; plan_limit INTEGER; expected_amount BIGINT;
BEGIN
  IF NEW.effective_from < (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Tokyo')::date THEN
    RAISE EXCEPTION 'retroactive commercial event is prohibited' USING ERRCODE='23514';
  END IF;
  IF TG_TABLE_NAME='commercial_price_versions' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('commercial-price:'||NEW.channel,0));
    SELECT max(effective_from) INTO last_date FROM commercial_price_versions WHERE channel=NEW.channel;
    IF last_date IS NOT NULL AND NEW.effective_from<=last_date THEN RAISE EXCEPTION 'effective date must increase' USING ERRCODE='23514'; END IF;
    RETURN NEW;
  ELSIF TG_TABLE_NAME='commercial_price_eligibility_events' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('commercial-eligibility:'||NEW.organization_id::text||':'||NEW.channel,0));
    SELECT max(effective_from),max(revision) INTO last_date,last_revision FROM commercial_price_eligibility_events WHERE organization_id=NEW.organization_id AND channel=NEW.channel;
  ELSE
    PERFORM pg_advisory_xact_lock(hashtextextended('commercial-contract:'||NEW.organization_id::text,0));
    PERFORM 1 FROM organizations WHERE id=NEW.organization_id FOR UPDATE;
    SELECT max(effective_from),max(revision) INTO last_date,last_revision FROM commercial_contract_revisions WHERE organization_id=NEW.organization_id;
    IF last_revision IS NOT NULL AND (NEW.event_type IN('changed','ended') OR NEW.revision>1)
       AND NEW.effective_from<>date_trunc('month',NEW.effective_from)::date THEN
      RAISE EXCEPTION 'contract changes and endings must start on a month boundary' USING ERRCODE='23514';
    END IF;
    IF NEW.event_type<>'ended' THEN
      SELECT * INTO price FROM commercial_price_versions WHERE price_version_id=NEW.price_version_id FOR SHARE;
      SELECT sender_limit INTO plan_limit FROM plan_versions WHERE plan_id=NEW.technical_plan_id AND version=NEW.technical_plan_version FOR SHARE;
      IF NOT FOUND OR price.price_version_id IS NULL OR price.effective_from>NEW.effective_from
         OR NEW.contracted_sender_seats IS DISTINCT FROM plan_limit OR NEW.contracted_sender_seats>50 THEN
        RAISE EXCEPTION 'contract price or technical plan is not applicable' USING ERRCODE='23514';
      END IF;
      IF price.price_version_id='issue-13-general-v1' AND price.channel='general' THEN
        expected_amount=(CASE WHEN NEW.contracted_sender_seats<=10 THEN 1500 ELSE 3000 END)+300*NEW.contracted_sender_seats;
        IF NEW.eligibility_revision IS NOT NULL THEN RAISE EXCEPTION 'general contract cannot use eligibility' USING ERRCODE='23514'; END IF;
      ELSIF price.price_version_id='issue-13-un-special-v1' AND price.channel='un_special' THEN
        expected_amount=(CASE WHEN NEW.contracted_sender_seats<=10 THEN 1200 ELSE 2500 END)+200*NEW.contracted_sender_seats;
        SELECT * INTO eligibility FROM commercial_price_eligibility_events WHERE organization_id=NEW.organization_id
          AND channel='un_special' AND effective_from<=NEW.effective_from ORDER BY revision DESC LIMIT 1 FOR SHARE;
        IF eligibility.revision IS DISTINCT FROM NEW.eligibility_revision OR eligibility.state IS DISTINCT FROM 'approved' THEN
          RAISE EXCEPTION 'approved UN eligibility is required' USING ERRCODE='23514'; END IF;
      ELSE RAISE EXCEPTION 'price version does not match approved Issue 13 rules' USING ERRCODE='23514';
      END IF;
      IF NEW.monthly_subtotal_yen IS DISTINCT FROM expected_amount THEN RAISE EXCEPTION 'contract amount mismatch' USING ERRCODE='23514'; END IF;
    END IF;
  END IF;
  IF last_date IS NOT NULL AND (NEW.effective_from<last_date OR (NEW.effective_from=last_date AND NOT EXISTS(
     SELECT 1 FROM commercial_contract_schedule_cancellations x WHERE x.organization_id=NEW.organization_id AND x.contract_revision=last_revision))) THEN
    RAISE EXCEPTION 'effective date must increase unless the prior reservation was cancelled' USING ERRCODE='23514'; END IF;
  IF last_revision IS NULL AND NEW.revision<>1 THEN RAISE EXCEPTION 'first revision must be one' USING ERRCODE='23514'; END IF;
  IF last_revision IS NOT NULL AND NEW.revision<>last_revision+1 THEN RAISE EXCEPTION 'revision must increase by one' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER commercial_price_versions_monotonic BEFORE INSERT ON commercial_price_versions FOR EACH ROW EXECUTE FUNCTION commercial_monotonic_event_guard();
CREATE TRIGGER commercial_price_eligibility_monotonic BEFORE INSERT ON commercial_price_eligibility_events FOR EACH ROW EXECUTE FUNCTION commercial_monotonic_event_guard();
CREATE TRIGGER commercial_contract_revisions_monotonic BEFORE INSERT ON commercial_contract_revisions FOR EACH ROW EXECUTE FUNCTION commercial_monotonic_event_guard();

CREATE FUNCTION commercial_contract_cancellation_guard() RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE target commercial_contract_revisions%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('commercial-contract:'||NEW.organization_id::text,0));
  SELECT * INTO target FROM commercial_contract_revisions WHERE organization_id=NEW.organization_id
    AND revision=NEW.contract_revision FOR SHARE;
  IF NOT FOUND OR target.effective_from <= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Tokyo')::date
     OR EXISTS(SELECT 1 FROM commercial_contract_revisions newer WHERE newer.organization_id=NEW.organization_id
       AND newer.revision>target.revision) THEN
    RAISE EXCEPTION 'only the latest future contract event can be cancelled' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER commercial_contract_schedule_cancel_validate BEFORE INSERT ON commercial_contract_schedule_cancellations FOR EACH ROW EXECUTE FUNCTION commercial_contract_cancellation_guard();

CREATE FUNCTION commercial_entitlement_snapshot_guard() RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE c commercial_contract_revisions%ROWTYPE; p commercial_price_versions%ROWTYPE; eligibility commercial_price_eligibility_events%ROWTYPE; approved_policy JSONB;
BEGIN
  SELECT * INTO c FROM commercial_contract_revisions WHERE organization_id=NEW.organization_id AND revision=NEW.contract_revision FOR SHARE;
  SELECT * INTO p FROM commercial_price_versions WHERE price_version_id=NEW.price_version_id FOR SHARE;
  SELECT policy INTO approved_policy FROM commercial_technical_policy_versions WHERE plan_id=NEW.technical_plan_id AND version=NEW.technical_plan_version FOR SHARE;
  IF c.event_type='ended' OR c.price_version_id<>NEW.price_version_id OR c.contracted_sender_seats<>NEW.contracted_sender_seats
     OR c.technical_plan_id<>NEW.technical_plan_id OR c.technical_plan_version<>NEW.technical_plan_version
     OR c.monthly_subtotal_yen IS DISTINCT FROM NEW.monthly_subtotal_yen OR c.effective_from<>NEW.effective_from
     OR p.effective_from>c.effective_from OR approved_policy IS DISTINCT FROM NEW.technical_policy OR EXISTS(SELECT 1 FROM commercial_contract_schedule_cancellations x
       WHERE x.organization_id=c.organization_id AND x.contract_revision=c.revision) THEN
    RAISE EXCEPTION 'snapshot does not match approved contract' USING ERRCODE='23514';
  END IF;
  IF p.channel='un_special' THEN
    SELECT * INTO eligibility FROM commercial_price_eligibility_events WHERE organization_id=NEW.organization_id
      AND channel='un_special' AND effective_from<=c.effective_from ORDER BY revision DESC LIMIT 1 FOR SHARE;
    IF eligibility.revision IS DISTINCT FROM c.eligibility_revision OR eligibility.state IS DISTINCT FROM 'approved'
       OR eligibility.approval_reference IS DISTINCT FROM NEW.eligibility_approval_reference
       OR NEW.eligibility_approval_reference IS NULL THEN
      RAISE EXCEPTION 'eligibility is not approved' USING ERRCODE='23514'; END IF;
  ELSIF c.eligibility_revision IS NOT NULL OR NEW.eligibility_approval_reference IS NOT NULL THEN
    RAISE EXCEPTION 'unexpected eligibility reference' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER commercial_entitlement_snapshot_validate BEFORE INSERT ON commercial_entitlement_snapshots FOR EACH ROW EXECUTE FUNCTION commercial_entitlement_snapshot_guard();

CREATE FUNCTION commercial_billing_line_guard() RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE parent_state TEXT;
BEGIN
  SELECT state INTO parent_state FROM commercial_billing_statements WHERE organization_id=NEW.organization_id
    AND billing_month=NEW.billing_month AND statement_version=NEW.statement_version FOR UPDATE;
  IF parent_state IS DISTINCT FROM 'preview' THEN RAISE EXCEPTION 'statement lines are immutable after finalization' USING ERRCODE='55000'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER commercial_billing_lines_preview_only BEFORE INSERT ON commercial_billing_statement_lines FOR EACH ROW EXECUTE FUNCTION commercial_billing_line_guard();

CREATE FUNCTION commercial_billing_statement_insert_guard() RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  IF NEW.state<>'preview' OR NEW.finalized_at IS NOT NULL OR NEW.approval_reference IS NOT NULL THEN
    RAISE EXCEPTION 'statement must be created as preview' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER commercial_billing_statements_preview_insert BEFORE INSERT ON commercial_billing_statements FOR EACH ROW EXECUTE FUNCTION commercial_billing_statement_insert_guard();

CREATE FUNCTION commercial_statement_state_guard() RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE line_count BIGINT; line_total BIGINT; prior_state TEXT; current_version INTEGER;
BEGIN
  IF TG_OP='DELETE' OR OLD.state<>'preview' OR NEW.organization_id<>OLD.organization_id
     OR NEW.billing_month<>OLD.billing_month OR NEW.statement_version<>OLD.statement_version
     OR NEW.state NOT IN ('finalized','corrected') OR NEW.finalized_at IS NULL
     OR NEW.approval_reference IS NULL OR length(btrim(NEW.approval_reference))=0
     OR NEW.operation_id IS NULL OR length(btrim(NEW.operation_id))=0 OR NEW.subtotal_yen<>OLD.subtotal_yen THEN
    RAISE EXCEPTION 'Finalized statement is immutable; create a new version' USING ERRCODE='55000';
  END IF;
  SELECT count(*),coalesce(sum(amount_yen),0) INTO line_count,line_total FROM commercial_billing_statement_lines
    WHERE organization_id=OLD.organization_id AND billing_month=OLD.billing_month AND statement_version=OLD.statement_version;
  IF line_count=0 OR line_total<>NEW.subtotal_yen THEN RAISE EXCEPTION 'statement lines do not match subtotal' USING ERRCODE='23514'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('commercial-billing:'||NEW.organization_id::text||':'||NEW.billing_month::text,0));
  SELECT statement_version INTO current_version FROM commercial_billing_current_versions
    WHERE organization_id=NEW.organization_id AND billing_month=NEW.billing_month FOR UPDATE;
  IF NEW.state='finalized' THEN
    IF current_version IS NOT NULL OR NEW.statement_version<>1 THEN RAISE EXCEPTION 'first finalized statement already exists' USING ERRCODE='23505'; END IF;
    INSERT INTO commercial_billing_current_versions VALUES(NEW.organization_id,NEW.billing_month,NEW.statement_version);
  ELSE
    IF current_version IS NULL OR NEW.corrects_statement_version IS DISTINCT FROM current_version
       OR NEW.statement_version<>current_version+1 THEN RAISE EXCEPTION 'correction must replace current version' USING ERRCODE='23514'; END IF;
    UPDATE commercial_billing_current_versions SET statement_version=NEW.statement_version
      WHERE organization_id=NEW.organization_id AND billing_month=NEW.billing_month;
  END IF;
  IF NEW.state='corrected' THEN
    IF NEW.corrects_statement_version IS NULL OR NEW.corrects_statement_version>=NEW.statement_version THEN RAISE EXCEPTION 'correction reference required' USING ERRCODE='23514'; END IF;
    SELECT state INTO prior_state FROM commercial_billing_statements WHERE organization_id=NEW.organization_id
      AND billing_month=NEW.billing_month AND statement_version=NEW.corrects_statement_version FOR SHARE;
    IF prior_state NOT IN ('finalized','corrected') THEN RAISE EXCEPTION 'correction target is not final' USING ERRCODE='23514'; END IF;
  ELSIF NEW.corrects_statement_version IS NOT NULL THEN RAISE EXCEPTION 'unexpected correction reference' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER commercial_billing_statements_state_guard BEFORE UPDATE OR DELETE ON commercial_billing_statements FOR EACH ROW EXECUTE FUNCTION commercial_statement_state_guard();

CREATE FUNCTION commercial_staff_is_authorized(p_issuer TEXT,p_subject TEXT,p_permission TEXT) RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  SELECT EXISTS(SELECT 1 FROM public.staff_principals s JOIN public.staff_principal_permissions p
    ON p.issuer=s.issuer AND p.subject=s.subject WHERE s.issuer=p_issuer AND s.subject=p_subject
    AND s.status='active' AND p.permission=p_permission)
$$;
CREATE FUNCTION commercial_staff_authorized_for_write(p_issuer TEXT,p_subject TEXT,p_permission TEXT) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE allowed BOOLEAN;
BEGIN
  PERFORM 1 FROM public.staff_principals s JOIN public.staff_principal_permissions p
    ON p.issuer=s.issuer AND p.subject=s.subject WHERE s.issuer=p_issuer AND s.subject=p_subject
    AND s.status='active' AND p.permission=p_permission FOR SHARE OF s,p;
  allowed:=FOUND; RETURN allowed;
END;
$$;
CREATE FUNCTION commercial_customer_admin_authorized_for_write(p_organization_id UUID,p_user_id UUID) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE allowed BOOLEAN;
BEGIN
  PERFORM 1 FROM public.organizations o JOIN public.memberships m ON m.organization_id=o.id
    JOIN public.users u ON u.id=m.user_id WHERE o.id=p_organization_id AND m.user_id=p_user_id
    AND o.status='active' AND m.role='admin' AND m.status='active' AND u.status='active' FOR UPDATE OF o,m,u;
  allowed:=FOUND; RETURN allowed;
END;
$$;
CREATE FUNCTION commercial_customer_set_sender(p_organization_id UUID,p_actor_user_id UUID,p_target_user_id UUID,p_enabled BOOLEAN) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE sender_limit_value INTEGER; active_count INTEGER;
BEGIN
  IF NOT public.commercial_customer_admin_authorized_for_write(p_organization_id,p_actor_user_id) THEN RETURN false; END IF;
  IF p_enabled THEN
    SELECT v.sender_limit INTO sender_limit_value FROM public.organization_plan_assignments a
      JOIN public.plan_versions v ON v.plan_id=a.plan_id AND v.version=a.version
      JOIN LATERAL(SELECT event_type,technical_plan_id,technical_plan_version,contracted_sender_seats FROM public.commercial_contract_revisions c
        WHERE c.organization_id=a.organization_id AND c.effective_from<=(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Tokyo')::date
        AND NOT EXISTS(SELECT 1 FROM public.commercial_contract_schedule_cancellations x WHERE x.organization_id=c.organization_id AND x.contract_revision=c.revision)
        ORDER BY c.effective_from DESC,c.revision DESC LIMIT 1) c ON true
      WHERE a.organization_id=p_organization_id AND c.event_type<>'ended' AND c.technical_plan_id=a.plan_id
        AND c.technical_plan_version=a.version AND c.contracted_sender_seats=v.sender_limit
        AND EXISTS(SELECT 1 FROM public.send_usage_periods p WHERE p.organization_id=a.organization_id
          AND (p.allowance->>'startsAt')::bigint<=extract(epoch FROM clock_timestamp())*1000
          AND (p.allowance->>'endsAt')::bigint>extract(epoch FROM clock_timestamp())*1000
          AND (p.allowance->>'sendingEnabled')::boolean=true AND (p.allowance->>'contractedSenders')::int=v.sender_limit);
    IF sender_limit_value IS NULL THEN RAISE EXCEPTION 'active allowance not found' USING ERRCODE='23514'; END IF;
    SELECT count(*)::int INTO active_count FROM public.memberships m JOIN public.users u ON u.id=m.user_id
      WHERE m.organization_id=p_organization_id AND m.status='active' AND m.can_send=true AND u.status='active';
    IF active_count>=sender_limit_value AND NOT EXISTS(SELECT 1 FROM public.memberships WHERE organization_id=p_organization_id AND user_id=p_target_user_id AND can_send=true) THEN
      RAISE EXCEPTION 'sender limit reached' USING ERRCODE='23514'; END IF;
  END IF;
  UPDATE public.memberships SET can_send=p_enabled WHERE organization_id=p_organization_id AND user_id=p_target_user_id
    AND status='active' AND EXISTS(SELECT 1 FROM public.users u WHERE u.id=p_target_user_id AND u.status='active');
  RETURN FOUND;
END;
$$;
CREATE FUNCTION commercial_customer_suspend_member(p_organization_id UUID,p_actor_user_id UUID,p_target_user_id UUID) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE target_role TEXT; target_status TEXT; active_admins INTEGER;
BEGIN
  IF NOT public.commercial_customer_admin_authorized_for_write(p_organization_id,p_actor_user_id) THEN RETURN false; END IF;
  SELECT role,status INTO target_role,target_status FROM public.memberships WHERE organization_id=p_organization_id AND user_id=p_target_user_id FOR UPDATE;
  IF target_role='admin' AND target_status='active' THEN
    SELECT count(*)::int INTO active_admins FROM public.memberships m JOIN public.users u ON u.id=m.user_id
      WHERE m.organization_id=p_organization_id AND m.role='admin' AND m.status='active' AND u.status='active';
    IF active_admins<=1 THEN RAISE EXCEPTION 'last active admin' USING ERRCODE='23514'; END IF;
  END IF;
  UPDATE public.memberships SET status='suspended',can_send=false WHERE organization_id=p_organization_id AND user_id=p_target_user_id;
  RETURN FOUND;
END;
$$;
CREATE FUNCTION commercial_staff_stop_senders(p_issuer TEXT,p_subject TEXT,p_organization_id UUID) RETURNS INTEGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE changed INTEGER;
BEGIN
  IF NOT public.commercial_staff_authorized_for_write(p_issuer,p_subject,'contracts:write') THEN RAISE EXCEPTION 'staff authorization denied' USING ERRCODE='42501'; END IF;
  UPDATE public.memberships SET can_send=false WHERE organization_id=p_organization_id AND can_send=true;
  GET DIAGNOSTICS changed=ROW_COUNT; RETURN changed;
END;
$$;
CREATE FUNCTION commercial_monthly_apply_exists(p_organization_id UUID,p_effective_date DATE) RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  SELECT EXISTS(SELECT 1 FROM public.audit_logs WHERE event IN('commercial_contract_monthly_applied','commercial_contract_ended')
    AND detail->>'organizationId'=p_organization_id::text AND detail->>'effectiveDate'=p_effective_date::text)
$$;
REVOKE ALL ON FUNCTION commercial_staff_is_authorized(TEXT,TEXT,TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION commercial_staff_authorized_for_write(TEXT,TEXT,TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION commercial_customer_admin_authorized_for_write(UUID,UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION commercial_customer_set_sender(UUID,UUID,UUID,BOOLEAN) FROM PUBLIC;
REVOKE ALL ON FUNCTION commercial_customer_suspend_member(UUID,UUID,UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION commercial_staff_stop_senders(TEXT,TEXT,UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION commercial_monthly_apply_exists(UUID,DATE) FROM PUBLIC;

-- Selection rule: latest effective_from <= target date; an 'ended' event means no active contract.
-- Retroactive inserts and in-place period closure are prohibited. Future cancellation requires a new event.
-- Billing finalization code remains deliberately absent until its separate write-lane approval.
