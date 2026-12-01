// OPS-PROD-003 (Issue #243, review R244-1 to R244-3): the host image stage, its cleanup, the ephemeral key pair, the stage
// order, and the plan binding of the backend and the starting state. No AWS, no Terraform, no network: the AWS wrapper is
// replaced by a recording fake and the plan binding is exercised through its pure functions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const tools = join(root, 'ops/production');
const read = (p) => readFileSync(join(root, p), 'utf8');

function py(code, input) {
  const out = execFileSync(
    'python3',
    ['-I', '-c', `import sys, json\nsys.path.insert(0, ${JSON.stringify(tools)})\n${code}`],
    { input: input === undefined ? undefined : JSON.stringify(input), encoding: 'utf8' },
  );
  return JSON.parse(out);
}

const FAKE = `
import ami_stage as a, provlib as lib, tempfile, pathlib
class Fake:
    """Records every call. Delete calls fail for the services listed in fail_on."""
    def __init__(self, tags, fail_on=()):
        self.calls, self.tags, self.fail_on = [], tags, set(fail_on)
    def call(self, service, op, *args, expect_failure=False, text=False):
        self.calls.append((service, op, args))
        if op in self.fail_on:
            raise lib.Refused(op + " failed")
        if op == "describe-tags":
            rid = args[1].split("=")[2]
            return {"Tags": [{"Key": "BuildRun", "Value": self.tags[rid]}] if rid in self.tags else []}
        if op == "describe-vpc-endpoints":
            return {"VpcEndpoints": []}
        return {}
def make(items, run):
    d = pathlib.Path(tempfile.mkdtemp())
    inv = a.Inventory(d / "inventory.json")
    for kind, rid in items:
        inv.add(kind, rid)
    return d, inv
RUN = "ami-20261201T120000Z"
OTHER = "ami-20261130T010101Z"
`;

test('stage order: the image stage needs the state bootstrap and never the production stack; the plan needs the verified image', () => {
  const ami = read('ops/production/ami_stage.py');
  assert.match(
    ami,
    /BACKEND\.is_file\(\)/,
    'the image stage requires the finished state bootstrap',
  );
  assert.doesNotMatch(
    ami,
    /import tfplan|tfplan-evidence|infrastructure\/production\/terraform/,
    'no dependency on the production stack',
  );
  const hcl = read('infrastructure/production/ami/production-host.pkr.hcl');
  assert.doesNotMatch(
    hcl,
    /divalhr-prod-(vpc|alb|data)|data\.aws_|kms_key_id/,
    'the image definition names no production resource',
  );
  const tfDir = join(root, 'infrastructure/production/terraform');
  for (const f of readdirSync(tfDir).filter((n) => n.endsWith('.tf'))) {
    assert.doesNotMatch(
      readFileSync(join(tfDir, f), 'utf8'),
      /ami-evidence|ami_stage/,
      `${f} must not depend on the image stage`,
    );
  }
  const plan = read('ops/production/tfplan.py');
  const gate = plan.indexOf('ami_stage.verified_ami(');
  const consume = plan.indexOf('lib.consume_approval(LEDGER, "tfplan-plan"');
  assert.ok(gate > 0 && consume > gate, 'the image gate precedes consuming the plan approval');
});

test('the plan is refused unless the image run passed, was fully cleaned, left no key pair and no run is BLOCKED', () => {
  const out = py(
    `import json as j, os
${FAKE}
def run(result, blocked=False):
    d = pathlib.Path(tempfile.mkdtemp())
    (d / RUN / "private").mkdir(parents=True)
    (d / RUN / "private" / "result.json").write_text(j.dumps(result))
    if blocked:
        (d / OTHER).mkdir()
        (d / OTHER / "BLOCKED").write_text("x")
    try:
        return a.verified_ami(d / RUN, d)[0]
    except lib.Refused:
        return "refused"
good = {"run": RUN, "status": "PASS", "ami_id": "ami-0123456789abcdef0", "cleanup_failures": [], "leftovers": [], "keypairs_remaining": [], "image_findings": [], "verify": {"pass": 20, "fail": 0}}
print(j.dumps({
  "good": run(good),
  "fail": run({**good, "status": "FAIL"}),
  "cleanup": run({**good, "cleanup_failures": ["vpc: deletion failed"]}),
  "leftover": run({**good, "leftovers": ["the build VPC still exists"]}),
  "keypair": run({**good, "keypairs_remaining": ["k"]}),
  "findings": run({**good, "image_findings": ["an image snapshot is not encrypted"]}),
  "verifyfail": run({**good, "verify": {"pass": 19, "fail": 1}}),
  "blocked": run(good, True),
  "noimage": run({**good, "ami_id": ""}),
}))`,
  );
  assert.deepEqual(out, {
    good: 'ami-0123456789abcdef0',
    fail: 'refused',
    cleanup: 'refused',
    leftover: 'refused',
    keypair: 'refused',
    findings: 'refused',
    verifyfail: 'refused',
    blocked: 'refused',
    noimage: 'refused',
  });
});

