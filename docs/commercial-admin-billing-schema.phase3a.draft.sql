-- PHASE 3-A REVIEW CANDIDATE ONLY. Not referenced by migrations/ or the validation manifest.
-- No seed, DDL execution, ACL grant, invoice finalization or production authorization is included.
-- A future migration must use a newly approved number and ledger entry. btree_gist is a review prerequisite.

CREATE TABLE staff_principals (
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active','suspended')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (issuer,subject)
);
CREATE TABLE staff_principal_permissions (
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  permission TEXT NOT NULL CHECK (permission IN ('organizations:read','billing:preview')),
  PRIMARY KEY (issuer,subject,permission),
  FOREIGN KEY (issuer,subject) REFERENCES staff_principals(issuer,subject)
);

CREATE TABLE commercial_price_versions (
  price_version_id TEXT PRIMARY KEY,
  channel TEXT NOT NULL CHECK (channel IN ('general','un_special')),
  currency TEXT NOT NULL CHECK (currency='JPY'),
  tax_treatment TEXT NOT NULL CHECK (tax_treatment='tax_exclusive'),
  approved_reference TEXT NOT NULL,
  approved_at TIMESTAMPTZ NOT NULL,
  effective_period TSTZRANGE NOT NULL,
  rules JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (NOT isempty(effective_period))
);
ALTER TABLE commercial_price_versions ADD CONSTRAINT commercial_price_versions_no_overlap
  EXCLUDE USING gist (channel WITH =,effective_period WITH &&);

CREATE TABLE commercial_contract_revisions (
  organization_id UUID NOT NULL REFERENCES organizations(id),
  revision INTEGER NOT NULL CHECK (revision>0),
  approval_reference TEXT NOT NULL,
  effective_period TSTZRANGE NOT NULL,
  contracted_sender_seats INTEGER NOT NULL CHECK (contracted_sender_seats>0),
  price_version_id TEXT NOT NULL REFERENCES commercial_price_versions(price_version_id),
  technical_plan_id TEXT NOT NULL,
  technical_plan_version TEXT NOT NULL,
  monthly_subtotal_yen BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id,revision),
  UNIQUE (organization_id,approval_reference),
  FOREIGN KEY (technical_plan_id,technical_plan_version) REFERENCES plan_versions(plan_id,version),
  CHECK (NOT isempty(effective_period)),
  CHECK (monthly_subtotal_yen IS NULL OR monthly_subtotal_yen>=0)
);
ALTER TABLE commercial_contract_revisions ADD CONSTRAINT commercial_contract_revisions_no_overlap
  EXCLUDE USING gist (organization_id WITH =,effective_period WITH &&);

CREATE TABLE commercial_entitlement_snapshots (
  organization_id UUID NOT NULL,
  contract_revision INTEGER NOT NULL,
  period_id TEXT NOT NULL,
  canonical_sha256 CHAR(64) NOT NULL CHECK (canonical_sha256~'^[0-9a-f]{64}$'),
  source_order_id TEXT NOT NULL,
  source_revision INTEGER NOT NULL CHECK (source_revision>0),
  technical_plan_id TEXT NOT NULL,
  technical_plan_version TEXT NOT NULL,
  contracted_sender_seats INTEGER NOT NULL CHECK (contracted_sender_seats>0),
  full_month_capacity_bytes BIGINT NOT NULL CHECK (full_month_capacity_bytes>0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id,contract_revision,period_id),
  UNIQUE (organization_id,period_id,canonical_sha256),
  FOREIGN KEY (organization_id,contract_revision)
    REFERENCES commercial_contract_revisions(organization_id,revision),
  FOREIGN KEY (technical_plan_id,technical_plan_version) REFERENCES plan_versions(plan_id,version),
  CHECK (full_month_capacity_bytes=contracted_sender_seats*5000000000::BIGINT)
);

CREATE TABLE commercial_billing_statements (
  organization_id UUID NOT NULL REFERENCES organizations(id),
  billing_month DATE NOT NULL CHECK (billing_month=date_trunc('month',billing_month)::date),
  statement_version INTEGER NOT NULL CHECK (statement_version>0),
  state TEXT NOT NULL CHECK (state IN ('preview','finalized','corrected')),
  approval_reference TEXT,
  subtotal_yen BIGINT NOT NULL CHECK (subtotal_yen>=0),
  finalized_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id,billing_month,statement_version),
  CHECK ((state='preview' AND finalized_at IS NULL) OR (state<>'preview' AND finalized_at IS NOT NULL))
);
CREATE TABLE commercial_billing_statement_lines (
  organization_id UUID NOT NULL,
  billing_month DATE NOT NULL,
  statement_version INTEGER NOT NULL,
  line_number INTEGER NOT NULL CHECK (line_number>0),
  contract_revision INTEGER NOT NULL,
  description TEXT NOT NULL,
  amount_yen BIGINT NOT NULL CHECK (amount_yen>=0),
  evidence JSONB NOT NULL,
  PRIMARY KEY (organization_id,billing_month,statement_version,line_number),
  FOREIGN KEY (organization_id,billing_month,statement_version)
    REFERENCES commercial_billing_statements(organization_id,billing_month,statement_version),
  FOREIGN KEY (organization_id,contract_revision)
    REFERENCES commercial_contract_revisions(organization_id,revision)
);

CREATE FUNCTION commercial_history_append_only() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Commercial history is append-only' USING ERRCODE='55000'; END;
$$;
CREATE TRIGGER commercial_price_versions_append_only BEFORE UPDATE OR DELETE ON commercial_price_versions
  FOR EACH ROW EXECUTE FUNCTION commercial_history_append_only();
CREATE TRIGGER commercial_contract_revisions_append_only BEFORE UPDATE OR DELETE ON commercial_contract_revisions
  FOR EACH ROW EXECUTE FUNCTION commercial_history_append_only();
CREATE TRIGGER commercial_entitlement_snapshots_append_only BEFORE UPDATE OR DELETE ON commercial_entitlement_snapshots
  FOR EACH ROW EXECUTE FUNCTION commercial_history_append_only();
CREATE TRIGGER commercial_billing_statement_lines_append_only BEFORE UPDATE OR DELETE ON commercial_billing_statement_lines
  FOR EACH ROW EXECUTE FUNCTION commercial_history_append_only();
CREATE FUNCTION commercial_statement_state_guard() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' OR OLD.state<>'preview' OR NEW.organization_id<>OLD.organization_id
     OR NEW.billing_month<>OLD.billing_month OR NEW.statement_version<>OLD.statement_version
     OR NEW.state NOT IN ('finalized','corrected') OR NEW.finalized_at IS NULL
     OR NEW.subtotal_yen<>OLD.subtotal_yen THEN
    RAISE EXCEPTION 'Finalized statement is immutable; create a new version' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER commercial_billing_statements_state_guard BEFORE UPDATE OR DELETE ON commercial_billing_statements
  FOR EACH ROW EXECUTE FUNCTION commercial_statement_state_guard();

-- Finalized rows/lines are append-only; corrections create a new statement_version.
-- Candidate ACL: customer runtime gets no DML on these tables. Dedicated staff runtime gets only reviewed SELECT.
-- Billing finalization and seed data stay disabled until pricing/effective-date/tax/proration rules are approved.
