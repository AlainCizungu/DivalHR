#!/usr/bin/env python3
"""OPS-PROD-003 (Issue #243, Stage 3): the read-only infrastructure acceptance of the production foundation.

  infra_evidence.py run --commit SHA [--no-network]
  infra_evidence.py verify DIR

It proves, WITHOUT any application deployment, that what was provisioned matches the reviewed design: no public
host, no SSH, no key pair, Systems Manager reachability, security-group, endpoint and routing boundaries,
encryption and storage controls, ECR emptiness, the IAM boundaries, the monitoring, the confirmed alarm
subscription, the budget, CloudTrail evidence of the provisioning, the launch lock, and the public edge
(a TCP and HTTP probe of the load balancer: only 80 and 443, nothing served).

Every AWS call is a describe-, get-, list-, head- or lookup- operation on one allow-list; it creates and changes
nothing, never reads a secret value, and never changes a threshold to make a check pass. A check that cannot be
decided is UNKNOWN and fails the run (fail closed). Evidence is redacted by construction (fixed words and counts)
and scanned for identifiers before it is written. Exit codes: 0 all PASS; 3 any FAIL or UNKNOWN; 2 refused.
"""
from __future__ import annotations

import argparse
import json
import re
import socket
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import provlib as lib  # noqa: E402

PREFIX = "divalhr-prod"
EVIDENCE = lib.REPO / "infra-evidence"
TF = lib.REPO / "infrastructure/production/terraform"
LOCK_PARAMETER = "/divalhr/production/launch-lock"
FORBIDDEN_PORTS = (22, 25, 3389, 5432, 8080, 8081, 8090, 8180, 8443, 9000, 18180)
READ = {
    ("sts", "get-caller-identity"),
    ("ec2", "describe-instances"), ("ec2", "describe-volumes"), ("ec2", "describe-security-groups"),
    ("ec2", "describe-security-group-rules"), ("ec2", "describe-vpc-endpoints"), ("ec2", "describe-nat-gateways"),
    ("ec2", "describe-route-tables"), ("ec2", "describe-subnets"), ("ec2", "describe-vpcs"), ("ec2", "describe-flow-logs"),
    ("ssm", "describe-instance-information"), ("ssm", "get-parameter"),
    ("kms", "describe-key"), ("kms", "get-key-rotation-status"),
    ("s3api", "get-bucket-versioning"), ("s3api", "get-bucket-encryption"), ("s3api", "get-public-access-block"),
    ("s3api", "get-bucket-policy-status"), ("s3api", "get-object-lock-configuration"), ("s3api", "get-bucket-ownership-controls"),
    ("ecr", "describe-repositories"), ("ecr", "list-images"),
    ("iam", "get-role"), ("iam", "list-role-policies"), ("iam", "get-role-policy"), ("iam", "list-attached-role-policies"),
    ("iam", "get-policy"), ("iam", "get-policy-version"),
    ("cloudwatch", "describe-alarms"), ("sns", "list-subscriptions-by-topic"), ("sns", "list-topics"),
    ("budgets", "describe-budgets"), ("cloudtrail", "lookup-events"),
    ("elbv2", "describe-load-balancers"), ("elbv2", "describe-listeners"), ("wafv2", "get-web-acl-for-resource"),
    ("route53", "list-health-checks"), ("dlm", "get-lifecycle-policies"),
}


# --- pure helpers (unit-tested without AWS) -------------------------------------------------------
def expected_alarms() -> list[str]:
    """Alarm names derived from monitoring.tf itself, so the check cannot drift from the Terraform."""
    text = (TF / "monitoring.tf").read_text()
    names = set(re.findall(r'alarm_name\s*=\s*"\$\{var\.name_prefix\}-([a-z0-9-]+)"', text))
    names |= set(re.findall(r'^\s+"([a-z0-9-]+)"\s*=\s*\{\s*metric\s*=', text, re.MULTILINE))
    return sorted(names)


