// OPS-PROD-002 (Issue #235): tooling tests of the production DNS, ACM and SES identity tool
// (ops/production/dns-email.py). They run the real script against a FAKE stateful `aws` and `dig` on
// PATH: no credentials, no network, nothing created. They prove the exact write allow-list, that a
// wrong region, commit, dirty checkout or reused approval makes zero writes, that existing or
// ambiguous resources stop, that resuming creates no duplicates, that SES production access waits for
// readiness, and that no secret, contact, token or identifier can enter the evidence.
//   node --test scripts/ops/dns-email.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (path) => readFileSync(join(root, path), 'utf8');
const source = read('ops/production/dns-email.py');
const CONTACT = 'monitored-contact@private-company.org';
const COMMIT_FILES = ['ops/production/preflight.py', 'ops/production/dns-email.py'];

const FAKE_AWS = String.raw`#!/usr/bin/env python3
import hashlib, json, os, sys
CFG = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "fake-env.json")))
def env_record(tool):
    ops = sorted(k for k in os.environ if k.upper().startswith("OPS_"))
    leaked = any(secret and secret in value for secret in CFG.get("secrets", []) for value in os.environ.values())
    with open(CFG["FAKE_ENV_LOG"], "a") as fh:
        fh.write(json.dumps({"tool": tool, "ops_env": ops, "secret_in_env": leaked, "names": sorted(os.environ)}) + "\n")
env_record("aws")
argv = sys.argv[1:]
if argv[:2] == ["configure", "get"]:
    print(CFG.get("FAKE_CONFIGURED_REGION", ""))
    sys.exit(0)
service, op = argv[0], argv[1]
flags, cur = {}, None
for token in argv[2:]:
    if token.startswith("--"):
        cur = token
        flags[cur] = []
    elif cur:
        flags[cur].append(token)
path = CFG["FAKE_STATE"]
st = json.load(open(path))
entry = {"argv": argv}
def save():
    json.dump(st, open(path, "w"))
def finish(code=0, out=None, err=None):
    with open(CFG["FAKE_AWS_LOG"], "a") as fh:
        fh.write(json.dumps(entry) + "\n")
    if err:
        sys.stderr.write("An error occurred (%s) when calling %s: account 123456789012 arn:aws:iam::123456789012:user/op\n" % (err, op))
    if out is not None:
        print(json.dumps(out))
    sys.exit(code)
def count(key):
    st["counters"][key] = st["counters"].get(key, 0) + 1
    save()
    return st["counters"][key]
if (service + " " + op) in CFG.get("FAKE_DENY", "").split(","):
    finish(254, err="AccessDenied")
NS = ["ns-101.awsdns-12.com", "ns-202.awsdns-25.net", "ns-303.awsdns-37.org", "ns-404.awsdns-48.co.uk"]
def zone_doc(z):
    return {"Id": "/hostedzone/" + z["id"], "Name": z["name"], "CallerReference": z["ref"], "Config": {"PrivateZone": z.get("private", False)}}
def md5(text):
    return hashlib.md5(text.encode()).hexdigest()
def cert_doc(arn):
    c = st["certs"][arn]
    n = count("describe-" + arn)
    ready = n > int(CFG.get("FAKE_ACM_RECORDS_AFTER", "0"))
    issued = CFG.get("FAKE_ACM_ISSUED") == "1" or (CFG.get("FAKE_ACM_ISSUED_AFTER") and n >= int(CFG["FAKE_ACM_ISSUED_AFTER"]))
    options = []
    for d in c["names"]:
        o = {"DomainName": d, "ValidationStatus": "SUCCESS" if issued else "PENDING_VALIDATION"}
        if ready:
            o["ResourceRecord"] = {"Name": "_" + md5(d) + "." + d + ".", "Type": "CNAME", "Value": "_" + md5(d + "v") + ".xyzxyzxyz.acm-validations.aws."}
        options.append(o)
    return {"Certificate": {"CertificateArn": arn, "DomainName": c["names"][0], "SubjectAlternativeNames": c["names"], "Status": "ISSUED" if issued else "PENDING_VALIDATION", "DomainValidationOptions": options}}
def identity_doc(name):
    i = st["identities"][name]
    n = count("identity")
    ready = CFG.get("FAKE_SES_READY") == "1" or (CFG.get("FAKE_SES_READY_AFTER") and n >= int(CFG["FAKE_SES_READY_AFTER"]))
    doc = {"IdentityType": "DOMAIN", "VerifiedForSendingStatus": bool(ready), "DkimAttributes": {"SigningEnabled": True, "Status": "SUCCESS" if ready else "PENDING", "Tokens": i["tokens"]}, "MailFromAttributes": {}}
    if i.get("mail_from"):
        doc["MailFromAttributes"] = {"MailFromDomain": i["mail_from"], "BehaviorOnMxFailure": i["behavior"], "MailFromDomainStatus": "SUCCESS" if ready else "PENDING"}
    return doc
def batch_file():
    return flags["--change-batch"][0][len("file://"):]
if service == "sts" and op == "get-caller-identity":
    finish(0, {"Account": "123456789012", "Arn": "arn:aws:iam::123456789012:user/operator", "UserId": "AIDAEXAMPLEEXAMPLE"})
if service == "route53" and op == "list-hosted-zones-by-name":
    want = flags["--dns-name"][0] + "."
    finish(0, {"HostedZones": [zone_doc(z) for z in st["zones"] if z["name"] == want]})
if service == "route53" and op == "create-hosted-zone":
    ref = flags["--caller-reference"][0]
    if any(z["ref"] == ref for z in st["zones"]):
        finish(254, err="HostedZoneAlreadyExists")
    z = {"id": "Z0FAKEZONE001", "name": flags["--name"][0] + ".", "ref": ref, "ns": NS}
    st["zones"].append(z)
    st["records"][z["id"]] = [{"Name": z["name"], "Type": "NS", "TTL": 172800, "ResourceRecords": [{"Value": n + "."} for n in NS]}, {"Name": z["name"], "Type": "SOA", "TTL": 900, "ResourceRecords": [{"Value": NS[0] + ". awsdns-hostmaster.amazon.com. 1 7200 900 1209600 86400"}]}]
    save()
    finish(0, {"HostedZone": zone_doc(z), "DelegationSet": {"NameServers": NS}})
if service == "route53" and op == "get-hosted-zone":
    zid = flags["--id"][0]
    z = [x for x in st["zones"] if x["id"] == zid]
    if not z:
        finish(254, err="NoSuchHostedZone")
    finish(0, {"HostedZone": zone_doc(z[0]), "DelegationSet": {"NameServers": z[0].get("ns", NS)}})
if service == "route53" and op == "list-resource-record-sets":
    finish(0, {"ResourceRecordSets": st["records"].get(flags["--hosted-zone-id"][0], [])})
if service == "route53" and op == "change-resource-record-sets":
    batch = json.load(open(batch_file()))
    entry["batch"] = [[c["Action"], c["ResourceRecordSet"]["Name"], c["ResourceRecordSet"]["Type"]] for c in batch["Changes"]]
    rows = st["records"][flags["--hosted-zone-id"][0]]
    for c in batch["Changes"]:
        r = c["ResourceRecordSet"]
        if any(x["Name"] == r["Name"] and x["Type"] == r["Type"] for x in rows):
            finish(254, err="InvalidChangeBatch")
    for c in batch["Changes"]:
        rows.append(c["ResourceRecordSet"])
    save()
    finish(0, {"ChangeInfo": {"Id": "/change/C0FAKE", "Status": "PENDING"}})
if service == "acm" and op == "list-certificates":
    finish(0, {"CertificateSummaryList": [{"CertificateArn": a, "DomainName": c["names"][0]} for a, c in st["certs"].items()]})
if service == "acm" and op == "describe-certificate":
    arn = flags["--certificate-arn"][0]
    if arn not in st["certs"]:
        finish(254, err="ResourceNotFoundException")
    finish(0, cert_doc(arn))
if service == "acm" and op == "request-certificate":
    names = [flags["--domain-name"][0]] + flags["--subject-alternative-names"]
    token = flags["--idempotency-token"][0]
    for a, c in st["certs"].items():
        if c.get("token") == token:
            finish(0, {"CertificateArn": a})
    arn = "arn:aws:acm:us-east-1:123456789012:certificate/%s-0000-4000-8000-%s" % (md5(token)[:8], md5(token)[8:20])
    st["certs"][arn] = {"names": names, "token": token}
    save()
    finish(0, {"CertificateArn": arn})
if service == "sesv2" and op == "create-email-identity":
    name = flags["--email-identity"][0]
    entry["dkim"] = flags.get("--dkim-signing-attributes")
    if flags.get("--dkim-signing-attributes") != ["NextSigningKeyLength=RSA_2048_BIT"]:
        finish(254, err="InvalidParameterValue")
    if name in st["identities"]:
        finish(254, err="AlreadyExistsException")
    tokens = [md5(name + str(i)) for i in range(3)]
    st["identities"][name] = {"tokens": tokens}
    save()
    finish(0, {"IdentityType": "DOMAIN", "DkimAttributes": {"Status": "PENDING", "Tokens": tokens}})
if service == "sesv2" and op == "get-email-identity":
    name = flags["--email-identity"][0]
    if name not in st["identities"]:
        finish(254, err="NotFoundException")
    finish(0, identity_doc(name))
if service == "sesv2" and op == "put-email-identity-mail-from-attributes":
    i = st["identities"][flags["--email-identity"][0]]
    i["mail_from"] = flags["--mail-from-domain"][0]
    i["behavior"] = flags["--behavior-on-mx-failure"][0]
    save()
    finish(0, {})
if service == "sesv2" and op == "get-account":
    a = st["account"]
    doc = {"ProductionAccessEnabled": a.get("enabled", False), "SendingEnabled": True}
    if a.get("review"):
        doc["Details"] = {"ReviewDetails": {"Status": a["review"]}}
    finish(0, doc)
if service == "sesv2" and op == "put-account-details":
    payload = json.load(open(flags["--cli-input-json"][0][len("file://"):]))
    entry["payload_keys"] = sorted(payload)
    mode = CFG.get("FAKE_PUT_ACCOUNT", "ok")
    if mode == "fail":
        finish(254, err="RequestTimeout")
    if mode == "lost":
        st["account"]["review"] = "PENDING"
        st["account"]["submitted"] = st["account"].get("submitted", 0) + 1
        save()
        finish(254, err="RequestTimeout")
    st["account"]["review"] = "PENDING"
    st["account"]["submitted"] = st["account"].get("submitted", 0) + 1
    save()
    finish(0, {})
finish(254, err="InternalFailure")
`;

