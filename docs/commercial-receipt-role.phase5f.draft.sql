-- Isolated bootstrap only. No LOGIN grant or credentials in the candidate.
CREATE ROLE commercial_receipt_writer NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
