#!/usr/bin/env python3
"""OPS-PROD-003 (Issue #243, Stages 1 and 2): the saved-plan and exact-plan-apply workflow of the production stack.

  tfplan.py plan  --commit SHA --tfvars FILE --approval REF --ami-evidence DIR [--tfvars-sha256 SHA] [--backend-config FILE]
  tfplan.py apply --commit SHA --tfvars FILE --approval REF --run DIR --ami-evidence DIR [--backend-config FILE]
                  --plan-sha256 SHA --cost-sha256 SHA --tfvars-sha256 SHA

`plan` (needs the plan approval) saves a Terraform plan against the remote state and writes redacted
evidence: the resource inventory, the Terraform and provider versions, the plan checksum, the cost projection
and the verdict. It never applies. `apply` (needs a SEPARATE approval of that saved plan and its cost estimate)
applies exactly that file, once, and nothing else.

Order (R244-1): state bootstrap -> verified host image (ami_stage.py) -> THIS plan. `plan` refuses without a fully verified,
fully cleaned image run and while any image run is BLOCKED. The plan is also bound to the backend config checksum, the
remote-state identity (as a hash) and the state lineage and serial observed at plan time (R244-3); `apply` re-checks all
of them read-only BEFORE it consumes its approval.

Stop conditions, enforced here and never overridable by a flag:
  - the checkout is not the approved, merged, clean commit; the tfvars file differs from the approved checksum;
  - any delete or replacement, any non-create action, any resource type outside expected-resource-types.txt,
    a NAT gateway or Elastic IP, or a projected monthly cost above USD 289 (planlib.py);
  - at apply, the saved plan, its cost estimate or the tfvars file differ from the approved checksums, or
    the plan no longer satisfies the rules above;
  - Terraform fails at any point: a failed or partial apply keeps state and evidence and STOPS. The tool never
    retries, imports, destroys, recreates or edits a resource.

Each approval reference is consumed before its stage starts and cannot be used twice. Sensitive material
(the binary plan, the plan JSON, the plan text, the outputs) stays in a private (0700) directory and is never
part of the redacted evidence that may be posted. Exit codes: 0 ok; 3 blockers; 2 refused or failed; 4 redaction failed.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import ami_stage  # noqa: E402
import planlib  # noqa: E402
import provlib as lib  # noqa: E402

TF_SRC = lib.REPO / "infrastructure/production/terraform"
EVIDENCE = lib.REPO / "tfplan-evidence"
LEDGER = EVIDENCE / "approvals"
DEFAULT_BACKEND = lib.REPO / "tfstate-evidence/backend/production.s3.tfbackend"
TOOLS = [
    "ops/production/tfplan.py", "ops/production/planlib.py", "ops/production/provlib.py", "ops/production/ami_stage.py",
    "ops/production/expected-resource-types.txt", "infrastructure/production/terraform/.terraform.lock.hcl",
]
LAUNCH_LOCK = "/divalhr/production/launch-lock"
READ = {("sts", "get-caller-identity"), ("ssm", "get-parameter"), ("dynamodb", "describe-table"), ("s3api", "head-bucket")}
TF_VERSION = re.compile(r"^1\.9\.(\d+)$")
PLACEHOLDER = re.compile(r"REPLACE", re.IGNORECASE)


def quoted(text: str, key: str) -> str | None:
    match = re.search(rf'^\s*{re.escape(key)}\s*=\s*"([^"]*)"', text, re.MULTILINE)
    return match.group(1) if match else None


def check_inputs(text: str) -> list[str]:
    """The operator inputs that must be real before anything is planned. Returns the problems."""
    problems = []
    if PLACEHOLDER.search(text):
        problems.append("a placeholder is still present")
    if quoted(text, "region") != lib.REGION:
        problems.append(f"region must equal {lib.REGION}")
    zones = re.search(r"^\s*availability_zones\s*=\s*\[([^\]]*)\]", text, re.MULTILINE)
    if not zones or len(re.findall(r'"[^"]+"', zones.group(1))) != 2:
        problems.append("availability_zones needs exactly two zones")
    if not (quoted(text, "ami_id") or "").startswith("ami-"):
        problems.append("ami_id must be a verified image id")
    if not (quoted(text, "certificate_arn") or "").startswith(f"arn:aws:acm:{lib.REGION}:"):
        problems.append("certificate_arn must be the issued certificate")
    if not re.search(r"^\s*manage_dns\s*=\s*false\b", text, re.MULTILINE):
        problems.append("manage_dns must be false (DNS aliases are a separate approval)")
    if not quoted(text, "alarm_email"):
        problems.append("alarm_email is required")
    budget = re.search(r"^\s*monthly_budget_usd\s*=\s*(\d+)", text, re.MULTILINE)
    if budget and int(budget.group(1)) > lib.PRODUCTION_CEILING_USD:
        problems.append(f"monthly_budget_usd must not exceed {lib.PRODUCTION_CEILING_USD}")
    if re.search(r"^\s*name_prefix\s*=", text, re.MULTILINE):
        problems.append("name_prefix is not an operator input of this story")
    return problems


BACKEND_KEYS = ("bucket", "key", "region", "dynamodb_table")


def backend_binding(text: str) -> dict:
    """R244-3: the backend file checksum and a hash of the remote-state identity. Identifiers never enter postable evidence."""
    values = [quoted(text, k) or "" for k in BACKEND_KEYS]
    if not all(values):
        lib.stop("the backend config lacks bucket, key, region or dynamodb_table")
    if quoted(text, "region") != lib.REGION:
        lib.stop(f"the backend region must equal {lib.REGION}")
    return {"backend_sha256": lib.sha256_text(text), "state_identity_sha256": lib.sha256_text("|".join(values))}


def state_head(raw: str) -> dict:
    """The lineage (as a hash) and serial of the remote state, from `terraform state pull`. Empty means no state yet."""
    if not raw.strip():
        return {"lineage_sha256": lib.sha256_text("no-state"), "serial": 0}
    state = json.loads(raw)
    return {"lineage_sha256": lib.sha256_text(str(state.get("lineage", ""))), "serial": int(state.get("serial", 0))}


def binding_problems(approved: dict, current: dict) -> list[str]:
    """What differs between the reviewed plan's backend and starting state and the world now. Empty means it still matches."""
    fields = (("backend_sha256", "the backend configuration"), ("state_identity_sha256", "the remote state identity"),
              ("lineage_sha256", "the state lineage"), ("serial", "the state serial"))
    return [f"{label} differs from the reviewed plan" for key, label in fields if approved.get(key) != current.get(key)]