const FAKE_DIG = String.raw`#!/usr/bin/env python3
import json, os, sys
CFG = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "fake-env.json")))
ops = sorted(k for k in os.environ if k.upper().startswith("OPS_"))
leaked = any(secret and secret in value for secret in CFG.get("secrets", []) for value in os.environ.values())
with open(CFG["FAKE_ENV_LOG"], "a") as fh:
    fh.write(json.dumps({"tool": "dig", "ops_env": ops, "secret_in_env": leaked, "names": sorted(os.environ)}) + "\n")
a = sys.argv[1:]
if CFG.get("FAKE_DIG_FAIL"):
    sys.exit(9)
opts = [x for x in a if x.startswith("+")]
rest = [x for x in a if not x.startswith(("+", "@"))]
name, rtype = rest[0], rest[1]
st = json.load(open(CFG["FAKE_STATE"]))
ns = sorted(n for z in st["zones"] for n in z.get("ns", ["ns-101.awsdns-12.com", "ns-202.awsdns-25.net", "ns-303.awsdns-37.org", "ns-404.awsdns-48.co.uk"]))
delegated = CFG.get("FAKE_DELEGATED") == "1"
published = CFG.get("FAKE_DNS_RECORDS") == "1"
lines = []
if rtype == "NS" and name == "divalhr.com":
    lines = [n + "." for n in ns] if delegated else ["ns49.domaincontrol.com.", "ns50.domaincontrol.com."]
elif rtype == "A" and name == "divalhr.com" and CFG.get("FAKE_PARKING"):
    lines = ["203.0.113.5"]
elif rtype == "SOA" and name == "divalhr.com":
    lines = ["ns-101.awsdns-12.com. awsdns-hostmaster.amazon.com. 1 7200 900 1209600 86400"]
elif published and rtype == "TXT" and name == "_dmarc.divalhr.com":
    lines = ['"v=DMARC1; p=none; pct=100; adkim=r; aspf=r"']
elif published and rtype == "TXT" and name == "mail.divalhr.com":
    lines = ['"v=spf1 include:amazonses.com -all"']
elif published and rtype == "MX" and name == "mail.divalhr.com":
    lines = ["10 feedback-smtp.us-east-1.amazonses.com."]
if "+comments" in opts:
    flags = "qr rd" if CFG.get("FAKE_NO_AA") else "qr aa rd"
    print(";; flags: %s; QUERY: 1, ANSWER: 1, AUTHORITY: 0, ADDITIONAL: 1" % flags)
    print("divalhr.com.\t900\tIN\tSOA\t" + lines[0])
    sys.exit(0)
for line in lines:
    print(line)
`;
const GIT_SHIM = (realGit) => String.raw`#!/usr/bin/env python3
import json, os, sys
CFG = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "fake-env.json")))
ops = sorted(k for k in os.environ if k.upper().startswith("OPS_"))
leaked = any(secret and secret in value for secret in CFG.get("secrets", []) for value in os.environ.values())
with open(CFG["FAKE_ENV_LOG"], "a") as fh:
    fh.write(json.dumps({"tool": "git", "ops_env": ops, "secret_in_env": leaked, "names": sorted(os.environ)}) + "\n")
os.execv("${realGit}", ["git"] + sys.argv[1:])
`;
const FORBIDDEN_TOOL = (log) => `#!/bin/sh\necho "$0 $*" >> "${log}"\nexit 99\n`;

const GIT = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false'];
const git = (cwd, ...args) => spawnSync('git', [...GIT, ...args], { cwd, encoding: 'utf8' });

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'dnsemail-repo-'));
  const tfSrc = join(root, 'infrastructure/production/terraform');
  mkdirSync(join(dir, 'infrastructure/production/terraform'), { recursive: true });
  mkdirSync(join(dir, 'ops/production'), { recursive: true });
  for (const name of readdirSync(tfSrc).filter((n) => /\.tf$|\.example$|\.hcl$/.test(n))) {
    cpSync(join(tfSrc, name), join(dir, 'infrastructure/production/terraform', name));
  }
  for (const rel of COMMIT_FILES) cpSync(join(root, rel), join(dir, rel));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'approved');
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  return { dir, commit: git(dir, 'rev-parse', 'HEAD').stdout.trim() };
}
let sharedRepo;
const defaultRepo = () => (sharedRepo ??= makeRepo());

/** One fake account and one state directory; `exec` runs a stage of the real tool against them. */
function setup(options = {}) {
  const repo = options.repo ?? defaultRepo();
  const work = mkdtempSync(join(tmpdir(), 'dnsemail-work-'));
  const bin = join(work, 'bin');
  mkdirSync(bin);
  const realGit = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
  for (const [name, text] of [
    ['aws', FAKE_AWS],
    ['dig', FAKE_DIG],
    ['git', GIT_SHIM(realGit)],
    ['terraform', FORBIDDEN_TOOL(join(work, 'forbidden.log'))],
    ['curl', FORBIDDEN_TOOL(join(work, 'forbidden.log'))],
    ['wget', FORBIDDEN_TOOL(join(work, 'forbidden.log'))],
    ['gh', FORBIDDEN_TOOL(join(work, 'forbidden.log'))],
  ]) {
    writeFileSync(join(bin, name), text);
    chmodSync(join(bin, name), 0o755);
  }
  const statePath = join(work, 'fake-state.json');
  const initial = {
    zones: [],
    records: {},
    certs: {},
    identities: {},
    account: {},
    counters: {},
    ...(options.account ?? {}),
  };
  writeFileSync(statePath, JSON.stringify(initial));
  const log = join(work, 'aws.log');
  const forbidden = join(work, 'forbidden.log');
  const envLog = join(work, 'env.log');
  const envRecords = () =>
    existsSync(envLog)
      ? readFileSync(envLog, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];
  const stateRoot = join(work, 'state-root');
  let counter = 0;
  const calls = () =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];
  const writes = () => calls().filter((c) => WRITE_OPS.has(`${c.argv[0]} ${c.argv[1]}`));
  const fake = () => JSON.parse(readFileSync(statePath, 'utf8'));
  const setFake = (mutate) => {
    const doc = fake();
    mutate(doc);
    writeFileSync(statePath, JSON.stringify(doc));
  };
  const exec = (stage, o = {}) => {
    const approval =
      o.approval === null ? '' : (o.approval ?? `approval-${counter++}-${work.slice(-6)}`);
    const flagsFromTest = Object.fromEntries(
      Object.entries(o.env ?? {}).filter(([k]) => k.startsWith('FAKE_')),
    );
    const realEnv = Object.fromEntries(
      Object.entries(o.env ?? {}).filter(([k]) => !k.startsWith('FAKE_')),
    );
    writeFileSync(
      join(bin, 'fake-env.json'),
      JSON.stringify({
        FAKE_STATE: statePath,
        FAKE_AWS_LOG: log,
        FAKE_FORBIDDEN_LOG: forbidden,
        FAKE_ENV_LOG: envLog,
        FAKE_CONFIGURED_REGION: o.configured ?? 'us-east-1',
        secrets: [approval, realEnv.OPS_SES_CONTACT ?? ''].filter(Boolean),
        ...flagsFromTest,
      }),
    );
    const env = {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: work,
      ...(approval ? { OPS_APPROVAL: approval } : {}),
      ...realEnv,
    };
    const r = repo === defaultRepo() && o.repo ? o.repo : (o.repo ?? repo);
    const args = o.args ?? [
      stage,
      '--region',
      'us-east-1',
      '--commit',
      r.commit,
      '--state-root',
      stateRoot,
      '--poll-seconds',
      '0',
      '--poll-interval',
      '0',
    ];
    const result = spawnSync(
      'python3',
      ['-I', join(r.dir, 'ops/production/dns-email.py'), ...args],
      {
        cwd: r.dir,
        env,
        encoding: 'utf8',
      },
    );
    const evidence = /^evidence: (.+)$/m.exec(result.stdout)?.[1];
    return { ...result, code: result.status, evidence, out: `${result.stdout}\n${result.stderr}` };
  };
  return {
    repo,
    work,
    stateRoot,
    exec,
    calls,
    writes,
    fake,
    setFake,
    forbidden,
    statePath,
    envRecords,
  };
}
const WRITE_OPS = new Set([
  'route53 create-hosted-zone',
  'route53 change-resource-record-sets',
  'acm request-certificate',
  'sesv2 create-email-identity',
  'sesv2 put-email-identity-mail-from-attributes',
  'sesv2 put-account-details',
]);
const ready = {
  FAKE_SES_READY: '1',
  FAKE_ACM_ISSUED: '1',
  FAKE_DELEGATED: '1',
  FAKE_DNS_RECORDS: '1',
};
const report = (r) => JSON.parse(readFileSync(join(r.evidence, 'report.json'), 'utf8'));
const status = (r, id) => report(r).results.find((x) => x.id === id)?.status;
const names = (calls) => calls.map((c) => `${c.argv[0]} ${c.argv[1]}`);
const tamper = (file, edit) => {
  chmodSync(file, 0o600);
  writeFileSync(file, edit(readFileSync(file, 'utf8')));
};

