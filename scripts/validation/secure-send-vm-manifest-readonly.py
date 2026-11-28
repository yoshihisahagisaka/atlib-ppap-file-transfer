#!/usr/bin/env python3
"""Read-only migration manifest verification without Node.js or database access."""
import hashlib
import json
import pathlib
import subprocess
import sys


def fail(reason):
    print("OFFLINE_MANIFEST_ERROR=" + reason, file=sys.stderr)
    raise SystemExit(2)


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def git_blob_sha1(data):
    return hashlib.sha1(b"blob " + str(len(data)).encode("ascii") + b"\0" + data).hexdigest()


def read_relative(root, relpath):
    if not isinstance(relpath, str):
        fail("INVALID_PATH")
    path = pathlib.PurePosixPath(relpath)
    if path.is_absolute() or ".." in path.parts or not path.parts:
        fail("INVALID_PATH")
    candidate = root.joinpath(*path.parts)
    try:
        candidate.resolve().relative_to(root.resolve())
    except ValueError:
        fail("PATH_ESCAPE")
    try:
        return candidate.read_bytes()
    except OSError:
        fail("SOURCE_NOT_FOUND")


def show_git(root, commit, path):
    if not isinstance(commit, str) or len(commit) != 40 or not all(c in "0123456789abcdef" for c in commit):
        fail("INVALID_SOURCE_COMMIT")
    if not isinstance(path, str) or path.startswith("/") or ".." in pathlib.PurePosixPath(path).parts:
        fail("INVALID_GIT_PATH")
    process = subprocess.run(
        ["git", "-C", str(root), "show", commit + ":" + path],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        check=False,
    )
    if process.returncode:
        fail("GIT_SOURCE_UNAVAILABLE")
    return process.stdout