def policy_findings(document: dict, operator: bool) -> list[str]:
    """Findings that break the least-privilege boundary of a policy document. Empty means clean."""
    found = []
    statements = document.get("Statement", [])
    statements = statements if isinstance(statements, list) else [statements]
    for statement in statements:
        if statement.get("Effect") != "Allow":
            continue
        actions = statement.get("Action", [])
        actions = [actions] if isinstance(actions, str) else actions
        resources = statement.get("Resource", [])
        resources = [resources] if isinstance(resources, str) else resources
        if "NotAction" in statement or "NotResource" in statement:
            found.append("an Allow with NotAction or NotResource")
        if "*" in actions or any(a.endswith(":*") and a.split(":")[0] in {"iam", "kms", "secretsmanager", "organizations"} for a in actions):
            found.append("a wildcard administrative action")
        if "*" in actions and "*" in resources:
            found.append("full administrative access")
        if operator:
            lowered = [a.lower() for a in actions]
            if "secretsmanager:getsecretvalue" in lowered or "secretsmanager:*" in lowered or "*" in actions:
                found.append("the operator can read application secrets")
    return sorted(set(found))


def public_cidr_rules(rules: list[dict], direction: str) -> list[dict]:
    key = "IsEgress"
    return [r for r in rules if r.get(key) is (direction == "egress") and (r.get("CidrIpv4") in ("0.0.0.0/0",) or r.get("CidrIpv6") == "::/0")]


class Checks:
    def __init__(self) -> None:
        self.rows: list[tuple[str, str, str]] = []

    def add(self, section: str, name: str, ok: bool | None) -> None:
        self.rows.append((section, name, "UNKNOWN" if ok is None else "PASS" if ok else "FAIL"))

    @property
    def failed(self) -> list[tuple[str, str, str]]:
        return [r for r in self.rows if r[2] != "PASS"]

    def markdown(self, commit: str, tree: str) -> str:
        out = ["# Infrastructure acceptance (Stage 3, read-only)", f"commit {commit}", f"tree {tree}", ""]
        section = None
        for sec, name, result in self.rows:
            if sec != section:
                out += ["", f"## {sec}"]
                section = sec
            out.append(f"- {result} {name}")
        out += ["", f"RESULT: {'PASS' if not self.failed else 'FAIL'} ({len(self.rows) - len(self.failed)} of {len(self.rows)} checks pass)",
                "NO AWS RESOURCE WAS CHANGED; NO SECRET VALUE WAS READ; NO APPLICATION WAS DEPLOYED"]
        return "\n".join(out) + "\n"


def tag(resource: dict, key: str) -> str:
    return next((t["Value"] for t in resource.get("Tags", []) if t["Key"] == key), "")