/** A prepared account: inspect and prepare done once. */
function prepared(options) {
  const t = setup(options);
  assert.equal(t.exec('inspect').code, 0);
  const p = t.exec('prepare-dns-email');
  assert.equal(p.code, 0, p.out);
  return { t, p };
}

/** Every stage up to and including the SES submission, so that final verification may run. */
function submitted(options) {
  const { t } = prepared(options);
  const d = t.exec('verify-delegation', { env: { FAKE_DELEGATED: '1' } });
  assert.equal(d.code, 0, d.out);
  const s = t.exec('submit-ses-production-access', { env: { ...ready, OPS_SES_CONTACT: CONTACT } });
  assert.equal(s.code, 0, s.out);
  return { t, s };
}

describe('the exact AWS boundary', () => {
  const operations = spawnSync(
    'python3',
    ['-I', join(root, 'ops/production/dns-email.py'), 'operations'],
    {
      encoding: 'utf8',
    },
  )
    .stdout.trim()
    .split('\n')
    .map((l) => l.split(/\s+/));

  it('lists exactly six writes, the approved ones, and only describe, list or get reads', () => {
    const writes = operations.filter((o) => o[0] === 'write').map((o) => `${o[1]} ${o[2]}`);
    assert.deepEqual(writes.sort(), [...WRITE_OPS].sort());
    const reads = operations.filter((o) => o[0] === 'read');
    assert.equal(reads.length, 8);
    for (const [, service, operation] of reads) {
      assert.match(operation, /^(describe|list|get)-/, `${service} ${operation}`);
    }
    assert.ok(
      !operations.some((o) => /delete|send|credential|access-key|smtp|terraform/.test(o.join(' '))),
    );
  });

  it('refuses every other operation, argument and value before a process starts', () => {
    const cases = [
      ['route53', 'delete-hosted-zone', ['--id', 'Z0FAKEZONE001'], true],
      ['route53', 'change-tags-for-resource', [], true],
      ['sesv2', 'send-email', [], true],
      ['sesv2', 'create-email-identity', ['--email-identity', 'someone@example.org'], true],
      [
        'sesv2',
        'create-email-identity',
        [
          '--email-identity',
          'divalhr.com',
          '--dkim-signing-attributes',
          'NextSigningKeyLength=RSA_1024',
        ],
        true,
      ],
      ['sesv2', 'delete-email-identity', ['--email-identity', 'divalhr.com'], true],
      [
        'sesv2',
        'create-email-identity',
        [
          '--email-identity',
          'divalhr.com',
          '--dkim-signing-attributes',
          'NextSigningKeyLength=RSA_2048',
        ],
        true,
      ],
      [
        'sesv2',
        'create-email-identity',
        [
          '--email-identity',
          'divalhr.com',
          '--dkim-signing-attributes',
          'NextSigningKeyLength=RSA_1024_BIT',
        ],
        true,
      ],
      [
        'sesv2',
        'create-email-identity',
        [
          '--email-identity',
          'divalhr.com',
          '--dkim-signing-attributes',
          'nextsigningkeylength=rsa_2048_bit',
        ],
        true,
      ],
      [
        'sesv2',
        'create-email-identity',
        [
          '--email-identity',
          'hr-dev.dival.ai',
          '--dkim-signing-attributes',
          'NextSigningKeyLength=RSA_2048',
        ],
        true,
      ],
      [
        'sesv2',
        'put-email-identity-mail-from-attributes',
        [
          '--email-identity',
          'divalhr.com',
          '--mail-from-domain',
          'mail.divalhr.com',
          '--behavior-on-mx-failure',
          'USE_DEFAULT_VALUE',
        ],
        true,
      ],
      [
        'sesv2',
        'put-email-identity-mail-from-attributes',
        [
          '--email-identity',
          'divalhr.com',
          '--mail-from-domain',
          'mail.example.org',
          '--behavior-on-mx-failure',
          'REJECT_MESSAGE',
        ],
        true,
      ],
      [
        'acm',
        'request-certificate',
        [
          '--domain-name',
          '*.divalhr.com',
          '--validation-method',
          'DNS',
          '--idempotency-token',
          'a'.repeat(32),
        ],
        true,
      ],
      [
        'acm',
        'request-certificate',
        [
          '--domain-name',
          'divalhr.com',
          '--subject-alternative-names',
          'www.divalhr.com',
          '--validation-method',
          'DNS',
          '--idempotency-token',
          'a'.repeat(32),
        ],
        true,
      ],
      [
        'acm',
        'request-certificate',
        [
          '--domain-name',
          'divalhr.com',
          '--subject-alternative-names',
          'www.divalhr.com',
          'app.divalhr.com',
          '--validation-method',
          'EMAIL',
          '--idempotency-token',
          'a'.repeat(32),
        ],
        true,
      ],
      ['acm', 'delete-certificate', [], true],
      ['acm', 'export-certificate', [], false],
      [
        'route53',
        'create-hosted-zone',
        ['--name', 'dival.ai', '--caller-reference', 'divalhr-ops-002-' + 'a'.repeat(24)],
        true,
      ],
      ['iam', 'create-access-key', [], true],
      ['iam', 'create-user', [], true],
      [
        'sesv2',
        'get-email-identity',
        ['--email-identity', 'divalhr.com', '--region', 'us-west-2'],
        false,
      ],
      [
        'sesv2',
        'get-email-identity',
        ['--email-identity', 'divalhr.com', '--endpoint-url', 'http://x'],
        false,
      ],
      ['sesv2', 'get-account', ['--cli-input-json', 'file:///etc/passwd'], false],
      ['secretsmanager', 'get-secret-value', [], false],
      ['ec2', 'run-instances', [], true],
      ['terraform', 'apply', [], true],
      [
        'route53',
        'change-resource-record-sets',
        ['--hosted-zone-id', 'Z0FAKEZONE001', '--change-batch', 'file:///tmp/other.json'],
        true,
      ],
      [
        'route53',
        'create-hosted-zone',
        [
          '--name',
          'divalhr.com',
          '--caller-reference',
          'divalhr-ops-002-' + 'a'.repeat(24),
          '--vpc',
          'x',
        ],
        true,
      ],
    ];
    const harness = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('d', sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
from pathlib import Path
out = []
for service, op, args, write in json.loads(sys.argv[2]):
    try:
        m.check_op(service, op, args, write, Path('/tmp/state'))
        out.append('ALLOWED')
    except m.Refusal:
        out.append('REFUSED')
print(json.dumps(out))`;
    const r = spawnSync(
      'python3',
      ['-I', '-c', harness, join(root, 'ops/production/dns-email.py'), JSON.stringify(cases)],
      { encoding: 'utf8' },
    );
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(
      JSON.parse(r.stdout),
      cases.map(() => 'REFUSED'),
    );
  });

  it('R236-1: Easy DKIM uses exactly the real AWS SES v2 enum RSA_2048_BIT, and the shortened value is refused', () => {
    const harness = `
import importlib.util, sys
spec = importlib.util.spec_from_file_location('d', sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
from pathlib import Path
m.check_op('sesv2', 'create-email-identity', ['--email-identity', 'divalhr.com', '--dkim-signing-attributes', 'NextSigningKeyLength=RSA_2048_BIT'], True, Path('/tmp/state'))
print('ALLOWED', m.DKIM_KEY_LENGTH)`;
    const r = spawnSync(
      'python3',
      ['-I', '-c', harness, join(root, 'ops/production/dns-email.py')],
      { encoding: 'utf8' },
    );
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /ALLOWED NextSigningKeyLength=RSA_2048_BIT/);
    assert.doesNotMatch(source, /NextSigningKeyLength=RSA_2048(?!_BIT)/);
    const { t } = prepared();
    const create = t.calls().find((c) => c.argv[1] === 'create-email-identity');
    assert.deepEqual(
      create.dkim,
      ['NextSigningKeyLength=RSA_2048_BIT'],
      'the exact real enum is sent',
    );
  });

  it('the record policy accepts only the approved validation, DKIM, MAIL FROM and DMARC names and types', () => {
    const harness = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('d', sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
h = 'a' * 32
def batch(name, rtype, value, action='CREATE', ttl=300):
    return {'Changes': [{'Action': action, 'ResourceRecordSet': {'Name': name, 'Type': rtype, 'TTL': ttl, 'ResourceRecords': [{'Value': value}]}}]}
good = [
  batch('_' + h + '.divalhr.com.', 'CNAME', '_' + h + '.abcdefgh.acm-validations.aws.'),
  batch(h + '._domainkey.divalhr.com.', 'CNAME', h + '.dkim.amazonses.com'),
  batch('mail.divalhr.com.', 'MX', '10 feedback-smtp.us-east-1.amazonses.com'),
  batch('mail.divalhr.com.', 'TXT', '"v=spf1 include:amazonses.com -all"'),
  batch('_dmarc.divalhr.com.', 'TXT', '"v=DMARC1; p=none; pct=100; adkim=r; aspf=r"'),
]
bad = [
  batch('divalhr.com.', 'A', '203.0.113.5'),
  batch('divalhr.com.', 'AAAA', '2001:db8::1'),
  batch('www.divalhr.com.', 'CNAME', 'divalhr.com'),
  batch('app.divalhr.com.', 'CNAME', 'x.example.org'),
  batch('divalhr.com.', 'TXT', '"v=spf1 -all"'),
  batch('mail.divalhr.com.', 'TXT', '"v=spf1 include:amazonses.com ~all"'),
  batch('_dmarc.divalhr.com.', 'TXT', '"v=DMARC1; p=reject"'),
  batch('mail.divalhr.com.', 'MX', '10 mail.example.org'),
  batch('divalhr.com.', 'MX', '10 feedback-smtp.us-east-1.amazonses.com'),
  batch('divalhr.com.', 'CAA', '0 issue "amazon.com"'),
  batch('divalhr.com.', 'NS', 'ns-1.awsdns-01.com.'),
  batch('_' + h + '.divalhr.com.', 'CNAME', '_' + h + '.abcdefgh.acm-validations.aws.', 'UPSERT'),
  batch('_' + h + '.divalhr.com.', 'CNAME', '_' + h + '.abcdefgh.acm-validations.aws.', 'DELETE'),
  batch('_' + h + '.divalhr.com.', 'CNAME', 'x.example.org'),
  batch('_' + h + '.mail.divalhr.com.', 'CNAME', '_' + h + '.abcdefgh.acm-validations.aws.'),
  batch('_' + h + '.divalhr.com.', 'CNAME', '_' + h + '.abcdefgh.acm-validations.aws.', 'CREATE', 60),
]
def verdict(b):
    try:
        m.validate_change_batch(b); return 'ALLOWED'
    except m.Refusal:
        return 'REFUSED'
print(json.dumps([[verdict(b) for b in good], [verdict(b) for b in bad]]))`;
    const r = spawnSync(
      'python3',
      ['-I', '-c', harness, join(root, 'ops/production/dns-email.py')],
      { encoding: 'utf8' },
    );
    assert.equal(r.status, 0, r.stderr);
    const [good, bad] = JSON.parse(r.stdout);
    assert.ok(
      good.every((v) => v === 'ALLOWED'),
      good.join(),
    );
    assert.ok(
      bad.every((v) => v === 'REFUSED'),
      bad.join(),
    );
  });

  it('there is no registrar automation, network client, shell string or Terraform invocation in the tool', () => {
    assert.doesNotMatch(source, /urllib|requests|http\.client|socket|shell\s*=\s*True|paramiko/);
    assert.doesNotMatch(source, /api\.godaddy|godaddy\.com\/v/i);
    assert.match(source, /Manual registrar nameserver handoff/);
    assert.doesNotMatch(source, /env\s*=\s*dict\(os\.environ/);
    assert.match(source, /env=dict\(child_env\(\), AWS_PAGER=""\)/);
    const commands = [...source.matchAll(/subprocess\.run\(\s*([^,]+),/g)].map((m) => m[1].trim());
    assert.deepEqual(commands, ['cmd', 'cmd']); // aws and dig only; git runs in the shared preflight helper
    assert.match(source, /cmd = \["aws", service, operation, "--region", self\.region/);
    assert.match(source, /cmd = \["dig"/);
  });
});

describe('binding: a wrong region, commit, checkout or approval makes zero writes', () => {
  it('refuses a missing or wrong region and calls nothing', () => {
    const t = setup();
    for (const [o, pattern] of [
      [
        { args: ['prepare-dns-email', '--commit', t.repo.commit, '--state-root', t.stateRoot] },
        /us-east-1/,
      ],
      [
        {
          args: [
            'prepare-dns-email',
            '--region',
            'us-west-2',
            '--commit',
            t.repo.commit,
            '--state-root',
            t.stateRoot,
          ],
        },
        /us-east-1/,
      ],
      [{ configured: 'eu-west-1' }, /us-east-1/],
      [{ env: { AWS_ENDPOINT_URL: 'http://localhost:4566' } }, /endpoint override/],
    ]) {
      const r = t.exec('prepare-dns-email', o);
      assert.equal(r.code, 2, r.out);
      assert.match(r.stderr, pattern);
    }
    assert.equal(t.calls().length, 0);
  });

  it('refuses a missing, short or wrong commit', () => {
    const t = setup();
    const base = ['--region', 'us-east-1', '--state-root', t.stateRoot];
    for (const [args, pattern] of [
      [['prepare-dns-email', ...base], /--commit is required/],
      [['prepare-dns-email', ...base, '--commit', t.repo.commit.slice(0, 12)], /40-character/],
      [['prepare-dns-email', ...base, '--commit', 'a'.repeat(40)], /not at the approved commit/],
    ]) {
      const r = t.exec('prepare-dns-email', { args });
      assert.equal(r.code, 2);
      assert.match(r.stderr, pattern);
    }
    assert.equal(t.calls().length, 0);
  });

  it('refuses a dirty tracked file, a stray file under the production paths and an unmerged commit', () => {
    const dirty = makeRepo();
    writeFileSync(join(dirty.dir, 'ops/production/dns-email.py'), `${source}\n# local edit\n`);
    const unclean = makeRepo();
    writeFileSync(join(unclean.dir, 'ops/production/stray.sh'), 'x');
    const unmerged = makeRepo();
    writeFileSync(
      join(unmerged.dir, 'ops/production/preflight.py'),
      `${read('ops/production/preflight.py')}\n# x\n`,
    );
    git(unmerged.dir, 'commit', '-q', '-am', 'unmerged');
    unmerged.commit = git(unmerged.dir, 'rev-parse', 'HEAD').stdout.trim();
    for (const [repo, pattern] of [
      [dirty, /uncommitted changes/],
      [unclean, /untracked or modified/],
      [unmerged, /not on origin\/main/],
    ]) {
      const t = setup({ repo });
      const r = t.exec('prepare-dns-email');
      assert.equal(r.code, 2, r.out);
      assert.match(r.stderr, pattern);
      assert.equal(t.calls().length, 0);
    }
  });

  it('refuses a missing approval, and a consumed approval makes zero further writes', () => {
    const t = setup();
    const none = t.exec('inspect', { approval: null });
    assert.equal(none.code, 2);
    assert.match(none.stderr, /OPS_APPROVAL is required/);
    assert.equal(t.exec('inspect').code, 0);
    const approval = 'one-run-approval-001';
    const first = t.exec('prepare-dns-email', { approval });
    assert.equal(first.code, 0, first.out);
    const before = t.writes().length;
    assert.ok(before > 0);
    const reused = t.exec('prepare-dns-email', { approval });
    assert.equal(reused.code, 2);
    assert.match(reused.stderr, /already consumed/);
    assert.equal(t.writes().length, before, 'no write on a reused approval');
    const reusedForInspect = t.exec('inspect', { approval });
    assert.equal(reusedForInspect.code, 2);
  });

  it('a refused or blocked run consumes nothing, so the same approval is still good', () => {
    const t = setup();
    assert.equal(t.exec('inspect').code, 0);
    t.setFake((s) =>
      s.zones.push({ id: 'Z0OTHERZONE01', name: 'divalhr.com.', ref: 'someone-else', ns: [] }),
    );
    const blocked = t.exec('prepare-dns-email', { approval: 'approval-keep-me-1' });
    assert.equal(blocked.code, 3, blocked.out);
    assert.equal(t.writes().length, 0);
    t.setFake((s) => (s.zones = []));
    const ok = t.exec('prepare-dns-email', { approval: 'approval-keep-me-1' });
    assert.equal(ok.code, 0, ok.out);
  });

  it('the stages run in order: nothing mutates before inspect, nothing verifies before prepare', () => {
    const t = setup();
    for (const stage of [
      'prepare-dns-email',
      'verify-delegation',
      'submit-ses-production-access',
      'verify',
    ]) {
      const r = t.exec(stage, { env: { OPS_SES_CONTACT: CONTACT } });
      assert.equal(r.code, 2, `${stage}: ${r.out}`);
      assert.match(r.stderr, /must be DONE/);
    }
    assert.equal(t.calls().length, 0);
    assert.equal(t.exec('inspect').code, 0);
    assert.equal(t.exec('verify-delegation').code, 2, 'prepare is still required');
  });

  it('state is bound to the commit and region of its directory', () => {
    const t = setup();
    assert.equal(t.exec('inspect').code, 0);
    const dir = join(
      t.stateRoot,
      readdirSync(t.stateRoot).find((n) => n.endsWith('-us-east-1')),
    );
    tamper(join(dir, 'state.json'), (text) =>
      text.replace(/"tree": "[0-9a-f]{40}"/, `"tree": "${'b'.repeat(40)}"`),
    );
    const r = t.exec('inspect');
    assert.equal(r.code, 2);
    assert.match(r.stderr, /bound to a different commit/);
  });
});

describe('inspect and prepare', () => {
  it('inspect writes nothing, records public facts as counts only, and creates a 0700 state directory', () => {
    const t = setup();
    const r = t.exec('inspect', { env: { FAKE_PARKING: '1' } });
    assert.equal(r.code, 0, r.out);
    assert.equal(t.writes().length, 0);
    const doc = report(r);
    assert.equal(doc.stage_result, 'DONE');
    assert.equal(doc.stage, 'inspect');
    const dir = join(
      t.stateRoot,
      readdirSync(t.stateRoot).find((n) => n.endsWith('-us-east-1')),
    );
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(join(dir, 'state.json')).mode & 0o777, 0o600);
    const text = readFileSync(join(r.evidence, 'report.json'), 'utf8');
    assert.doesNotMatch(text, /domaincontrol|203\.0\.113|godaddy/i);
    assert.deepEqual(
      names(t.calls()).filter((n) => !/^(sts|route53|acm|sesv2) (get|list|describe)-/.test(n)),
      [],
    );
  });

  it('prepare creates exactly the approved resources and records, and no apex, web or app address record', () => {
    const { t, p } = prepared();
    assert.deepEqual(names(t.writes()), [
      'route53 create-hosted-zone',
      'acm request-certificate',
      'sesv2 create-email-identity',
      'sesv2 put-email-identity-mail-from-attributes',
      'route53 change-resource-record-sets',
    ]);
    const fake = t.fake();
    const rows = fake.records.Z0FAKEZONE001.filter(
      (r) => !(r.Name === 'divalhr.com.' && ['NS', 'SOA'].includes(r.Type)),
    );
    assert.equal(rows.length, 9);
    const key = rows
      .map((r) => `${r.Type}`)
      .sort()
      .join(',');
    assert.equal(key, 'CNAME,CNAME,CNAME,CNAME,CNAME,CNAME,MX,TXT,TXT');
    assert.ok(rows.every((r) => !['A', 'AAAA', 'ALIAS'].includes(r.Type)));
    assert.ok(
      !rows.some((r) => ['divalhr.com.', 'www.divalhr.com.', 'app.divalhr.com.'].includes(r.Name)),
    );
    const certNames = Object.values(fake.certs)[0].names;
    assert.deepEqual(certNames, ['divalhr.com', 'www.divalhr.com', 'app.divalhr.com']);
    assert.ok(!certNames.some((n) => n.includes('*')));
    assert.deepEqual(fake.identities['divalhr.com'].mail_from, 'mail.divalhr.com');
    assert.equal(fake.identities['divalhr.com'].behavior, 'REJECT_MESSAGE');
    const batch = t.calls().find((c) => c.batch).batch;
    assert.ok(batch.every((b) => b[0] === 'CREATE'));
    assert.equal(report(p).counts.created.dns_records, 9);
    assert.match(p.stdout, /MANUAL STEP/);
  });

  it('the nameservers go to an operator-local 0600 file and are never printed or recorded', () => {
    const { t, p } = prepared();
    const dir = join(
      t.stateRoot,
      readdirSync(t.stateRoot).find((n) => n.endsWith('-us-east-1')),
    );
    const file = join(dir, 'nameservers.txt');
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const lines = readFileSync(file, 'utf8').trim().split('\n');
    assert.equal(lines.length, 4);
    assert.doesNotMatch(p.out, /awsdns/);
    for (const name of ['report.json', 'report.md']) {
      assert.doesNotMatch(
        readFileSync(join(p.evidence, name), 'utf8'),
        /awsdns|Z0FAKEZONE|123456789012/,
      );
    }
  });

  it('records the hosted-zone charge start and the standing charge', () => {
    const { p } = prepared();
    const doc = report(p);
    assert.match(doc.charge_start_utc, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    assert.match(doc.charge_start_local, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/);
    assert.match(doc.standing_charge, /0\.50 per month/);
  });

  it('a read-only denial or failure of a write stops with a blocker and never retries a write', () => {
    const t = setup();
    assert.equal(t.exec('inspect').code, 0);
    const r = t.exec('prepare-dns-email', { env: { FAKE_DENY: 'route53 create-hosted-zone' } });
    assert.equal(r.code, 3, r.out);
    assert.equal(names(t.writes()).length, 1);
    assert.equal(report(r).stage_result, 'BLOCKED');
  });
});

describe('existing or ambiguous resources stop; nothing is deleted or replaced', () => {
  const stops = (mutate, id, expected = ['FOREIGN', 'AMBIGUOUS', 'CONFLICT']) => {
    const t = setup();
    t.setFake(mutate);
    const i = t.exec('inspect');
    assert.equal(i.code, 3, i.out);
    assert.ok(expected.includes(status(i, id)), `${id}: ${status(i, id)}`);
    assert.equal(t.writes().length, 0);
    return t;
  };

  it('an existing public hosted zone the workflow did not create', () => {
    stops(
      (s) => s.zones.push({ id: 'Z0OTHERZONE01', name: 'divalhr.com.', ref: 'other', ns: [] }),
      'hosted_zone',
    );
  });

  it('two hosted zones, public or private', () => {
    stops(
      (s) => {
        s.zones.push({ id: 'Z0OTHERZONE01', name: 'divalhr.com.', ref: 'one', ns: [] });
        s.zones.push({
          id: 'Z0OTHERZONE02',
          name: 'divalhr.com.',
          ref: 'two',
          ns: [],
          private: true,
        });
      },
      'hosted_zone',
      ['AMBIGUOUS'],
    );
  });

  it('an existing certificate for any of the names, or a wildcard', () => {
    const arn =
      'arn:aws:acm:us-east-1:123456789012:certificate/aaaaaaaa-0000-4000-8000-bbbbbbbbbbbb';
    stops(
      (s) => (s.certs[arn] = { names: ['divalhr.com', 'www.divalhr.com', 'app.divalhr.com'] }),
      'certificate',
    );
    stops((s) => (s.certs[arn] = { names: ['*.divalhr.com'] }), 'certificate');
    stops((s) => (s.certs[arn] = { names: ['api.divalhr.com'] }), 'certificate');
  });

  it('an existing SES identity for the domain or the MAIL FROM subdomain', () => {
    stops(
      (s) =>
        (s.identities['divalhr.com'] = {
          tokens: ['t'.repeat(32), 'u'.repeat(32), 'v'.repeat(32)],
        }),
      'ses_identity',
    );
    stops((s) => (s.identities['mail.divalhr.com'] = { tokens: [] }), 'ses_mail_from_identity');
  });

  it('an unexpected record, or an approved name with another value, inside the workflow zone', () => {
    const { t } = prepared();
    t.setFake((s) =>
      s.records.Z0FAKEZONE001.push({
        Name: 'www.divalhr.com.',
        Type: 'CNAME',
        TTL: 300,
        ResourceRecords: [{ Value: 'parking.example.org' }],
      }),
    );
    const r = t.exec('inspect');
    assert.equal(r.code, 3, r.out);
    assert.equal(status(r, 'zone_records'), 'CONFLICT');
    const before = t.writes().length;
    const p = t.exec('prepare-dns-email');
    assert.equal(p.code, 2, 'a blocked inspect must be re-run and pass before prepare');
    assert.match(p.stderr, /must be DONE/);
    assert.equal(t.writes().length, before);
    const other = prepared().t;
    other.setFake((s) => {
      const dmarc = s.records.Z0FAKEZONE001.find((x) => x.Name === '_dmarc.divalhr.com.');
      dmarc.ResourceRecords = [{ Value: '"v=DMARC1; p=reject"' }];
    });
    const c = other.exec('prepare-dns-email');
    assert.equal(c.code, 3, c.out);
  });
});

describe('resuming creates no duplicates and never deletes', () => {
  it('a failure part-way is resumed: one zone, one certificate, one identity, in total', () => {
    const t = setup();
    assert.equal(t.exec('inspect').code, 0);
    const failed = t.exec('prepare-dns-email', {
      env: { FAKE_DENY: 'sesv2 create-email-identity' },
    });
    assert.equal(failed.code, 3, failed.out);
    const resumed = t.exec('prepare-dns-email');
    assert.equal(resumed.code, 0, resumed.out);
    const again = t.exec('prepare-dns-email');
    assert.equal(again.code, 0, again.out);
    const counts = names(t.writes()).reduce((acc, n) => ({ ...acc, [n]: (acc[n] ?? 0) + 1 }), {});
    assert.equal(counts['route53 create-hosted-zone'], 1);
    assert.equal(counts['acm request-certificate'], 1);
    assert.equal(
      counts['sesv2 create-email-identity'],
      2,
      'the failed attempt and the resumed one',
    );
    assert.equal(counts['route53 change-resource-record-sets'], 1);
    assert.equal(Object.keys(t.fake().certs).length, 1);
    assert.equal(t.fake().zones.length, 1);
    assert.equal(report(again).counts.resumed.hosted_zone, 2);
    assert.ok(!names(t.calls()).some((n) => /delete|remove/.test(n)));
  });

  it('a run that finds everything in place writes nothing and keeps its approval unconsumed', () => {
    const { t } = prepared();
    const before = t.writes().length;
    const approval = 'approval-noop-0001';
    const noop = t.exec('prepare-dns-email', { approval });
    assert.equal(noop.code, 0, noop.out);
    assert.equal(t.writes().length, before);
    assert.equal(
      t.exec('prepare-dns-email', { approval }).code,
      0,
      'the approval was not needed, so it is not spent',
    );
  });

  it('records are created only when missing: a partly created set is completed without overwriting', () => {
    const t = setup();
    assert.equal(t.exec('inspect').code, 0);
    assert.equal(
      t.exec('prepare-dns-email', { env: { FAKE_DENY: 'route53 change-resource-record-sets' } })
        .code,
      3,
    );
    const r = t.exec('prepare-dns-email');
    assert.equal(r.code, 0, r.out);
    assert.equal(
      t.calls().filter((c) => c.argv[1] === 'change-resource-record-sets').length,
      2,
      'the denied attempt and the completing one',
    );
    assert.equal(
      t.calls().filter((c) => c.batch).length,
      1,
      'only the completing batch reached the fake AWS',
    );
    assert.equal(t.fake().records.Z0FAKEZONE001.length, 11);
  });
});

describe('delegation, readiness and SES production access', () => {
  it('verify-delegation blocks until the public nameservers match, then passes with an authoritative SOA', () => {
    const { t } = prepared();
    const before = t.exec('verify-delegation');
    assert.equal(before.code, 3, before.out);
    assert.equal(status(before, 'delegation'), 'MISMATCH');
    const after = t.exec('verify-delegation', { env: { FAKE_DELEGATED: '1' } });
    assert.equal(after.code, 0, after.out);
    assert.equal(status(after, 'delegation'), 'MATCH');
    assert.equal(status(after, 'soa'), 'PASS');
    const notAuthoritative = t.exec('verify-delegation', {
      env: { FAKE_DELEGATED: '1', FAKE_NO_AA: '1' },
    });
    assert.equal(notAuthoritative.code, 3);
    const noDig = t.exec('verify-delegation', { env: { FAKE_DIG_FAIL: '1' } });
    assert.equal(noDig.code, 3);
    assert.equal(status(noDig, 'delegation'), 'UNKNOWN');
    assert.equal(
      t.writes().filter((c) => c.argv[1] !== 'create-hosted-zone').length,
      t.writes().length - 1 + 0,
    );
  });

  it('production access waits for delegation and for identity, DKIM and MAIL FROM readiness', () => {
    const { t } = prepared();
    const env = { OPS_SES_CONTACT: CONTACT };
    const early = t.exec('submit-ses-production-access', { env });
    assert.equal(early.code, 2, 'verify-delegation has not been completed');
    assert.equal(t.exec('verify-delegation', { env: { FAKE_DELEGATED: '1' } }).code, 0);
    const notReady = t.exec('submit-ses-production-access', { env });
    assert.equal(notReady.code, 3, notReady.out);
    assert.equal(status(notReady, 'production_access'), 'PENDING');
    assert.ok(!names(t.writes()).includes('sesv2 put-account-details'));
    const polled = t.exec('submit-ses-production-access', {
      env: { ...env, FAKE_SES_READY_AFTER: '3' },
      args: [
        'submit-ses-production-access',
        '--region',
        'us-east-1',
        '--commit',
        t.repo.commit,
        '--state-root',
        t.stateRoot,
        '--poll-seconds',
        '5',
        '--poll-interval',
        '0',
      ],
    });
    assert.equal(polled.code, 0, polled.out);
    assert.equal(status(polled, 'production_access'), 'SUBMITTED');
    assert.equal(names(t.writes()).filter((n) => n === 'sesv2 put-account-details').length, 1);
  });

  it('submits once, and never resubmits a pending, approved or denied request', () => {
    const { t } = prepared();
    assert.equal(t.exec('verify-delegation', { env: { FAKE_DELEGATED: '1' } }).code, 0);
    const env = { ...ready, OPS_SES_CONTACT: CONTACT };
    const first = t.exec('submit-ses-production-access', { env });
    assert.equal(first.code, 0, first.out);
    const again = t.exec('submit-ses-production-access', { env });
    assert.equal(again.code, 0, again.out);
    assert.equal(status(again, 'production_access'), 'PENDING');
    assert.equal(t.fake().account.submitted, 1);
    for (const [review, expected, code] of [
      ['GRANTED', 'APPROVED', 0],
      ['DENIED', 'DENIED', 3],
    ]) {
      t.setFake((s) => (s.account = { review }));
      const r = t.exec('submit-ses-production-access', { env });
      assert.equal(status(r, 'production_access'), expected);
      assert.equal(r.code, code);
    }
    t.setFake((s) => (s.account = { enabled: true }));
    assert.equal(
      status(t.exec('submit-ses-production-access', { env }), 'production_access'),
      'APPROVED',
    );
    assert.equal(names(t.writes()).filter((n) => n === 'sesv2 put-account-details').length, 1);
  });

  it('the contact is a private input: required, validated, never on a command line, never in evidence', () => {
    const { t } = prepared();
    assert.equal(t.exec('verify-delegation', { env: { FAKE_DELEGATED: '1' } }).code, 0);
    for (const bad of [
      '',
      'two@a.org,three@b.org',
      'x@hr-dev.example.test',
      'a@example.com',
      'line\n@x.org',
      'no-at-sign',
      'x@nodot',
    ]) {
      const r = t.exec('submit-ses-production-access', { env: { ...ready, OPS_SES_CONTACT: bad } });
      assert.equal(r.code, 2, JSON.stringify(bad));
    }
    assert.ok(!names(t.writes()).includes('sesv2 put-account-details'));
    const ok = t.exec('submit-ses-production-access', {
      env: { ...ready, OPS_SES_CONTACT: CONTACT },
    });
    assert.equal(ok.code, 0, ok.out);
    assert.doesNotMatch(ok.out, new RegExp(CONTACT));
    for (const call of t.calls())
      assert.ok(!JSON.stringify(call.argv).includes('private-company'), 'not in argv');
    const submit = t.calls().find((c) => c.argv[1] === 'put-account-details');
    assert.deepEqual(submit.payload_keys, [
      'AdditionalContactEmailAddresses',
      'ContactLanguage',
      'MailType',
      'ProductionAccessEnabled',
      'UseCaseDescription',
      'WebsiteURL',
    ]);
    const everything = [];
    const walk = (dir) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else everything.push([path, readFileSync(path, 'utf8')]);
      }
    };
    walk(t.stateRoot);
    for (const [path, text] of everything) {
      assert.ok(!text.includes('private-company'), `${path} holds the contact`);
      assert.ok(!text.includes('Transactional e-mail only'), `${path} holds the request text`);
    }
    assert.ok(!existsSync(join(t.stateRoot, '..', 'account-details.json')));
  });

  it('verify reaches ISSUED only when all statuses are good, times out otherwise, and never recreates', () => {
    const { t } = submitted();
    const blocked = t.exec('verify');
    assert.equal(blocked.code, 3, blocked.out);
    assert.equal(status(blocked, 'acm'), 'TIMEOUT');
    assert.equal(status(blocked, 'ses_dkim'), 'PENDING');
    const writesBefore = t.writes().length;
    const polled = t.exec('verify', {
      env: { ...ready, FAKE_ACM_ISSUED: '', FAKE_ACM_ISSUED_AFTER: '4' },
      args: [
        'verify',
        '--region',
        'us-east-1',
        '--commit',
        t.repo.commit,
        '--state-root',
        t.stateRoot,
        '--poll-seconds',
        '5',
        '--poll-interval',
        '0',
      ],
    });
    assert.equal(polled.code, 0, polled.out);
    assert.equal(status(polled, 'acm'), 'ISSUED');
    assert.equal(status(polled, 'acm_names'), 'PASS');
    for (const id of ['ses_identity', 'ses_dkim', 'ses_mail_from'])
      assert.ok(['VERIFIED', 'SUCCESS'].includes(status(polled, id)), id);
    assert.equal(status(polled, 'ses_fail_closed'), 'PASS');
    for (const id of ['dmarc_public', 'mail_from_spf', 'mail_from_mx'])
      assert.equal(status(polled, id), 'PASS', id);
    assert.equal(t.writes().length, writesBefore, 'verify writes nothing');
    const noDns = t.exec('verify', { env: { ...ready, FAKE_DNS_RECORDS: '' } });
    assert.equal(noDns.code, 3);
    assert.equal(status(noDns, 'dmarc_public'), 'FAIL');
  });
});

describe('R236-2: operator-only values never reach a child process', () => {
  it('aws, dig and git see no OPS_ variable and no copy of the approval or the contact, in any stage', () => {
    const t = setup();
    const operator = {
      OPS_SES_CONTACT: CONTACT,
      OPS_FUTURE_CONTACT_EXTRA: 'another-contact@private-company.org',
      OPS_OTHER_APPROVAL: 'other-approval-reference',
      SOME_UNLISTED_VARIABLE: 'unlisted-value-1234567',
    };
    const go = (stage, extra = {}) => t.exec(stage, { env: { ...operator, ...extra } });
    assert.equal(go('inspect').code, 0);
    assert.equal(go('prepare-dns-email').code, 0);
    assert.equal(go('verify-delegation', { FAKE_DELEGATED: '1' }).code, 0);
    assert.equal(go('submit-ses-production-access', ready).code, 0);
    assert.equal(go('verify', ready).code, 0);
    const records = t.envRecords();
    assert.deepEqual([...new Set(records.map((r) => r.tool))].sort(), ['aws', 'dig', 'git']);
    const allowed =
      /^(PATH|HOME|USER|LOGNAME|TMPDIR|TZ|TERM|LANG|LC_[A-Z_]+|AWS_[A-Z0-9_]+|SSL_CERT_FILE|SSL_CERT_DIR|CURL_CA_BUNDLE|REQUESTS_CA_BUNDLE|(HTTPS?|NO|ALL)_PROXY|(https?|no|all)_proxy|PWD|SHLVL|_|OLDPWD|LC_ALL)$/;
    for (const record of records) {
      assert.deepEqual(record.ops_env, [], `${record.tool} inherited an OPS_ variable`);
      assert.equal(record.secret_in_env, false, `${record.tool} inherited an operator-only value`);
      assert.ok(
        !record.names.includes('SOME_UNLISTED_VARIABLE'),
        `${record.tool} inherited an unlisted variable`,
      );
      for (const name of record.names) assert.match(name, allowed, `${record.tool}: ${name}`);
    }
  });

  it('the AWS credential and region variables are retained so the tool can still authenticate', () => {
    const t = setup();
    const r = t.exec('inspect', {
      env: {
        AWS_PROFILE: 'ops-profile',
        AWS_ACCESS_KEY_ID: 'AKIDEXAMPLEEXAMPLE0',
        AWS_DEFAULT_REGION: 'us-east-1',
      },
    });
    assert.equal(r.code, 0, r.out);
    const aws = t.envRecords().filter((x) => x.tool === 'aws');
    assert.ok(aws.length > 0);
    assert.ok(
      aws.every((x) => x.names.includes('AWS_PROFILE') && x.names.includes('AWS_ACCESS_KEY_ID')),
    );
  });

  it('the mode-0600 SES payload is removed even when the call fails', () => {
    const { t } = prepared();
    assert.equal(t.exec('verify-delegation', { env: { FAKE_DELEGATED: '1' } }).code, 0);
    const r = t.exec('submit-ses-production-access', {
      env: { ...ready, OPS_SES_CONTACT: CONTACT, FAKE_PUT_ACCOUNT: 'fail' },
    });
    assert.equal(r.code, 3, r.out);
    const dir = join(
      t.stateRoot,
      readdirSync(t.stateRoot).find((n) => n.endsWith('-us-east-1')),
    );
    assert.ok(!existsSync(join(dir, 'account-details.json')));
    assert.ok(!existsSync(join(dir, 'change-batch.json')));
  });
});

describe('R236-3: an uncertain SES request is never reported as submitted', () => {
  const contactEnv = { ...ready, OPS_SES_CONTACT: CONTACT };
  const delegated = () => {
    const { t } = prepared();
    assert.equal(t.exec('verify-delegation', { env: { FAKE_DELEGATED: '1' } }).code, 0);
    return t;
  };
  const puts = (t) => names(t.writes()).filter((n) => n === 'sesv2 put-account-details').length;
  const intent = (t) => {
    const dir = join(
      t.stateRoot,
      readdirSync(t.stateRoot).find((n) => n.endsWith('-us-east-1')),
    );
    return JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).intents.ses_account;
  };
  const note = (r) => report(r).results.find((x) => x.id === 'production_access');

  it('timeout before delivery: UNKNOWN and blocking, and a rerun never resends', () => {
    const t = delegated();
    const first = t.exec('submit-ses-production-access', {
      env: { ...contactEnv, FAKE_PUT_ACCOUNT: 'fail' },
    });
    assert.equal(first.code, 3, first.out);
    assert.equal(status(first, 'production_access'), 'UNKNOWN');
    assert.equal(intent(t).status, 'intent', 'no confirmation was recorded');
    const again = t.exec('submit-ses-production-access', { env: contactEnv });
    assert.equal(again.code, 3, again.out);
    assert.equal(status(again, 'production_access'), 'UNKNOWN');
    assert.match(
      note(again).note,
      /delivery uncertain; do not resubmit without a new architecture decision/,
    );
    assert.equal(note(again).blocking, true);
    assert.equal(puts(t), 1, 'no second request');
    assert.equal(report(again).stages['submit-ses-production-access'], 'BLOCKED');
  });

  it('accepted but the response was lost: UNKNOWN first, then AWS PENDING on the rerun, one request in total', () => {
    const t = delegated();
    const first = t.exec('submit-ses-production-access', {
      env: { ...contactEnv, FAKE_PUT_ACCOUNT: 'lost' },
    });
    assert.equal(first.code, 3, first.out);
    assert.equal(status(first, 'production_access'), 'UNKNOWN');
    const again = t.exec('submit-ses-production-access', { env: contactEnv });
    assert.equal(again.code, 0, again.out);
    assert.equal(status(again, 'production_access'), 'PENDING');
    assert.equal(puts(t), 1);
    assert.equal(t.fake().account.submitted, 1);
  });

  it('confirmed success is persisted before the evidence; nothing visible in AWS yet is still SUBMITTED', () => {
    const t = delegated();
    const first = t.exec('submit-ses-production-access', { env: contactEnv });
    assert.equal(first.code, 0, first.out);
    assert.equal(status(first, 'production_access'), 'SUBMITTED');
    assert.equal(intent(t).status, 'confirmed');
    t.setFake((st) => (st.account = {}));
    const again = t.exec('submit-ses-production-access', { env: contactEnv });
    assert.equal(again.code, 0, again.out);
    assert.equal(status(again, 'production_access'), 'SUBMITTED');
    assert.equal(puts(t), 1, 'never resent');
  });

  it('AWS PENDING or APPROVED is reported and never resubmitted, whatever the local record says', () => {
    const t = delegated();
    const failed = t.exec('submit-ses-production-access', {
      env: { ...contactEnv, FAKE_PUT_ACCOUNT: 'fail' },
    });
    assert.equal(failed.code, 3);
    for (const [account, expected] of [
      [{ review: 'PENDING' }, 'PENDING'],
      [{ enabled: true }, 'APPROVED'],
    ]) {
      t.setFake((st) => (st.account = account));
      const r = t.exec('submit-ses-production-access', { env: contactEnv });
      assert.equal(status(r, 'production_access'), expected);
      assert.equal(r.code, 0);
    }
    assert.equal(puts(t), 1);
  });

  it('without any local record and nothing in AWS the request is submitted exactly once', () => {
    const t = delegated();
    assert.equal(t.exec('submit-ses-production-access', { env: contactEnv }).code, 0);
    assert.equal(puts(t), 1);
  });
});

describe('R236-4: final verification depends on delegation and on the SES submission', () => {
  const stateDir = (t) =>
    join(
      t.stateRoot,
      readdirSync(t.stateRoot).find((n) => n.endsWith('-us-east-1')),
    );

  it('verify refuses before verify-delegation and before the SES submission stage, without any AWS call', () => {
    const { t } = prepared();
    const early = t.exec('verify', { env: ready });
    assert.equal(early.code, 2, early.out);
    assert.match(early.stderr, /stage verify-delegation must be DONE/);
    assert.equal(t.exec('verify-delegation', { env: { FAKE_DELEGATED: '1' } }).code, 0);
    const before = t.calls().length;
    const noSubmit = t.exec('verify', { env: ready });
    assert.equal(noSubmit.code, 2, noSubmit.out);
    assert.match(noSubmit.stderr, /stage submit-ses-production-access must be DONE/);
    assert.equal(t.calls().length, before, 'a refused verify makes no AWS call');
  });

  it('a blocked submission stage (not ready) also keeps verify closed', () => {
    const { t } = prepared();
    assert.equal(t.exec('verify-delegation', { env: { FAKE_DELEGATED: '1' } }).code, 0);
    const notReady = t.exec('submit-ses-production-access', { env: { OPS_SES_CONTACT: CONTACT } });
    assert.equal(notReady.code, 3);
    assert.equal(t.exec('verify', { env: ready }).code, 2);
  });

  it('an ABSENT production-access result blocks final verification; PENDING does not', () => {
    const { t } = submitted();
    const pending = t.exec('verify', { env: ready });
    assert.equal(pending.code, 0, pending.out);
    assert.equal(status(pending, 'production_access'), 'PENDING');
    tamper(join(stateDir(t), 'state.json'), (text) => {
      const doc = JSON.parse(text);
      delete doc.intents.ses_account;
      return JSON.stringify(doc);
    });
    t.setFake((st) => (st.account = {}));
    const absent = t.exec('verify', { env: ready });
    assert.equal(absent.code, 3, absent.out);
    assert.equal(status(absent, 'production_access'), 'ABSENT');
    assert.equal(report(absent).results.find((x) => x.id === 'production_access').blocking, true);
    assert.equal(report(absent).stage_result, 'BLOCKED');
  });

  it('in final verification a confirmed request AWS does not show yet is SUBMITTED, an unconfirmed one UNKNOWN', () => {
    const { t } = submitted();
    t.setFake((st) => (st.account = {}));
    assert.equal(status(t.exec('verify', { env: ready }), 'production_access'), 'SUBMITTED');
    tamper(join(stateDir(t), 'state.json'), (text) => {
      const doc = JSON.parse(text);
      doc.intents.ses_account.status = 'intent';
      return JSON.stringify(doc);
    });
    const unknown = t.exec('verify', { env: ready });
    assert.equal(status(unknown, 'production_access'), 'UNKNOWN');
    assert.equal(unknown.code, 3);
  });

  it('check-evidence rejects a final report whose prerequisites were not DONE', () => {
    const { t } = submitted();
    const v = t.exec('verify', { env: ready });
    assert.equal(v.code, 0, v.out);
    const copy = mkdtempSync(join(tmpdir(), 'dnsemail-evidence-'));
    for (const f of readdirSync(v.evidence)) cpSync(join(v.evidence, f), join(copy, f));
    for (const f of readdirSync(copy)) chmodSync(join(copy, f), 0o600);
    tamper(join(copy, 'report.json'), (text) =>
      text.replace(
        '"submit-ses-production-access": "DONE"',
        '"submit-ses-production-access": "NOT_RUN"',
      ),
    );
    const sums = ['report.json', 'report.md']
      .map(
        (f) =>
          `${spawnSync('sha256sum', [join(copy, f)], { encoding: 'utf8' }).stdout.split(' ')[0]}  ${f}`,
      )
      .join('\n');
    writeFileSync(join(copy, 'SHA256SUMS'), `${sums}\n`);
    const c = spawnSync(
      'python3',
      ['-I', join(root, 'ops/production/dns-email.py'), 'check-evidence', copy],
      {
        encoding: 'utf8',
      },
    );
    assert.equal(c.status, 1);
    assert.match(c.stdout, /stage verify is DONE without its prerequisites/);
  });
});

describe('evidence: redacted, checksummed, bound to the commit', () => {
  const full = () => {
    const { t, p } = prepared();
    const outputs = [p];
    outputs.push(t.exec('verify-delegation', { env: { FAKE_DELEGATED: '1', FAKE_PARKING: '1' } }));
    outputs.push(
      t.exec('submit-ses-production-access', { env: { ...ready, OPS_SES_CONTACT: CONTACT } }),
    );
    outputs.push(t.exec('verify', { env: ready }));
    return { t, outputs };
  };
  const check = (dir, ...extra) =>
    spawnSync(
      'python3',
      ['-I', join(root, 'ops/production/dns-email.py'), 'check-evidence', dir, ...extra],
      { encoding: 'utf8' },
    );

  it('every stage report verifies, states the three negatives and holds no identifier or value', () => {
    const { t, outputs } = full();
    for (const r of outputs) {
      assert.equal(r.code, 0, r.out);
      const v = check(r.evidence, '--expect-commit', t.repo.commit);
      assert.equal(v.status, 0, v.stdout);
      for (const name of ['report.json', 'report.md']) {
        const text = readFileSync(join(r.evidence, name), 'utf8');
        assert.match(
          text,
          /NO SMTP CREDENTIAL WAS CREATED; NO EMAIL WAS SENT; NO TERRAFORM OR PROVISIONING WAS RUN/,
        );
        assert.doesNotMatch(text, /\b\d{12}\b/);
        assert.doesNotMatch(
          text,
          /arn:aws|Z0FAKEZONE|awsdns|acm-validations|dkim\.amazonses|godaddy|domaincontrol|@/i,
        );
        assert.doesNotMatch(text, /(?<![0-9a-z])[0-9a-z]{32}(?![0-9a-z])/);
        assert.doesNotMatch(text, /private-company|203\.0\.113/);
        assert.doesNotMatch(text, /NO AWS\/DNS\/ACM\/SES RESOURCE WAS CHANGED/);
      }
      assert.equal(statSync(join(r.evidence, 'report.json')).mode & 0o222, 0, 'read-only');
    }
    const last = report(outputs.at(-1));
    assert.deepEqual(last.stages, {
      inspect: 'DONE',
      'prepare-dns-email': 'DONE',
      'verify-delegation': 'DONE',
      'submit-ses-production-access': 'DONE',
      verify: 'DONE',
    });
    assert.equal(last.commit, t.repo.commit);
    assert.match(last.tool_sha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(Object.keys(last.operations.write), []);
    assert.ok(Object.keys(report(outputs[0]).operations.write).every((n) => WRITE_OPS.has(n)));
  });

  it('check-evidence rejects a tampered report, a leaked value, a wrong commit and impossible stages', () => {
    const { t, outputs } = full();
    const dir = outputs[0].evidence;
    assert.equal(check(dir, '--expect-commit', 'b'.repeat(40)).status, 1);
    const copy = (name) => {
      const target = mkdtempSync(join(tmpdir(), 'dnsemail-evidence-'));
      for (const f of readdirSync(dir)) cpSync(join(dir, f), join(target, f));
      for (const f of readdirSync(target)) chmodSync(join(target, f), 0o600);
      return target;
    };
    const resum = (target) => {
      const sums = ['report.json', 'report.md']
        .map(
          (f) =>
            `${spawnSync('sha256sum', [join(target, f)], { encoding: 'utf8' }).stdout.split(' ')[0]}  ${f}`,
        )
        .join('\n');
      writeFileSync(join(target, 'SHA256SUMS'), `${sums}\n`);
    };
    const edited = copy();
    tamper(join(edited, 'report.md'), (text) => `${text}\nextra`);
    assert.equal(check(edited).status, 1);
    const leaked = copy();
    tamper(join(leaked, 'report.md'), (text) => `${text}\nvalue ${'a'.repeat(32)}\n`);
    resum(leaked);
    const leakedResult = check(leaked);
    assert.equal(leakedResult.status, 1);
    assert.match(leakedResult.stdout, /dkim-token/);
    const registrar = copy();
    tamper(join(registrar, 'report.json'), (text) =>
      text.replace('"checkout": "clean"', '"checkout": "clean", "note": "registrar GoDaddy"'),
    );
    resum(registrar);
    assert.match(check(registrar).stdout, /registrar/);
    const stages = copy();
    tamper(join(stages, 'report.json'), (text) =>
      text
        .replace('"verify": "NOT_RUN"', '"verify": "DONE"')
        .replace('"prepare-dns-email": "DONE"', '"prepare-dns-email": "NOT_RUN"'),
    );
    resum(stages);
    assert.match(check(stages).stdout, /without its prerequisites/);
    const write = copy();
    tamper(join(write, 'report.json'), (text) =>
      text.replace('"stage": "prepare-dns-email"', '"stage": "verify"'),
    );
    resum(write);
    assert.match(check(write).stdout, /read-only stage recorded a write/);
    const statement = copy();
    tamper(join(statement, 'report.md'), (text) => text.replaceAll('NO EMAIL WAS SENT', 'x'));
    resum(statement);
    assert.equal(check(statement).status, 1);
    assert.equal(t.writes().length > 0, true);
  });

  it('the redaction scan refuses to write evidence that would hold a learned value or a token', () => {
    const harness = `
import importlib.util, sys
spec = importlib.util.spec_from_file_location('d', sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
red = m._shared.Redactor()
red.learn('sensitive-zone-value')
print(m.violations(red, 'x ' + 'a' * 32), m.violations(red, 'sensitive-zone-value'), m.violations(red, 'ns-1.awsdns-01.com'), m.violations(red, 'ns49.domaincontrol.com'), m.violations(red, 'ops@example.org'), m.violations(red, 'fine text 20261129'))`;
    const r = spawnSync(
      'python3',
      ['-I', '-c', harness, join(root, 'ops/production/dns-email.py')],
      { encoding: 'utf8' },
    );
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /dkim-token/);
    assert.match(r.stdout, /value seen during the run/);
    assert.match(r.stdout, /nameserver/);
    assert.match(r.stdout, /registrar/);
    assert.match(r.stdout, /e-mail-address/);
    assert.match(r.stdout, /\[\]\)?\s*$/);
  });

  it('AWS error text never reaches the output', () => {
    const t = setup();
    const r = t.exec('inspect', { env: { FAKE_DENY: 'acm list-certificates' } });
    assert.equal(r.code, 3, r.out);
    assert.doesNotMatch(r.out, /123456789012|arn:aws|AccessDenied/);
  });
});

describe('no credential, e-mail, Terraform or provisioning path is ever taken', () => {
  it('a complete run calls only the 14 allowed operations, with the explicit region, and no other tool', () => {
    const { t } = prepared();
    t.exec('verify-delegation', { env: { FAKE_DELEGATED: '1' } });
    t.exec('submit-ses-production-access', { env: { ...ready, OPS_SES_CONTACT: CONTACT } });
    t.exec('verify', { env: ready });
    const allowed = new Set(
      spawnSync('python3', ['-I', join(root, 'ops/production/dns-email.py'), 'operations'], {
        encoding: 'utf8',
      })
        .stdout.trim()
        .split('\n')
        .map((l) => l.split(/\s+/).slice(1).join(' ')),
    );
    for (const call of t.calls()) {
      assert.ok(allowed.has(`${call.argv[0]} ${call.argv[1]}`), call.argv.join(' '));
      assert.equal(call.argv[call.argv.indexOf('--region') + 1], 'us-east-1');
    }
    assert.ok(!names(t.calls()).some((n) => /send-email|access-key|smtp|delete|iam /.test(n)));
    assert.ok(!existsSync(t.forbidden), 'terraform, curl, wget and gh were never run');
  });
});

describe('documentation, CI and ignore rules', () => {
  const doc = read('docs/OPS-PRODUCTION-DNS-EMAIL.md');
  it('the run guide states the stages, the boundary, the handoff and the evidence rules', () => {
    for (const phrase of [
      /inspect/,
      /prepare-dns-email/,
      /verify-delegation/,
      /submit-ses-production-access/,
      /one-run approval/i,
      /OPS_SES_CONTACT/,
      /nameservers.txt/,
      /GoDaddy/,
      /no Terraform/i,
      /NO SMTP CREDENTIAL WAS CREATED/,
      /0\.50/,
      /REJECT_MESSAGE/,
      /RSA_2048_BIT/,
      /sanitized\s+environment/i,
      /uncertain/,
      /v=DMARC1; p=none; pct=100; adkim=r; aspf=r/,
      /create-hosted-zone/,
      /put-account-details/,
    ]) {
      assert.match(doc, phrase);
    }
    assert.doesNotMatch(doc, /\b\d{12}\b|arn:aws|@[a-z0-9-]+\.[a-z]/i);
  });
  it('production infrastructure CI and ops:test run these tests; operator state is ignored', () => {
    assert.match(
      read('.github/workflows/production-infra.yml'),
      /scripts\/ops\/dns-email\.test\.mjs/,
    );
    assert.match(
      read('.github/workflows/production-infra.yml'),
      /node --test[^\n]*dns-email\.test\.mjs/,
    );
    assert.match(read('package.json'), /scripts\/ops\/dns-email\.test\.mjs/);
    assert.match(read('.gitignore'), /^preflight-evidence\/$/m);
  });
  it('the wrapper script is a thin entry point', () => {
    const wrapper = read('ops/production/dns-email.sh');
    assert.match(wrapper, /exec python3 "\$HERE\/dns-email\.py" "\$@"/);
    assert.doesNotMatch(wrapper, /aws |terraform|curl/);
  });
});