test('cleanup deletes only inventoried identifiers of this run, in reverse creation order, and refuses a resource of another run', () => {
  const out = py(
    `${FAKE}
d, inv = make([("vpc", "vpc-0aaa1111"), ("subnet", "subnet-0bbb2222"), ("sg-builder", "sg-0ccc3333"), ("endpoint", "vpce-0ddd4444"), ("test-instance", "i-0eee5555"), ("sg-endpoints", "sg-0fff6666")], RUN)
fake = Fake({"vpc-0aaa1111": RUN, "subnet-0bbb2222": RUN, "sg-0ccc3333": RUN, "vpce-0ddd4444": RUN, "i-0eee5555": RUN, "sg-0fff6666": OTHER})
failures = a.cleanup(fake, inv, RUN, sleep=lambda s: None, attempts=2)
targets = [args[1] for (svc, op, args) in fake.calls if op.startswith(("delete", "terminate"))]
print(json.dumps({"failures": failures, "targets": targets, "remaining": [i["id"] for i in inv.remaining()]}))`,
  );
  assert.deepEqual(out.targets, [
    'i-0eee5555',
    'vpce-0ddd4444',
    'sg-0ccc3333',
    'subnet-0bbb2222',
    'vpc-0aaa1111',
  ]);
  assert.ok(
    !out.targets.includes('sg-0fff6666'),
    'a resource tagged with another run is never deleted',
  );
  assert.deepEqual(out.remaining, ['sg-0fff6666']);
  assert.equal(out.failures.length, 1);
  assert.match(out.failures[0], /not tagged with this run/);
});

test('cleanup never issues a call for an identifier that is not in the inventory, and has no broad delete', () => {
  const out = py(
    `${FAKE}
d, inv = make([("vpc", "vpc-0aaa1111")], RUN)
fake = Fake({"vpc-0aaa1111": RUN, "vpc-0zzz9999": RUN})
a.cleanup(fake, inv, RUN, sleep=lambda s: None, attempts=1)
print(json.dumps([" ".join(map(str, args)) for (svc, op, args) in fake.calls]))`,
  );
  assert.ok(out.every((c) => !c.includes('vpc-0zzz9999')));
  const src = read('ops/production/ami_stage.py');
  assert.doesNotMatch(
    src,
    /delete-vpc.*--filters|terraform destroy|rm -rf \//,
    'no filter-wide delete',
  );
});

test('a cleanup failure is reported, the resource stays in the inventory, and the run can never verify', () => {
  const out = py(
    `${FAKE}
d, inv = make([("vpc", "vpc-0aaa1111"), ("subnet", "subnet-0bbb2222")], RUN)
fake = Fake({"vpc-0aaa1111": RUN, "subnet-0bbb2222": RUN}, fail_on={"delete-vpc"})
failures = a.cleanup(fake, inv, RUN, sleep=lambda s: None, attempts=3)
print(json.dumps({"failures": failures, "remaining": [i["kind"] for i in inv.remaining()]}))`,
  );
  assert.equal(out.failures.length, 1);
  assert.match(out.failures[0], /^vpc: deletion failed after 3 attempts/);
  assert.deepEqual(out.remaining, ['vpc']);
  const src = read('ops/production/ami_stage.py');
  const blocked = src.indexOf('"BLOCKED"');
  assert.ok(
    blocked > 0 &&
      src.indexOf('cleanup_failures"] or result["leftovers"] or result["keypairs_remaining"]') > 0,
    'a failure writes the BLOCKED marker',
  );
});

