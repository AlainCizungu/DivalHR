#!/usr/bin/env python3
"""OPS-PROD-003 (Issue #243): reads a `terraform show -json` plan and decides whether it may be approved.

Pure functions, no AWS access, no Terraform: they take the plan JSON and return an inventory, the
violations that make a plan unapprovable, and a monthly cost projection. Used by tfplan.py and tested
without cloud credentials (scripts/ops/provisioning.test.mjs).

Violations (any one makes the stage stop, never "warn"):
  - a delete, a replacement, or any action other than a create on the first provisioning;
  - a resource type that is not in expected-resource-types.txt (the merged Terraform's own set);
  - a NAT gateway, an Elastic IP or any other unreviewed recurring-cost type;
  - a projected monthly cost above the architect's ceiling of USD 289.

The prices are recalled public On-Demand list prices (us-east-1, 730 hours) and are NOT verified
against the live price lists: the founder compares the table with the AWS Pricing Calculator before
approving the apply. Each line is rounded to whole dollars exactly as docs/OPS-PRODUCTION-PREFLIGHT.md
section 6 does, so the baseline reproduces its USD 219 to 289.
"""
from __future__ import annotations

import json
import sys
from collections import Counter
from pathlib import Path

HERE = Path(__file__).resolve().parent
CEILING_USD = 289
HOURS = 730
ALWAYS_DENIED = {
    "aws_nat_gateway": "a NAT gateway breaks the deny-by-default egress boundary and adds recurring cost",
    "aws_eip": "an Elastic IP is an unreviewed recurring-cost resource and implies a public address",
    "aws_eip_association": "an Elastic IP is an unreviewed recurring-cost resource",
    "aws_key_pair": "the host has no key pair and no SSH",
}
HOURLY = {"m6i.large": 0.096, "m6i.xlarge": 0.192, "m6i.2xlarge": 0.384}  # USD per hour
ENDPOINT_HOURLY = 0.01
GP3_GB_MONTH = 0.08


def expected_types() -> set[str]:
    path = HERE / "expected-resource-types.txt"
    return {
        line.strip()
        for line in path.read_text().splitlines()
        if line.strip() and not line.startswith("#")
    }


def _resources(plan: dict) -> list[dict]:
    return plan.get("resource_changes", [])


def inventory(plan: dict) -> dict:
    """Counts of resource types by planned action, and the list of addresses (no identifiers)."""
    by_type: Counter[str] = Counter()
    actions: Counter[str] = Counter()
    addresses: list[tuple[str, str]] = []
    for change in _resources(plan):
        acts = change.get("change", {}).get("actions", [])
        label = "+".join(acts) if acts else "none"
        if change.get("mode") == "data":
            continue
        by_type[change["type"]] += 1
        actions[label] += 1
        addresses.append((change["address"], label))
    return {"types": dict(sorted(by_type.items())), "actions": dict(sorted(actions.items())), "addresses": sorted(addresses)}


def violations(plan: dict, first_provisioning: bool = True) -> list[str]:
    found: list[str] = []
    allowed = expected_types()
    for change in _resources(plan):
        if change.get("mode") == "data":
            continue
        kind = change["type"]
        actions = change.get("change", {}).get("actions", [])
        if "delete" in actions:
            found.append(f"DESTROY or replacement planned for {change['address']}")
        elif first_provisioning and actions not in (["create"], ["no-op"], ["read"]):
            found.append(f"a non-create action {'+'.join(actions)} on {change['address']}")
        if kind in ALWAYS_DENIED:
            found.append(f"{kind} is not allowed: {ALWAYS_DENIED[kind]}")
        elif kind not in allowed:
            found.append(f"{kind} is not a reviewed resource type (add it only through a reviewed change)")
    return sorted(set(found))


def _after(plan: dict, kind: str) -> list[dict]:
    return [
        change.get("change", {}).get("after") or {}
        for change in _resources(plan)
        if change.get("type") == kind and change.get("mode") != "data"
    ]


def _count(plan: dict, kind: str) -> int:
    return len(_after(plan, kind))


