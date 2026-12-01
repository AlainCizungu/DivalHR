# ADR 0049: production state, image and provisioning safeguards

Status: accepted (architecture decision on Issue #243; amended by the review R244-1 to R244-3). Date: 2026-12.

## Context

ADR 0048 fixed the controlled-pilot topology and LAUNCH-002 merged its Terraform without applying it. OPS-PROD-003 provisions
that foundation. Terraform 1.9.8 is pinned in CI. The stack had no remote state, no locking, no exact-plan apply, no cost guard,
no secure SMTP-credential tooling, no infrastructure evidence tool and no reproducible host image.

## Decision

1. **State.** Encrypted, versioned, private S3 state with a DynamoDB lock table, each with its own customer-managed key,
   compatible with Terraform 1.9.8. No Terraform upgrade. The backend block is partial; names are supplied by a local,
   untracked `-backend-config` file. The bootstrap is a script that refuses on any collision.
2. **Order (R244-1).** State bootstrap, then the host image, then the production plan. The image is built on its own
   temporary, isolated substrate (a VPC with no internet gateway, NAT or route out; a builder with no public IP and no
   inbound rule; Session Manager only; an inline build role limited to the agent actions; an encrypted image). Every
   resource is inventoried one by one and removed by exact identifier after success or failure; a cleanup failure,
   leftover or remaining key pair blocks the plan. The plan requires the verified, cleaned image evidence. No placeholder
   image and no dependency on the production foundation, a default VPC or a manual console step.
3. **Ephemeral key pair (R244-2).** Packer's SSH communicator needs a key. It is a Packer-generated, builder-only
   ephemeral key pair with an exact run-derived name, no inbound SSH rule, never attached to a production instance,
   deleted by Packer and re-verified absent by the tool after success and failure. The production host has no key pair.
4. **Plan binding (R244-3).** The saved plan is bound to commit, tree, tfvars, saved plan, cost estimate, tooling, versions,
   the backend config checksum, a hash of the remote-state identity, the state lineage (hash) and serial observed at plan
   time, and the image run. Apply re-checks them read-only before consuming its approval; Terraform's stale-plan check
   still applies. Backend identifiers and state never enter postable evidence.
5. **Plans.** A plan is saved, inspected as JSON and applied as that exact file. Approvals are separate and single use.
   No `-auto-approve`, `-target`, `-replace` or destroy.
6. **Cost.** A monthly budget with actual and forecast notifications, capped at USD 289 by a variable validation. The plan
   verdict stops above USD 289, on any destroy or replacement, on a resource type outside the reviewed allow-list, or on a
   NAT gateway, Elastic IP or key pair.
7. **SMTP credentials.** Created by a script outside Terraform, derived in memory, stored directly in Secrets Manager.
8. **Evidence.** A read-only acceptance tool on a fixed allow-list of read operations, with redaction by construction and a
   scan that refuses to write an identifier.

## Consequences

- No AWS resource, image, credential, DNS change or deployment is authorized by this decision.
- The image build is billable while it runs (three interface endpoints and two instances for about an hour or two) and
  needs its own approval; the substrate does not outlive the run.
- The builder has no internet path, so the operator's machine fetches and verifies the pinned artefacts and the base image
  must supply git, python3, curl and openssl or the pinned local package bundle must.
- Pricing in the projection is recalled, not live; the founder compares it before approving an apply.
- CI cannot run `terraform plan` or a Packer build (no credentials), so plan-time and build-time rules are tested with
  fixtures and fakes.
- A failed stage is a stop that needs a new decision; the tools do not self-heal.
