// OPS-PROD-001 (Issue #233): tooling tests of the READ-ONLY production preflight
// (ops/production/preflight.py). They run the real script against a FAKE `aws` and `dig` on PATH:
// no credentials, no network, nothing created. They prove that only read-only operations are used,
// that any region but the explicit one is refused, that the evidence is redacted, that missing or
// incomplete prerequisites fail closed, that certificate coverage needs all three exact names, and
// that the evidence checksum is verified.
//   node --test scripts/ops/preflight.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const script = join(root, 'ops/production/preflight.py');
const read = (path) => readFileSync(join(root, path), 'utf8');

const ACCOUNT = '123456789012';
const ZONE_ID = 'Z0ABCDEF123456';
const AMI = 'ami-0123456789abcdef0';
const CERT_ARN = `arn:aws:acm:us-east-1:${ACCOUNT}:certificate/11111111-2222-3333-4444-555555555555`;
const DOMAINS = ['divalhr.com', 'www.divalhr.com', 'app.divalhr.com'];

const STUB = `#!/usr/bin/env python3
import json, os, sys
argv = sys.argv[1:]
log = os.environ.get("FAKE_AWS_LOG")
if log:
    with open(log, "a") as fh:
        fh.write(json.dumps(argv) + "\\n")
if argv[:2] == ["configure", "get"]:
    print(os.environ.get("FAKE_CONFIGURED_REGION", ""))
    sys.exit(0)
fixtures = json.load(open(os.environ["FAKE_AWS_FIXTURES"]))
key = argv[0] + " " + argv[1]
if "--certificate-arn" in argv:
    key += " " + argv[argv.index("--certificate-arn") + 1]
if "--service-code" in argv:
    key += " " + argv[argv.index("--service-code") + 1]
value = fixtures.get(key)
if value is None:
    sys.stderr.write("An error occurred (InternalFailure) when calling " + argv[1] + " in " + os.environ.get("ACCOUNT_LEAK", "") + "\\n")
    sys.exit(254)
if isinstance(value, dict) and value.get("__deny"):
    sys.stderr.write("An error occurred (AccessDenied): not authorized to perform " + argv[1] + " arn:aws:iam::123456789012:user/op\\n")
    sys.exit(254)
if isinstance(value, dict) and value.get("__notfound"):
    sys.stderr.write("An error occurred (NotFoundException)\\n")
    sys.exit(254)
print(json.dumps(value))
`;
const DIG = `#!/bin/sh
[ -z "$FAKE_DIG_FAIL" ] || exit 9
for last; do :; done
case "$last" in
  _dmarc.*) [ -z "$FAKE_DIG_NO_DMARC" ] && echo '"v=DMARC1; p=none; rua=mailto:dmarc@mail.example.com"' ;;
  bounce.*) [ -z "$FAKE_DIG_NO_SPF" ] && [ -z "$FAKE_DIG_NO_MAILFROM_SPF" ] && echo '"v=spf1 include:amazonses.com ~all"' ;;
  *) [ -z "$FAKE_DIG_NO_SPF" ] && echo '"v=spf1 -all"' ;;
esac
exit 0
`;

function interfaceNames() {
  const found = read('infrastructure/production/terraform/network.tf').match(
    /interface_endpoints\s*=\s*\[([^\]]*)\]/,
  );
  return [...found[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

const ZONES = ['us-east-1a', 'us-east-1b', 'us-east-1c'];

/** Every answer a clean, ready account would give. Tests change one thing at a time. */
function happy() {
  const services = interfaceNames().map((name) => ({
    ServiceName: `com.amazonaws.us-east-1.${name}`,
    ServiceType: [{ ServiceType: 'Interface' }],
    AvailabilityZones: ZONES,
  }));
  services.push({
    ServiceName: 'com.amazonaws.us-east-1.s3',
    ServiceType: [{ ServiceType: 'Gateway' }],
    AvailabilityZones: ZONES,
  });
  const f = {
    'sts get-caller-identity': {
      Account: ACCOUNT,
      Arn: `arn:aws:iam::${ACCOUNT}:user/operator`,
      UserId: 'AIDAEXAMPLEEXAMPLE',
    },
    'ec2 describe-availability-zones': {
      AvailabilityZones: ZONES.map((ZoneName) => ({ ZoneName })),
    },
    'ec2 describe-instance-types': {
      InstanceTypes: [
        { VCpuInfo: { DefaultVCpus: 2 }, ProcessorInfo: { SupportedArchitectures: ['x86_64'] } },
      ],
    },
    'ec2 describe-instance-type-offerings': {
      InstanceTypeOfferings: ZONES.map((Location) => ({ Location })),
    },
    'ec2 describe-vpc-endpoint-services': { ServiceDetails: services },
    'route53 list-hosted-zones-by-name': {
      HostedZones: [
        { Id: `/hostedzone/${ZONE_ID}`, Name: 'divalhr.com.', Config: { PrivateZone: false } },
      ],
    },
    'acm list-certificates': { CertificateSummaryList: [{ CertificateArn: CERT_ARN }] },
    [`acm describe-certificate ${CERT_ARN}`]: certificate(DOMAINS),
    'sesv2 get-account': {
      ProductionAccessEnabled: true,
      SendingEnabled: true,
      EnforcementStatus: 'HEALTHY',
      SendQuota: { Max24HourSend: 50000 },
    },
    'sesv2 get-email-identity': {
      VerifiedForSendingStatus: true,
      DkimAttributes: { Status: 'SUCCESS', Tokens: ['tokenvalueone', 'tokenvaluetwo'] },
      MailFromAttributes: {
        MailFromDomain: 'bounce.mail.example.com',
        MailFromDomainStatus: 'SUCCESS',
      },
    },
    'ec2 describe-images': {
      Images: [
        {
          State: 'available',
          Architecture: 'x86_64',
          RootDeviceType: 'ebs',
          RootDeviceName: '/dev/xvda',
          EnaSupport: true,
          Name: 'al2023-ami-baked-pilot',
          BlockDeviceMappings: [
            { DeviceName: '/dev/xvda', Ebs: { SnapshotId: 'snap-0123456789abcdef0' } },
          ],
        },
      ],
    },
    'ec2 describe-vpcs': { Vpcs: [] },
    'ec2 describe-instances': { Reservations: [] },
    'ec2 describe-volumes': { Volumes: [] },
    'ec2 describe-vpc-endpoints': { VpcEndpoints: [] },
    'ec2 describe-internet-gateways': { InternetGateways: [] },
    'elbv2 describe-load-balancers': { LoadBalancers: [] },
    'elbv2 describe-target-groups': { TargetGroups: [] },
    'wafv2 list-web-acls': { WebACLs: [] },
    'wafv2 list-ip-sets': { IPSets: [] },
    'kms list-aliases': { Aliases: [] },
    's3api list-buckets': { Buckets: [] },
    'ecr describe-repositories': { repositories: [] },
    'secretsmanager list-secrets': { SecretList: [] },
    'ssm describe-parameters': { Parameters: [] },
    'logs describe-log-groups': { logGroups: [] },
    'cloudwatch describe-alarms': { MetricAlarms: [] },
    'sns list-topics': { Topics: [] },
    'dlm get-lifecycle-policies': { Policies: [] },
    'iam list-roles': { Roles: [] },
    'iam list-policies': { Policies: [] },
    'iam list-instance-profiles': { InstanceProfiles: [] },
    'route53 list-health-checks': { HealthChecks: [] },
    'service-quotas list-service-quotas ec2': quotas([
      ['Running On-Demand Standard (A, C, D, H, I, M, R, T, Z) instances', 256],
    ]),
    'service-quotas list-service-quotas vpc': quotas([
      ['VPCs per Region', 5],
      ['Interface VPC endpoints per VPC', 50],
      ['Internet gateways per Region', 5],
    ]),
    'service-quotas list-service-quotas elasticloadbalancing': quotas([
      ['Application Load Balancers per Region', 50],
    ]),
    'service-quotas list-service-quotas ebs': quotas([
      ['Storage for General Purpose SSD (gp3) volumes, in TiB', 50],
    ]),
    'service-quotas list-service-quotas wafv2': quotas([
      ['Maximum number of web ACLs per region', 100],
    ]),
    'service-quotas list-service-quotas ecr': quotas([['Registered repositories', 10000]]),
  };
  return f;
}
function certificate(names) {
  return {
    Certificate: { Status: 'ISSUED', DomainName: names[0], SubjectAlternativeNames: names },
  };
}
function quotas(rows) {
  return { Quotas: rows.map(([QuotaName, Value]) => ({ QuotaName, Value })) };
}

const GIT = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false'];
function git(cwd, ...args) {
  return spawnSync('git', [...GIT, ...args], { cwd, encoding: 'utf8' });
}
/**
 * A throw-away git checkout holding the files the tools read, committed and marked as on origin/main:
 * the real working tree (dirty, with stray files) is never what a test inspects.
 */
function makeRepo(extraFiles = []) {
  const dir = mkdtempSync(join(tmpdir(), 'preflight-repo-'));
  const tfSrc = join(root, 'infrastructure/production/terraform');
  mkdirSync(join(dir, 'infrastructure/production/terraform'), { recursive: true });
  mkdirSync(join(dir, 'ops/production'), { recursive: true });
  for (const name of readdirSync(tfSrc).filter((n) => /\.tf$|\.example$|\.hcl$/.test(n))) {
    cpSync(join(tfSrc, name), join(dir, 'infrastructure/production/terraform', name));
  }
  for (const rel of ['ops/production/preflight.py', ...extraFiles]) {
    cpSync(join(root, rel), join(dir, rel));
  }
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'approved');
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  const commit = git(dir, 'rev-parse', 'HEAD').stdout.trim();
  return { dir, commit };
}
let sharedRepo;
const defaultRepo = () => (sharedRepo ??= makeRepo());

function run(overrides = {}, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'preflight-'));
  const bin = join(dir, 'bin');
  spawnSync('mkdir', ['-p', bin]);
  writeFileSync(join(bin, 'aws'), STUB);
  writeFileSync(join(bin, 'dig'), DIG);
  chmodSync(join(bin, 'aws'), 0o755);
  chmodSync(join(bin, 'dig'), 0o755);
  const fixtures = { ...happy(), ...overrides };
  for (const key of options.remove ?? []) delete fixtures[key];
  writeFileSync(join(dir, 'fixtures.json'), JSON.stringify(fixtures));
  const log = join(dir, 'calls.log');
  const out = join(dir, 'evidence');
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: dir,
    FAKE_AWS_FIXTURES: join(dir, 'fixtures.json'),
    FAKE_AWS_LOG: log,
    FAKE_CONFIGURED_REGION: options.configured ?? 'us-east-1',
    ACCOUNT_LEAK: ACCOUNT,
    ...(options.env ?? {}),
  };
  const repo = options.repo ?? defaultRepo();
  const runScript = join(repo.dir, 'ops/production/preflight.py');
  const args = (
    options.args ?? [
      'run',
      '--region',
      'us-east-1',
      '--ami-id',
      AMI,
      '--sender-domain',
      'mail.example.com',
      '--out',
      out,
    ]
  ).map((a) => (a === '@OUT@' ? out : a));
  if (args[0] === 'run' && !args.includes('--commit') && !options.noCommit) {
    args.splice(1, 0, '--commit', repo.commit);
  }
  const result = spawnSync('python3', ['-I', runScript, ...args], {
    env,
    encoding: 'utf8',
    cwd: repo.dir,
  });
  const calls = existsSync(log)
    ? readFileSync(log, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
  const report = existsSync(join(out, 'report.json'))
    ? JSON.parse(readFileSync(join(out, 'report.json'), 'utf8'))
    : undefined;
  const status = (id) => report?.results.find((r) => r.id === id)?.status;
  return { ...result, code: result.status, dir, out, env, calls, report, status };
}

