#!/usr/bin/env python3
"""OPS-PROD-003 (Issue #243, host image stage; R244-1 and R244-2): builds and verifies the production host image
BEFORE the production plan, on its own temporary, isolated build substrate.

  ami_stage.py plan   --commit SHA                                   read-only: prerequisites and what would be created
  ami_stage.py build  --commit SHA --approval REF --base-ami-id ID   separately approved: substrate, build, verify, cleanup
  ami_stage.py verify RUN_DIR                                        offline: re-checks a finished run's evidence

Required order: state bootstrap -> THIS stage -> production plan. The production stack is never an input here, and the
production plan refuses to run without a verified, fully cleaned run of this stage (tfplan.py --ami-evidence).

The build substrate (all in us-east-1, all tagged BuildRun=<run>, all recorded one by one in a private inventory):
  one VPC without an internet gateway, NAT gateway or route out; one private subnet; a builder security group with NO
  inbound rule and egress only to the endpoint group on 443; an endpoint security group; three interface endpoints
  (ssm, ssmmessages, ec2messages) for Session Manager; one inline-policy build role with only the Session Manager agent
  actions, and its instance profile. The builder has no public IP and is reached only through Session Manager. Pinned
  artefacts are downloaded and checksum-verified on the operator's machine and uploaded by Packer through that channel.

Ephemeral key pair (R244-2): Packer's SSH communicator needs a key. It is a Packer-generated, builder-only ephemeral
key pair with an exact name derived from the run id; there is no inbound SSH rule, the private half never reaches
evidence, it is never attached to a production instance, it is deleted by Packer and re-verified here. A key pair still
present after the build FAILS the stage and blocks the production plan.

Cleanup (R244-1): runs after success AND failure. It deletes only the exact identifiers recorded in this run's
inventory, and only after re-reading the BuildRun tag (or the exact run-derived name) of each one. There is no broad
destroy and no tag-wide sweep. Any cleanup failure, leftover or remaining key pair writes a BLOCKED marker; while a
BLOCKED marker exists the production plan is refused. The image itself is the product and is kept; a FAILED run's
image is reported, never deleted by this tool (that is a separate decision).

Exit codes: 0 verified; 3 failed or blocked; 2 refused; 4 evidence redaction failed.
"""
from __future__ import annotations

import argparse
import base64
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import provlib as lib  # noqa: E402

EVIDENCE = lib.REPO / "ami-evidence"
LEDGER = EVIDENCE / "approvals"
AMI_DIR = lib.REPO / "infrastructure/production/ami"
BACKEND = lib.REPO / "tfstate-evidence/backend/production.s3.tfbackend"
TOOLS = [
    "ops/production/ami_stage.py", "ops/production/provlib.py",
    "infrastructure/production/ami/production-host.pkr.hcl", "infrastructure/production/ami/provision.sh",
    "infrastructure/production/ami/harden.sh", "infrastructure/production/ami/verify-ami.sh",
    "infrastructure/production/ami/provision-manifest.env",
]
PREFIX = "divalhr-prod-build"
CANONICAL_OWNER = "099720109477"
RUN_RE = re.compile(r"^ami-\d{8}T\d{6}Z$")
IMAGE_ID = re.compile(r"^ami-[0-9a-f]{8,17}$")
CIDR_VPC, CIDR_SUBNET, AZ = "10.250.0.0/24", "10.250.0.0/26", "us-east-1a"
ENDPOINT_SERVICES = ("ssm", "ssmmessages", "ec2messages")
ROLE_ACTIONS = [
    "ssm:UpdateInstanceInformation",
    "ssmmessages:CreateControlChannel", "ssmmessages:CreateDataChannel",
    "ssmmessages:OpenControlChannel", "ssmmessages:OpenDataChannel",
    "ec2messages:AcknowledgeMessage", "ec2messages:DeleteMessage", "ec2messages:FailMessage",
    "ec2messages:GetEndpoint", "ec2messages:GetMessages", "ec2messages:SendReply",
]
IAM_KINDS = ("role", "role-policy", "profile", "profile-role")
READ = {
    ("sts", "get-caller-identity"),
    ("ec2", "describe-images"), ("ec2", "describe-image-attribute"), ("ec2", "describe-tags"),
    ("ec2", "describe-vpcs"), ("ec2", "describe-vpc-endpoints"), ("ec2", "describe-instances"),
    ("ec2", "describe-key-pairs"), ("ec2", "describe-security-groups"), ("ec2", "describe-subnets"),
    ("ec2", "wait"), ("iam", "get-role"), ("iam", "get-instance-profile"),
    ("ssm", "describe-instance-information"), ("ssm", "get-command-invocation"),
}
WRITE = {
    ("ec2", "create-vpc"), ("ec2", "modify-vpc-attribute"), ("ec2", "create-subnet"),
    ("ec2", "create-security-group"), ("ec2", "revoke-security-group-egress"),
    ("ec2", "authorize-security-group-ingress"), ("ec2", "authorize-security-group-egress"),
    ("ec2", "create-vpc-endpoint"), ("ec2", "run-instances"), ("ec2", "terminate-instances"),
    ("ec2", "delete-key-pair"), ("ec2", "delete-vpc-endpoints"), ("ec2", "delete-security-group"),
    ("ec2", "delete-subnet"), ("ec2", "delete-vpc"),
    ("iam", "create-role"), ("iam", "put-role-policy"), ("iam", "create-instance-profile"),
    ("iam", "add-role-to-instance-profile"), ("iam", "remove-role-from-instance-profile"),
    ("iam", "delete-instance-profile"), ("iam", "delete-role-policy"), ("iam", "delete-role"),
    ("ssm", "send-command"),
}
POLICY_NAME = "session-manager-agent"