test('post-build key-pair checks: a remaining build key pair is reported; none is clean; the stage blocks on it', () => {
  const out = py(
    `${FAKE}
class K:
    def __init__(self, pairs): self.pairs = pairs
    def call(self, s, op, *args, **kw): return {"KeyPairs": [{"KeyName": p} for p in self.pairs]}
print(json.dumps({"none": a.keypairs_remaining(K([])), "left": a.keypairs_remaining(K(["divalhr-prod-build-" + RUN]))}))`,
  );
  assert.deepEqual(out.none, []);
  assert.equal(out.left.length, 1);
  const src = read('ops/production/ami_stage.py');
  assert.match(src, /keypairs_remaining\(aws\)/);
  assert.match(
    src,
    /Name=key-name,Values=\{PREFIX\}-\*/,
    'any build-named key pair, from this or an earlier run, is found',
  );
});

test('the ephemeral key pair is constrained: exact name, ed25519, no inbound rule, not in the final image, no key pair in Terraform', () => {
  const hcl = read('infrastructure/production/ami/production-host.pkr.hcl');
  assert.match(hcl, /temporary_key_pair_name\s*=\s*var\.temporary_key_pair_name/);
  assert.match(hcl, /ssh_clear_authorized_keys\s*=\s*true/);
  assert.match(hcl, /ssh_interface\s*=\s*"session_manager"/);
  assert.match(hcl, /BuildRun\s*=\s*var\.run_id/);
  assert.doesNotMatch(hcl, /ssh_keypair_name|ssh_private_key_file|ssh_password/);
  const harden = read('infrastructure/production/ami/harden.sh');
  assert.match(harden, /\/etc\/ssh\/ssh_host_\*/);
  assert.match(read('infrastructure/production/ami/verify-ami.sh'), /no authorized keys remain/);
  const ami = read('ops/production/ami_stage.py');
  assert.match(ami, /f"\{PREFIX\}-\{run\}"/, 'the key pair name is derived from the run id');
  for (const doc of [
    'docs/OPS-PRODUCTION-PROVISIONING.md',
    'docs/DECISIONS/0049-production-state-and-provisioning-safeguards.md',
  ]) {
    assert.match(read(doc), /ephemeral/i, `${doc} documents the ephemeral key pair`);
  }
  assert.doesNotMatch(
    read('docs/OPS-PRODUCTION-PROVISIONING.md'),
    /no key pair on the host is created|never any key pair/i,
  );
});

test('the build substrate is isolated: no internet gateway, NAT or route out, no inbound rule, Session Manager endpoints only', () => {
  const src = read('ops/production/ami_stage.py');
  assert.doesNotMatch(
    src,
    /create-internet-gateway|create-nat-gateway|create-route\b|allocate-address|attach-internet-gateway/,
  );
  assert.match(src, /revoke-security-group-egress/);
  assert.doesNotMatch(src, /authorize-security-group-ingress[^\n]*0\.0\.0\.0\/0/);
  const out = py(
    `import ami_stage as a\nprint(json.dumps({"p": a.build_role_policy(), "t": a.trust_policy(), "svc": list(a.ENDPOINT_SERVICES)}))`,
  );
  const actions = out.p.Statement.flatMap((s) => [].concat(s.Action));
  assert.ok(
    actions.every((a) => /^(ssm|ssmmessages|ec2messages):[A-Za-z]+$/.test(a) && !a.endsWith(':*')),
    'only Session Manager agent actions',
  );
  assert.equal(out.t.Statement[0].Principal.Service, 'ec2.amazonaws.com');
  assert.deepEqual(out.svc, ['ssm', 'ssmmessages', 'ec2messages']);
});

