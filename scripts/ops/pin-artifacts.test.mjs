// OPS-PROD-003 (Issue #243): tests of the artefact pinning tool and of the pinned host-image manifest. Offline: the tool's
// pure parsers are exercised with fixtures; nothing is downloaded.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const tools = join(root, 'ops/production');
const read = (p) => readFileSync(join(root, p), 'utf8');

function py(code) {
  const out = execFileSync(
    'python3',
    ['-I', '-c', `import sys, json\nsys.path.insert(0, ${JSON.stringify(tools)})\n${code}`],
    { encoding: 'utf8' },
  );
  return JSON.parse(out);
}

const SHA_A = 'a'.repeat(64);

test('Node.js selection takes the highest linux-x64 tarball and enforces >=24.21.0 <25', () => {
  const out = py(
    `import pin_artifacts as p
def sums(*vs): return {f"node-v{v}-linux-x64.tar.xz": "${SHA_A}" for v in vs} | {"node-v99.0.0-darwin-arm64.tar.gz": "${'b'.repeat(64)}"}
def tryit(*vs):
    try: return list(p.pick_node(sums(*vs)))
    except ValueError as e: return "refused"
print(json.dumps({"high": tryit("24.20.0", "24.22.1", "24.21.0"), "min": tryit("24.21.0"), "below": tryit("24.20.9"), "v25": tryit("25.0.0"), "none": p.pick_node.__name__}))`,
  );
  assert.deepEqual(out.high, ['24.22.1', SHA_A]);
  assert.deepEqual(out.min, ['24.21.0', SHA_A]);
  assert.equal(out.below, 'refused');
  assert.equal(out.v25, 'refused');
});

test('checksum files parse in GNU and binary-marker form and ignore other lines', () => {
  const out = py(
    `import pin_artifacts as p
t = "${SHA_A}  node-v24.21.0-linux-x64.tar.xz\\n${'c'.repeat(64)} *docker-compose-linux-x86_64\\nnot a checksum line\\n"
print(json.dumps(p.parse_shasums(t)))`,
  );
  assert.deepEqual(Object.keys(out), [
    'node-v24.21.0-linux-x64.tar.xz',
    'docker-compose-linux-x86_64',
  ]);
});

test('the version pickers read the vendors’ indexes and refuse empty ones', () => {
  const out = py(
    `import pin_artifacts as p
def tryit(f, x):
    try: return f(x)
    except ValueError: return "refused"
print(json.dumps({
  "docker": tryit(p.pick_docker, '<a href="docker-28.5.1.tgz">x</a><a href="docker-29.1.2.tgz">y</a><a href="docker-rootless-extras-29.1.2.tgz">z</a>'),
  "docker_none": tryit(p.pick_docker, "<html></html>"),
  "cli": tryit(p.pick_awscli, "Changelog\\n=====\\n\\n2.31.7\\n------\\n* x\\n\\n2.31.6\\n"),
  "cli_none": tryit(p.pick_awscli, "nothing"),
  "cwa": tryit(p.pick_cwa, "========\\nAmazon CloudWatch Agent 1.300060.0b1234 (2026-11-02)\\n"),
  "cwa_none": tryit(p.pick_cwa, "nothing"),
}))`,
  );
  assert.equal(out.docker, '29.1.2');
  assert.equal(out.docker_none, 'refused');
  assert.equal(out.cli, '2.31.7');
  assert.equal(out.cli_none, 'refused');
  assert.match(out.cwa, /^1\.300060\.0b1234$/);
  assert.equal(out.cwa_none, 'refused');
});

test('CloudWatch agent candidates prefer the vendor version file, keep the build suffix, and fall back to the notes', () => {
  const out = py(
    `import pin_artifacts as p
print(json.dumps({"both": p.cwa_candidates("1.300060.0b1234\\n", "Amazon CloudWatch Agent 1.300060.0 (x)"),
 "same": p.cwa_candidates("1.300060.0\\n", "Amazon CloudWatch Agent 1.300060.0 (x)"),
 "notes": p.cwa_candidates(None, "Amazon CloudWatch Agent 1.300060.0 (x)"), "none": p.cwa_candidates(None, None)}))`,
  );
  assert.deepEqual(out.both, ['1.300060.0b1234', '1.300060.0']);
  assert.deepEqual(out.same, ['1.300060.0']);
  assert.deepEqual(out.notes, ['1.300060.0']);
  assert.deepEqual(out.none, []);
});