def _lines(plan: dict) -> tuple[list[tuple[str, int, int, str]], list[str]]:
    """(item, low, high, basis) in whole USD, plus the notes of structural mismatches with the reference shape."""
    notes: list[str] = []
    lines: list[tuple[str, int, int, str]] = []

    hosts = _after(plan, "aws_instance")
    host_cost = 0.0
    for host in hosts:
        itype = host.get("instance_type", "")
        if itype not in HOURLY:
            raise ValueError(f"no reviewed price for instance type {itype!r}")
        host_cost += HOURLY[itype] * HOURS
    lines.append(("EC2 host", round(host_cost), round(host_cost), f"{len(hosts)} host(s), On-Demand, {HOURS} h"))
    if len(hosts) != 1:
        notes.append(f"{len(hosts)} application hosts planned; the reviewed topology has exactly one")

    endpoints = [e for e in _after(plan, "aws_vpc_endpoint") if e.get("vpc_endpoint_type") == "Interface"]
    zones = 0
    for endpoint in endpoints:
        subnets = endpoint.get("subnet_ids")
        zones += len(subnets) if isinstance(subnets, list) and subnets else 1
    fixed = zones * ENDPOINT_HOURLY * HOURS
    lines.append(("Interface VPC endpoints", round(fixed), round(fixed) + 7, f"{len(endpoints)} endpoints in {zones} endpoint-zones, plus data processing up to USD 7"))
    if len(endpoints) != 10:
        notes.append(f"{len(endpoints)} interface endpoints planned; the reviewed design has ten")

    albs = _count(plan, "aws_lb")
    lines.append(("Application Load Balancer", 22 * albs, 35 * albs, "hourly charge plus about one to three load capacity units"))
    lines.append(("ALB public IPv4 addresses", 7 * albs, 7 * albs, "two addresses"))

    acls = _after(plan, "aws_wafv2_web_acl")
    lines.append(("WAF", 11 * len(acls), 14 * len(acls), "one web ACL and six rules, plus requests and logging"))

    gb = sum(
        (block.get("volume_size") or 0)
        for host in hosts
        for block in (host.get("root_block_device") or [])
    ) + sum((volume.get("size") or 0) for volume in _after(plan, "aws_ebs_volume"))
    ebs = round(gb * GP3_GB_MONTH)
    lines.append(("EBS volumes (gp3)", ebs, ebs, f"{gb} GB at USD {GP3_GB_MONTH} per GB-month"))
    snapshots = _count(plan, "aws_dlm_lifecycle_policy")
    lines.append(("EBS snapshots", 5 * snapshots, 20 * snapshots, "daily, 14 kept, incremental"))
    lines.append(("KMS", 2, 4, "the environment key and the state key, plus requests"))
    lines.append(("Secrets Manager (created later, Stage 5A)", 4, 12, "up to about 30 secrets"))
    lines.append(("CloudWatch", 8, 20, "alarms, custom host metrics, log ingestion and storage"))
    lines.append(("Route 53", 4, 4, "hosted zone and one HTTPS health check"))
    lines.append(("ECR", 1, 2, "private repositories, a few GB"))
    lines.append(("S3", 1, 3, "backup, evidence and state buckets, a few GB"))
    lines.append(("Data transfer out", 0, 5, "pilot volume"))
    lines.append(("SES and SNS", 0, 2, "transactional volume of a pilot"))
    return lines, notes


def cost(plan: dict) -> dict:
    lines, notes = _lines(plan)
    low = sum(line[1] for line in lines)
    high = sum(line[2] for line in lines)
    return {
        "lines": [{"item": item, "low": lo, "high": hi, "basis": basis} for item, lo, hi, basis in lines],
        "low": low,
        "high": high,
        "ceiling": CEILING_USD,
        "within_ceiling": high <= CEILING_USD,
        "notes": notes,
        "prices_verified": False,
    }


def cost_markdown(estimate: dict) -> str:
    rows = ["| Item | Low USD | High USD | Basis |", "| --- | ---: | ---: | --- |"]
    for line in estimate["lines"]:
        rows.append(f"| {line['item']} | {line['low']} | {line['high']} | {line['basis']} |")
    rows.append(f"| **Total** | **{estimate['low']}** | **{estimate['high']}** | ceiling USD {estimate['ceiling']} |")
    out = [
        "# Monthly cost projection (planning estimate, not an invoice)",
        "",
        "Prices are recalled On-Demand list prices for us-east-1, 730 hours, NOT verified against the live price",
        "lists. Compare every line with the AWS Pricing Calculator before approving the apply. Excludes tax, a",
        "support plan, the domain registration and engineering time.",
        "",
        *rows,
        "",
        "Principal cost drivers: the ten interface VPC endpoints (the largest fixed item, paid with or without",
        "traffic), the EC2 host, the load balancer and WAF. Charges begin when each resource is created by the",
        "apply: endpoints, the host, the load balancer and its public addresses, the web ACL, EBS volumes, the KMS",
        "keys and the health check start immediately; Secrets Manager charges start at Stage 5A; snapshots, logs,",
        "data transfer and SES are usage-dependent. The budget and its alarms cost nothing (within the free",
        "allowance). No NAT gateway, Elastic IP, database, container-service or other unreviewed recurring item is",
        "in the plan. Leaving the environment locked but running costs the same baseline.",
    ]
    if estimate["notes"]:
        out += ["", "Structural notes:", *[f"- {note}" for note in estimate["notes"]]]
    out += ["", "Verdict: " + ("within the ceiling" if estimate["within_ceiling"] else "ABOVE THE CEILING: stop for a founder decision")]
    return "\n".join(out) + "\n"


def evaluate(plan: dict, first_provisioning: bool = True) -> dict:
    result = {"inventory": inventory(plan), "violations": violations(plan, first_provisioning)}
    try:
        result["cost"] = cost(plan)
    except ValueError as error:
        result["cost"] = None
        result["violations"].append(str(error))
    if result["cost"] and not result["cost"]["within_ceiling"]:
        result["violations"].append(
            f"projected monthly cost USD {result['cost']['high']} exceeds the USD {CEILING_USD} ceiling"
        )
    if result["cost"]:
        for note in result["cost"]["notes"]:
            result["violations"].append(note)
    result["violations"] = sorted(set(result["violations"]))
    return result


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print("usage: planlib.py <plan.json from terraform show -json>")
        return 2
    plan = json.loads(Path(argv[1]).read_text())
    outcome = evaluate(plan)
    print(json.dumps({"violations": outcome["violations"], "actions": outcome["inventory"]["actions"]}, indent=2))
    return 0 if not outcome["violations"] else 3


if __name__ == "__main__":
    sys.exit(main(sys.argv))