def initialized_identity(work: Path) -> str:
    """The identity the working directory was actually initialized against (.terraform/terraform.tfstate)."""
    data = json.loads((work / ".terraform" / "terraform.tfstate").read_text())
    config = data.get("backend", {}).get("config", {})
    return lib.sha256_text("|".join(str(config.get(k) or "") for k in BACKEND_KEYS))


def terraform_env() -> dict:
    for name in os.environ:
        if name.startswith("TF_VAR_") or name.startswith("TF_CLI_ARGS") or name in ("TF_DATA_DIR", "TF_WORKSPACE"):
            lib.stop(f"{name} is set; refusing a plan that depends on the environment")
    return dict(os.environ, TF_IN_AUTOMATION="1", TF_INPUT="0", CHECKPOINT_DISABLE="1", AWS_PAGER="",
                AWS_REGION=lib.REGION, AWS_DEFAULT_REGION=lib.REGION)


def tf(args: list[str], cwd: Path, log: Path | None = None) -> str:
    result = subprocess.run(["terraform", *args], cwd=cwd, capture_output=True, text=True, env=terraform_env(), check=False)
    if log is not None:
        with open(log, "a") as handle:
            handle.write(f"$ terraform {args[0]}\n{result.stdout}\n{result.stderr}\n")
    if result.returncode != 0:
        # Terraform output carries identifiers: it goes to the private log, never to the terminal.
        lib.stop(f"terraform {args[0]} failed (exit {result.returncode}); see the private log")
    return result.stdout


def versions(cwd: Path, log: Path) -> dict:
    info = json.loads(tf(["version", "-json"], cwd, log))
    match = TF_VERSION.match(info["terraform_version"])
    if not match or int(match.group(1)) < 8:
        lib.stop("Terraform 1.9.8 or a later 1.9 patch is required (the version pinned by CI)")
    return {"terraform": info["terraform_version"], "providers": info.get("provider_selections", {})}


