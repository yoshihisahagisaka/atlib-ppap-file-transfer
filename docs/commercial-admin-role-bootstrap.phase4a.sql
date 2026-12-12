-- PHASE 4-A FORMAL CANDIDATE. Cluster-administrator prerequisite; never run as send_migrator.
-- No password, Secret or membership is created. Existing roles must match exactly or this script stops.
DO $$
DECLARE role_name text; role_row pg_roles%ROWTYPE;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['commercial_staff_readonly','commercial_staff_writer','commercial_customer_admin_writer'] LOOP
    SELECT * INTO role_row FROM pg_roles WHERE rolname=role_name;
    IF FOUND THEN
      IF role_row.rolsuper OR role_row.rolinherit OR role_row.rolcreaterole OR role_row.rolcreatedb
         OR role_row.rolreplication OR role_row.rolbypassrls THEN
        RAISE EXCEPTION 'existing role % has unsafe attributes',role_name USING ERRCODE='42501';
      END IF;
    ELSE
      EXECUTE format('CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS',role_name);
    END IF;
  END LOOP;
  IF EXISTS(SELECT 1 FROM pg_auth_members m JOIN pg_roles member ON member.oid=m.member
    WHERE member.rolname IN('commercial_staff_readonly','commercial_staff_writer','commercial_customer_admin_writer')) THEN
    RAISE EXCEPTION 'commercial administration roles must not inherit another role' USING ERRCODE='42501';
  END IF;
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO commercial_staff_readonly,commercial_staff_writer,commercial_customer_admin_writer',current_database());
END $$;
ALTER ROLE commercial_staff_readonly SET default_transaction_read_only=on;
ALTER ROLE commercial_staff_readonly SET statement_timeout='10s';
ALTER ROLE commercial_staff_writer SET statement_timeout='15s';
ALTER ROLE commercial_customer_admin_writer SET statement_timeout='15s';