# --- pure helpers (unit-tested without AWS) -------------------------------------------------------
def parse_manifest(text: str) -> dict[str, str]:
    out = {}
    for line in text.splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            key, value = line.split("=", 1)
            out[key.strip()] = value.strip()
    return out


def manifest_problems(manifest: dict[str, str]) -> list[str]:
    problems = []
    names = sorted({k[: -len("_URL")] for k in manifest if k.endswith("_URL")})
    if not names:
        problems.append("the manifest pins no artefact")
    for name in names:
        url, sha = manifest.get(f"{name}_URL", ""), manifest.get(f"{name}_SHA256", "")
        if "REPLACE_ME" in (url, sha) or not url.startswith("https://") or not lib.SHA_256.match(sha):
            problems.append(f"{name} is not pinned (https URL and SHA-256 required)")
    return problems


def build_role_policy() -> dict:
    return {"Version": "2012-10-17", "Statement": [{"Effect": "Allow", "Action": ROLE_ACTIONS, "Resource": "*"}]}


def trust_policy() -> dict:
    return {"Version": "2012-10-17", "Statement": [{"Effect": "Allow", "Principal": {"Service": "ec2.amazonaws.com"}, "Action": "sts:AssumeRole"}]}


def parse_ami(machine_output: str) -> str | None:
    match = re.search(r"artifact,\d+,id,us-east-1:(ami-[0-9a-f]{8,17})", machine_output)
    return match.group(1) if match else None


def base_image_findings(image: dict) -> list[str]:
    found = []
    if image.get("OwnerId") != CANONICAL_OWNER:
        found.append("the base image is not owned by the Ubuntu publisher")
    if image.get("Architecture") != "x86_64":
        found.append("the base image is not x86_64")
    if "ubuntu-noble-24.04" not in (image.get("Name") or ""):
        found.append("the base image is not Ubuntu 24.04")
    if image.get("State") != "available":
        found.append("the base image is not available")
    return found


def image_findings(image: dict, attribute: dict, account: str, commit: str, tree: str, tools_sha: str) -> list[str]:
    found = []
    tags = {t["Key"]: t["Value"] for t in image.get("Tags", [])}
    if image.get("OwnerId") != account:
        found.append("the image owner is not this account")
    if image.get("Architecture") != "x86_64":
        found.append("the image architecture is not x86_64")
    if image.get("State") != "available":
        found.append("the image is not available")
    if image.get("Public") is not False:
        found.append("the image is public")
    if any(p.get("Group") == "all" for p in attribute.get("LaunchPermissions", [])) or attribute.get("LaunchPermissions"):
        found.append("the image has launch permissions")
    mappings = [m for m in image.get("BlockDeviceMappings", []) if "Ebs" in m]
    if not mappings or not all(m["Ebs"].get("Encrypted") for m in mappings):
        found.append("an image snapshot is not encrypted")
    for key, want in (("SourceCommit", commit), ("SourceTree", tree), ("ToolsSha256", tools_sha)):
        if tags.get(key) != want:
            found.append(f"the immutable tag {key} is missing or wrong")
    return found


