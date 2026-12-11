-- PHASE 3-B REVIEW CANDIDATE ONLY. Not referenced by migrations/ or the validation manifest.
-- No seed, DDL execution, role creation, invoice finalization or production authorization is included.
-- Point-in-time history uses monotonic append-only events; btree_gist is not required.

CREATE TABLE staff_principals (
  issuer TEXT NOT NULL, subject TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active','suspended')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (issuer,subject)
);
CREATE TABLE staff_principal_permissions (
  issuer TEXT NOT NULL, subject TEXT NOT NULL,
  permission TEXT NOT NULL CHECK (permission IN ('organizations:read','billing:preview')),
  PRIMARY KEY (issuer,subject,permission),
  FOREIGN KEY (issuer,subject) REFERENCES staff_principals(issuer,subject)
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

CREATE TABLE commercial_contract_revisions (
  organization_id UUID NOT NULL REFERENCES organizations(id), revision INTEGER NOT NULL CHECK (revision>0),
  approval_reference TEXT NOT NULL CHECK(length(btrim(approval_reference))>0), effective_from DATE NOT NULL,
  event_type TEXT NOT NULL CHECK(event_type IN ('activated','changed','ended')),
  contracted_sender_seats INTEGER, price_version_id TEXT REFERENCES commercial_price_versions(price_version_id),
  eligibility_revision INTEGER, technical_plan_id TEXT, technical_plan_version TEXT, monthly_subtotal_yen BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id,revision), UNIQUE (organization_id,effective_from), UNIQUE (organization_id,approval_reference),
  FOREIGN KEY (technical_plan_id,technical_plan_version) REFERENCES plan_versions(plan_id,version),
  CHECK ((event_type='ended' AND contracted_sender_seats IS NULL AND price_version_id IS NULL
      AND eligibility_revision IS NULL AND technical_plan_id IS NULL AND technical_plan_version IS NULL AND monthly_subtotal_yen IS NULL)
    OR (event_type<>'ended' AND contracted_sender_seats>0 AND price_version_id IS NOT NULL
      AND technical_plan_id IS NOT NULL AND technical_plan_version IS NOT NULL AND monthly_subtotal_yen>=0))
);

