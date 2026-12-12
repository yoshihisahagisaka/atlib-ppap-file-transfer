-- REVIEW CANDIDATE ONLY. Do not apply. Formal migration approval is separate.
ALTER TABLE commercial_staff_permissions DROP CONSTRAINT commercial_staff_permissions_permission_check;
ALTER TABLE commercial_staff_permissions ADD CONSTRAINT commercial_staff_permissions_permission_check CHECK(permission IN ('organizations:read','billing:preview','organizations:write','contracts:write','billing:finalize','dashboard:read','costs:write'));
CREATE TABLE commercial_monthly_cost_snapshots(month date NOT NULL,version integer NOT NULL CHECK(version>0),operation_id text NOT NULL UNIQUE,approval_reference text NOT NULL,lines jsonb NOT NULL,total_yen numeric(20,0) NOT NULL CHECK(total_yen>=0),canonical_sha256 text NOT NULL CHECK(canonical_sha256~'^[0-9a-f]{64}$'),actor_issuer text NOT NULL,actor_subject text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(month,version));
CREATE FUNCTION commercial_cost_snapshots_immutable() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'IMMUTABLE_COST_SNAPSHOT';END$$;
CREATE TRIGGER commercial_cost_snapshots_immutable BEFORE UPDATE OR DELETE ON commercial_monthly_cost_snapshots FOR EACH ROW EXECUTE FUNCTION commercial_cost_snapshots_immutable();
-- The reviewed formal migration must add SECURITY DEFINER functions
-- commercial_staff_dashboard(month) and commercial_staff_write_cost_snapshot(...),
-- with fixed search_path, ownership, exact grants, canonical payload verification,
-- advisory locking, idempotency, expectedVersion and audit insertion.
REVOKE ALL ON commercial_monthly_cost_snapshots FROM PUBLIC;
