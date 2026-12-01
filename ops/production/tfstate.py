#!/usr/bin/env python3
"""OPS-PROD-003 (Issue #243, Stage 0b): the Terraform remote-state bootstrap of the production stack.

  tfstate.py plan   --commit SHA                        read-only: what would be created, any collision
  tfstate.py apply  --commit SHA --approval REF         creates the state resources (separately approved)
  tfstate.py verify --commit SHA                        read-only: the state controls are all in place
  tfstate.py backend-config --commit SHA                writes the local, untracked backend file

Design (architect decision on Issue #243): an encrypted, versioned, private S3 bucket holds the state and
a DynamoDB table holds the lock; both are encrypted with their own customer-managed KMS key, compatible
with the Terraform 1.9.8 pinned by CI. Nothing here is a Terraform resource: the state of the stack
cannot depend on the stack that it protects, so the bootstrap is a small, idempotence-refusing script.

  - `apply` creates ONLY when every named resource is absent. Any existing resource is a collision and
    the stage stops without changing anything; it never imports, repairs, overwrites or deletes.
  - A failed or partial apply is a stop condition: the tool prints what it created and stops. It never
    retries and never rolls back (a rollback is a separate architect decision).
  - The approval reference is consumed before the first mutation and cannot be reused.

Billable from creation: one KMS key (about USD 1 a month), requests, and on-demand DynamoDB (cents). The
S3 bucket has no minimum. Evidence is redacted (account id, ARNs and identifiers never appear in it).
Exit codes: 0 ok; 3 blockers or a verification failure; 2 refused; 4 evidence redaction failed.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import provlib as lib  # noqa: E402

NAME_PREFIX = "divalhr-prod"
TABLE = f"{NAME_PREFIX}-tflock"
ALIAS = f"alias/{NAME_PREFIX}-tfstate"
STATE_KEY = "production/terraform.tfstate"
TAGS = {"Project": "divalhr", "Environment": "production", "Stage": "controlled-pilot", "ManagedBy": "tfstate.py", "Story": "OPS-PROD-003"}
EVIDENCE = lib.REPO / "tfstate-evidence"
LEDGER = EVIDENCE / "approvals"
TOOLS = ["ops/production/tfstate.py", "ops/production/provlib.py"]

READ = {
    ("sts", "get-caller-identity"),
    ("s3api", "head-bucket"),
    ("s3api", "get-bucket-versioning"),
    ("s3api", "get-bucket-encryption"),
    ("s3api", "get-public-access-block"),
    ("s3api", "get-bucket-policy"),
    ("s3api", "get-bucket-ownership-controls"),
    ("s3api", "get-bucket-lifecycle-configuration"),
    ("s3api", "get-bucket-tagging"),
    ("dynamodb", "describe-table"),
    ("dynamodb", "describe-continuous-backups"),
    ("kms", "describe-key"),
    ("kms", "get-key-rotation-status"),
}
WRITE = {
    ("kms", "create-key"),
    ("kms", "enable-key-rotation"),
    ("kms", "create-alias"),
    ("s3api", "create-bucket"),
    ("s3api", "put-public-access-block"),
    ("s3api", "put-bucket-ownership-controls"),
    ("s3api", "put-bucket-versioning"),
    ("s3api", "put-bucket-encryption"),
    ("s3api", "put-bucket-policy"),
    ("s3api", "put-bucket-lifecycle-configuration"),
    ("s3api", "put-bucket-tagging"),
    ("dynamodb", "create-table"),
    ("dynamodb", "wait"),
    ("dynamodb", "update-continuous-backups"),
}


def bucket_name(account: str) -> str:
    return f"{NAME_PREFIX}-tfstate-{account}"


def tag_list(key: str) -> list[str]:
    return [f"{key}={value}" for key, value in TAGS.items()]


def bucket_policy(bucket: str) -> str:
    return json.dumps(
        {
            "Version": "2012-10-17",
            "Statement": [
                {
                    "Sid": "DenyInsecureTransport",
                    "Effect": "Deny",
                    "Principal": "*",
                    "Action": "s3:*",
                    "Resource": [f"arn:aws:s3:::{bucket}", f"arn:aws:s3:::{bucket}/*"],
                    "Condition": {"Bool": {"aws:SecureTransport": "false"}},
                },
                {
                    "Sid": "DenyUnencryptedStateWrites",
                    "Effect": "Deny",
                    "Principal": "*",
                    "Action": "s3:PutObject",
                    "Resource": f"arn:aws:s3:::{bucket}/*",
                    "Condition": {"StringNotEqualsIfExists": {"s3:x-amz-server-side-encryption": "aws:kms"}},
                },
            ],
        }
    )


LIFECYCLE = json.dumps(
    {
        "Rules": [
            {
                "ID": "state-history",
                "Status": "Enabled",
                "Filter": {"Prefix": ""},
                "NoncurrentVersionExpiration": {"NoncurrentDays": 365},
                "AbortIncompleteMultipartUpload": {"DaysAfterInitiation": 7},
            }
        ]
    }
)


def existing(aws: lib.Aws, account: str) -> list[str]:
    found = []
    if aws.call("s3api", "head-bucket", "--bucket", bucket_name(account), expect_failure=True) is not None:
        found.append("state bucket")
    if aws.call("dynamodb", "describe-table", "--table-name", TABLE, expect_failure=True):
        found.append("lock table")
    if aws.call("kms", "describe-key", "--key-id", ALIAS, expect_failure=True):
        found.append("state key alias")
    return found


def cmd_plan(aws: lib.Aws, account: str, commit: str, tree: str) -> int:
    found = existing(aws, account)
    lines = [
        "# Terraform state bootstrap: plan (read-only)",
        f"commit {commit}",
        f"tree {tree}",
        "would create, only if every resource below is absent:",
        "- 1 KMS key with annual rotation and 1 alias (state key)",
        "- 1 S3 bucket: private, versioning, SSE-KMS, TLS-only and encrypted-write policy, 365-day noncurrent expiry",
        "- 1 DynamoDB table: on-demand, KMS encryption, point-in-time recovery, deletion protection",
        "estimated cost: about USD 1 a month (KMS key) plus requests; no NAT, no instance, no endpoint",
        "collisions: " + (", ".join(found) if found else "none"),
        "NO AWS RESOURCE WAS CHANGED",
    ]
    lib.report(lines)
    return lib.EXIT_BLOCKED if found else lib.EXIT_OK


def cmd_apply(aws: lib.Aws, account: str, commit: str, tree: str, approval: str) -> int:
    found = existing(aws, account)
    if found:
        lib.stop("collision with an existing state resource (" + ", ".join(found) + "); nothing was changed")
    run = lib.now_utc()
    lib.consume_approval(LEDGER, "tfstate-apply", approval, {"commit": commit, "tree": tree})
    bucket = bucket_name(account)
    created: list[str] = []
    try:
        key = aws.call("kms", "create-key", "--description", "DivalHR production Terraform state and lock encryption",
                       "--tags", *[f"TagKey={k},TagValue={v}" for k, v in TAGS.items()])["KeyMetadata"]["KeyId"]
        created.append("kms key")
        aws.call("kms", "enable-key-rotation", "--key-id", key)
        aws.call("kms", "create-alias", "--alias-name", ALIAS, "--target-key-id", key)
        created.append("kms alias")
        aws.call("s3api", "create-bucket", "--bucket", bucket)
        created.append("state bucket")
        aws.call("s3api", "put-public-access-block", "--bucket", bucket, "--public-access-block-configuration",
                 "BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true")
        aws.call("s3api", "put-bucket-ownership-controls", "--bucket", bucket,
                 "--ownership-controls", "Rules=[{ObjectOwnership=BucketOwnerEnforced}]")
        aws.call("s3api", "put-bucket-versioning", "--bucket", bucket, "--versioning-configuration", "Status=Enabled")
        aws.call("s3api", "put-bucket-encryption", "--bucket", bucket, "--server-side-encryption-configuration", json.dumps(
            {"Rules": [{"ApplyServerSideEncryptionByDefault": {"SSEAlgorithm": "aws:kms", "KMSMasterKeyID": key}, "BucketKeyEnabled": True}]}))
        aws.call("s3api", "put-bucket-policy", "--bucket", bucket, "--policy", bucket_policy(bucket))
        aws.call("s3api", "put-bucket-lifecycle-configuration", "--bucket", bucket, "--lifecycle-configuration", LIFECYCLE)
        aws.call("s3api", "put-bucket-tagging", "--bucket", bucket, "--tagging", json.dumps({"TagSet": [{"Key": k, "Value": v} for k, v in TAGS.items()]}))
        created.append("state bucket controls")
        aws.call("dynamodb", "create-table", "--table-name", TABLE,
                 "--attribute-definitions", "AttributeName=LockID,AttributeType=S",
                 "--key-schema", "AttributeName=LockID,KeyType=HASH",
                 "--billing-mode", "PAY_PER_REQUEST",
                 "--sse-specification", f"Enabled=true,SSEType=KMS,KMSMasterKeyId={key}",
                 "--deletion-protection-enabled",
                 "--tags", *[f"Key={k},Value={v}" for k, v in TAGS.items()])
        created.append("lock table")
        aws.call("dynamodb", "wait", "table-exists", "--table-name", TABLE, text=True)
        aws.call("dynamodb", "update-continuous-backups", "--table-name", TABLE,
                 "--point-in-time-recovery-specification", "PointInTimeRecoveryEnabled=true")
        created.append("lock table recovery")
    except lib.Refused as error:
        lib.report([f"STOP: {error}", "created before the stop: " + (", ".join(created) or "nothing"),
                    "Do not retry, import, delete or repair: a partial stage needs a new architect decision."])
        return lib.EXIT_REFUSED
    out = EVIDENCE / run
    lib.write_evidence(out, {
        "apply.md": "\n".join(["# Terraform state bootstrap: apply", f"commit {commit}", f"tree {tree}", "created: " + ", ".join(created), "NO TERRAFORM STACK RESOURCE WAS CREATED"]) + "\n",
    }, {account})
    lib.report(["created: " + ", ".join(created), f"evidence: {out.relative_to(lib.REPO)}", "next: tfstate.py verify, then backend-config"])
    return lib.EXIT_OK


def cmd_verify(aws: lib.Aws, account: str, commit: str, tree: str) -> int:
    bucket = bucket_name(account)
    results: list[tuple[str, bool]] = []

    def check(name: str, ok: bool) -> None:
        results.append((name, bool(ok)))

    key = aws.call("kms", "describe-key", "--key-id", ALIAS, expect_failure=True)
    check("state key exists and is enabled", bool(key) and key["KeyMetadata"]["KeyState"] == "Enabled")
    if key:
        check("state key rotation is on", aws.call("kms", "get-key-rotation-status", "--key-id", key["KeyMetadata"]["KeyId"])["KeyRotationEnabled"] is True)
    check("state bucket exists", aws.call("s3api", "head-bucket", "--bucket", bucket, expect_failure=True) is not None)
    versioning = aws.call("s3api", "get-bucket-versioning", "--bucket", bucket, expect_failure=True) or {}
    check("bucket versioning enabled", versioning.get("Status") == "Enabled")
    encryption = aws.call("s3api", "get-bucket-encryption", "--bucket", bucket, expect_failure=True) or {}
    rules = encryption.get("ServerSideEncryptionConfiguration", {}).get("Rules", [])
    check("bucket default encryption is KMS", bool(rules) and rules[0]["ApplyServerSideEncryptionByDefault"]["SSEAlgorithm"] == "aws:kms")
    pab = (aws.call("s3api", "get-public-access-block", "--bucket", bucket, expect_failure=True) or {}).get("PublicAccessBlockConfiguration", {})
    check("all four public-access blocks on", len(pab) == 4 and all(pab.values()))
    policy = aws.call("s3api", "get-bucket-policy", "--bucket", bucket, expect_failure=True) or {}
    text = policy.get("Policy", "")
    check("bucket policy denies insecure transport and unencrypted writes", "aws:SecureTransport" in text and "s3:x-amz-server-side-encryption" in text)
    ownership = aws.call("s3api", "get-bucket-ownership-controls", "--bucket", bucket, expect_failure=True) or {}
    owners = ownership.get("OwnershipControls", {}).get("Rules", [])
    check("bucket owner enforced (no ACLs)", bool(owners) and owners[0]["ObjectOwnership"] == "BucketOwnerEnforced")
    table = (aws.call("dynamodb", "describe-table", "--table-name", TABLE, expect_failure=True) or {}).get("Table", {})
    check("lock table active, hash key LockID", table.get("TableStatus") == "ACTIVE" and table.get("KeySchema", [{}])[0].get("AttributeName") == "LockID")
    check("lock table encrypted with a customer-managed key", table.get("SSEDescription", {}).get("SSEType") == "KMS")
    check("lock table deletion protection on", table.get("DeletionProtectionEnabled") is True)
    pitr = (aws.call("dynamodb", "describe-continuous-backups", "--table-name", TABLE, expect_failure=True) or {}).get("ContinuousBackupsDescription", {})
    check("lock table point-in-time recovery on", pitr.get("PointInTimeRecoveryDescription", {}).get("PointInTimeRecoveryStatus") == "ENABLED")
    lines = ["# Terraform state controls: verification", f"commit {commit}", f"tree {tree}"]
    lines += [f"{'PASS' if ok else 'FAIL'} {name}" for name, ok in results]
    failed = [name for name, ok in results if not ok]
    lines.append("RESULT: " + ("PASS" if not failed else "FAIL"))
    lines.append("NO AWS RESOURCE WAS CHANGED")
    out = EVIDENCE / lib.now_utc()
    lib.write_evidence(out, {"verify.md": "\n".join(lines) + "\n"}, {account})
    lib.report(lines + [f"evidence: {out.relative_to(lib.REPO)}"])
    return lib.EXIT_OK if not failed else lib.EXIT_BLOCKED


def cmd_backend_config(account: str) -> int:
    path = lib.private_dir(EVIDENCE / "backend") / "production.s3.tfbackend"
    text = "\n".join([
        f'bucket         = "{bucket_name(account)}"',
        f'key            = "{STATE_KEY}"',
        f'region         = "{lib.REGION}"',
        f'dynamodb_table = "{TABLE}"',
        "encrypt        = true",
        f'kms_key_id     = "arn:aws:kms:{lib.REGION}:{account}:{ALIAS}"',
    ]) + "\n"
    path.write_text(text)
    os.chmod(path, 0o600)
    lib.report([f"wrote {path.relative_to(lib.REPO)} (mode 0600, untracked, contains the account id: never post it)"])
    return lib.EXIT_OK


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("command", choices=["plan", "apply", "verify", "backend-config"])
    parser.add_argument("--commit", required=True)
    parser.add_argument("--approval")
    parser.add_argument("--region", default=lib.REGION)
    args = parser.parse_args(argv)
    try:
        lib.require_args(args.commit, args.approval if args.command == "apply" else None)
        if args.command == "apply" and not args.approval:
            lib.stop("apply needs --approval (the written approval reference of this one run)")
        tree = lib.require_clean_checkout(args.commit)
        aws = lib.Aws(args.region, READ, WRITE)
        account = aws.identity()
        if args.command == "plan":
            return cmd_plan(aws, account, args.commit, tree)
        if args.command == "apply":
            return cmd_apply(aws, account, args.commit, tree, args.approval)
        if args.command == "verify":
            return cmd_verify(aws, account, args.commit, tree)
        return cmd_backend_config(account)
    except lib.Refused as error:
        sys.stderr.write(f"STOP: {error}\n")
        return lib.EXIT_REFUSED


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