def tools_digest() -> str:
    return lib.sha256_text(json.dumps(lib.tool_checksums(TOOLS), sort_keys=True))


def tag_spec(resource: str, run: str, name: str) -> str:
    tags = {"BuildRun": run, "Name": f"{PREFIX}-{name}-{run}", "Project": "divalhr", "Environment": "production-build", "ManagedBy": "ami_stage.py", "Story": "OPS-PROD-003"}
    return f"ResourceType={resource},Tags=[" + ",".join(f"{{Key={k},Value={v}}}" for k, v in tags.items()) + "]"


def poll(fn, timeout: int, interval: int, sleep=time.sleep):
    waited = 0
    while True:
        value = fn()
        if value:
            return value
        if waited >= timeout:
            return None
        sleep(interval)
        waited += interval


class Inventory:
    """The write-ahead list of exactly what this run created. Cleanup can touch nothing that is not in it."""

    def __init__(self, path: Path):
        self.path = path
        self.items: list[dict] = json.loads(path.read_text()) if path.exists() else []

    def _save(self) -> None:
        self.path.write_text(json.dumps(self.items, indent=2))
        os.chmod(self.path, 0o600)

    def add(self, kind: str, rid: str) -> None:
        if not any(i["kind"] == kind and i["id"] == rid for i in self.items):
            self.items.append({"kind": kind, "id": rid, "deleted": False})
            self._save()

    def done(self, kind: str, rid: str) -> None:
        for i in self.items:
            if i["kind"] == kind and i["id"] == rid:
                i["deleted"] = True
        self._save()

    def remaining(self) -> list[dict]:
        return [i for i in self.items if not i["deleted"]]

    def counts(self) -> dict:
        out: dict[str, list[int]] = {}
        for i in self.items:
            row = out.setdefault(i["kind"], [0, 0])
            row[0] += 1
            row[1] += 1 if i["deleted"] else 0
        return {k: {"created": v[0], "deleted": v[1]} for k, v in sorted(out.items())}


# --- cleanup: exact identifiers only -----------------------------------------------------------------
def owned(aws, kind: str, rid: str, run: str) -> bool:
    """True only if the resource carries THIS run's tag (or, for IAM and the key pair, this run's exact derived name)."""
    if kind in IAM_KINDS:
        return rid == f"{PREFIX}-{run}"
    if kind == "key-pair":
        return rid == f"{PREFIX}-{run}"
    data = aws.call("ec2", "describe-tags", "--filters", f"Name=resource-id,Values={rid}", "Name=key,Values=BuildRun")
    return any(t.get("Value") == run for t in data.get("Tags", []))


def _delete_calls(kind: str, rid: str, run: str) -> list[tuple]:
    name = f"{PREFIX}-{run}"
    return {
        "test-instance": [("ec2", "terminate-instances", "--instance-ids", rid)],
        "builder-instance": [("ec2", "terminate-instances", "--instance-ids", rid)],
        "key-pair": [("ec2", "delete-key-pair", "--key-name", rid)],
        "endpoint": [("ec2", "delete-vpc-endpoints", "--vpc-endpoint-ids", rid)],
        "sg-builder": [("ec2", "delete-security-group", "--group-id", rid)],
        "sg-endpoints": [("ec2", "delete-security-group", "--group-id", rid)],
        "subnet": [("ec2", "delete-subnet", "--subnet-id", rid)],
        "vpc": [("ec2", "delete-vpc", "--vpc-id", rid)],
        "profile-role": [("iam", "remove-role-from-instance-profile", "--instance-profile-name", name, "--role-name", name)],
        "profile": [("iam", "delete-instance-profile", "--instance-profile-name", name)],
        "role-policy": [("iam", "delete-role-policy", "--role-name", name, "--policy-name", POLICY_NAME)],
        "role": [("iam", "delete-role", "--role-name", name)],
    }[kind]