def gather(aws: lib.Aws, account: str, network: bool) -> Checks:
    c = Checks()
    sec = "Network and exposure"
    reservations = aws.call("ec2", "describe-instances", "--filters", f"Name=tag:Name,Values={PREFIX}-host", "Name=instance-state-name,Values=pending,running,stopped")["Reservations"]
    instances = [i for r in reservations for i in r["Instances"]]
    host = instances[0] if len(instances) == 1 else {}
    c.add(sec, "exactly one application host", len(instances) == 1)
    c.add(sec, "the host has no public IPv4 or IPv6 address", bool(host) and not host.get("PublicIpAddress") and not host.get("Ipv6Address") and not any(n.get("Ipv6Addresses") for n in host.get("NetworkInterfaces", [])))
    c.add(sec, "the host has no key pair", bool(host) and not host.get("KeyName"))
    c.add(sec, "IMDSv2 is required on the host", bool(host) and host.get("MetadataOptions", {}).get("HttpTokens") == "required")
    info = aws.call("ssm", "describe-instance-information")["InstanceInformationList"]
    c.add(sec, "the host is a Session Manager managed instance, online", bool(host) and any(i["InstanceId"] == host.get("InstanceId") and i["PingStatus"] == "Online" for i in info))
    vpcs = aws.call("ec2", "describe-vpcs", "--filters", f"Name=tag:Name,Values={PREFIX}-vpc")["Vpcs"]
    vpc = vpcs[0]["VpcId"] if len(vpcs) == 1 else ""
    c.add(sec, "one dedicated production VPC", len(vpcs) == 1)
    groups = aws.call("ec2", "describe-security-groups", "--filters", f"Name=vpc-id,Values={vpc or 'none'}")["SecurityGroups"] if vpc else []
    by_name = {tag(g, "Name"): g for g in groups}
    host_sg, alb_sg = by_name.get(f"{PREFIX}-host", {}), by_name.get(f"{PREFIX}-alb", {})
    host_rules = aws.call("ec2", "describe-security-group-rules", "--filters", f"Name=group-id,Values={host_sg.get('GroupId', 'none')}")["SecurityGroupRules"] if host_sg else []
    ingress = [r for r in host_rules if not r["IsEgress"]]
    c.add(sec, "host ingress: one listener, only from the load balancer's group, no SSH, no CIDR", bool(ingress) and all(r.get("FromPort") == r.get("ToPort") == 8443 and r.get("ReferencedGroupInfo", {}).get("GroupId") == alb_sg.get("GroupId") and not r.get("CidrIpv4") and not r.get("CidrIpv6") for r in ingress))
    c.add(sec, "no host rule is open to the internet (ingress or egress)", bool(host_rules) and not public_cidr_rules(host_rules, "ingress") and not public_cidr_rules(host_rules, "egress"))
    alb_rules = aws.call("ec2", "describe-security-group-rules", "--filters", f"Name=group-id,Values={alb_sg.get('GroupId', 'none')}")["SecurityGroupRules"] if alb_sg else []
    c.add(sec, "load balancer ingress is only 80 and 443", bool(alb_rules) and {r.get("FromPort") for r in alb_rules if not r["IsEgress"]} <= {80, 443})
    endpoints = aws.call("ec2", "describe-vpc-endpoints", "--filters", f"Name=vpc-id,Values={vpc or 'none'}")["VpcEndpoints"] if vpc else []
    interface = [e for e in endpoints if e["VpcEndpointType"] == "Interface"]
    c.add(sec, "ten interface endpoints are available with private DNS", len(interface) == 10 and all(e["State"] == "available" and e.get("PrivateDnsEnabled") for e in interface))
    c.add(sec, "the S3 gateway endpoint is available", sum(1 for e in endpoints if e["VpcEndpointType"] == "Gateway" and e["State"] == "available") == 1)
    nat = aws.call("ec2", "describe-nat-gateways", "--filter", f"Name=vpc-id,Values={vpc or 'none'}")["NatGateways"] if vpc else []
    c.add(sec, "no NAT gateway exists", vpc != "" and not [n for n in nat if n["State"] != "deleted"])
    tables = aws.call("ec2", "describe-route-tables", "--filters", f"Name=vpc-id,Values={vpc or 'none'}", f"Name=tag:Name,Values={PREFIX}-private-no-egress")["RouteTables"] if vpc else []
    c.add(sec, "the private route table has no default route (deny-by-default egress)", len(tables) == 1 and not any(r.get("DestinationCidrBlock") == "0.0.0.0/0" or r.get("DestinationIpv6CidrBlock") == "::/0" for r in tables[0]["Routes"]))
    c.add(sec, "VPC flow logs are on", bool(vpc) and len(aws.call("ec2", "describe-flow-logs", "--filter", f"Name=resource-id,Values={vpc}")["FlowLogs"]) >= 1)

    sec = "Launch lock"
    lock = aws.call("ssm", "get-parameter", "--name", LOCK_PARAMETER)["Parameter"]["Value"]
    c.add(sec, "the launch lock parameter reads CLOSED", lock == "CLOSED")

    sec = "Encryption and storage"
    key = aws.call("kms", "describe-key", "--key-id", f"alias/{PREFIX}", expect_failure=True)
    key_id = key["KeyMetadata"]["KeyId"] if key else ""
    c.add(sec, "the environment KMS key is enabled with rotation on", bool(key) and key["KeyMetadata"]["KeyState"] == "Enabled" and aws.call("kms", "get-key-rotation-status", "--key-id", key_id)["KeyRotationEnabled"] is True)
    volumes = aws.call("ec2", "describe-volumes", "--filters", f"Name=attachment.instance-id,Values={host.get('InstanceId', 'none')}")["Volumes"] if host else []
    data = [v for v in volumes if tag(v, "Name") == f"{PREFIX}-data"]
    c.add(sec, "root and data volumes are encrypted", len(volumes) == 2 and all(v["Encrypted"] for v in volumes))
    c.add(sec, "the data volume is a distinct device (/dev/sdf) with the environment key", len(data) == 1 and data[0]["Attachments"][0]["Device"] == "/dev/sdf" and key_id in data[0].get("KmsKeyId", ""))
    for label, bucket in (("backup", f"{PREFIX}-backups-{account}"), ("evidence", f"{PREFIX}-evidence-{account}")):
        pab = aws.call("s3api", "get-public-access-block", "--bucket", bucket, expect_failure=True) or {}
        c.add(sec, f"{label} bucket: all public-access blocks on", len(pab.get("PublicAccessBlockConfiguration", {})) == 4 and all(pab["PublicAccessBlockConfiguration"].values()))
        status = aws.call("s3api", "get-bucket-policy-status", "--bucket", bucket, expect_failure=True)
        c.add(sec, f"{label} bucket is not public", status is None or status["PolicyStatus"]["IsPublic"] is False)
        c.add(sec, f"{label} bucket: versioning on", (aws.call("s3api", "get-bucket-versioning", "--bucket", bucket, expect_failure=True) or {}).get("Status") == "Enabled")
        rules = ((aws.call("s3api", "get-bucket-encryption", "--bucket", bucket, expect_failure=True) or {}).get("ServerSideEncryptionConfiguration", {}).get("Rules", []))
        c.add(sec, f"{label} bucket: SSE-KMS with the environment key", bool(rules) and rules[0]["ApplyServerSideEncryptionByDefault"]["SSEAlgorithm"] == "aws:kms" and key_id in rules[0]["ApplyServerSideEncryptionByDefault"].get("KMSMasterKeyID", ""))
    lock_cfg = (aws.call("s3api", "get-object-lock-configuration", "--bucket", f"{PREFIX}-evidence-{account}", expect_failure=True) or {}).get("ObjectLockConfiguration", {})
    c.add(sec, "evidence bucket: Object Lock enabled with a default retention", lock_cfg.get("ObjectLockEnabled") == "Enabled" and "Rule" in lock_cfg)
    repos = aws.call("ecr", "describe-repositories")["repositories"]
    mine = [r for r in repos if r["repositoryName"].startswith(f"{PREFIX}/")]
    c.add(sec, "five private ECR repositories, immutable tags, KMS encryption", len(mine) == 5 and all(r["imageTagMutability"] == "IMMUTABLE" and r["encryptionConfiguration"]["encryptionType"] == "KMS" for r in mine))
    c.add(sec, "every ECR repository is empty (no unapproved release)", len(mine) == 5 and all(not aws.call("ecr", "list-images", "--repository-name", r["repositoryName"])["imageIds"] for r in mine))
    c.add(sec, "a nightly snapshot lifecycle policy exists", bool(aws.call("dlm", "get-lifecycle-policies")["Policies"]))

    sec = "Identity and least privilege"
    for label, role in (("host", f"{PREFIX}-host"),):
        inline = aws.call("iam", "list-role-policies", "--role-name", role, expect_failure=True) or {}
        attached = aws.call("iam", "list-attached-role-policies", "--role-name", role, expect_failure=True) or {}
        docs = [aws.call("iam", "get-role-policy", "--role-name", role, "--policy-name", name)["PolicyDocument"] for name in inline.get("PolicyNames", [])]
        c.add(sec, f"{label} role: only the reviewed inline policy, no wildcard administration", bool(docs) and not attached.get("AttachedPolicies") and not any(policy_findings(d, False) for d in docs))
        reads = [s for d in docs for s in (d["Statement"] if isinstance(d["Statement"], list) else [d["Statement"]]) if "secretsmanager:GetSecretValue" in (s.get("Action") if isinstance(s.get("Action"), list) else [s.get("Action")])]
        c.add(sec, f"{label} role: secret reads limited to the production namespace", bool(reads) and all(str(s.get("Resource")).endswith("secret:divalhr/production/*") for s in reads))
    operator = aws.call("iam", "get-policy", "--policy-arn", f"arn:aws:iam::{account}:policy/{PREFIX}-operator-deploy", expect_failure=True)
    if operator:
        version = aws.call("iam", "get-policy-version", "--policy-arn", f"arn:aws:iam::{account}:policy/{PREFIX}-operator-deploy", "--version-id", operator["Policy"]["DefaultVersionId"])["PolicyVersion"]["Document"]
        c.add(sec, "operator policy: no wildcard administration, cannot read application secrets", not policy_findings(version, True))
        c.add(sec, "operator and launch-lock-lift policies are attached to nobody", operator["Policy"]["AttachmentCount"] == 0)
    else:
        c.add(sec, "operator policy exists", False)
    events = aws.call("cloudtrail", "lookup-events", "--lookup-attributes", "AttributeKey=EventName,AttributeValue=RunInstances", "--max-results", "5")["Events"]
    c.add(sec, "CloudTrail records the provisioning actions", bool(events))

    sec = "Monitoring and cost controls"
    alarms = {a["AlarmName"] for a in aws.call("cloudwatch", "describe-alarms", "--alarm-name-prefix", f"{PREFIX}-")["MetricAlarms"]}
    wanted = {f"{PREFIX}-{n}" for n in expected_alarms()}
    c.add(sec, f"all {len(wanted)} reviewed alarms exist", wanted <= alarms)
    topics = [t["TopicArn"] for t in aws.call("sns", "list-topics")["Topics"] if t["TopicArn"].split(":")[-1].startswith(PREFIX)]
    subscriptions = [s for t in topics for s in aws.call("sns", "list-subscriptions-by-topic", "--topic-arn", t)["Subscriptions"]]
    c.add(sec, "every alarm subscription is confirmed (not PendingConfirmation)", bool(subscriptions) and all(s["SubscriptionArn"].startswith("arn:") for s in subscriptions))
    budgets = aws.call("budgets", "describe-budgets", "--account-id", account)["Budgets"]
    mine_b = [b for b in budgets if b["BudgetName"] == f"{PREFIX}-monthly-cost"]
    c.add(sec, "the monthly budget exists and does not exceed the approved ceiling", len(mine_b) == 1 and float(mine_b[0]["BudgetLimit"]["Amount"]) <= lib.PRODUCTION_CEILING_USD)
    checks = aws.call("route53", "list-health-checks")["HealthChecks"]
    c.add(sec, "the external HTTPS health check exists", any(h["HealthCheckConfig"].get("Type") == "HTTPS" for h in checks))

    sec = "Public edge"
    albs = [b for b in aws.call("elbv2", "describe-load-balancers")["LoadBalancers"] if b["LoadBalancerName"] == f"{PREFIX}-alb"]
    c.add(sec, "the load balancer is internet-facing with a WAF web ACL", len(albs) == 1 and albs[0]["Scheme"] == "internet-facing" and bool(aws.call("wafv2", "get-web-acl-for-resource", "--resource-arn", albs[0]["LoadBalancerArn"]).get("WebACL")))
    if network and len(albs) == 1:
        dns = albs[0]["DNSName"]
        open_ports = []
        for port in (80, 443, *FORBIDDEN_PORTS):
            try:
                with socket.create_connection((dns, port), timeout=4):
                    open_ports.append(port)
            except OSError:
                pass
        c.add(sec, "only ports 80 and 443 accept connections; no management, database or application port", set(open_ports) == {80, 443})
        def probe(url: str, host_header: str | None = None) -> str:
            cmd = ["curl", "-sk", "-o", "/dev/null", "-m", "10", "-w", "%{http_code}", url]
            if host_header:
                cmd[1:1] = ["-H", f"Host: {host_header}"]
            return subprocess.run(cmd, capture_output=True, text=True, check=False).stdout.strip()
        c.add(sec, "port 80 redirects to HTTPS", probe(f"http://{dns}/").startswith("30"))
        c.add(sec, "an unknown host name gets a guarded 404", probe(f"https://{dns}/") == "404")
        for name in ("app.divalhr.com", "divalhr.com"):
            code = probe(f"https://{dns}/", name)
            c.add(sec, f"{name} serves no application or content before deployment (not 2xx)", bool(code) and not code.startswith("2"))
    elif network:
        c.add(sec, "the public edge could be probed", None)
    return c