test('the Ubuntu package bundle: highest version wins, dependencies resolve, base-image priorities are assumed present', () => {
  const out = py(
    `import pin_artifacts as p
text = """Package: git
Version: 1:2.43.0-1ubuntu7.3
Priority: optional
Depends: libc6 (>= 2.38), git-man (<< 1:2.43.0-1ubuntu7.3.1~), liberror-perl, perl:any | virtual-thing
Filename: pool/main/g/git/git_2.43.0-1ubuntu7.3_amd64.deb
SHA256: ${SHA_A}

Package: git
Version: 1:2.43.0-1ubuntu7.1
Priority: optional
Filename: pool/main/g/git/git_old.deb
SHA256: ${'d'.repeat(64)}

Package: git-man
Version: 1:2.43.0-1ubuntu7.3
Priority: optional
Filename: pool/main/g/git/git-man.deb
SHA256: ${SHA_A}

Package: liberror-perl
Version: 0.17029-2
Priority: optional
Depends: perl
Filename: pool/main/libe/liberror-perl/liberror-perl.deb
SHA256: ${SHA_A}

Package: libc6
Version: 2.39-0ubuntu8
Priority: required
Filename: pool/main/g/glibc/libc6.deb
SHA256: ${SHA_A}

Package: perl
Version: 5.38.2-3.2
Priority: standard
Filename: pool/main/p/perl/perl.deb
SHA256: ${SHA_A}
"""
pk = p.parse_packages(text)
print(json.dumps({"git": pk["git"]["Filename"], "deps": p.dependency_names("libc6 (>= 2.38), git-man (<< 1:1~), perl:any | other, libx:amd64 (>= 1)"),
  "closure": p.closure(pk, ("git",), p.ASSUMED_PRIORITIES)}))`,
  );
  assert.match(out.git, /git_2\.43\.0-1ubuntu7\.3/);
  assert.deepEqual(out.deps, ['libc6', 'git-man', 'perl', 'libx']);
  assert.deepEqual(
    out.closure,
    ['git', 'git-man', 'liberror-perl', 'perl'],
    'libc6 (required) is assumed present; perl (standard) is bundled',
  );
});

test('the rendered manifest is accepted by the image stage only when every entry is pinned', () => {
  const out = py(
    `import pin_artifacts as p, ami_stage as a
good = [{"name": "NODE", "note": "n", "version": "24.22.1", "url": "https://nodejs.org/dist/v24.22.1/node.tar.xz", "file": "node.tar.xz", "sha256": "${SHA_A}"}]
bad = [{**good[0], "sha256": "REPLACE_ME", "url": "REPLACE_ME"}]
print(json.dumps({"good": a.manifest_problems(a.parse_manifest(p.render_manifest(good, "20261201T000000Z"))),
 "bad": a.manifest_problems(a.parse_manifest(p.render_manifest(bad, "20261201T000000Z")))}))`,
  );
  assert.deepEqual(out.good, []);
  assert.equal(out.bad.length, 1);
});

test('the tool only talks https to approved vendor hosts and never executes what it downloads', () => {
  const src = read('ops/production/pin_artifacts.py');
  assert.doesNotMatch(src, /http:\/\/|subprocess|os\.system|exec\(|eval\(/);
  const hosts = py('import pin_artifacts as p\nprint(json.dumps(sorted(p.HOSTS)))');
  for (const h of hosts)
    assert.match(
      h,
      /^(nodejs\.org|download\.docker\.com|github\.com|api\.github\.com|.*githubusercontent\.com|.*amazonaws\.com|snapshot\.ubuntu\.com)$/,
    );
  assert.match(src, /hash is a first-use measurement|FIRST-USE/);
});

test('provision.sh verifies every uploaded manifest entry generically and installs the package files only when a tool is missing', () => {
  const sh = read('infrastructure/production/ami/provision.sh');
  assert.match(sh, /_URL=/, 'it enumerates the manifest entries');
  assert.match(sh, /sha256sum -c/);
  assert.doesNotMatch(sh, /DEBS_/, 'no tar bundle');
  assert.match(sh, /deb-\*\.deb/);
  assert.match(sh, /for tool in git python3 curl openssl/);
});

test('the committed manifest is fully pinned from official sources, with the Node.js range and no placeholder', () => {
  const text = read('infrastructure/production/ami/provision-manifest.env');
  assert.doesNotMatch(text, /REPLACE_ME/);
  const out = py(
    `import ami_stage as a, pathlib
m = a.parse_manifest(pathlib.Path(${JSON.stringify(join(root, 'infrastructure/production/ami/provision-manifest.env'))}).read_text())
print(json.dumps({"problems": a.manifest_problems(m), "names": sorted({k[:-4] for k in m if k.endswith("_URL")}), "node": m.get("NODE_VERSION")}))`,
  );
  assert.deepEqual(out.problems, []);
  for (const need of ['NODE', 'AWSCLI', 'CWAGENT', 'DOCKER', 'COMPOSE', 'DEB_GIT'])
    assert.ok(out.names.includes(need), need);
  const [major, minor] = out.node.split('.').map(Number);
  assert.ok(major === 24 && minor >= 21, 'Node.js >=24.21.0 <25');
  for (const m of text.matchAll(/^[A-Z0-9_]+_URL=(.+)$/gm)) {
    assert.match(
      m[1],
      /^https:\/\/(nodejs\.org|download\.docker\.com|github\.com|awscli\.amazonaws\.com|amazoncloudwatch-agent\.s3\.amazonaws\.com|snapshot\.ubuntu\.com)\//,
      `official source: ${m[1]}`,
    );
    assert.doesNotMatch(m[1], /latest|\/current\//, 'versioned, never a moving URL');
  }
});