def cleanup(aws, inv: Inventory, run: str, sleep=time.sleep, attempts: int = 12) -> list[str]:
    """Deletes this run's inventoried resources in reverse creation order. Returns failures (kinds only, no identifiers)."""
    failures: list[str] = []
    for item in reversed(list(inv.items)):
        kind, rid = item["kind"], item["id"]
        if item["deleted"]:
            continue
        try:
            if not owned(aws, kind, rid, run):
                failures.append(f"{kind}: not tagged with this run; refused to delete")
                continue
        except lib.Refused:
            failures.append(f"{kind}: ownership could not be verified; refused to delete")
            continue
        ok = False
        for attempt in range(attempts):
            try:
                for call in _delete_calls(kind, rid, run):
                    aws.call(call[0], call[1], *call[2:])
                if kind in ("test-instance", "builder-instance"):
                    aws.call("ec2", "wait", "instance-terminated", "--instance-ids", rid)
                if kind == "endpoint":
                    gone = poll(lambda: not [e for e in (aws.call("ec2", "describe-vpc-endpoints", "--vpc-endpoint-ids", rid, expect_failure=True) or {}).get("VpcEndpoints", []) if e["State"] != "deleted"], 300, 10, sleep)
                    if not gone:
                        raise lib.Refused("endpoint still deleting")
                ok = True
                break
            except lib.Refused:
                sleep(10)
        if ok:
            inv.done(kind, rid)
        else:
            failures.append(f"{kind}: deletion failed after {attempts} attempts")
    return failures


def leftovers(aws, run: str) -> list[str]:
    """Independent check by the run's tag and exact names after cleanup."""
    found = []
    states = "Name=instance-state-name,Values=pending,running,stopping,stopped,shutting-down"
    if [i for r in aws.call("ec2", "describe-instances", "--filters", f"Name=tag:BuildRun,Values={run}", states)["Reservations"] for i in r["Instances"]]:
        found.append("a build instance still exists")
    if aws.call("ec2", "describe-vpcs", "--filters", f"Name=tag:BuildRun,Values={run}")["Vpcs"]:
        found.append("the build VPC still exists")
    if aws.call("ec2", "describe-vpc-endpoints", "--filters", f"Name=tag:BuildRun,Values={run}")["VpcEndpoints"] and [e for e in aws.call("ec2", "describe-vpc-endpoints", "--filters", f"Name=tag:BuildRun,Values={run}")["VpcEndpoints"] if e["State"] != "deleted"]:
        found.append("a build endpoint still exists")
    if aws.call("iam", "get-role", "--role-name", f"{PREFIX}-{run}", expect_failure=True):
        found.append("the build role still exists")
    if aws.call("iam", "get-instance-profile", "--instance-profile-name", f"{PREFIX}-{run}", expect_failure=True):
        found.append("the build instance profile still exists")
    return found


def keypairs_remaining(aws) -> list[str]:
    """Any key pair named like a build key pair, from this or an earlier run, fails the stage."""
    pairs = aws.call("ec2", "describe-key-pairs", "--filters", f"Name=key-name,Values={PREFIX}-*")["KeyPairs"]
    return [p["KeyName"] for p in pairs]


# --- result and gate ---------------------------------------------------------------------------------
def blocked_runs(base: Path = EVIDENCE) -> list[str]:
    return sorted(p.parent.name for p in base.glob("*/BLOCKED")) if base.exists() else []


def verified_ami(run_dir: Path, base: Path = EVIDENCE) -> tuple[str, dict]:
    """The image id of a fully verified, fully cleaned run. Refuses on anything else, and while any run is BLOCKED."""
    blocked = blocked_runs(base)
    if blocked:
        lib.stop("an earlier image run is BLOCKED (cleanup, leftover or key-pair failure); a new architecture decision is required")
    result_path = Path(run_dir) / "private" / "result.json"
    if not result_path.is_file():
        lib.stop("no verified image evidence: build and verify the image first (ami_stage.py build)")
    result = json.loads(result_path.read_text())
    if result.get("status") != "PASS" or result.get("cleanup_failures") or result.get("leftovers") or result.get("keypairs_remaining") or result.get("image_findings") or result.get("verify", {}).get("fail", 1) != 0:
        lib.stop("the image run did not pass verification and cleanup")
    if not IMAGE_ID.match(result.get("ami_id", "")):
        lib.stop("the image evidence carries no image id")
    return result["ami_id"], result


