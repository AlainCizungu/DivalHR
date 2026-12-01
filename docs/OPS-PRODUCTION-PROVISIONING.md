# Production provisioning runbook (OPS-PROD-003, Issue #243)

Status: the tooling is merged by the prerequisite pull request of Issue #243. **No AWS resource, image, credential,
DNS change or deployment exists or is authorized by this document.** Each stage below needs its own written,
single-use approval on Issue #243. The launch lock stays CLOSED throughout.

Companion documents: ADR 0048 (topology), ADR 0049 (state, image and provisioning safeguards), `OPS-PRODUCTION.md`,
`OPS-PRODUCTION-PREFLIGHT.md`, `OPS-PRODUCTION-DNS-EMAIL.md`.

## 1. Rules that apply to every stage

- One approval, one run. The approval reference is consumed before the stage starts, whatever its outcome.
- Every approval is bound to the full 40-character commit merged to `origin/main`, its tree and a clean worktree.
- A failed or partial stage is a stop: no retry, import, destroy, recreate or manual edit without a new architecture decision.
- Stop if the projected monthly cost exceeds USD 289, if any destroy or replacement appears, or if an unexpected recurring
  resource or a NAT gateway is introduced. These stops cannot be overridden by a flag.
- Never post secrets, Terraform state, credentials, account ids, ARNs, internal IPs, bucket names, security-group ids or
  hosted-zone ids to GitHub. The tools write redacted evidence and refuse to write a file that carries an identifier.
- No application deployment, image publication, e-mails, users or customer data in this story.

## 2. Execution order (R244-1)

1. **State bootstrap** (`tfstate.py`). 2. **Host image build and verification** (`ami_stage.py`). 3. **Production plan**
(`tfplan.py plan`). 4. **Apply** (`tfplan.py apply`). 5. **Infrastructure evidence** (`infra_evidence.py`). Then DNS,
secrets (5A) and SMTP credentials (5B), each separately approved.

The image stage does not depend on the production stack: it builds on its own temporary substrate (section 4). The plan
cannot run without a verified, fully cleaned image run (`--ami-evidence`), so there is no placeholder image and no
circular dependency.

| Stage | Tool | Approval needed |
| --- | --- | --- |
| 0 State bootstrap | `ops/production/tfstate.py` | state bootstrap approval |
| 0c Host image | `ops/production/ami_stage.py` | host preparation approval |
| 1 Plan | `ops/production/tfplan.py plan` | plan approval (commit, tree, tfvars, backend, state head, image run) |
| 2 Apply | `ops/production/tfplan.py apply` | apply approval (saved plan and its cost estimate) |
| 3 Infrastructure evidence | `ops/production/infra_evidence.py` | none (read-only) |
| 4 DNS | `ops/production/dns-email.sh` (OPS-PROD-002) | DNS approval |
| 5A Secrets | `ops/production/secrets-bootstrap.sh` | secrets approval |
| 5B SMTP credentials | `ops/production/smtp_credentials.py` | SMTP credentials approval |

## 3. Stage 0: state bootstrap

`tfstate.py plan` is read-only and reports every collision. `tfstate.py apply` creates the encrypted, versioned, private S3
state bucket, the DynamoDB lock table and their keys only when every name is absent; any existing resource stops it.
`tfstate.py verify` checks the controls; `tfstate.py backend-config` writes the local, untracked backend file, which the
image stage requires as proof that the bootstrap finished.

## 4. Stage 0c: host image on a temporary build substrate

`ami_stage.py plan` is read-only. `ami_stage.py build --commit SHA --approval REF --base-ami-id ID` (host preparation
approval) does, in `us-east-1`, with every resource tagged `BuildRun=<run>` and recorded one by one in a private inventory:

- creates one VPC with no internet gateway, no NAT gateway and no route out, one private subnet, a builder security group
  with **no inbound rule** and egress only to the endpoint group on 443, an endpoint group, three interface endpoints for
  Session Manager, and one build role (inline policy: only the Session Manager agent actions) with its instance profile;
- downloads and checksum-verifies the pinned artefacts **on the operator's machine** and has Packer upload them through
  Session Manager; the builder has no public IP and no internet path; the base image must be the approved Ubuntu 24.04
  image published by the Ubuntu publisher;
- builds the encrypted image with immutable tags (source commit, tree, tooling checksum, base image);
- launches one test instance from the image on the same substrate and runs `verify-ami.sh` through Session Manager;
  it also checks owner, architecture, encryption, tags and that the image is not shared or public;
- **cleans up after success and after failure**, deleting only the exact identifiers in this run's inventory, after
  re-reading each one's `BuildRun` tag (or the exact run-derived name). There is no broad destroy and no tag-wide sweep.
  It then checks independently that nothing of the run is left.

