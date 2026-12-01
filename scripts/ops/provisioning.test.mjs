// OPS-PROD-003 (Issue #243): tests of the production provisioning tooling. No AWS, no Terraform, no network.
// The Python tools are exercised through their pure functions with fixture plans and policy documents.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const tools = join(root, 'ops/production');
const tf = join(root, 'infrastructure/production/terraform');
const read = (p) => readFileSync(join(root, p), 'utf8');

function py(code, input) {
  const out = execFileSync(
    'python3',
    ['-I', '-c', `import sys, json\nsys.path.insert(0, ${JSON.stringify(tools)})\n${code}`],
    {
      input: input === undefined ? undefined : JSON.stringify(input),
      encoding: 'utf8',
    },
  );
  return JSON.parse(out);
}

const change = (type, actions, address = `${type}.x`) => ({
  address,
  type,
  mode: 'managed',
  change: { actions, after: {} },
});

test('a plan of reviewed types with only creates has no violations', () => {
  const plan = {
    resource_changes: [change('aws_vpc', ['create']), change('aws_budgets_budget', ['create'])],
  };
  const out = py(
    'import planlib\nprint(json.dumps(planlib.violations(json.load(sys.stdin))))',
    plan,
  );
  assert.deepEqual(out, []);
});

test('a destroy or a replacement is a violation', () => {
  for (const actions of [['delete'], ['delete', 'create'], ['create', 'delete']]) {
    const out = py('import planlib\nprint(json.dumps(planlib.violations(json.load(sys.stdin))))', {
      resource_changes: [change('aws_vpc', actions)],
    });
    assert.ok(
      out.some((v) => v.startsWith('DESTROY')),
      actions.join('+'),
    );
  }
});

test('an update is a violation on the first provisioning', () => {
  const out = py('import planlib\nprint(json.dumps(planlib.violations(json.load(sys.stdin))))', {
    resource_changes: [change('aws_vpc', ['update'])],
  });
  assert.ok(out.some((v) => v.includes('non-create')));
});

test('a NAT gateway, an Elastic IP and a key pair are always denied', () => {
  for (const type of ['aws_nat_gateway', 'aws_eip', 'aws_eip_association', 'aws_key_pair']) {
    const out = py('import planlib\nprint(json.dumps(planlib.violations(json.load(sys.stdin))))', {
      resource_changes: [change(type, ['create'])],
    });
    assert.ok(
      out.some((v) => v.includes(`${type} is not allowed`)),
      type,
    );
  }
});

test('an unreviewed resource type is a violation', () => {
  const out = py('import planlib\nprint(json.dumps(planlib.violations(json.load(sys.stdin))))', {
    resource_changes: [change('aws_rds_cluster', ['create'])],
  });
  assert.ok(out.some((v) => v.includes('not a reviewed resource type')));
});

test('the cost ceiling is the architect decision of 289 dollars in every tool', () => {
  assert.equal(py('import planlib\nprint(planlib.CEILING_USD)'), 289);
  assert.equal(py('import provlib\nprint(provlib.PRODUCTION_CEILING_USD)'), 289);
  assert.match(
    read('infrastructure/production/terraform/variables.tf'),
    /var\.monthly_budget_usd <= 289/,
  );
});

test('the allow-list of resource types is exactly the Terraform resource types', () => {
  const used = new Set();
  for (const file of readdirSync(tf).filter((f) => f.endsWith('.tf'))) {
    for (const m of readFileSync(join(tf, file), 'utf8').matchAll(/^resource\s+"([a-z0-9_]+)"/gm))
      used.add(m[1]);
  }
  const allowed = new Set(
    read('ops/production/expected-resource-types.txt')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#')),
  );
  assert.deepEqual(
    [...used].filter((t) => !allowed.has(t)).sort(),
    [],
    'a Terraform type is missing from the allow-list',
  );
  assert.deepEqual(
    [...allowed].filter((t) => !used.has(t)).sort(),
    [],
    'the allow-list has a type Terraform does not use',
  );
});

test('the Terraform has no NAT gateway, Elastic IP, key pair or public instance address', () => {
  const all = readdirSync(tf)
    .filter((f) => f.endsWith('.tf'))
    .map((f) => readFileSync(join(tf, f), 'utf8'))
    .join('\n');
  assert.doesNotMatch(all, /resource\s+"aws_(nat_gateway|eip|key_pair)"/);
  assert.doesNotMatch(all, /associate_public_ip_address\s*=\s*true/);
});