# --- AWS stages -------------------------------------------------------------------------------------
def create_substrate(aws, inv: Inventory, run: str) -> dict:
    ids = {}
    vpc = aws.call("ec2", "create-vpc", "--cidr-block", CIDR_VPC, "--tag-specifications", tag_spec("vpc", run, "vpc"))["Vpc"]["VpcId"]
    inv.add("vpc", vpc)
    for flag in ("--enable-dns-support", "--enable-dns-hostnames"):
        aws.call("ec2", "modify-vpc-attribute", "--vpc-id", vpc, flag, "Value=true")
    subnet = aws.call("ec2", "create-subnet", "--vpc-id", vpc, "--cidr-block", CIDR_SUBNET, "--availability-zone", AZ, "--tag-specifications", tag_spec("subnet", run, "subnet"))["Subnet"]["SubnetId"]
    inv.add("subnet", subnet)
    groups = {}
    for key, name in (("sg-endpoints", "endpoints"), ("sg-builder", "builder")):
        gid = aws.call("ec2", "create-security-group", "--group-name", f"{PREFIX}-{name}-{run}", "--description", f"Temporary {name} group of image build {run}", "--vpc-id", vpc, "--tag-specifications", tag_spec("security-group", run, name))["GroupId"]
        inv.add(key, gid)
        aws.call("ec2", "revoke-security-group-egress", "--group-id", gid, "--ip-permissions", "IpProtocol=-1,IpRanges=[{CidrIp=0.0.0.0/0}]")
        groups[key] = gid
    aws.call("ec2", "authorize-security-group-ingress", "--group-id", groups["sg-endpoints"], "--ip-permissions", f"IpProtocol=tcp,FromPort=443,ToPort=443,UserIdGroupPairs=[{{GroupId={groups['sg-builder']}}}]")
    aws.call("ec2", "authorize-security-group-egress", "--group-id", groups["sg-builder"], "--ip-permissions", f"IpProtocol=tcp,FromPort=443,ToPort=443,UserIdGroupPairs=[{{GroupId={groups['sg-endpoints']}}}]")
    endpoints = []
    for service in ENDPOINT_SERVICES:
        eid = aws.call("ec2", "create-vpc-endpoint", "--vpc-id", vpc, "--vpc-endpoint-type", "Interface", "--service-name", f"com.amazonaws.{lib.REGION}.{service}",
                       "--subnet-ids", subnet, "--security-group-ids", groups["sg-endpoints"], "--private-dns-enabled", "--tag-specifications", tag_spec("vpc-endpoint", run, service))["VpcEndpoint"]["VpcEndpointId"]
        inv.add("endpoint", eid)
        endpoints.append(eid)
    name = f"{PREFIX}-{run}"
    aws.call("iam", "create-role", "--role-name", name, "--assume-role-policy-document", json.dumps(trust_policy()), "--tags", f"Key=BuildRun,Value={run}", "Key=Project,Value=divalhr")
    inv.add("role", name)
    aws.call("iam", "put-role-policy", "--role-name", name, "--policy-name", POLICY_NAME, "--policy-document", json.dumps(build_role_policy()))
    inv.add("role-policy", name)
    aws.call("iam", "create-instance-profile", "--instance-profile-name", name, "--tags", f"Key=BuildRun,Value={run}")
    inv.add("profile", name)
    aws.call("iam", "add-role-to-instance-profile", "--instance-profile-name", name, "--role-name", name)
    inv.add("profile-role", name)

    def all_available():
        rows = aws.call("ec2", "describe-vpc-endpoints", "--vpc-endpoint-ids", *endpoints)["VpcEndpoints"]
        return len(rows) == len(endpoints) and all(r["State"] == "available" for r in rows)

    if not poll(all_available, 600, 15):
        lib.stop("the build endpoints did not become available")
    time.sleep(15)  # IAM propagation of the new instance profile
    ids.update(vpc=vpc, subnet=subnet, builder_sg=groups["sg-builder"], profile=name)
    return ids


def discover(aws, inv: Inventory, run: str) -> None:
    """Adds instances Packer created for THIS run (by its run tag) and the run's exact key-pair name to the inventory."""
    states = "Name=instance-state-name,Values=pending,running,stopping,stopped"
    for reservation in aws.call("ec2", "describe-instances", "--filters", f"Name=tag:BuildRun,Values={run}", states)["Reservations"]:
        for instance in reservation["Instances"]:
            inv.add("builder-instance", instance["InstanceId"])
    if aws.call("ec2", "describe-key-pairs", "--filters", f"Name=key-name,Values={PREFIX}-{run}")["KeyPairs"]:
        inv.add("key-pair", f"{PREFIX}-{run}")