describe('region and refusals', () => {
  it('refuses a run without an explicit region and makes no AWS call', () => {
    const r = run({}, { args: ['run'] });
    assert.equal(r.signal, null);
    assert.equal(spawnStatus(r), 2);
    assert.match(r.stderr, /--region is required/);
    assert.equal(r.calls.length, 0);
  });

  it('refuses when the effective AWS CLI region differs from the explicit region', () => {
    const r = run({}, { configured: 'us-west-2' });
    assert.equal(spawnStatus(r), 2);
    assert.match(r.stderr, /effective AWS CLI region differs/);
    assert.deepEqual(
      r.calls.filter((c) => c[0] !== 'configure'),
      [],
      'nothing but the local configuration was read',
    );
  });

  it('refuses a different explicit region and the AWS_REGION override mismatch', () => {
    const r = run(
      {},
      {
        args: ['run', '--region', 'eu-west-1', '--out', join(tmpdir(), 'unused-preflight-out')],
        configured: 'us-east-1',
      },
    );
    assert.equal(spawnStatus(r), 2);
    const o = run({}, { env: { AWS_REGION: 'us-west-2' } });
    assert.equal(spawnStatus(o), 2);
    assert.equal(o.calls.filter((c) => c[0] !== 'configure').length, 0);
  });

  it('refuses an endpoint override so the real AWS endpoints are the only target', () => {
    const r = run({}, { env: { AWS_ENDPOINT_URL: 'http://localhost:4566' } });
    assert.equal(spawnStatus(r), 2);
    assert.equal(r.calls.length, 0);
  });

  it('refuses an e-mail address as the sender domain and a malformed AMI id', () => {
    const a = run(
      {},
      { args: ['run', '--region', 'us-east-1', '--sender-domain', 'ops@mail.example.com'] },
    );
    assert.equal(spawnStatus(a), 2);
    const b = run({}, { args: ['run', '--region', 'us-east-1', '--ami-id', 'not-an-ami'] });
    assert.equal(spawnStatus(b), 2);
  });

  it('passes the explicit region to every AWS call', () => {
    const r = run();
    assert.equal(spawnStatus(r), 0, r.stderr + r.stdout);
    for (const call of r.calls.filter((c) => c[0] !== 'configure')) {
      assert.equal(call[call.indexOf('--region') + 1], 'us-east-1');
    }
  });
});

function spawnStatus(r) {
  return r.code;
}