CREATE TABLE commercial_entitlement_snapshots (
  organization_id UUID NOT NULL, contract_revision INTEGER NOT NULL, period_id TEXT NOT NULL,
  canonical_payload JSONB NOT NULL,
  canonical_sha256 CHAR(64) NOT NULL CHECK (canonical_sha256~'^[0-9a-f]{64}$'),
  source_order_id TEXT NOT NULL, source_revision INTEGER NOT NULL CHECK (source_revision>0),
  price_version_id TEXT NOT NULL REFERENCES commercial_price_versions(price_version_id),
  eligibility_approval_reference TEXT, technical_plan_id TEXT NOT NULL, technical_plan_version TEXT NOT NULL,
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
    AND canonical_payload->>'technicalPlanId'=technical_plan_id
    AND canonical_payload->>'technicalPlanVersion'=technical_plan_version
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
  corrects_statement_version INTEGER, approval_reference TEXT,
  subtotal_yen BIGINT NOT NULL CHECK (subtotal_yen>=0), finalized_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (organization_id,billing_month,statement_version),
  FOREIGN KEY(organization_id,billing_month,corrects_statement_version)
    REFERENCES commercial_billing_statements(organization_id,billing_month,statement_version),
  CHECK ((state='preview' AND finalized_at IS NULL AND approval_reference IS NULL)
    OR (state<>'preview' AND finalized_at IS NOT NULL AND approval_reference IS NOT NULL))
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
CREATE TRIGGER commercial_price_eligibility_append_only BEFORE UPDATE OR DELETE ON commercial_price_eligibility_events FOR EACH ROW EXECUTE FUNCTION commercial_history_append_only();
CREATE TRIGGER commercial_contract_revisions_append_only BEFORE UPDATE OR DELETE ON commercial_contract_revisions FOR EACH ROW EXECUTE FUNCTION commercial_history_append_only();
CREATE TRIGGER commercial_entitlement_snapshots_append_only BEFORE UPDATE OR DELETE ON commercial_entitlement_snapshots FOR EACH ROW EXECUTE FUNCTION commercial_history_append_only();
CREATE TRIGGER commercial_billing_statement_lines_append_only BEFORE UPDATE OR DELETE ON commercial_billing_statement_lines FOR EACH ROW EXECUTE FUNCTION commercial_history_append_only();

CREATE FUNCTION commercial_monotonic_event_guard() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE last_date DATE; last_revision INTEGER;
BEGIN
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
  END IF;
  IF last_date IS NOT NULL AND NEW.effective_from<=last_date THEN RAISE EXCEPTION 'effective date must increase' USING ERRCODE='23514'; END IF;
  IF last_revision IS NULL AND NEW.revision<>1 THEN RAISE EXCEPTION 'first revision must be one' USING ERRCODE='23514'; END IF;
  IF last_revision IS NOT NULL AND NEW.revision<>last_revision+1 THEN RAISE EXCEPTION 'revision must increase by one' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER commercial_price_versions_monotonic BEFORE INSERT ON commercial_price_versions FOR EACH ROW EXECUTE FUNCTION commercial_monotonic_event_guard();
CREATE TRIGGER commercial_price_eligibility_monotonic BEFORE INSERT ON commercial_price_eligibility_events FOR EACH ROW EXECUTE FUNCTION commercial_monotonic_event_guard();
CREATE TRIGGER commercial_contract_revisions_monotonic BEFORE INSERT ON commercial_contract_revisions FOR EACH ROW EXECUTE FUNCTION commercial_monotonic_event_guard();

CREATE FUNCTION commercial_entitlement_snapshot_guard() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE c commercial_contract_revisions%ROWTYPE; p commercial_price_versions%ROWTYPE; eligibility commercial_price_eligibility_events%ROWTYPE;
BEGIN
  SELECT * INTO c FROM commercial_contract_revisions WHERE organization_id=NEW.organization_id AND revision=NEW.contract_revision FOR SHARE;
  SELECT * INTO p FROM commercial_price_versions WHERE price_version_id=NEW.price_version_id FOR SHARE;
  IF c.event_type='ended' OR c.price_version_id<>NEW.price_version_id OR c.contracted_sender_seats<>NEW.contracted_sender_seats
     OR c.technical_plan_id<>NEW.technical_plan_id OR c.technical_plan_version<>NEW.technical_plan_version
     OR c.monthly_subtotal_yen<>NEW.monthly_subtotal_yen OR p.effective_from>c.effective_from THEN
    RAISE EXCEPTION 'snapshot does not match approved contract' USING ERRCODE='23514';
  END IF;
  IF p.channel='un_special' THEN
    SELECT * INTO eligibility FROM commercial_price_eligibility_events WHERE organization_id=NEW.organization_id
      AND channel='un_special' AND effective_from<=c.effective_from ORDER BY revision DESC LIMIT 1 FOR SHARE;
    IF eligibility.revision IS DISTINCT FROM c.eligibility_revision OR eligibility.state IS DISTINCT FROM 'approved'
       OR eligibility.approval_reference<>NEW.eligibility_approval_reference THEN
      RAISE EXCEPTION 'eligibility is not approved' USING ERRCODE='23514'; END IF;
  ELSIF c.eligibility_revision IS NOT NULL OR NEW.eligibility_approval_reference IS NOT NULL THEN
    RAISE EXCEPTION 'unexpected eligibility reference' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER commercial_entitlement_snapshot_validate BEFORE INSERT ON commercial_entitlement_snapshots FOR EACH ROW EXECUTE FUNCTION commercial_entitlement_snapshot_guard();

CREATE FUNCTION commercial_billing_line_guard() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE parent_state TEXT;
BEGIN
  SELECT state INTO parent_state FROM commercial_billing_statements WHERE organization_id=NEW.organization_id
    AND billing_month=NEW.billing_month AND statement_version=NEW.statement_version FOR UPDATE;
  IF parent_state IS DISTINCT FROM 'preview' THEN RAISE EXCEPTION 'statement lines are immutable after finalization' USING ERRCODE='55000'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER commercial_billing_lines_preview_only BEFORE INSERT ON commercial_billing_statement_lines FOR EACH ROW EXECUTE FUNCTION commercial_billing_line_guard();

CREATE FUNCTION commercial_billing_statement_insert_guard() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.state<>'preview' OR NEW.finalized_at IS NOT NULL OR NEW.approval_reference IS NOT NULL THEN
    RAISE EXCEPTION 'statement must be created as preview' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER commercial_billing_statements_preview_insert BEFORE INSERT ON commercial_billing_statements FOR EACH ROW EXECUTE FUNCTION commercial_billing_statement_insert_guard();

CREATE FUNCTION commercial_statement_state_guard() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE line_count BIGINT; line_total BIGINT; prior_state TEXT;
BEGIN
  IF TG_OP='DELETE' OR OLD.state<>'preview' OR NEW.organization_id<>OLD.organization_id
     OR NEW.billing_month<>OLD.billing_month OR NEW.statement_version<>OLD.statement_version
     OR NEW.state NOT IN ('finalized','corrected') OR NEW.finalized_at IS NULL
     OR NEW.approval_reference IS NULL OR length(btrim(NEW.approval_reference))=0 OR NEW.subtotal_yen<>OLD.subtotal_yen THEN
    RAISE EXCEPTION 'Finalized statement is immutable; create a new version' USING ERRCODE='55000';
  END IF;
  SELECT count(*),coalesce(sum(amount_yen),0) INTO line_count,line_total FROM commercial_billing_statement_lines
    WHERE organization_id=OLD.organization_id AND billing_month=OLD.billing_month AND statement_version=OLD.statement_version;
  IF line_count=0 OR line_total<>NEW.subtotal_yen THEN RAISE EXCEPTION 'statement lines do not match subtotal' USING ERRCODE='23514'; END IF;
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

-- Selection rule: latest effective_from <= target date; an 'ended' event means no active contract.
-- Retroactive inserts and in-place period closure are prohibited. Future cancellation requires a new event.
-- Billing finalization code remains deliberately absent until its separate write-lane approval.