def run_packer(private: Path, run: str, variables: dict, commit: str) -> str:
    vars_file = private / "packer.pkrvars.json"
    vars_file.write_text(json.dumps(variables))
    os.chmod(vars_file, 0o600)
    env = dict(os.environ, PACKER_NO_COLOR="1", CHECKPOINT_DISABLE="1", AWS_REGION=lib.REGION, AWS_DEFAULT_REGION=lib.REGION, AWS_PAGER="")
    for step in (["packer", "init", "."], ["packer", "build", "-machine-readable", f"-var-file={vars_file}", "."]):
        result = subprocess.run(step, cwd=AMI_DIR, capture_output=True, text=True, env=env, check=False)
        with open(private / "packer.log", "a") as log:
            log.write(f"$ {' '.join(step[:2])}\n{result.stdout}\n{result.stderr}\n")
        os.chmod(private / "packer.log", 0o600)
        if result.returncode != 0:
            lib.stop(f"packer {step[1]} failed (exit {result.returncode}); see the private log")
        if step[1] == "build":
            ami = parse_ami(result.stdout)
            if not ami:
                lib.stop("packer reported no image")
            return ami
    return ""


def fetch_artifacts(manifest: dict[str, str], dest: Path) -> None:
    """Downloads and verifies the pinned artefacts on the operator's machine. A mismatch deletes the file and stops."""
    dest.mkdir(parents=True, exist_ok=True)
    for name in sorted({k[: -len("_URL")] for k in manifest if k.endswith("_URL")}):
        target = dest / manifest[f"{name}_FILE"]
        result = subprocess.run(["curl", "-fsSL", "--proto", "=https", "--tlsv1.2", "-o", str(target), manifest[f"{name}_URL"]], capture_output=True, check=False)
        if result.returncode != 0:
            lib.stop(f"{name} could not be downloaded")
        if lib.sha256_file(target) != manifest[f"{name}_SHA256"]:
            target.unlink()
            lib.stop(f"{name} checksum mismatch; deleted")


def verify_on_instance(aws, account_ami: str, ids: dict, run: str, inv: Inventory, script: str) -> dict:
    """Launches ONE test instance from the image on the substrate, runs verify-ami.sh through Session Manager, returns counts."""
    instance = aws.call("ec2", "run-instances", "--image-id", account_ami, "--instance-type", "t3.large", "--subnet-id", ids["subnet"],
                        "--security-group-ids", ids["builder_sg"], "--iam-instance-profile", f"Name={ids['profile']}",
                        "--metadata-options", "HttpTokens=required,HttpEndpoint=enabled,HttpPutResponseHopLimit=1",
                        "--tag-specifications", tag_spec("instance", run, "verify"), "--count", "1")["Instances"][0]["InstanceId"]
    inv.add("test-instance", instance)
    aws.call("ec2", "wait", "instance-running", "--instance-ids", instance)

    def online():
        rows = aws.call("ssm", "describe-instance-information", "--filters", f"Key=InstanceIds,Values={instance}")["InstanceInformationList"]
        return rows and rows[0]["PingStatus"] == "Online"

    if not poll(online, 600, 15):
        return {"pass": 0, "fail": 1, "reason": "the test instance never registered with Session Manager"}
    encoded = base64.b64encode(script.encode()).decode()
    command = aws.call("ssm", "send-command", "--instance-ids", instance, "--document-name", "AWS-RunShellScript",
                       "--parameters", json.dumps({"commands": [f"echo {encoded} | base64 -d | bash"]}))["Command"]["CommandId"]

    def finished():
        data = aws.call("ssm", "get-command-invocation", "--command-id", command, "--instance-id", instance, expect_failure=True)
        return data if data and data.get("Status") not in ("Pending", "InProgress", "Delayed") else None

    done = poll(finished, 300, 10)
    if not done:
        return {"pass": 0, "fail": 1, "reason": "the verification did not finish"}
    lines = done.get("StandardOutputContent", "").splitlines()
    return {"pass": sum(1 for l in lines if l.startswith("PASS ")), "fail": sum(1 for l in lines if l.startswith("FAIL ")) + (0 if done["Status"] == "Success" else 1), "checks": [l for l in lines if l.startswith(("PASS ", "FAIL "))]}