Any cleanup failure, leftover, or remaining build key pair fails the stage, writes a `BLOCKED` marker, and blocks the
production plan until a new architecture decision removes it. The image is kept; a failed run's image is reported and
never deleted by the tool. The image id stays in the private directory and is never posted. The artefact manifest must be
fully pinned (no `REPLACE_ME`) before a build can start. Billable while it exists: three interface endpoints and two
`t3.large` instances for roughly one to two hours.

### Ephemeral build key pair (R244-2)

Packer's SSH communicator needs a key. It is a Packer-generated, **builder-only ephemeral key pair** with the exact name
`divalhr-prod-build-<run>`. There is no inbound SSH rule (Session Manager is the transport), it is never attached to a
production instance, its private half never enters evidence, and the production host has no key pair. After the build the
tool verifies no key pair named like a build key pair exists, after success and after failure; one that remains fails the
stage and blocks the plan. The image carries no SSH server, no host keys and no authorized keys.

### Artefact pins

`infrastructure/production/ami/provision-manifest.env` pins every artefact of the image: Node.js, AWS CLI v2, the CloudWatch agent,
Docker Engine (static), Docker Compose and the Ubuntu packages that provide git for a base image that lacks it. Each entry has an exact
version, an official versioned https URL and a SHA-256; no URL is a moving "latest". `ops/production/pin_artifacts.py` proposes the
manifest from the vendors' own sources on a machine with internet access and prints a provenance table:

- **Vendor-confirmed:** Node.js (the Node.js project's `SHASUMS256.txt`), Docker Compose (its published `.sha256`) and the Ubuntu packages
  (the checksums of the signed Ubuntu snapshot `Packages` index for one timestamp).
- **First-use:** AWS CLI, the CloudWatch agent and the Docker static tarball publish no checksum file, so their hashes are measurements
  that a reviewer repeats on a second machine before approving the pins.

The stage downloads and verifies the artefacts on the operator's machine, and the builder verifies every uploaded file again. Updating a pin
is a reviewed change. The Ubuntu package files are installed only when the base image lacks git, python3, curl or openssl, and the image
verification proves the result.

## 5. Stage 1: plan approval

`tfplan.py plan --ami-evidence ami-evidence/<run>` validates the operator inputs (the `ami_id` must be the verified image),
runs Terraform 1.9.8 against the remote state, saves the plan and writes redacted evidence: inventory, versions, plan
checksum, cost projection and verdict. It never applies. The approval binds: commit, tree, tfvars checksum, **backend
config checksum, a hash of the remote-state identity (bucket, key, region, lock table) and the state lineage (hash) and
serial observed at plan time (R244-3)**, the image run, the saved plan and the cost estimate. The plan is unapprovable on
any destroy, replacement, non-create action, unreviewed resource type, NAT gateway, Elastic IP, key pair, or a projected
cost above USD 289. Prices are recalled list prices: compare with the AWS Pricing Calculator before approving.

## 6. Stage 2: apply approval

`tfplan.py apply` first re-checks, read-only and **before it consumes the apply approval**, that the image evidence is
unchanged, the backend config checksum and state identity match, the initialized backend is the same, and the current state
lineage and serial equal those of the plan. Any difference refuses. It then applies exactly the saved plan once. There is no
`-auto-approve`, `-target` or `-replace`. Terraform's own stale-plan check still applies. If Terraform fails midway the tool
keeps the state and evidence and stops: recovery is a new architecture decision, never a retry. Backend identifiers and
state never appear in postable evidence.

## 7. Stage 3: infrastructure evidence

`infra_evidence.py run --commit SHA` performs read-only checks on a fixed allow-list of describe, get, list and lookup
operations and writes `infra-evidence/<time>/acceptance.md` with `SHA256SUMS`: no public host address, no key pair, IMDSv2,
Session Manager reachability, security-group and endpoint boundaries, no NAT gateway, deny-by-default routing, flow logs,
encryption and key rotation, bucket controls, empty ECR repositories, least-privilege roles, CloudTrail, alarms and confirmed
subscription, the budget, and a probe of the public edge (only 80 and 443, nothing served). An undecidable check is UNKNOWN
and fails the run. The launch lock must read CLOSED.

## 8. Stages 4 to 5B

DNS, secrets and SMTP credentials are separate approvals and are not combined with the apply. The SMTP credential is created by
a script (not Terraform) so the access-key secret never enters Terraform state; the password is derived in memory and stored
straight into Secrets Manager. LAUNCH-003 (Issue #242) owns everything after Stage 5B.

## 9. Operator inputs and evidence

The operator keeps a local, untracked tfvars file with the issued certificate, the verified image id, two availability zones,
the monitored alarm address and `manage_dns = false`. Outputs under `tfstate-evidence/`, `ami-evidence/`, `tfplan-evidence/`,
`smtp-evidence/` and `infra-evidence/` are git-ignored. Post only the redacted `evidence/` files and their `SHA256SUMS`;
the `private/` directories hold identifiers and never leave the machine.