def prepare_bundle(root, manifest):
    """Prepare a new private offline-only bundle, preserving approved SQL bytes."""
    if len(sys.argv) != 3 or sys.argv[1] != "--prepare":
        fail("INVALID_ARGUMENTS")
    target = pathlib.Path(sys.argv[2])
    approved_root = pathlib.Path.home() / "atlib-tests" / "secure-send"
    if (
        not target.is_absolute()
        or not target.name.startswith("approved-bundle-")
        or target.parent.resolve() != approved_root.resolve()
        or not approved_root.is_dir()
        or approved_root.is_symlink()
        or target.exists()
        or target.is_symlink()
    ):
        fail("UNSAFE_BUNDLE_DESTINATION")

    entries = manifest["entries"]
    acl = manifest["acl"]
    original_bytes = [
        (e["ledgerName"], show_git(root, manifest["sourceCommit"], e["path"]))
        for e in entries
    ]
    for e, (name, data) in zip(entries, original_bytes):
        if len(data) != e["bytes"] or sha256(data) != e["sha256"] or git_blob_sha1(data) != e["gitBlob"]:
            fail("GIT_SOURCE_CHANGED_BEFORE_PREPARE")
    acl_bytes = read_relative(root, acl["path"]).replace(b"\r\n", b"\n")
    if len(acl_bytes) != acl["bytes"] or sha256(acl_bytes) != acl["sha256"]:
        fail("ACL_CHANGED_BEFORE_PREPARE")

    # Preserve approved JS wrapper's checks, per-file transaction and ledger.
    statements = [
        r"\set ON_ERROR_STOP on",
        ("DO " + chr(36) * 2 + " BEGIN"),
        "IF current_database()<>'send_commercial_usage_test' OR current_user<>'send_migrator' THEN RAISE EXCEPTION 'WRONG_TARGET'; END IF;",
        "IF EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','S','f')) THEN RAISE EXCEPTION 'EMPTY_DATABASE_REQUIRED'; END IF;",
        ("END " + chr(36) * 2 + ";"),
        "BEGIN;",
        "SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='60s';",
        "CREATE TABLE public.schema_migrations(filename TEXT PRIMARY KEY,applied_at TIMESTAMPTZ NOT NULL DEFAULT now());",
        "COMMIT;",
    ]
    for entry in entries + [acl]:
        name = entry["ledgerName"]
        statements.extend([
            "BEGIN;",
            "SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='60s'; SET LOCAL search_path=public,pg_catalog;",
            r"\ir " + name,
            "INSERT INTO public.schema_migrations(filename) VALUES ('" + name + "');",
            "COMMIT;",
        ])

    target.mkdir(mode=0o700)
    for name, data in original_bytes + [(acl["ledgerName"], acl_bytes)]:
        write_private(target / name, data)
    write_private(target / "apply-approved.sql", ("\n".join(statements) + "\n").encode("utf-8"))
    write_private(target / "manifest.json", (json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode("utf-8"))
    print(json.dumps({
        "status": "BUNDLE_PREPARED_OFFLINE", "files": 9, "ledgerExpected": 9,
        "databaseConnected": False, "migrationExecuted": False
    }))


def write_private(path, data):
    with path.open("xb") as output:
        output.write(data)
    path.chmod(0o600)



def main():
    root = pathlib.Path(__file__).resolve().parents[2]
    manifest_path = root / "docs" / "secure-send-validation-migration-manifest-20261018.json"
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (ValueError, OSError):
        fail("MANIFEST_NOT_READABLE")

    entries = manifest.get("entries")
    expected = [
        ("001_init.sql", "migrations/001_init.sql"),
        ("002_transfer_groups.sql", "migrations/002_transfer_groups.sql"),
        ("003_sender_name.sql", "migrations/003_sender_name.sql"),
        ("004_group_download.sql", "migrations/004_group_download.sql"),
        ("006_recipient_cc.sql", "migrations/006_recipient_cc.sql"),
        ("007_tenant_foundation.sql", "docs/tenant-foundation-schema.draft.sql"),
        ("008_commercial_transfer_connection.sql", "docs/commercial-transfer-connection-schema.draft.sql"),
        ("009_commercial_usage.sql", "docs/commercial-usage-schema.draft.sql"),
    ]
    if (
        manifest.get("version") != 1
        or manifest.get("sourceCommit") != "67262a28ff7c446237bd16babd2012f43b32750a"
        or not isinstance(entries, list)
        or len(entries) != len(expected)
        or [(e.get("ledgerName"), e.get("path")) for e in entries] != expected
    ):
        fail("MANIFEST_SCOPE_MISMATCH")

    for entry in entries:
        path = entry["path"]
        original = show_git(root, manifest["sourceCommit"], path)
        worktree_bytes = read_relative(root, path).replace(b"\r\n", b"\n")
        if (
            len(original) != entry["bytes"]
            or sha256(original) != entry["sha256"]
            or git_blob_sha1(original) != entry["gitBlob"]
            or sha256(worktree_bytes) != entry["sha256"]
        ):
            fail("MANIFEST_OR_WORKTREE_MISMATCH")

    acl = manifest.get("acl")
    if not isinstance(acl, dict) or acl.get("ledgerName") != "010_validation_runtime_acl.sql":
        fail("ACL_SCOPE_MISMATCH")
    acl_path = acl.get("path")
    if acl_path != "docs/secure-send-validation-runtime-acl-20261018.sql":
        fail("ACL_SCOPE_MISMATCH")
    acl_bytes = read_relative(root, acl_path).replace(b"\r\n", b"\n")
    if len(acl_bytes) != acl.get("bytes") or sha256(acl_bytes) != acl.get("sha256"):
        fail("ACL_HASH_MISMATCH")
    if len(sys.argv) > 1:
        prepare_bundle(root, manifest)
        return
    print(
        json.dumps(
            {
                "status": "OFFLINE_MANIFEST_VERIFIED",
                "method": "python3-stdlib",
                "sourceCommit": manifest["sourceCommit"],
                "checkedOriginals": len(entries),
                "aclChecked": True,
                "databaseConnected": False,
                "migrationExecuted": False,
            },
            ensure_ascii=False,
        )
    )


if __name__ == "__main__":
    main()