describe('only read-only operations', () => {
  const operations = spawnSync('python3', ['-I', script, 'operations'], { encoding: 'utf8' })
    .stdout.trim()
    .split('\n')
    .map((line) => line.split(' '));
  const verbs =
    /(^|-)(create|put|update|modify|delete|remove|request|send|apply|attach|detach|associate|disassociate|register|deregister|run|start|stop|terminate|tag|untag|import|export|generate|issue|enable|disable|set|revoke|authorize|reset|cancel|invoke|publish|upload|copy|restore|rotate|replace|reboot|accept|reject|resend|verify)(-|$)/;

  it('the allow-list holds only describe, list and get operations without a verb of change', () => {
    assert.ok(operations.length > 20);
    for (const [service, operation] of operations) {
      assert.match(operation, /^(describe|list|get)-/, `${service} ${operation}`);
      assert.doesNotMatch(operation, verbs, `${service} ${operation}`);
    }
  });

  it('no operation can return a secret, a credential, a password or a certificate body', () => {
    const names = operations.map((entry) => entry.join(' '));
    for (const forbidden of [
      'secretsmanager get-secret-value',
      'ssm get-parameter',
      'ssm get-parameters',
      'ssm get-parameters-by-path',
      'iam get-credential-report',
      'acm get-certificate',
      'acm export-certificate',
      'ec2 get-password-data',
      'sts get-session-token',
      'kms get-key-policy',
      's3api get-object',
    ]) {
      assert.ok(!names.includes(forbidden), forbidden);
    }
    assert.doesNotMatch(names.join('\n'), /credential|secret-value|password/);
  });

  it('every call a full run makes is on the allow-list and read-only', () => {
    const r = run();
    assert.equal(spawnStatus(r), 0, r.stderr + r.stdout);
    const allowed = new Set(operations.map((o) => o.join(' ')));
    const made = r.calls.filter((c) => c[0] !== 'configure');
    assert.ok(made.length > 40, 'a full run makes the whole inventory');
    for (const call of made) {
      assert.ok(allowed.has(`${call[0]} ${call[1]}`), `${call[0]} ${call[1]} is not allow-listed`);
      assert.doesNotMatch(call[1], verbs);
      assert.ok(!call.includes('--with-decryption'));
    }
    assert.deepEqual(
      r.calls.filter((c) => c[0] === 'configure'),
      [['configure', 'get', 'region']],
    );
  });

  it('the scripts contain no apply, create, put, update, modify, delete, request, send or credential generation', () => {
    const py = read('ops/production/preflight.py');
    const sh = read('ops/production/preflight.sh');
    assert.doesNotMatch(py, /subprocess\.[a-z]+\(\s*\[\s*"terraform"/);
    assert.doesNotMatch(py, /\bterraform"?\s*,\s*"(apply|plan|destroy|import|state)"/);
    assert.doesNotMatch(sh, /terraform|\baws\b/, 'the wrapper only starts the Python tool');
    // Every AWS CLI invocation in the tool is the single guarded call(): the operation is data.
    assert.equal((py.match(/\["aws",/g) ?? []).length, 2, 'one call site and one configure read');
    assert.doesNotMatch(py, /--generate-cli-skeleton(?!["'])/);
    for (const verb of [
      'create-',
      'put-',
      'update-',
      'modify-',
      'delete-',
      'request-',
      'send-',
      'generate-',
    ]) {
      assert.doesNotMatch(py, new RegExp(`"${verb}[a-z-]*"`), `an operation literal "${verb}…"`);
    }
  });

  it('a mutating operation is refused by the guard even if code asked for it', () => {
    const probe = spawnSync(
      'python3',
      [
        '-I',
        '-c',
        `import importlib.util, sys
spec = importlib.util.spec_from_file_location("preflight", ${JSON.stringify(script)})
mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
bad = [("acm", "request-certificate"), ("ec2", "run-instances"), ("sesv2", "create-email-identity"),
       ("secretsmanager", "get-secret-value"), ("route53", "change-resource-record-sets"),
       ("iam", "create-access-key"), ("ssm", "get-parameter")]
for service, op in bad:
    try:
        mod.guard(service, op, ())
    except mod.Refusal:
        continue
    print("NOT REFUSED", service, op); sys.exit(1)
try:
    mod.guard("sts", "get-caller-identity", ("--with-decryption",))
    print("argument not refused"); sys.exit(1)
except mod.Refusal:
    pass
print("all refused")`,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(probe.status, 0, probe.stdout + probe.stderr);
  });
});

describe('a ready account', () => {
  it('passes with no blocker, writes checksummed evidence and the no-change statement', () => {
    const r = run();
    assert.equal(spawnStatus(r), 0, r.stdout + r.stderr);
    assert.deepEqual(r.report.blockers, []);
    assert.equal(r.report.verdict, 'READY FOR PROVISIONING REVIEW');
    assert.deepEqual(readdirSync(r.out).sort(), ['SHA256SUMS', 'report.json', 'report.md']);
    assert.match(r.stdout, /NO AWS\/DNS\/ACM\/SES RESOURCE WAS CHANGED/);
    assert.match(read_(join(r.out, 'report.md')), /NO AWS\/DNS\/ACM\/SES RESOURCE WAS CHANGED/);
    const verify = spawnSync('python3', ['-I', script, 'verify', r.out], { encoding: 'utf8' });
    assert.equal(verify.status, 0, verify.stdout);
    const sums = spawnSync('shasum', ['-a', '256', '-c', 'SHA256SUMS'], {
      cwd: r.out,
      encoding: 'utf8',
    });
    if (sums.status !== null && !sums.error)
      assert.equal(sums.status, 0, sums.stdout + sums.stderr);
    for (const id of [
      'hosted_zone',
      'certificate',
      'ses_identity',
      'ami_available',
      'collisions',
    ]) {
      assert.ok(['PASS', 'VERIFIED'].includes(r.status(id)), `${id}: ${r.status(id)}`);
    }
    assert.equal(r.status('tf_plan'), 'NOT_RUN');
    assert.equal(r.status('ami_tools'), 'NOT_PROVEN');
  });

  it('records the commit, region and timestamp and lists the AWS operations it invoked', () => {
    const r = run();
    assert.match(r.report.commit, /^[0-9a-f]{40}$/);
    assert.equal(r.report.region, 'us-east-1');
    assert.match(r.report.timestamp, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    assert.ok(Object.keys(r.report.operations).includes('sts get-caller-identity'));
    assert.match(read_(join(r.out, 'report.md')), /sts get-caller-identity/);
  });
});

function read_(path) {
  return readFileSync(path, 'utf8');
}

describe('redaction', () => {
  it('prints and writes no account id, ARN, zone id, AMI id, address or validation value', () => {
    const r = run(
      {},
      {
        env: { FAKE_DIG_NO_SPF: '' },
      },
    );
    assert.equal(spawnStatus(r), 0, r.stderr);
    const text = [
      r.stdout,
      r.stderr,
      read_(join(r.out, 'report.json')),
      read_(join(r.out, 'report.md')),
    ].join('\n');
    for (const secret of [
      ACCOUNT,
      ZONE_ID,
      AMI,
      CERT_ARN,
      'arn:aws',
      'snap-0123456789abcdef0',
      'tokenvalueone',
      'dmarc@mail.example.com',
      'AIDAEXAMPLE',
      'mail.example.com',
    ]) {
      assert.ok(!text.includes(secret), `leaked: ${secret}`);
    }
    assert.doesNotMatch(text, /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]/, 'no address');
  });

  it('does not leak an identifier from an AWS error message (stderr is classified and dropped)', () => {
    const r = run({}, { remove: ['ec2 describe-vpc-endpoint-services'] });
    assert.equal(spawnStatus(r), 3);
    const text = r.stdout + r.stderr + read_(join(r.out, 'report.md'));
    assert.ok(!text.includes(ACCOUNT));
    assert.ok(!text.includes('InternalFailure'));
  });

  it('the redaction scan refuses to write evidence that would hold an identifier', () => {
    const probe = spawnSync(
      'python3',
      [
        '-I',
        '-c',
        `import importlib.util, sys, tempfile, pathlib
spec = importlib.util.spec_from_file_location("preflight", ${JSON.stringify(script)})
mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
red = mod.Redactor(); red.learn("topsecretvalue")
samples = ["account 123456789012", "arn:aws:acm:us-east-1:1:certificate/x", "zone Z0ABCDEF123456",
           "image ami-0123456789abcdef0", "ops@example.com", "_0123456789abcdef0123456789abcdef.divalhr.com.",
           "vpce-0123456789abcdef0", "contains topsecretvalue", "AK" + "IAABCDEFGHIJKLMNOP"]
for text in samples:
    if not red.violations(text):
        print("NOT CAUGHT:", text); sys.exit(1)
if red.violations("PASS 2 usable zones, suffixes a,b,c; limit 5"):
    print("false positive"); sys.exit(1)
doc = {"schema": 1, "commit": "0"*40, "tree": "1"*40, "tool_sha256": "2"*64, "checkout": "clean", "region": "us-east-1", "timestamp": "t", "verdict": "v",
       "results": [{"id": "x", "section": 1, "title": "t", "status": "PASS", "blocking": False, "note": "ami-0123456789abcdef0"}],
       "operations": {}, "statement": mod.NO_CHANGE}
target = pathlib.Path(tempfile.mkdtemp()) / "out"
try:
    mod.write_evidence(doc, red, target)
    print("WRITTEN"); sys.exit(1)
except mod.Refusal:
    pass
assert not target.exists()
print("refused")`,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(probe.status, 0, probe.stdout + probe.stderr);
  });
});

describe('missing or incomplete prerequisites fail closed', () => {
  const blocked = (r) => {
    assert.equal(spawnStatus(r), 3, r.stdout + r.stderr);
    assert.ok(r.report.blockers.length > 0);
  };

  it('no candidate AMI is MISSING, never a silently chosen public image', () => {
    const r = run(
      {},
      {
        args: [
          'run',
          '--region',
          'us-east-1',
          '--sender-domain',
          'mail.example.com',
          '--out',
          '@OUT@',
        ],
      },
    );
    blocked(r);
    assert.equal(r.status('ami'), 'MISSING');
    assert.ok(!r.calls.some((c) => c[1] === 'describe-images'), 'no image was looked up or chosen');
    assert.equal(r.status('tf_inputs_ready'), 'MISSING');
  });

  it('an AMI that is not available, the wrong architecture or not EBS-backed fails', () => {
    const image = happy()['ec2 describe-images'].Images[0];
    for (const [change, id] of [
      [{ State: 'pending' }, 'ami_available'],
      [{ Architecture: 'arm64' }, 'ami_architecture'],
      [{ RootDeviceType: 'instance-store' }, 'ami_ebs_backed'],
      [{ BlockDeviceMappings: [] }, 'ami_encryptable_root'],
    ]) {
      const r = run({ 'ec2 describe-images': { Images: [{ ...image, ...change }] } });
      blocked(r);
      assert.equal(r.status(id), 'FAIL', id);
    }
  });

  it('an absent certificate is ABSENT and blocks', () => {
    const r = run({ 'acm list-certificates': { CertificateSummaryList: [] } });
    blocked(r);
    assert.equal(r.status('certificate'), 'ABSENT');
  });

  it('certificate coverage needs all three exact names: two names, or a wildcard, is INCOMPLETE', () => {
    for (const names of [
      ['divalhr.com', 'app.divalhr.com'],
      ['divalhr.com', 'www.divalhr.com'],
      ['divalhr.com', '*.divalhr.com'],
      ['*.divalhr.com'],
    ]) {
      const r = run({ [`acm describe-certificate ${CERT_ARN}`]: certificate(names) });
      blocked(r);
      assert.equal(r.status('certificate'), 'INCOMPLETE', names.join(','));
    }
    const exact = run({
      [`acm describe-certificate ${CERT_ARN}`]: certificate([...DOMAINS].reverse()),
    });
    assert.equal(exact.status('certificate'), 'PASS', 'order and case do not matter');
    const upper = run({
      [`acm describe-certificate ${CERT_ARN}`]: certificate(DOMAINS.map((d) => d.toUpperCase())),
    });
    assert.equal(upper.status('certificate'), 'PASS');
  });

  it('a certificate that is not ISSUED never counts', () => {
    const r = run({
      [`acm describe-certificate ${CERT_ARN}`]: {
        Certificate: { ...certificate(DOMAINS).Certificate, Status: 'PENDING_VALIDATION' },
      },
    });
    blocked(r);
    assert.notEqual(r.status('certificate'), 'PASS');
  });

  it('a missing or ambiguous public hosted zone blocks; a private zone does not count', () => {
    const none = run({ 'route53 list-hosted-zones-by-name': { HostedZones: [] } });
    blocked(none);
    assert.equal(none.status('hosted_zone'), 'ABSENT');
    const zone = (id, priv) => ({
      Id: `/hostedzone/${id}`,
      Name: 'divalhr.com.',
      Config: { PrivateZone: priv },
    });
    const two = run({
      'route53 list-hosted-zones-by-name': {
        HostedZones: [zone('Z0AAAAAAAA1111', false), zone('Z0BBBBBBBB2222', false)],
      },
    });
    assert.equal(two.status('hosted_zone'), 'AMBIGUOUS');
    const priv = run({
      'route53 list-hosted-zones-by-name': { HostedZones: [zone('Z0CCCCCCCC3333', true)] },
    });
    assert.equal(priv.status('hosted_zone'), 'ABSENT');
  });

  it('SES: no sender domain, no identity, a pending identity, a sandbox and disabled sending all block', () => {
    const nodomain = run(
      {},
      { args: ['run', '--region', 'us-east-1', '--ami-id', AMI, '--out', '@OUT@'] },
    );
    blocked(nodomain);
    assert.equal(nodomain.status('ses_identity'), 'MISSING');
    const absent = run({ 'sesv2 get-email-identity': { __notfound: true } });
    blocked(absent);
    assert.equal(absent.status('ses_identity'), 'ABSENT');
    const pending = run({
      'sesv2 get-email-identity': {
        VerifiedForSendingStatus: false,
        DkimAttributes: { Status: 'PENDING' },
      },
    });
    blocked(pending);
    assert.equal(pending.status('ses_identity'), 'PENDING');
    assert.equal(pending.status('ses_dkim'), 'PENDING');
    const sandbox = run({
      'sesv2 get-account': {
        ProductionAccessEnabled: false,
        SendingEnabled: true,
        SendQuota: { Max24HourSend: 200 },
      },
    });
    blocked(sandbox);
    assert.equal(sandbox.status('ses_production_access'), 'SANDBOX');
    assert.equal(sandbox.status('quota_ses'), 'LOW');
    const off = run({
      'sesv2 get-account': {
        ProductionAccessEnabled: true,
        SendingEnabled: false,
        SendQuota: { Max24HourSend: 50000 },
      },
    });
    assert.equal(off.status('ses_sending'), 'DISABLED');
  });

  it('DMARC and aligned SPF are read from public DNS without printing values; a failed lookup is UNKNOWN', () => {
    const noSpf = run({}, { env: { FAKE_DIG_NO_SPF: '1', FAKE_DIG_NO_DMARC: '1' } });
    blocked(noSpf);
    assert.equal(noSpf.status('spf_aligned'), 'ABSENT');
    assert.equal(noSpf.status('dmarc'), 'ABSENT');
    const failed = run({}, { env: { FAKE_DIG_FAIL: '1' } });
    blocked(failed);
    assert.equal(failed.status('spf_aligned'), 'UNKNOWN');
    assert.equal(failed.status('dmarc'), 'UNKNOWN');
  });

  it('SPF readiness needs a verified custom MAIL FROM subdomain with its own SPF record, not an apex record', () => {
    const identity = happy()['sesv2 get-email-identity'];
    const withMailFrom = (attrs) => ({
      'sesv2 get-email-identity': { ...identity, MailFromAttributes: attrs },
    });
    const ready = run();
    assert.equal(ready.status('spf_aligned'), 'PASS');
    // An SPF record on the sender domain alone does not make SES mail SPF-aligned: it is information.
    const apexOnly = run({ 'sesv2 get-email-identity': { ...identity, MailFromAttributes: {} } });
    blocked(apexOnly);
    assert.equal(apexOnly.status('spf_domain_record'), 'PASS');
    assert.equal(apexOnly.status('spf_aligned'), 'ABSENT');
    assert.match(apexOnly.report.results.find((x) => x.id === 'spf_aligned').note, /cannot align/);
    assert.equal(apexOnly.report.results.find((x) => x.id === 'spf_domain_record').blocking, false);
    assert.equal(ready.report.results.find((x) => x.id === 'spf_domain_record').blocking, false);
    const foreign = run(
      withMailFrom({ MailFromDomain: 'bounce.other.org', MailFromDomainStatus: 'SUCCESS' }),
    );
    assert.equal(foreign.status('spf_aligned'), 'FAIL');
    const pending = run(
      withMailFrom({ MailFromDomain: 'bounce.mail.example.com', MailFromDomainStatus: 'PENDING' }),
    );
    assert.equal(pending.status('spf_aligned'), 'PENDING');
    const failedDomain = run(
      withMailFrom({ MailFromDomain: 'bounce.mail.example.com', MailFromDomainStatus: 'FAILED' }),
    );
    assert.equal(failedDomain.status('spf_aligned'), 'FAIL');
    const noRecord = run({}, { env: { FAKE_DIG_NO_MAILFROM_SPF: '1' } });
    blocked(noRecord);
    assert.equal(noRecord.status('spf_aligned'), 'ABSENT');
    assert.equal(
      noRecord.status('spf_domain_record'),
      'PASS',
      'the apex record is still reported, as information',
    );
    const mixed = run({ 'sesv2 get-email-identity': { __notfound: true } });
    assert.equal(mixed.status('spf_aligned'), 'ABSENT');
  });

  it('a missing SES SMTP endpoint service or platform endpoint service blocks', () => {
    const services = happy()['ec2 describe-vpc-endpoint-services'].ServiceDetails;
    const withoutSmtp = run({
      'ec2 describe-vpc-endpoint-services': {
        ServiceDetails: services.filter((s) => !s.ServiceName.endsWith('.email-smtp')),
      },
    });
    blocked(withoutSmtp);
    assert.equal(withoutSmtp.status('ses_endpoint_service'), 'ABSENT');
    const withoutKms = run({
      'ec2 describe-vpc-endpoint-services': {
        ServiceDetails: services.filter((s) => !s.ServiceName.endsWith('.kms')),
      },
    });
    assert.equal(withoutKms.status('endpoint_services'), 'INCOMPLETE');
    const withoutS3 = run({
      'ec2 describe-vpc-endpoint-services': {
        ServiceDetails: services.filter((s) => !s.ServiceName.endsWith('.s3')),
      },
    });
    assert.equal(withoutS3.status('endpoint_s3_gateway'), 'ABSENT');
  });

  it('the instance type must be offered in two candidate zones', () => {
    const one = run({
      'ec2 describe-instance-type-offerings': {
        InstanceTypeOfferings: [{ Location: 'us-east-1a' }],
      },
    });
    blocked(one);
    assert.equal(one.status('instance_offering'), 'INCOMPLETE');
    const none = run({ 'ec2 describe-instance-type-offerings': { InstanceTypeOfferings: [] } });
    assert.equal(none.status('instance_offering'), 'ABSENT');
    const oneZone = run({
      'ec2 describe-availability-zones': { AvailabilityZones: [{ ZoneName: 'us-east-1a' }] },
    });
    blocked(oneZone);
    assert.equal(oneZone.status('zones'), 'FAIL');
  });

  it('an existing production-prefixed resource is a COLLISION and is not inspected further', () => {
    const r = run({
      's3api list-buckets': { Buckets: [{ Name: `divalhr-prod-backups-${ACCOUNT}` }] },
    });
    blocked(r);
    assert.equal(r.status('collisions'), 'COLLISION');
    const text = r.stdout + read_(join(r.out, 'report.md'));
    assert.ok(!text.includes(ACCOUNT));
    assert.match(read_(join(r.out, 'report.md')), /S3 bucket/);
    const tagged = run({
      'ec2 describe-vpcs': { Vpcs: [{ Tags: [{ Key: 'Name', Value: 'divalhr-prod-vpc' }] }] },
    });
    assert.equal(tagged.status('collisions'), 'COLLISION');
    const topic = run({
      'sns list-topics': {
        Topics: [{ TopicArn: `arn:aws:sns:us-east-1:${ACCOUNT}:divalhr-prod-alarms` }],
      },
    });
    assert.equal(topic.status('collisions'), 'COLLISION');
  });

  it('a denied permission is UNKNOWN, fails the permission check, and never counts as a pass', () => {
    const r = run({
      'acm list-certificates': { __deny: true },
      'kms list-aliases': { __deny: true },
    });
    blocked(r);
    assert.equal(r.status('certificate'), 'UNKNOWN');
    assert.equal(r.status('api_kms'), 'UNKNOWN');
    assert.equal(r.status('permissions'), 'FAIL');
    assert.equal(r.status('collisions'), 'UNKNOWN');
  });

  it('invalid credentials stop the run at the identity check with a blocker', () => {
    const r = run({ 'sts get-caller-identity': { __deny: true } });
    assert.equal(spawnStatus(r), 3);
    assert.equal(r.status('identity'), 'FAIL');
    assert.equal(r.report.results.length, 1);
  });

  it('quotas: LOW when too small, UNKNOWN when unreadable, OK otherwise; nothing is requested', () => {
    const low = run({
      'service-quotas list-service-quotas vpc': quotas([
        ['VPCs per Region', 5],
        ['Interface VPC endpoints per VPC', 5],
        ['Internet gateways per Region', 5],
      ]),
    });
    blocked(low);
    assert.equal(low.status('quota_endpoints'), 'LOW');
    assert.equal(low.status('quota_vpcs'), 'OK');
    const unreadable = run({ 'service-quotas list-service-quotas ec2': { __deny: true } });
    blocked(unreadable);
    assert.equal(unreadable.status('quota_ec2_vcpus'), 'UNKNOWN');
    const full = run({ 'ec2 describe-vpcs': { Vpcs: [{}, {}, {}, {}, {}] } });
    assert.equal(
      full.status('quota_vpcs'),
      'LOW',
      'five existing VPCs leave no room for the sixth',
    );
    const ok = run();
    assert.equal(ok.status('quota_eip_nat'), 'OK');
    assert.ok(!ok.calls.some((c) => c[1].startsWith('request-')));
  });

  it('the Terraform inputs report which values are not yet verified', () => {
    const r = run({ 'acm list-certificates': { CertificateSummaryList: [] } });
    const note = r.report.results.find((x) => x.id === 'tf_inputs_ready').note;
    assert.match(note, /certificate_arn/);
    assert.doesNotMatch(note, /ami_id/);
  });
});

describe('evidence checksum', () => {
  it('verify fails when a report is altered, replaced, added to or loses its statement', () => {
    const r = run();
    assert.equal(spawnStatus(r), 0);
    const verify = (dir) =>
      spawnSync('python3', ['-I', script, 'verify', dir], { encoding: 'utf8' });
    assert.equal(verify(r.out).status, 0);
    chmodSync(join(r.out, 'report.md'), 0o644);
    writeFileSync(join(r.out, 'report.md'), `${read_(join(r.out, 'report.md'))}\nextra\n`);
    assert.equal(verify(r.out).status, 1, 'tampered report.md');
    const second = run();
    chmodSync(join(second.out, 'report.json'), 0o644);
    writeFileSync(
      join(second.out, 'report.json'),
      read_(join(second.out, 'report.json')).replace('"blockers": []', '"blockers": ["x"]'),
    );
    assert.equal(verify(second.out).status, 1, 'tampered report.json');
    const third = run();
    chmodSync(third.out, 0o755);
    writeFileSync(join(third.out, 'notes.txt'), 'x');
    assert.equal(verify(third.out).status, 1, 'unexpected extra file');
    const fourth = run();
    const text = read_(join(fourth.out, 'report.md')).replace(
      /NO AWS\/DNS\/ACM\/SES RESOURCE WAS CHANGED/g,
      'changed nothing',
    );
    chmodSync(join(fourth.out, 'report.md'), 0o644);
    writeFileSync(join(fourth.out, 'report.md'), text);
    // re-sign so only the statement check can catch it
    const digest = spawnSync(
      'python3',
      [
        '-c',
        `import hashlib,sys;print(hashlib.sha256(open(sys.argv[1],'rb').read()).hexdigest())`,
        join(fourth.out, 'report.md'),
      ],
      { encoding: 'utf8' },
    ).stdout.trim();
    const sums = read_(join(fourth.out, 'SHA256SUMS')).replace(
      /^[0-9a-f]{64}(  report\.md)$/m,
      `${digest}$1`,
    );
    chmodSync(join(fourth.out, 'SHA256SUMS'), 0o644);
    writeFileSync(join(fourth.out, 'SHA256SUMS'), sums);
    const result = verify(fourth.out);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /no-change statement is missing/);
  });

  it('verify refuses a report that smuggles an identifier even with a valid checksum', () => {
    const r = run();
    const md = `${read_(join(r.out, 'report.md'))}\nzone ${ZONE_ID}\n`;
    chmodSync(join(r.out, 'report.md'), 0o644);
    writeFileSync(join(r.out, 'report.md'), md);
    const digest = spawnSync(
      'python3',
      [
        '-c',
        `import hashlib,sys;print(hashlib.sha256(open(sys.argv[1],'rb').read()).hexdigest())`,
        join(r.out, 'report.md'),
      ],
      { encoding: 'utf8' },
    ).stdout.trim();
    chmodSync(join(r.out, 'SHA256SUMS'), 0o644);
    writeFileSync(
      join(r.out, 'SHA256SUMS'),
      read_(join(r.out, 'SHA256SUMS')).replace(/^[0-9a-f]{64}(  report\.md)$/m, `${digest}$1`),
    );
    const result = spawnSync('python3', ['-I', script, 'verify', r.out], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /redaction pattern/);
  });
});

describe('plan readiness is separate and gated', () => {
  const plan = read('ops/production/plan-readiness.sh');

  it('is a separate script: the preflight never plans or touches state', () => {
    assert.doesNotMatch(read('ops/production/preflight.py'), /subprocess[^)]*terraform/s);
    assert.match(plan, /-backend=false/);
    assert.match(plan, /-refresh=false/);
    assert.match(plan, /-lock=false/);
    assert.match(plan, /PREFLIGHT_ALLOW_PLAN/);
    assert.doesNotMatch(plan, /terraform (apply|destroy|import|state|taint|force-unlock)/);
    assert.doesNotMatch(plan, /-out[= ]/, 'no plan file');
    assert.match(plan, /mktemp -d/, 'a throw-away copy');
  });

  it('does not plan when an operator input is missing or still a placeholder', () => {
    const dir = mkdtempSync(join(tmpdir(), 'plan-'));
    const vars = join(dir, 'terraform.tfvars');
    writeFileSync(vars, read('infrastructure/production/terraform/operator.tfvars.example'));
    const fake = join(dir, 'bin');
    spawnSync('mkdir', ['-p', fake]);
    writeFileSync(join(fake, 'terraform'), '#!/bin/sh\necho "terraform was called" >&2\nexit 99\n');
    chmodSync(join(fake, 'terraform'), 0o755);
    const result = spawnSync('bash', [join(root, 'ops/production/plan-readiness.sh'), vars], {
      env: {
        PATH: `${fake}:${process.env.PATH}`,
        HOME: dir,
        PREFLIGHT_REGION: 'us-east-1',
        PREFLIGHT_ALLOW_PLAN: 'yes',
      },
      encoding: 'utf8',
    });
    assert.equal(result.status, 3, result.stdout + result.stderr);
    assert.match(result.stdout, /NOT RUN: operator inputs missing/);
    assert.doesNotMatch(result.stderr, /terraform was called/);
  });
});

describe('evidence is bound to a clean checkout at the approved commit', () => {
  it('refuses without --commit, with an abbreviated or a wrong commit, and calls nothing', () => {
    const none = run({}, { noCommit: true });
    assert.equal(spawnStatus(none), 2);
    assert.match(none.stderr, /--commit is required/);
    const short = run(
      {},
      {
        noCommit: true,
        args: ['run', '--region', 'us-east-1', '--commit', defaultRepo().commit.slice(0, 12)],
      },
    );
    assert.equal(spawnStatus(short), 2);
    assert.match(short.stderr, /40-character/);
    const wrong = run(
      {},
      { noCommit: true, args: ['run', '--region', 'us-east-1', '--commit', 'a'.repeat(40)] },
    );
    assert.equal(spawnStatus(wrong), 2);
    assert.match(wrong.stderr, /not at the approved commit/);
    for (const r of [none, short, wrong])
      assert.equal(r.calls.length, 0, 'refused before any AWS call');
  });

  it('refuses a checkout with an uncommitted change to a tracked file', () => {
    const repo = makeRepo();
    writeFileSync(
      join(repo.dir, 'infrastructure/production/terraform/variables.tf'),
      `${readFileSync(join(repo.dir, 'infrastructure/production/terraform/variables.tf'), 'utf8')}\n# local edit\n`,
    );
    const r = run({}, { repo });
    assert.equal(spawnStatus(r), 2);
    assert.match(r.stderr, /uncommitted changes/);
    assert.equal(r.calls.length, 0);
  });

  it('refuses a checkout with an untracked file under the production paths', () => {
    const repo = makeRepo();
    writeFileSync(join(repo.dir, 'ops/production/stray.sh'), '#!/bin/sh\n');
    const r = run({}, { repo });
    assert.equal(spawnStatus(r), 2);
    assert.match(r.stderr, /untracked or modified files/);
    assert.equal(r.calls.length, 0);
  });

  it('refuses an approved commit that is not on origin/main', () => {
    const repo = makeRepo();
    writeFileSync(
      join(repo.dir, 'infrastructure/production/terraform/variables.tf'),
      `${readFileSync(join(repo.dir, 'infrastructure/production/terraform/variables.tf'), 'utf8')}\n# unmerged\n`,
    );
    git(repo.dir, 'commit', '-q', '-am', 'unmerged work');
    const unmerged = git(repo.dir, 'rev-parse', 'HEAD').stdout.trim();
    const r = run({}, { repo: { ...repo, commit: unmerged } });
    assert.equal(spawnStatus(r), 2);
    assert.match(r.stderr, /not on origin\/main/);
    assert.equal(r.calls.length, 0);
  });

  it('the evidence records the commit, tree and the tool checksum, and verify can pin the commit', () => {
    const repo = makeRepo();
    const r = run({}, { repo });
    assert.equal(spawnStatus(r), 0, r.stderr + r.stdout);
    assert.equal(r.report.commit, repo.commit);
    assert.equal(r.report.tree, git(repo.dir, 'rev-parse', 'HEAD^{tree}').stdout.trim());
    assert.equal(r.report.checkout, 'clean');
    assert.match(r.report.tool_sha256, /^[0-9a-f]{64}$/);
    assert.match(read_(join(r.out, 'report.md')), new RegExp(repo.commit));
    const verify = (...extra) =>
      spawnSync('python3', ['-I', script, 'verify', r.out, ...extra], { encoding: 'utf8' });
    assert.equal(verify().status, 0);
    assert.equal(verify('--expect-commit', repo.commit).status, 0);
    const other = verify('--expect-commit', 'b'.repeat(40));
    assert.equal(other.status, 1);
    assert.match(other.stdout, /different commit/);
  });
});

describe('operator inputs from the environment are validated like the flags', () => {
  const envRun = (env) =>
    run({}, { env, args: ['run', '--region', 'us-east-1', '--out', '@OUT@'] });

  it('refuses a sender domain from the environment that is an address, mixed case, a test host or multi-line', () => {
    for (const bad of [
      'ops@mail.example.com',
      'Mail.Example.com',
      'hr-dev.dival.ai',
      'a.example.com\nb.example.com',
      'mail.example.com ',
      'localhost',
      '203.0.113.7',
      'x.com;touch-x',
    ]) {
      const r = envRun({ PREFLIGHT_SENDER_DOMAIN: bad, PREFLIGHT_AMI_ID: AMI });
      assert.equal(spawnStatus(r), 2, JSON.stringify(bad));
      assert.match(r.stderr, /sender domain/);
      assert.equal(r.calls.length, 0, 'refused before any AWS call');
    }
  });

  it('refuses a malformed AMI id from the environment', () => {
    for (const bad of ['not-an-ami', 'ami-XYZ', `${AMI}\n${AMI}`]) {
      const r = envRun({ PREFLIGHT_AMI_ID: bad, PREFLIGHT_SENDER_DOMAIN: 'mail.example.com' });
      assert.equal(spawnStatus(r), 2, JSON.stringify(bad));
      assert.match(r.stderr, /AMI id/);
    }
  });

  it('accepts valid environment values and a flag still wins over the environment', () => {
    const ok = envRun({ PREFLIGHT_SENDER_DOMAIN: 'mail.example.com', PREFLIGHT_AMI_ID: AMI });
    assert.equal(spawnStatus(ok), 0, ok.stderr + ok.stdout);
    assert.equal(ok.status('ses_identity'), 'VERIFIED');
    assert.equal(ok.status('ami_available'), 'PASS');
    const flagWins = run(
      {},
      {
        env: { PREFLIGHT_SENDER_DOMAIN: 'ops@bad.example.com' },
        args: [
          'run',
          '--region',
          'us-east-1',
          '--ami-id',
          AMI,
          '--sender-domain',
          'mail.example.com',
          '--out',
          '@OUT@',
        ],
      },
    );
    assert.equal(spawnStatus(flagWins), 0, flagWins.stderr);
  });
});

describe('a Terraform plan is bound to a commit, a one-run approval and the tfvars checksum', () => {
  const TF_STUB = `#!/bin/sh
echo "$@" >> "$FAKE_TF_LOG"
case "$1" in
  init|validate) exit 0 ;;
  plan) echo "\${FAKE_PLAN_SUMMARY:-Plan: 55 to add, 0 to change, 0 to destroy.}"; exit 0 ;;
  *) exit 99 ;;
esac
`;
  const setup = () => {
    const repo = makeRepo(['ops/production/plan-readiness.sh']);
    chmodSync(join(repo.dir, 'ops/production/plan-readiness.sh'), 0o755);
    const work = mkdtempSync(join(tmpdir(), 'plan-work-'));
    mkdirSync(join(work, 'bin'));
    writeFileSync(join(work, 'bin/terraform'), TF_STUB);
    chmodSync(join(work, 'bin/terraform'), 0o755);
    const vars = join(work, 'terraform.tfvars');
    writeFileSync(
      vars,
      [
        'region = "us-east-1"',
        'availability_zones = ["us-east-1a", "us-east-1b"]',
        `ami_id = "${AMI}"`,
        `certificate_arn = "${CERT_ARN}"`,
        'manage_dns = false',
        'alarm_email = "alarms-placeholder"',
        'email_submission_port = 587',
        '',
      ].join('\n'),
    );
    const sha = spawnSync(
      'python3',
      [
        '-c',
        "import hashlib,sys;print(hashlib.sha256(open(sys.argv[1],'rb').read()).hexdigest())",
        vars,
      ],
      { encoding: 'utf8' },
    ).stdout.trim();
    const log = join(work, 'terraform.log');
    const exec = (env = {}) => {
      const result = spawnSync('bash', [join(repo.dir, 'ops/production/plan-readiness.sh'), vars], {
        env: {
          PATH: `${join(work, 'bin')}:${process.env.PATH}`,
          HOME: work,
          FAKE_TF_LOG: log,
          PREFLIGHT_REGION: 'us-east-1',
          ...env,
        },
        encoding: 'utf8',
      });
      const calls = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
      return { ...result, code: result.status, calls };
    };
    const bound = (extra = {}) => ({
      PREFLIGHT_ALLOW_PLAN: 'yes',
      PREFLIGHT_APPROVED_COMMIT: repo.commit,
      PREFLIGHT_PLAN_APPROVAL: 'PR-234#approval-one',
      PREFLIGHT_TFVARS_SHA256: sha,
      ...extra,
    });
    return { repo, work, vars, sha, exec, bound, log };
  };

  it('offline mode needs no approval, plans nothing and consumes nothing', () => {
    const t = setup();
    const r = t.exec();
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /plan: NOT RUN/);
    assert.deepEqual(
      r.calls.map((c) => c.split(' ')[0]),
      ['init', 'validate'],
    );
    assert.ok(!existsSync(join(t.repo.dir, 'preflight-evidence')));
  });

  it('refuses a plan without the approved commit, the approval reference or the checksum', () => {
    const t = setup();
    for (const [drop, pattern] of [
      ['PREFLIGHT_APPROVED_COMMIT', /full 40-character approved commit/],
      ['PREFLIGHT_PLAN_APPROVAL', /approval reference/],
      ['PREFLIGHT_TFVARS_SHA256', /sha256 of the tfvars/],
    ]) {
      const env = t.bound();
      delete env[drop];
      const r = t.exec(env);
      assert.equal(r.code, 2, drop);
      assert.match(r.stderr, pattern);
      assert.ok(!r.calls.some((c) => c.startsWith('plan')), 'no plan');
    }
  });

  it('refuses a wrong commit, a dirty checkout, an unmerged commit and a changed tfvars file', () => {
    const t = setup();
    const wrong = t.exec(t.bound({ PREFLIGHT_APPROVED_COMMIT: 'c'.repeat(40) }));
    assert.equal(wrong.code, 2);
    assert.match(wrong.stderr, /not at the approved commit/);
    const badSha = t.exec(t.bound({ PREFLIGHT_TFVARS_SHA256: 'd'.repeat(64) }));
    assert.equal(badSha.code, 2);
    assert.match(badSha.stderr, /does not match the approved checksum/);
    writeFileSync(join(t.repo.dir, 'ops/production/stray.sh'), 'x');
    const dirty = t.exec(t.bound());
    assert.equal(dirty.code, 2);
    assert.match(dirty.stderr, /untracked or modified/);
    const u = setup();
    writeFileSync(
      join(u.repo.dir, 'ops/production/preflight.py'),
      `${readFileSync(join(u.repo.dir, 'ops/production/preflight.py'), 'utf8')}\n# unmerged\n`,
    );
    git(u.repo.dir, 'commit', '-q', '-am', 'unmerged');
    const head = git(u.repo.dir, 'rev-parse', 'HEAD').stdout.trim();
    const unmerged = u.exec(u.bound({ PREFLIGHT_APPROVED_COMMIT: head }));
    assert.equal(unmerged.code, 2);
    assert.match(unmerged.stderr, /not on origin\/main/);
    for (const r of [wrong, badSha, dirty, unmerged])
      assert.ok(!r.calls.some((c) => c.startsWith('plan')));
    const edited = setup();
    writeFileSync(edited.vars, `${readFileSync(edited.vars, 'utf8')}# edited\n`);
    const changed = edited.exec(edited.bound());
    assert.equal(changed.code, 2);
    assert.match(changed.stderr, /does not match the approved checksum/);
  });

  it('plans exactly once per approval: refresh-disabled, lock-free, no state, nothing applied', () => {
    const t = setup();
    const first = t.exec(t.bound());
    assert.equal(first.code, 0, first.stdout + first.stderr);
    assert.match(first.stdout, /plan bound to commit/);
    assert.match(first.stdout, /Plan: 55 to add, 0 to change, 0 to destroy\./);
    assert.match(first.stdout, /NO AWS\/DNS\/ACM\/SES RESOURCE WAS CHANGED/);
    assert.deepEqual(
      first.calls.map((c) => c.split(' ')[0]),
      ['init', 'validate', 'plan'],
    );
    const plan = first.calls.find((c) => c.startsWith('plan'));
    assert.match(plan, /-refresh=false/);
    assert.match(plan, /-lock=false/);
    assert.doesNotMatch(plan, /-out/);
    const ledger = join(t.repo.dir, 'preflight-evidence/plan-approvals');
    assert.equal(readdirSync(ledger).length, 1, 'the approval was consumed');
    assert.match(
      read_(join(ledger, readdirSync(ledger)[0], 'binding.txt')),
      new RegExp(`${t.repo.commit}[\\s\\S]*${t.sha}`),
    );
    const second = t.exec(t.bound());
    assert.equal(second.code, 2);
    assert.match(second.stderr, /already used for a plan/);
    assert.equal(second.calls.filter((c) => c.startsWith('plan')).length, 1, 'no second plan');
    const fresh = t.exec(t.bound({ PREFLIGHT_PLAN_APPROVAL: 'PR-234#approval-two' }));
    assert.equal(fresh.code, 0, fresh.stderr);
    for (const call of fresh.calls) assert.doesNotMatch(call, /^(apply|destroy|import|state)/);
    assert.equal(
      spawnSync(
        'git',
        ['status', '--porcelain', '--untracked-files=all', '--', 'infrastructure', 'ops'],
        { cwd: t.repo.dir, encoding: 'utf8' },
      ).stdout.trim(),
      '',
      'nothing written into the production paths',
    );
  });

  it('a failed or destructive plan still consumes the approval and is never reported as a pass', () => {
    const t = setup();
    const destructive = t.exec(
      t.bound({ FAKE_PLAN_SUMMARY: 'Plan: 1 to add, 1 to change, 0 to destroy.' }),
    );
    assert.equal(destructive.code, 2);
    assert.match(destructive.stderr, /changes or destroys/);
    const again = t.exec(t.bound());
    assert.equal(again.code, 2);
    assert.match(again.stderr, /already used/);
  });

  it('the script text binds the plan to the three inputs and never applies', () => {
    const plan = read('ops/production/plan-readiness.sh');
    for (const name of [
      'PREFLIGHT_APPROVED_COMMIT',
      'PREFLIGHT_PLAN_APPROVAL',
      'PREFLIGHT_TFVARS_SHA256',
    ])
      assert.match(plan, new RegExp(name));
    assert.match(plan, /mkdir "\$LEDGER\/\$APPROVAL_ID"/);
    assert.match(plan, /merge-base --is-ancestor/);
  });
});

describe('template, CI and documentation', () => {
  it('the operator template holds placeholders only and never a real identifier', () => {
    const text = read('infrastructure/production/terraform/operator.tfvars.example');
    assert.match(text, /region\s*=\s*"us-east-1"/);
    assert.match(text, /manage_dns\s*=\s*false/);
    assert.match(text, /email_submission_port\s*=\s*587/);
    assert.doesNotMatch(text, /\b\d{12}\b|arn:aws|\bami-[0-9a-f]{6,}|\bZ[0-9A-Z]{8,}\b|@/);
    assert.equal((text.match(/REPLACE/g) ?? []).length >= 4, true);
    assert.match(read('infrastructure/production/terraform/.gitignore'), /\*\.tfvars/);
    assert.match(read('.gitignore'), /preflight-evidence/);
  });

  it('the production-infrastructure CI job runs these tests and shellchecks the new scripts', () => {
    const workflow = read('.github/workflows/production-infra.yml');
    assert.match(workflow, /scripts\/ops\/preflight\.test\.mjs/);
    assert.match(workflow, /node --test[^\n]*preflight\.test\.mjs/);
    assert.match(workflow, /ops\/production\/\*\.sh/);
    assert.match(read('package.json'), /scripts\/ops\/preflight\.test\.mjs/);
  });

  it('the documentation states the sequencing correction, the cost call-outs and the endpoint count', () => {
    const doc = read('docs/OPS-PRODUCTION-PREFLIGHT.md');
    assert.match(doc, /certificate[^\n]*before[^\n]*(provision|Terraform)/i);
    assert.match(doc, /NO AWS\/DNS\/ACM\/SES RESOURCE WAS CHANGED/);
    assert.equal(interfaceNames().length, 10, 'the Terraform asks for ten interface endpoints');
    assert.match(doc, /\bten interface/i);
    assert.match(doc, /not an invoice/i);
    assert.match(doc, /--commit/);
    assert.match(doc, /one-run approval/i);
    assert.match(doc, /custom MAIL FROM/);
    assert.match(doc, /clean checkout/i);
    const runbook = read('docs/OPS-PRODUCTION.md');
    assert.match(runbook, /certificate[^\n]*(before|prior to)[^\n]*(provision|apply)/i);
    assert.match(runbook, /ISSUED[^\n]*_before_ provisioning/, 'step 1 puts the certificate first');
    assert.ok(
      runbook.indexOf('**Provision**') > runbook.indexOf('ISSUED _before_ provisioning'),
      'the certificate step precedes provisioning in the setup sequence',
    );
  });

  it('the planning estimate adds up and states its assumptions', () => {
    const doc = read('docs/OPS-PRODUCTION-PREFLIGHT.md');
    const rows = [...doc.matchAll(/^\| (?!\*\*Total)([^|]+) \| ([^|]+) \| (\d+) \| (\d+) \|$/gm)];
    assert.ok(rows.length >= 14, 'every cost line has an assumption, a low and a high');
    const low = rows.reduce((sum, row) => sum + Number(row[3]), 0);
    const high = rows.reduce((sum, row) => sum + Number(row[4]), 0);
    assert.match(
      doc,
      new RegExp(`\\| \\*\\*Total\\*\\* \\|  \\| \\*\\*${low}\\*\\* \\| \\*\\*${high}\\*\\* \\|`),
    );
    assert.match(doc, /Ten interface VPC endpoints/);
  });
});