test('the image stage cannot build with unpinned artefacts or a non-Ubuntu, non-approved base image', () => {
  const out = py(
    `import ami_stage as a
pinned = a.parse_manifest("X_URL=https://e.example/x\\nX_FILE=x\\nX_SHA256=" + "a"*64)
unpinned = a.parse_manifest("X_URL=REPLACE_ME\\nX_FILE=x\\nX_SHA256=REPLACE_ME")
http = a.parse_manifest("X_URL=http://e.example/x\\nX_FILE=x\\nX_SHA256=" + "a"*64)
base = {"OwnerId": "099720109477", "Architecture": "x86_64", "Name": "ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-x", "State": "available"}
print(json.dumps({"ok": a.manifest_problems(pinned), "un": a.manifest_problems(unpinned), "http": a.manifest_problems(http),
  "base": a.base_image_findings(base), "other": a.base_image_findings({**base, "OwnerId": "123456789012"}), "arm": a.base_image_findings({**base, "Architecture": "arm64"})}))`,
  );
  assert.deepEqual(out.ok, []);
  assert.equal(out.un.length, 1);
  assert.equal(out.http.length, 1);
  assert.deepEqual(out.base, []);
  assert.ok(out.other.length > 0 && out.arm.length > 0);
  assert.ok(
    read('infrastructure/production/ami/provision-manifest.env').includes('REPLACE_ME'),
    'the committed manifest is unpinned, so no build can start',
  );
});

test('the image checks cover owner, architecture, encryption, sharing and the immutable commit, tree and tooling tags', () => {
  const out = py(
    `import ami_stage as a
img = {"OwnerId": "111122223333", "Architecture": "x86_64", "State": "available", "Public": False,
  "BlockDeviceMappings": [{"Ebs": {"Encrypted": True}}],
  "Tags": [{"Key": "SourceCommit", "Value": "c"}, {"Key": "SourceTree", "Value": "t"}, {"Key": "ToolsSha256", "Value": "s"}]}
print(json.dumps({"ok": a.image_findings(img, {"LaunchPermissions": []}, "111122223333", "c", "t", "s"),
 "owner": a.image_findings(img, {"LaunchPermissions": []}, "999999999999", "c", "t", "s"),
 "enc": a.image_findings({**img, "BlockDeviceMappings": [{"Ebs": {"Encrypted": False}}]}, {"LaunchPermissions": []}, "111122223333", "c", "t", "s"),
 "shared": a.image_findings(img, {"LaunchPermissions": [{"Group": "all"}]}, "111122223333", "c", "t", "s"),
 "tag": a.image_findings(img, {"LaunchPermissions": []}, "111122223333", "c", "OTHER", "s"),
 "pub": a.image_findings({**img, "Public": True}, {"LaunchPermissions": []}, "111122223333", "c", "t", "s")}))`,
  );
  assert.deepEqual(out.ok, []);
  for (const k of ['owner', 'enc', 'shared', 'tag', 'pub']) assert.ok(out[k].length > 0, k);
  const verify = read('infrastructure/production/ami/verify-ami.sh');
  for (const need of [
    'git is installed',
    'python3',
    'curl',
    'openssl',
    'Docker Engine',
    'Docker Compose',
    'CloudWatch',
    'Node.js',
    'AWS CLI v2',
    'Session Manager',
    'no application, image or secret material',
  ]) {
    assert.match(verify, new RegExp(need), need);
  }
});

test('the image evidence carries no identifier: run ids and hash prefixes pass the redaction scan', () => {
  const out = py(
    `import provlib as lib
text = "run ami-20261201T120000Z\\nimage id sha256 prefix 0123456789abcdef\\ntemporary resources created 12, deleted 12, remaining 0\\n- vpc: created 1, deleted 1\\nPASS no SSH server installed"
print(json.dumps(lib.redaction_findings(text)))`,
  );
  assert.deepEqual(out, []);
});

