-- Candidate only. As cluster administrator in isolated test, never as runtime.
-- No production LOGIN/password/membership/Secret. Separate from staff/Upload.
DO $$ DECLARE r pg_roles%ROWTYPE; BEGIN
  SELECT * INTO r FROM pg_roles WHERE rolname='commercial_payment_writer';
  IF FOUND THEN
    IF r.rolcanlogin OR r.rolsuper OR r.rolinherit OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls
      OR EXISTS(SELECT 1 FROM pg_auth_members WHERE member=r.oid OR roleid=r.oid) THEN
      RAISE EXCEPTION 'unsafe existing payment role' USING ERRCODE='42501';
    END IF;
  ELSE CREATE ROLE commercial_payment_writer NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
  END IF;
END $$;
-- Deliberately NO login or connection grant. Role binding is a separate approved step.