# --- commands ----------------------------------------------------------------------------------------
def prerequisites(aws, commit_ok: bool = True) -> list[str]:
    problems = []
    if not BACKEND.is_file():
        problems.append("the state bootstrap is not complete (no local backend file): state bootstrap precedes the image build")
    if blocked_runs():
        problems.append("an earlier image run is BLOCKED")
    if keypairs_remaining(aws):
        problems.append("a build key pair already exists")
    if subprocess.run(["which", "packer"], capture_output=True, check=False).returncode != 0:
        problems.append("packer is not installed")
    problems += manifest_problems(parse_manifest((AMI_DIR / "provision-manifest.env").read_text()))
    return problems


def cmd_plan(aws, commit: str) -> int:
    lib.require_clean_checkout(commit)
    problems = prerequisites(aws)
    lib.report([
        "image stage plan (read-only): would create ONE temporary VPC (no internet gateway, no NAT, no route out), one private subnet,",
        "two security groups (builder: no inbound), three interface endpoints for Session Manager, one build role and profile,",
        "one builder instance and one test instance (no public IP), one ephemeral build key pair, one encrypted image.",
        "All are tagged with the run id, inventoried one by one, and removed by exact id afterwards. The image is kept.",
        "billable while it exists: three interface endpoints and two t3.large instances for roughly one to two hours.",
        "prerequisites: " + ("all met" if not problems else "NOT MET: " + "; ".join(problems)),
    ])
    return lib.EXIT_OK if not problems else lib.EXIT_BLOCKED