test('backend and state binding: checksum, identity, lineage and serial mismatches are each detected', () => {
  const out = py(
    `import tfplan as t
text = 'bucket = "b1"\\nkey = "k1"\\nregion = "us-east-1"\\ndynamodb_table = "t1"\\nencrypt = true\\n'
a = t.backend_binding(text)
b = t.backend_binding(text.replace("b1", "b2"))
c = t.backend_binding(text + "# changed\\n")
head = t.state_head(json.dumps({"lineage": "L1", "serial": 3, "resources": ["secret-ish"]}))
empty = t.state_head("")
cur = {**a, **head}
approved = {**a, **head}
print(json.dumps({
  "same": t.binding_problems(approved, cur),
  "bucket": t.binding_problems(approved, {**b, **head}),
  "checksum": t.binding_problems(approved, {**c, **head}),
  "lineage": t.binding_problems(approved, {**a, **t.state_head(json.dumps({"lineage": "L2", "serial": 3}))}),
  "serial": t.binding_problems(approved, {**a, **t.state_head(json.dumps({"lineage": "L1", "serial": 4}))}),
  "empty": [empty["serial"], empty["lineage_sha256"] == head["lineage_sha256"]],
  "headkeys": sorted(head),
  "bindkeys": sorted(a),
}))`,
  );
  assert.deepEqual(out.same, []);
  assert.deepEqual(out.bucket, [
    'the backend configuration differs from the reviewed plan',
    'the remote state identity differs from the reviewed plan',
  ]);
  assert.deepEqual(out.checksum, ['the backend configuration differs from the reviewed plan']);
  assert.deepEqual(out.lineage, ['the state lineage differs from the reviewed plan']);
  assert.deepEqual(out.serial, ['the state serial differs from the reviewed plan']);
  assert.deepEqual(out.empty, [0, false]);
  assert.deepEqual(
    out.headkeys,
    ['lineage_sha256', 'serial'],
    'state contents never leave the process',
  );
  assert.deepEqual(
    out.bindkeys,
    ['backend_sha256', 'state_identity_sha256'],
    'identifiers are only hashes',
  );
});

test('a backend with a missing key or a foreign region is refused', () => {
  for (const text of [
    'bucket = "b"\nkey = "k"\nregion = "us-east-1"\n',
    'bucket = "b"\nkey = "k"\nregion = "eu-west-1"\ndynamodb_table = "t"\n',
  ]) {
    assert.throws(() =>
      execFileSync(
        'python3',
        [
          '-I',
          '-c',
          `import sys\nsys.path.insert(0, ${JSON.stringify(tools)})\nimport tfplan\ntfplan.backend_binding(sys.stdin.read())`,
        ],
        { input: text, stdio: 'pipe', encoding: 'utf8' },
      ),
    );
  }
});

test('apply re-checks the backend binding and the current state head BEFORE it consumes the apply approval', () => {
  const src = read('ops/production/tfplan.py');
  const apply = src.slice(src.indexOf('def cmd_apply'));
  const check = apply.indexOf('binding_problems(binding, current)');
  const head = apply.indexOf('state_head(tf(["state", "pull"]');
  const image = apply.indexOf('ami_stage.verified_ami(');
  const consume = apply.indexOf('lib.consume_approval(LEDGER, "tfplan-apply"');
  const run = apply.indexOf('tf(["apply"');
  assert.ok(
    image > 0 && head > 0 && check > head,
    'the pre-apply check reads the current head then compares',
  );
  assert.ok(check < consume && image < consume, 'both checks precede consuming the approval');
  assert.ok(consume < run, 'the approval is consumed before terraform apply');
  assert.match(apply, /"state", "pull"/);
  assert.doesNotMatch(
    apply.slice(0, consume),
    /tf\(\["apply"/,
    'nothing applies before the checks',
  );
});

test('plan evidence records the backend and state binding as hashes only, and the saved binding has the new fields', () => {
  const src = read('ops/production/tfplan.py');
  for (const need of [
    '**backend_bind',
    '**head',
    '**ami_bind',
    'state lineage sha256',
    'state serial at plan',
    'initialized_identity(work)',
  ]) {
    assert.ok(src.includes(need), need);
  }
  assert.match(src, /start-state\.json/);
  const evidenceStart = src.indexOf('inventory_md = ');
  const evidenceEnd = src.indexOf('verdict = {');
  assert.doesNotMatch(
    src.slice(evidenceStart, evidenceEnd),
    /backend_text|\bbucket\b|state\.get\("lineage"/,
    'no raw backend value in postable evidence',
  );
});

test('the stage order is documented and the runbook states the image comes before the plan', () => {
  const doc = read('docs/OPS-PRODUCTION-PROVISIONING.md');
  assert.match(doc, /State bootstrap.*Host image build and verification.*Production plan/s);
  assert.match(doc, /BLOCKED/);
  assert.match(doc, /exact identifiers/);
  assert.match(doc, /before it consumes the apply approval/);
  assert.match(
    read('docs/DECISIONS/0049-production-state-and-provisioning-safeguards.md'),
    /R244-1/,
  );
});