test('the S3 backend is a partial configuration with nothing identifying committed', () => {
  const versions = read('infrastructure/production/terraform/versions.tf');
  assert.match(versions, /backend "s3" \{\}/);
  assert.doesNotMatch(versions, /bucket\s*=|dynamodb_table\s*=|kms_key_id\s*=/);
  assert.match(read('.gitignore'), /\*\.tfbackend/);
  assert.match(read('.gitignore'), /tfstate-evidence\//);
});

test('check_inputs accepts good operator inputs and rejects each bad one', () => {
  const good = [
    'region = "us-east-1"',
    'availability_zones = ["us-east-1a", "us-east-1b"]',
    'ami_id = "ami-0123456789abcdef0"',
    'certificate_arn = "arn:aws:acm:us-east-1:123456789012:certificate/abc"',
    'manage_dns = false',
    'alarm_email = "ops@example.org"',
    'monthly_budget_usd = 289',
  ].join('\n');
  const check = (text) =>
    JSON.parse(
      execFileSync(
        'python3',
        [
          '-I',
          '-c',
          `import sys, json\nsys.path.insert(0, ${JSON.stringify(tools)})\nimport tfplan\nprint(json.dumps(tfplan.check_inputs(sys.stdin.read())))`,
        ],
        { input: text, encoding: 'utf8' },
      ),
    );
  assert.deepEqual(check(good), []);
  assert.ok(check(good.replace('us-east-1"\n', 'eu-west-1"\n')).some((p) => p.includes('region')));
  assert.ok(check(good.replace('ami-0123456789abcdef0', 'REPLACE_ME')).length > 0);
  assert.ok(
    check(good.replace('manage_dns = false', 'manage_dns = true')).some((p) =>
      p.includes('manage_dns'),
    ),
  );
  assert.ok(check(good.replace('289', '400')).some((p) => p.includes('monthly_budget_usd')));
  assert.ok(check(good + '\nname_prefix = "other"').some((p) => p.includes('name_prefix')));
});

test('the SES SMTP password is the version-4 derived value: 33 bytes, version byte 4, deterministic, secret-dependent', () => {
  const fake = 'q'.repeat(40); // a synthetic value built at runtime, never a credential-shaped literal
  const out = py(
    `import smtp_credentials as s, base64
a = s.smtp_password("${fake}", "us-east-1")
b = s.smtp_password("${fake}", "us-east-1")
c = s.smtp_password("${fake.slice(1)}r", "us-east-1")
d = s.smtp_password("${fake}", "eu-west-1")
raw = base64.b64decode(a)
print(json.dumps({"len": len(raw), "ver": raw[0], "same": a == b, "secret": a != c, "region": a != d}))`,
  );
  assert.deepEqual(out, { len: 33, ver: 4, same: true, secret: true, region: true });
});

test('the SMTP sender policy is bound to one identity and one sender domain', () => {
  const doc = py(
    'import smtp_credentials as s\nprint(s.policy_document("123456789012", "example.org"))',
  );
  const statement = [].concat(doc.Statement);
  assert.ok(statement.every((s) => s.Effect === 'Allow'));
  const actions = statement.flatMap((s) => [].concat(s.Action));
  assert.deepEqual([...new Set(actions)], ['ses:SendRawEmail']);
  assert.ok(
    statement.every((s) => [].concat(s.Resource).every((r) => !r.includes('*'))),
    'no wildcard resource',
  );
});

test('policy_findings flags administration and operator secret reads, and passes the reviewed shape', () => {
  const find = (document, operator) =>
    execFileSync(
      'python3',
      [
        '-I',
        '-c',
        `import sys, json\nsys.path.insert(0, ${JSON.stringify(tools)})\nimport infra_evidence as e\nd = json.load(sys.stdin)\nprint(json.dumps(e.policy_findings(d["doc"], d["op"])))`,
      ],
      { input: JSON.stringify({ doc: document, op: operator }), encoding: 'utf8' },
    );
  const parse = (...args) => JSON.parse(find(...args));
  assert.ok(
    parse({ Statement: [{ Effect: 'Allow', Action: '*', Resource: '*' }] }, false).includes(
      'full administrative access',
    ),
  );
  assert.ok(
    parse({ Statement: [{ Effect: 'Allow', Action: ['iam:*'], Resource: '*' }] }, false).length > 0,
  );
  assert.ok(
    parse(
      {
        Statement: [{ Effect: 'Allow', Action: ['secretsmanager:GetSecretValue'], Resource: 'x' }],
      },
      true,
    ).includes('the operator can read application secrets'),
  );
  assert.deepEqual(
    parse(
      { Statement: [{ Effect: 'Allow', Action: ['ecr:GetAuthorizationToken'], Resource: '*' }] },
      true,
    ),
    [],
  );
});

test('the evidence tool reads only: its allow-list has no mutating verb and no secret value read', () => {
  const src = read('ops/production/infra_evidence.py');
  const block = src.slice(src.indexOf('READ = {'), src.indexOf('# --- pure helpers'));
  const verbs = [...block.matchAll(/\("[a-z0-9]+", "([a-z0-9-]+)"\)/g)].map(
    (m) => m[1].split('-')[0],
  );
  assert.ok(verbs.length > 30);
  for (const v of verbs)
    assert.ok(['describe', 'get', 'list', 'lookup'].includes(v), `non-read verb ${v}`);
  assert.doesNotMatch(block, /get-secret-value|get-parameter-history|decrypt/);
});

test('the evidence checks derive the alarm names from monitoring.tf', () => {
  const names = py('import infra_evidence as e\nprint(json.dumps(e.expected_alarms()))');
  assert.ok(names.length >= 8, `found only ${names.length} alarms`);
});

test('evidence redaction catches account ids, ARNs, resource ids, IPs, e-mail addresses and keys', () => {
  const samples = [
    'account 123456789012',
    'arn:aws:iam::1:role/x',
    'vpc-0123456789abcdef0',
    'sg-0123456789abcdef0',
    'ZABCDEFGHIJKL',
    ['AKI', 'AABCDEFGHIJKLMNOP'].join(''),
    'ops@example.org',
    '10.20.30.40',
    'divalhr-prod-evidence-123456789012',
    '-----BEGIN RSA PRIVATE KEY-----',
  ];
  for (const text of samples) {
    const found = execFileSync(
      'python3',
      [
        '-I',
        '-c',
        `import sys, json\nsys.path.insert(0, ${JSON.stringify(tools)})\nimport provlib\nprint(json.dumps(provlib.redaction_findings(sys.stdin.read())))`,
      ],
      { input: text, encoding: 'utf8' },
    );
    assert.ok(JSON.parse(found).length > 0, `not caught: ${text}`);
  }
});

test('no mutating tool applies without a saved plan, and none uses auto-approve or destroy', () => {
  const plan = read('ops/production/tfplan.py');
  assert.doesNotMatch(plan, /-auto-approve|"destroy"|terraform destroy|-target|-replace/);
  assert.match(plan, /-input=false/);
  for (const f of ['tfplan.py', 'tfstate.py', 'smtp_credentials.py']) {
    const src = read(`ops/production/${f}`);
    assert.match(src, /consume_approval/, `${f} must consume a single-use approval`);
    assert.match(src, /require_clean_checkout/, `${f} must bind to the clean approved commit`);
  }
});

test('the AMI definition has no SSH, no key pair, no public IP, IMDSv2 and encryption, and pinned inputs', () => {
  const hcl = read('infrastructure/production/ami/production-host.pkr.hcl');
  assert.match(hcl, /associate_public_ip_address\s*=\s*false/);
  assert.match(hcl, /ssh_interface\s*=\s*"session_manager"/);
  assert.match(hcl, /http_tokens\s*=\s*"required"/);
  assert.match(hcl, /encrypt_boot\s*=\s*true/);
  assert.match(hcl, /expect_disconnect\s*=\s*true/);
  assert.doesNotMatch(hcl, /most_recent|source_ami_filter|ssh_keypair_name|ssh_password/);
  const provision = read('infrastructure/production/ami/provision.sh');
  assert.match(provision, /sha256sum -c/);
  assert.match(provision, /24/);
  assert.match(read('infrastructure/production/ami/harden.sh'), /passwd -l root/);
  const verify = read('infrastructure/production/ami/verify-ami.sh');
  for (const need of ['no SSH server', 'Session Manager', 'AWS CLI v2', 'CloudWatch', 'Node.js'])
    assert.match(verify, new RegExp(need));
});

test('the image build is gated: approval, approved commit, clean paths, pinned manifest, state bootstrap, one use', () => {
  const build = read('ops/production/ami_stage.py');
  for (const need of [
    'consume_approval',
    'require_clean_checkout',
    'manifest_problems',
    'BACKEND.is_file()',
    'base_image_findings',
    'BLOCKED',
  ]) {
    assert.ok(build.includes(need), need);
  }
  const wrapper = read('ops/production/ami-build.sh');
  assert.doesNotMatch(wrapper, /packer build/, 'the shell wrapper only validates; it cannot build');
});

test('the runbook states the stage separation and the launch lock', () => {
  const doc = read('docs/OPS-PRODUCTION-PROVISIONING.md');
  for (const need of [
    'plan approval',
    'apply approval',
    'launch lock',
    'CLOSED',
    'no retry',
    '289',
  ]) {
    assert.match(doc, new RegExp(need, 'i'), need);
  }
  assert.doesNotMatch(doc, /\b\d{12}\b/, 'no account id in the runbook');
});