def cmd_build(aws, account: str, args: argparse.Namespace) -> int:
    if not IMAGE_ID.match(args.base_ami_id or ""):
        lib.stop("--base-ami-id must be an explicit image id")
    tree = lib.require_clean_checkout(args.commit)
    problems = prerequisites(aws)
    base = aws.call("ec2", "describe-images", "--image-ids", args.base_ami_id)["Images"]
    problems += base_image_findings(base[0]) if len(base) == 1 else ["the base image does not exist"]
    if problems:
        lib.report(["NOT RUN: " + "; ".join(problems)])
        return lib.EXIT_BLOCKED
    manifest = parse_manifest((AMI_DIR / "provision-manifest.env").read_text())
    run = f"ami-{lib.now_utc()}"
    tools_sha = tools_digest()
    lib.consume_approval(LEDGER, "ami-build", args.approval, {"commit": args.commit, "tree": tree, "tools_sha256": tools_sha, "base_ami_sha256": lib.sha256_text(args.base_ami_id), "run": run})
    base_dir = lib.private_dir(EVIDENCE / run)
    private = lib.private_dir(base_dir / "private")
    inv = Inventory(private / "inventory.json")
    result = {"run": run, "status": "FAIL", "commit": args.commit, "tree": tree, "tools_sha256": tools_sha, "ami_id": "", "image_findings": [], "verify": {"pass": 0, "fail": 1}, "cleanup_failures": [], "leftovers": [], "keypairs_remaining": [], "error": ""}
    try:
        fetch_artifacts(manifest, private / "artifacts")
        ids = create_substrate(aws, inv, run)
        variables = {
            "region": lib.REGION, "base_ami_id": args.base_ami_id, "build_subnet_id": ids["subnet"], "build_security_group_id": ids["builder_sg"],
            "instance_profile": ids["profile"], "source_commit": args.commit, "source_tree": tree, "tools_sha256": tools_sha, "image_version": run,
            "run_id": run, "temporary_key_pair_name": f"{PREFIX}-{run}", "artifacts_dir": str(private / "artifacts"),
        }
        ami = run_packer(private, run, variables, args.commit)
        result["ami_id"] = ami
        image = aws.call("ec2", "describe-images", "--image-ids", ami)["Images"][0]
        attribute = aws.call("ec2", "describe-image-attribute", "--image-id", ami, "--attribute", "launchPermission")
        result["image_findings"] = image_findings(image, attribute, account, args.commit, tree, tools_sha)
        result["verify"] = verify_on_instance(aws, ami, ids, run, inv, (AMI_DIR / "verify-ami.sh").read_text())
        result["status"] = "PASS" if not result["image_findings"] and result["verify"]["fail"] == 0 and result["verify"]["pass"] > 0 else "FAIL"
    except (lib.Refused, Exception) as error:  # noqa: BLE001 - every failure must still reach cleanup
        result["error"] = str(error)[:200] if isinstance(error, lib.Refused) else type(error).__name__
    finally:
        try:
            discover(aws, inv, run)
        except lib.Refused:
            result["cleanup_failures"].append("discovery of builder resources failed")
        result["cleanup_failures"] += cleanup(aws, inv, run)
        try:
            result["leftovers"] = leftovers(aws, run)
            result["keypairs_remaining"] = keypairs_remaining(aws)
        except lib.Refused:
            result["leftovers"] = ["the post-cleanup check could not be completed"]
    if result["cleanup_failures"] or result["leftovers"] or result["keypairs_remaining"]:
        result["status"] = "FAIL"
        (base_dir / "BLOCKED").write_text("cleanup failure, leftover or remaining key pair: the production plan is blocked\n")
    (private / "result.json").write_text(json.dumps(result, indent=2))
    os.chmod(private / "result.json", 0o600)
    lines = [
        "# Host image stage (redacted)", f"run {run}", f"commit {args.commit}", f"tree {tree}", f"tools sha256 {tools_sha}",
        f"RESULT: {result['status']}",
        f"image checks: {result['verify'].get('pass', 0)} pass, {result['verify'].get('fail', 0)} fail; findings {len(result['image_findings'])}",
        f"image id sha256 prefix {lib.sha256_text(result['ami_id'])[:16]} (the id itself stays in the private directory)",
        f"temporary resources created {sum(v['created'] for v in inv.counts().values())}, deleted {sum(v['deleted'] for v in inv.counts().values())}, remaining {len(inv.remaining())}",
        f"cleanup failures {len(result['cleanup_failures'])}; leftovers {len(result['leftovers'])}; build key pairs remaining {len(result['keypairs_remaining'])}",
        *[f"- {kind}: created {c['created']}, deleted {c['deleted']}" for kind, c in inv.counts().items()],
        *[f"- cleanup: {f}" for f in result["cleanup_failures"]], *[f"- leftover: {f}" for f in result["leftovers"]],
        *[f"- {c}" for c in result["verify"].get("checks", [])],
        "Not done: no production resource, no secret, no application, no DNS change, no e-mail. The image is kept; a failed image is never deleted by this tool.",
    ]
    lib.write_evidence(base_dir / "evidence", {"image.md": "\n".join(lines) + "\n", "tools.json": json.dumps(lib.tool_checksums(TOOLS), indent=2) + "\n"}, {account})
    lib.report(lines + [f"run: {base_dir.relative_to(lib.REPO)}"])
    return lib.EXIT_OK if result["status"] == "PASS" else lib.EXIT_BLOCKED


def cmd_verify(path: str) -> int:
    run_dir = Path(path).resolve()
    sums = (run_dir / "evidence" / "SHA256SUMS").read_text().splitlines()
    for line in sums:
        digest, name = line.split("  ", 1)
        if lib.sha256_file(run_dir / "evidence" / name) != digest:
            lib.stop(f"{name}: checksum mismatch")
    verified_ami(run_dir, run_dir.parent)
    lib.report(["image evidence verifies: passed, cleaned, no build key pair, no BLOCKED run"])
    return lib.EXIT_OK


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("command", choices=["plan", "build", "verify"])
    parser.add_argument("target", nargs="?")
    parser.add_argument("--commit")
    parser.add_argument("--approval")
    parser.add_argument("--base-ami-id")
    args = parser.parse_args(argv)
    try:
        if args.command == "verify":
            return cmd_verify(args.target or lib.stop("verify needs the run directory"))
        lib.require_args(args.commit or "", args.approval if args.command == "build" else None)
        aws = lib.Aws(lib.REGION, READ, WRITE if args.command == "build" else set())
        account = aws.identity()
        return cmd_plan(aws, args.commit) if args.command == "plan" else cmd_build(aws, account, args)
    except lib.Refused as error:
        sys.stderr.write(f"STOP: {error}\n")
        return lib.EXIT_REFUSED


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