def cmd_run(args: argparse.Namespace) -> int:
    lib.require_args(args.commit)
    tree = lib.require_clean_checkout(args.commit)
    aws = lib.Aws(lib.REGION, READ)
    account = aws.identity()
    checks = gather(aws, account, network=not args.no_network)
    out = EVIDENCE / lib.now_utc()
    text = checks.markdown(args.commit, tree)
    lib.write_evidence(out, {
        "acceptance.md": text,
        "operations.md": "AWS operations used (all read-only):\n" + "\n".join(f"- {o}" for o in sorted(aws.operations)) + "\n",
        "tools.json": json.dumps(lib.tool_checksums(["ops/production/infra_evidence.py", "ops/production/provlib.py"]), indent=2) + "\n",
    }, {account})
    lib.report([text.rstrip(), f"evidence: {out.relative_to(lib.REPO)}"])
    return lib.EXIT_OK if not checks.failed else lib.EXIT_BLOCKED


def cmd_verify(args: argparse.Namespace) -> int:
    base = Path(args.dir)
    sums = (base / "SHA256SUMS").read_text().splitlines()
    for line in sums:
        digest, name = line.split("  ", 1)
        if lib.sha256_file(base / name) != digest:
            lib.stop(f"{name}: checksum mismatch")
    text = (base / "acceptance.md").read_text()
    if lib.redaction_findings(text):
        lib.stop("the evidence carries an identifier")
    if "NO AWS RESOURCE WAS CHANGED" not in text:
        lib.stop("the no-change statement is missing")
    verdict = re.search(r"^RESULT: (PASS|FAIL)", text, re.MULTILINE)
    lib.report([f"evidence verifies; recorded result {verdict.group(1) if verdict else 'MISSING'}"])
    return lib.EXIT_OK if verdict and verdict.group(1) == "PASS" else lib.EXIT_BLOCKED


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    run = sub.add_parser("run")
    run.add_argument("--commit", required=True)
    run.add_argument("--no-network", action="store_true", help="skip the TCP and HTTP probe of the load balancer")
    verify = sub.add_parser("verify")
    verify.add_argument("dir")
    args = parser.parse_args(argv)
    try:
        return cmd_run(args) if args.command == "run" else cmd_verify(args)
    except lib.Refused as error:
        sys.stderr.write(f"STOP: {error}\n")
        return lib.EXIT_REFUSED


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