def cmd_plan(args: argparse.Namespace) -> int:
    tfvars = Path(args.tfvars).resolve()
    if not tfvars.is_file():
        lib.stop("no such tfvars file")
    problems = check_inputs(tfvars.read_text())
    if problems:
        lib.report(["NOT RUN: operator inputs: " + "; ".join(problems)])
        return lib.EXIT_BLOCKED
    tfvars_sha = lib.sha256_file(tfvars)
    if args.tfvars_sha256 and args.tfvars_sha256 != tfvars_sha:
        lib.stop("the tfvars file does not match the approved checksum")
    backend = Path(args.backend_config or DEFAULT_BACKEND)
    if not backend.is_file():
        lib.stop("no backend config: run tfstate.py backend-config after the state bootstrap")
    tree = lib.require_clean_checkout(args.commit)
    ami_id, ami_result = ami_stage.verified_ami(Path(args.ami_evidence).resolve())
    if quoted(tfvars.read_text(), "ami_id") != ami_id:
        lib.stop("ami_id in the tfvars is not the verified, cleaned image of the AMI evidence")
    ami_bind = {"ami_run": ami_result["run"], "ami_evidence_sha256": lib.sha256_file(Path(args.ami_evidence).resolve() / "evidence" / "image.md")}
    backend_text = backend.read_text()
    backend_bind = backend_binding(backend_text)
    aws = lib.Aws(lib.REGION, READ)
    aws.identity()
    run = lib.now_utc()
    lib.consume_approval(LEDGER, "tfplan-plan", args.approval, {"commit": args.commit, "tree": tree, "tfvars_sha256": tfvars_sha})
    base = lib.private_dir(EVIDENCE / run)
    private = lib.private_dir(base / "private")
    work = private / "work"
    log = private / "terraform.log"
    shutil.copytree(TF_SRC, work, ignore=shutil.ignore_patterns(".terraform", "*.tfstate*", "*.tfvars", "*.tfplan"))
    shutil.copy(tfvars, private / "plan.tfvars")
    tf(["init", "-input=false", "-lockfile=readonly", f"-backend-config={backend}"], work, log)
    ver = versions(work, log)
    if initialized_identity(work) != backend_bind["state_identity_sha256"]:
        lib.stop("the initialized backend differs from the backend config file")
    head = state_head(tf(["state", "pull"], work, log))
    (private / "start-state.json").write_text(json.dumps(head))
    os.chmod(private / "start-state.json", 0o600)
    plan_path = private / "plan.tfplan"
    tf(["plan", "-input=false", "-lock=true", "-lock-timeout=60s", f"-var-file={private / 'plan.tfvars'}", f"-out={plan_path}"], work, log)
    plan_json = json.loads(tf(["show", "-json", str(plan_path)], work, log))
    (private / "plan.json").write_text(json.dumps(plan_json))
    (private / "plan.txt").write_text(tf(["show", "-no-color", str(plan_path)], work, log))
    for name in ("plan.tfplan", "plan.json", "plan.txt"):
        os.chmod(private / name, 0o600)
    plan_sha = lib.sha256_file(plan_path)
    outcome = planlib.evaluate(plan_json, first_provisioning=True)
    inv = outcome["inventory"]
    cost_md = planlib.cost_markdown(outcome["cost"]) if outcome["cost"] else "# Cost projection unavailable\n"
    counts = inv["actions"]
    summary = f"Plan: {counts.get('create', 0)} to add, {sum(v for k, v in counts.items() if k not in ('create', 'no-op', 'read'))} to change or destroy"
    inventory_md = "\n".join([
        "# Plan inventory (addresses only; no identifiers)",
        f"commit {args.commit}", f"tree {tree}", f"tfvars sha256 {tfvars_sha}", f"saved plan sha256 {plan_sha}",
        f"backend config sha256 {backend_bind['backend_sha256']}", f"state identity sha256 {backend_bind['state_identity_sha256']}",
        f"state lineage sha256 {head['lineage_sha256']}", f"state serial at plan {head['serial']}",
        f"image run {ami_bind['ami_run']} (evidence sha256 {ami_bind['ami_evidence_sha256']})",
        f"terraform {ver['terraform']}", *[f"provider {name} {value}" for name, value in sorted(ver["providers"].items())],
        "", summary, "", "| Resource type | Count |", "| --- | ---: |",
        *[f"| {kind} | {count} |" for kind, count in inv["types"].items()],
        "", "Actions: " + ", ".join(f"{k}={v}" for k, v in inv["actions"].items()),
        "", "Addresses:", *[f"- {address} ({action})" for address, action in inv["addresses"]],
    ]) + "\n"
    verdict = {"approvable": not outcome["violations"], "violations": outcome["violations"], "summary": summary}
    binding = {
        "commit": args.commit, "tree": tree, "tfvars_sha256": tfvars_sha, "plan_sha256": plan_sha,
        "cost_sha256": lib.sha256_text(cost_md), "terraform": ver["terraform"], "providers": ver["providers"],
        "tools": lib.tool_checksums(TOOLS), "verdict": verdict,
        **backend_bind, **head, **ami_bind,
    }
    lib.write_evidence(base / "evidence", {
        "inventory.md": inventory_md, "cost.md": cost_md,
        "binding.json": json.dumps(binding, indent=2, sort_keys=True) + "\n",
        "verdict.md": ("# Verdict: " + ("APPROVABLE" if verdict["approvable"] else "NOT APPROVABLE") + "\n\n" + "\n".join(f"- {v}" for v in outcome["violations"]) + "\nNO AWS RESOURCE WAS CHANGED\n"),
    })
    lib.report([
        summary, f"saved plan sha256 {plan_sha}", f"cost sha256 {binding['cost_sha256']}",
        f"projected monthly cost USD {outcome['cost']['low']} to {outcome['cost']['high']} (ceiling {lib.PRODUCTION_CEILING_USD})" if outcome["cost"] else "cost unavailable",
        "verdict: " + ("APPROVABLE" if verdict["approvable"] else "NOT APPROVABLE: " + "; ".join(outcome["violations"])),
        f"run: {base.relative_to(lib.REPO)} (redacted evidence in evidence/, sensitive files in private/: never post them)",
        "NO AWS RESOURCE WAS CHANGED",
    ])
    return lib.EXIT_OK if verdict["approvable"] else lib.EXIT_BLOCKED


def cmd_apply(args: argparse.Namespace) -> int:
    run = Path(args.run).resolve()
    private, evidence = run / "private", run / "evidence"
    for need in (private / "plan.tfplan", evidence / "binding.json", evidence / "cost.md"):
        if not need.is_file():
            lib.stop("the plan run directory is incomplete")
    binding = json.loads((evidence / "binding.json").read_text())
    tree = lib.require_clean_checkout(args.commit)
    tfvars = Path(args.tfvars).resolve()
    if not tfvars.is_file():
        lib.stop("no such tfvars file")
    tfvars_sha = lib.sha256_file(tfvars)
    plan_sha = lib.sha256_file(private / "plan.tfplan")
    cost_sha = lib.sha256_file(evidence / "cost.md")
    expected = {
        "commit": (binding["commit"], args.commit), "tree": (binding["tree"], tree),
        "tfvars_sha256": (binding["tfvars_sha256"], tfvars_sha), "plan_sha256": (binding["plan_sha256"], plan_sha),
        "cost_sha256": (binding["cost_sha256"], cost_sha),
    }
    for name, (recorded, actual) in expected.items():
        if recorded != actual:
            lib.stop(f"{name} differs from the reviewed plan; a changed plan needs a new approval")
    if args.tfvars_sha256 != tfvars_sha or args.plan_sha256 != plan_sha or args.cost_sha256 != cost_sha:
        lib.stop("the approved checksums (tfvars, saved plan, cost estimate) do not match the files")
    if not binding["verdict"]["approvable"]:
        lib.stop("the saved plan was not approvable")
    for path, recorded in binding["tools"].items():
        if lib.sha256_file(lib.REPO / path) != recorded:
            lib.stop(f"the tool {path} changed since the plan")
    aws = lib.Aws(lib.REGION, READ)
    aws.identity()
    work, log = private / "work", private / "terraform.log"
    if not work.is_dir():
        lib.stop("the plan working directory is missing")
    # R244-1: the verified, cleaned image of the plan is still the verified image.
    ami_id, ami_result = ami_stage.verified_ami(Path(args.ami_evidence).resolve())
    if ami_result["run"] != binding.get("ami_run") or lib.sha256_file(Path(args.ami_evidence).resolve() / "evidence" / "image.md") != binding.get("ami_evidence_sha256"):
        lib.stop("the image evidence differs from the reviewed plan")
    ver = versions(work, log)
    if ver["terraform"] != binding["terraform"] or ver["providers"] != binding["providers"]:
        lib.stop("the Terraform or provider versions differ from the plan")
    plan_json = json.loads(tf(["show", "-json", str(private / "plan.tfplan")], work, log))
    outcome = planlib.evaluate(plan_json, first_provisioning=True)
    if outcome["violations"]:
        lib.stop("the saved plan no longer satisfies the stop conditions: " + "; ".join(outcome["violations"]))
    # R244-3: read-only pre-apply check of the backend binding and the CURRENT state lineage and serial. Any difference
    # refuses here, before the single-use apply approval is consumed. Terraform's own stale-plan check still applies.
    backend_file = Path(args.backend_config or DEFAULT_BACKEND)
    if not backend_file.is_file():
        lib.stop("no backend config")
    current = {**backend_binding(backend_file.read_text()), **state_head(tf(["state", "pull"], work, log))}
    mismatches = binding_problems(binding, current)
    if initialized_identity(work) != binding.get("state_identity_sha256"):
        mismatches.append("the initialized backend differs from the reviewed plan")
    if mismatches:
        lib.stop("; ".join(mismatches) + "; a changed backend or state needs a new plan and approval")
    lib.consume_approval(LEDGER, "tfplan-apply", args.approval, {"commit": args.commit, "tree": tree, "plan_sha256": plan_sha, "cost_sha256": args.cost_sha256})
    try:
        tf(["apply", "-input=false", "-lock=true", "-lock-timeout=60s", str(private / "plan.tfplan")], work, log)
    except lib.Refused as error:
        lib.report([f"STOP: {error}", "State and evidence are kept. Do not retry, import, destroy, recreate or edit anything:",
                    "inspect read-only and ask the architect for a decision."])
        return lib.EXIT_REFUSED
    state = json.loads(tf(["state", "pull"], work, log))
    serial = state.get("serial")
    in_state = {a for a in tf(["state", "list"], work, log).split() if not a.startswith("data.")}
    planned = {c["address"] for c in plan_json.get("resource_changes", []) if c.get("mode") != "data" and c["change"]["actions"] == ["create"]}
    unplanned, missing = sorted(in_state - planned), sorted(planned - in_state)
    outputs_json = tf(["output", "-json"], work, log)
    (private / "outputs.json").write_text(outputs_json)
    os.chmod(private / "outputs.json", 0o600)
    lock = aws.call("ssm", "get-parameter", "--name", LAUNCH_LOCK)["Parameter"]["Value"]
    lines = [
        "# Apply result (redacted)", f"commit {args.commit}", f"tree {tree}", f"saved plan sha256 {plan_sha}",
        f"state serial {serial}", f"resources in state {len(in_state)} of {len(planned)} planned",
        f"unplanned resources: {len(unplanned)}", f"missing planned resources: {len(missing)}",
        f"outputs: {', '.join(sorted(json.loads(outputs_json)))} (sha256 {lib.sha256_text(outputs_json)})",
        f"launch lock: {lock}",
        "Not done in this stage: no image published, no application deployed, no secret or SMTP credential created, no DNS change, no e-mail sent.",
    ]
    ok = not unplanned and not missing and lock == "CLOSED"
    lines.append("RESULT: " + ("APPLIED AS PLANNED" if ok else "APPLIED WITH A MISMATCH: STOP AND INSPECT READ-ONLY"))
    lib.write_evidence(run / "evidence-apply", {"apply.md": "\n".join(lines) + "\n"})
    lib.report(lines)
    return lib.EXIT_OK if ok else lib.EXIT_BLOCKED


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("command", choices=["plan", "apply"])
    parser.add_argument("--commit", required=True)
    parser.add_argument("--tfvars", required=True)
    parser.add_argument("--approval", required=True)
    parser.add_argument("--tfvars-sha256")
    parser.add_argument("--backend-config")
    parser.add_argument("--ami-evidence", required=True, help="the verified image run directory (ami-evidence/<run>)")
    parser.add_argument("--run")
    parser.add_argument("--plan-sha256")
    parser.add_argument("--cost-sha256")
    args = parser.parse_args(argv)
    try:
        lib.require_args(args.commit, args.approval)
        if args.command == "apply":
            for name in ("run", "plan_sha256", "cost_sha256", "tfvars_sha256"):
                if not getattr(args, name):
                    lib.stop(f"apply needs --{name.replace('_', '-')}")
            if not (lib.SHA_256.match(args.plan_sha256) and lib.SHA_256.match(args.cost_sha256) and lib.SHA_256.match(args.tfvars_sha256)):
                lib.stop("the checksums must be 64 hexadecimal characters")
            return cmd_apply(args)
        return cmd_plan(args)
    except lib.Refused as error:
        sys.stderr.write(f"STOP: {error}\n")
        return lib.EXIT_REFUSED


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
