// OPS-001 (Issue #65): invariants and behaviour of the test-environment operations.
// Runs with `pnpm ops:test` (Node's test runner); needs bash, python3 and flock (Linux CI and the
// AWS instance; the lock and watchdog tests are skipped where flock is missing).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync } from 'node:fs';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const ROOT = new URL('../../', import.meta.url).pathname;
// These tests exercise the lock themselves; inside an aws-verify run the caller already holds the
// real host lock and exports DIVALHR_HOST_LOCK_HELD=1, which must not leak into them.
delete process.env.DIVALHR_HOST_LOCK_HELD;
const OPS = join(ROOT, 'ops/hr-dev');
const read = (path) => readFileSync(join(ROOT, path), 'utf8');
const run = (command, args, options = {}) =>
  spawnSync(command, args, { encoding: 'utf8', timeout: 60_000, ...options });
const hasFlock = run('bash', ['-c', 'command -v flock']).status === 0;
const tmp = () => mkdtempSync(join(tmpdir(), 'hrdev-'));

// --- realm --------------------------------------------------------------------------------------
const realm = JSON.parse(read('infrastructure/hr-dev/keycloak/realm-divalhr-test.json'));

test('every script the deployment runs directly is executable in git (a lost mode bit failed the rehearsal)', () => {
  // remote-deploy.sh runs "$REL/ops/hr-dev/<script>" without an interpreter, and the release is a git
  // bundle: a script committed as 100644 dies with "Permission denied" only on the instance, never
  // in CI. The mode in the index is what the bundle carries (a working tree may not reflect it).
  const direct = new Set(
    [
      ...read('ops/hr-dev/remote-deploy.sh').matchAll(
        /^\s*"\$REL\/ops\/hr-dev\/([A-Za-z0-9_.-]+)"/gmu,
      ),
    ].map((match) => match[1]),
  );
  assert.ok(direct.has('init-secrets.sh'), 'the scan found the secrets initialisation');
  const listed = spawnSync('git', ['ls-files', '-s', '--', 'ops/hr-dev'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.equal(listed.status, 0, 'git ls-files');
  const modes = new Map(
    listed.stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [meta, path] = line.split('\t');
        return [path.replace('ops/hr-dev/', ''), meta.split(' ')[0]];
      }),
  );
  for (const name of direct) {
    assert.equal(modes.get(name), '100755', `ops/hr-dev/${name} is run directly but is not 100755`);
  }
});

test('test realm: TLS required, labelled, synthetic, no users or credentials but the service account', () => {
  assert.equal(realm.realm, 'divalhr-test');
  assert.equal(realm.sslRequired, 'all');
  // Customer-facing wording carries no environment label; isolation is the realm name and the stack's guards.
  assert.equal(realm.displayName, 'DivalHR');
  assert.doesNotMatch(realm.displayName, /test|development|synthetic/i);
  const users = realm.users ?? [];
  assert.deepEqual(
    users.map((user) => user.username),
    ['service-account-divalhr-core-provisioner'],
  );
  assert.ok(users.every((user) => !user.credentials || user.credentials.length === 0));
  assert.equal(realm.smtpServer.host, 'mailpit');
  assert.match(realm.smtpServer.from, /@hr-dev\.example\.test$/);
  assert.equal(realm.browserSecurityHeaders.strictTransportSecurity, 'max-age=86400');
  assert.equal(realm.browserSecurityHeaders.xRobotsTag, 'noindex, nofollow, noarchive');
});

test('test realm: web client redirects only to the configured origin; no development value', () => {
  const web = realm.clients.find((client) => client.clientId === 'divalhr-web');
  assert.deepEqual(web.redirectUris, ['${HR_DEV_ORIGIN}/auth/callback']);
  assert.deepEqual(web.webOrigins, ['${HR_DEV_ORIGIN}']);
  const text = JSON.stringify(realm);
  assert.doesNotMatch(text, /dev-only|localhost|divalhr-dev/);
  const provisioner = realm.clients.find(
    (client) => client.clientId === 'divalhr-core-provisioner',
  );
  assert.equal(provisioner.secret, '${DIVALHR_KEYCLOAK_PROVISIONER_SECRET}');
});

test('render-realm.py substitutes exactly the two placeholders and validates the result', () => {
  const dir = tmp();
  const secret = join(dir, 'secret');
  writeFileSync(secret, 'rendered-test-secret-value-0123456789');
  const out = join(dir, 'realm.json');
  const ok = run('python3', [
    join(OPS, 'render-realm.py'),
    join(ROOT, 'infrastructure/hr-dev/keycloak/realm-divalhr-test.json'),
    out,
    'https://hr-dev.dival.ai',
    secret,
  ]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.doesNotMatch(ok.stdout + ok.stderr, /rendered-test-secret/);
  const rendered = readFileSync(out, 'utf8');
  assert.doesNotMatch(rendered, /\$\{HR_DEV_ORIGIN\}|\$\{DIVALHR_/);
  assert.match(rendered, /https:\/\/hr-dev\.dival\.ai\/auth\/callback/);
  assert.match(rendered, /rendered-test-secret-value/);
  for (const origin of ['http://hr-dev.dival.ai', 'https://hr-dev.dival.ai/']) {
    const bad = run('python3', [
      join(OPS, 'render-realm.py'),
      join(ROOT, 'infrastructure/hr-dev/keycloak/realm-divalhr-test.json'),
      join(dir, 'bad.json'),
      origin,
      secret,
    ]);
    assert.notEqual(bad.status, 0, `origin ${origin} must be refused`);
  }
  writeFileSync(secret, 'dev-only-secret');
  const dev = run('python3', [
    join(OPS, 'render-realm.py'),
    join(ROOT, 'infrastructure/hr-dev/keycloak/realm-divalhr-test.json'),
    join(dir, 'dev.json'),
    'https://hr-dev.dival.ai',
    secret,
  ]);
  assert.notEqual(dev.status, 0, 'a development secret must be refused');
});

// --- compose and Caddy --------------------------------------------------------------------------
const compose = read('infrastructure/hr-dev/compose.yaml');
const caddy = read('infrastructure/hr-dev/caddy/Caddyfile')
  .split('\n')
  .filter((line) => !line.trim().startsWith('#'))
  .join('\n');

test('compose: no named volumes, no env files, pinned third-party images, only Caddy publishes', () => {
  assert.doesNotMatch(compose, /^volumes:/m, 'no top-level named volumes (A65-1)');
  assert.doesNotMatch(compose, /env_file/);
  for (const [, image] of compose.matchAll(/^\s+image:\s*(\S+)/gm)) {
    if (image.startsWith('${HR_DEV_IMAGE_PREFIX')) continue;
    assert.match(image, /@sha256:[0-9a-f]{64}$/, `${image} must be pinned by digest`);
  }
  const ports = [...compose.matchAll(/^\s+ports:\n((?:\s+(?:- |#).+\n)+)/gm)];
  assert.equal(ports.length, 1, 'exactly one service publishes ports');
  const published = ports[0][1]
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('- '));
  assert.deepEqual(published, [
    "- '${HR_DEV_HTTP_PUBLISH:-80}:80'",
    "- '${HR_DEV_HTTPS_PUBLISH:-443}:443'",
    "- '127.0.0.1:${HR_DEV_ADMIN_PORT:-18180}:18180'",
  ]);
  const caddyBlock = compose.slice(compose.indexOf('\n  caddy:'), compose.indexOf('\n  postgres:'));
  assert.match(caddyBlock, /ports:/);
  for (const line of compose.split('\n')) {
    assert.doesNotMatch(line, /PASSWORD:\s*['"]?[^$\s'"]/, `literal password: ${line}`);
  }
  assert.match(compose, /DIVALHR_ENVIRONMENT: test/);
  assert.match(compose, /KC_PROXY_TRUSTED_ADDRESSES:/);
  assert.match(compose, /KC_HOSTNAME_ADMIN: http:\/\/localhost:/);
  // The bootstrap username lives in keycloak.conf with its password and is removed with it:
  // as an environment variable it would stop Keycloak from starting once the password is gone.
  assert.doesNotMatch(compose, /KC_BOOTSTRAP_ADMIN/);
  assert.match(compose, /KC_CACHE: local/, 'single node, no cluster discovery');
  // Fixed addresses (Caddy) sit below the dynamic range of every network, so Docker never hands
  // them to another container first.
  const subnets = [...compose.matchAll(/subnet: \$\{HR_DEV_SUBNET_PREFIX:-10\.71\}\.(\d)\.0\/24/g)];
  const ranges = [
    ...compose.matchAll(/ip_range: \$\{HR_DEV_SUBNET_PREFIX:-10\.71\}\.(\d)\.128\/25/g),
  ];
  assert.equal(subnets.length, 7);
  assert.deepEqual(
    ranges.map((m) => m[1]),
    subnets.map((m) => m[1]),
  );
  for (const [, last] of compose.matchAll(
    /ipv4_address: \$\{HR_DEV_SUBNET_PREFIX:-10\.71\}\.\d\.(\d+)/g,
  )) {
    assert.ok(Number(last) < 128, `fixed address .${last} is outside the dynamic range`);
  }
});

test('Caddy: one-day HSTS without subdomains or preload, noindex everywhere, admin paths refused', () => {
  assert.match(caddy, /Strict-Transport-Security "max-age=86400"/);
  assert.doesNotMatch(caddy, /includeSubDomains|preload/);
  assert.match(caddy, /X-Robots-Tag "noindex, nofollow, noarchive"/);
  assert.match(caddy, /Disallow: \//);
  for (const path of [
    'identity/(admin',
    'realms/master',
    'health',
    'metrics',
    'account',
    'divalhr-provisioning',
    'actuator',
  ]) {
    assert.ok(caddy.includes(path), `blocked list mentions ${path}`);
  }
  assert.match(caddy, /request>headers>Authorization delete/);
  assert.match(caddy, /request>headers>Cookie delete/);
  assert.match(caddy, /request>uri regexp/);
});

// --- scripts --------------------------------------------------------------------------------------
const scripts = readdirSync(OPS).filter((name) => name.endsWith('.sh'));
const source = (name) => readFileSync(join(OPS, name), 'utf8');

test('every changing operation takes the host lock and requires root', () => {
  for (const name of [
    'remote-deploy.sh',
    'backup.sh',
    'rollback.sh',
    'restore-drill.sh',
    'init-secrets.sh',
    'keycloak-admin-setup.sh',
    'prepare-data-volume.sh',
    'rehearse.sh',
    'evidence-host.sh',
  ]) {
    assert.match(source(name), /divalhr_lock "/, `${name} takes the host lock`);
    assert.match(source(name), /hr_require_root/, `${name} requires root`);
  }
  assert.match(source('watchdog.sh'), /divalhr_lock_busy/);
  assert.match(read('scripts/dev/verify-on-host.sh'), /divalhr_lock "verify-on-host/);
  assert.match(read('ops/aws/aws-verify.sh'), /\/run\/lock\/divalhr-host\.lock/);
});

test('no global Docker prune, no volume removal, no secret echo in the operations', () => {
  for (const name of [...scripts, ...readdirSync(join(ROOT, 'ops/aws'))]) {
    const text =
      name.endsWith('.sh') && existsSync(join(OPS, name)) ? source(name) : read(`ops/aws/${name}`);
    assert.doesNotMatch(text, /system prune|volume prune|image prune -a|down -v\b|--volumes/, name);
    assert.doesNotMatch(text, /set -x/, name);
  }
  const python = readFileSync(join(OPS, 'keycloak_admin_setup.py'), 'utf8');
  for (const line of python.split('\n').filter((l) => l.includes('print('))) {
    assert.doesNotMatch(line, /password\b(?!s? )|token\)|\{token|\{password/, line);
  }
});

test('deploy provenance: main ancestry, green checks, verification evidence, full-SHA images', () => {
  const deploy = source('deploy.sh');
  assert.match(deploy, /merge-base --is-ancestor "\$SHA" origin\/main/);
  assert.match(deploy, /provenance\.py/);
  assert.match(deploy, /\$\{#SHA\}" = 40/);
  const remote = source('remote-deploy.sh');
  // DEVX-001B: the gate is ops/hr-dev/evidence.py decide (scripts/ops/evidence.test.mjs).
  assert.match(remote, /evidence\.py" decide --release "\$SHA"/);
  assert.match(read('ops/hr-dev/evidence.py'), /"hrdev-rehearsal"/);
  assert.match(remote, /check_bundle_head/);
  assert.match(compose, /\$\{HR_DEV_RELEASE:\?\}/);
  const required = read('ops/hr-dev/required-checks.txt');
  assert.match(required, /^hr-dev ops validation$/m);
});

// --- provenance.py ------------------------------------------------------------------------------
const SHA = 'a'.repeat(40);
const runCheck = (name, conclusion, extra = {}) => ({
  id: Math.floor(Math.random() * 1e9),
  name,
  head_sha: SHA,
  status: 'completed',
  conclusion,
  started_at: '2026-10-05T10:00:00Z',
  ...extra,
});
const provenance = (runs, total = runs.length, sha = SHA) =>
  run('python3', [join(OPS, 'provenance.py'), join(OPS, 'required-checks.txt'), sha], {
    input: JSON.stringify({ total_count: total, check_runs: runs }),
  });
const green = () => [
  runCheck('end-to-end smoke (login, health, fr/en, accessibility)', 'success'),
  runCheck(
    'container build validation (core-api, apps/core-api, apps/core-api/Dockerfile)',
    'success',
  ),
  runCheck(
    'container build validation (keycloak-hr-dev, ., infrastructure/docker/keycloak/Dockerfile)',
    'success',
  ),
  runCheck('hr-dev ops validation', 'success'),
  runCheck('secret scanning', 'success'),
  runCheck('dependency review', 'skipped'),
];

test('provenance: all green passes', () => {
  const result = provenance(green());
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /^PASS /m);
});

test('provenance: fails closed', () => {
  const cases = {
    'a failed optional check': [...green(), runCheck('web and packages', 'failure')],
    'a missing required check': green().filter((r) => r.name !== 'hr-dev ops validation'),
    'a running check': [...green(), runCheck('core-api', null, { status: 'in_progress' })],
    'a skipped required check': green().map((r) =>
      r.name === 'secret scanning' ? { ...r, conclusion: 'skipped' } : r,
    ),
    'another commit': green().map((r, i) => (i === 0 ? { ...r, head_sha: 'b'.repeat(40) } : r)),
    'no runs': [],
  };
  for (const [label, runs] of Object.entries(cases)) {
    const result = provenance(runs);
    assert.equal(result.status, 1, `${label}: ${result.stdout}`);
    assert.match(result.stdout, /^FAIL /m, label);
  }
  assert.equal(provenance(green(), 200).status, 1, 'truncated listing');
  assert.equal(provenance(green(), undefined, 'abc').status, 1, 'short SHA');
});

test('provenance: a successful re-run replaces an earlier failure of the same check', () => {
  const runs = green();
  runs.push(runCheck('hr-dev ops validation', 'failure', { started_at: '2026-10-05T09:00:00Z' }));
  assert.equal(provenance(runs).status, 0);
});

// --- host lock ----------------------------------------------------------------------------------
test('host lock: a second operation exits 75 before changing anything', { skip: !hasFlock }, () => {
  const dir = tmp();
  const lock = join(dir, 'divalhr-host.lock');
  writeFileSync(lock, '');
  const script = `
    . '${ROOT}ops/host/host-lock.sh'
    divalhr_lock "first holder" || exit 1
    ( unset DIVALHR_HOST_LOCK_HELD; . '${ROOT}ops/host/host-lock.sh'; divalhr_lock "second"; echo "rc=$?" )
    ( unset DIVALHR_HOST_LOCK_HELD; . '${ROOT}ops/host/host-lock.sh'; divalhr_lock_busy && echo busy )
  `;
  const result = run('bash', ['-c', script], {
    env: { ...process.env, DIVALHR_HOST_LOCK: lock, DIVALHR_HOST_LOCK_HELD: '' },
  });
  assert.match(result.stdout, /rc=75/);
  assert.match(result.stdout, /busy/);
  assert.match(result.stderr, /holds the host lock \(first holder by /);
  const free = run(
    'bash',
    ['-c', `. '${ROOT}ops/host/host-lock.sh'; divalhr_lock_busy || echo free`],
    {
      env: { ...process.env, DIVALHR_HOST_LOCK: lock },
    },
  );
  assert.match(free.stdout, /free/);
  const missing = run(
    'bash',
    ['-c', `. '${ROOT}ops/host/host-lock.sh'; divalhr_lock x; echo "rc=$?"`],
    {
      env: { ...process.env, DIVALHR_HOST_LOCK: join(dir, 'absent') },
    },
  );
  assert.match(missing.stdout, /rc=78/);
  const optional = run(
    'bash',
    ['-c', `. '${ROOT}ops/host/host-lock.sh'; divalhr_lock x --optional; echo "rc=$?"`],
    {
      env: { ...process.env, DIVALHR_HOST_LOCK: join(dir, 'absent') },
    },
  );
  assert.match(optional.stdout, /rc=0/);
});

// --- watchdog -----------------------------------------------------------------------------------
function watchdogFixture() {
  const dir = tmp();
  const fake = join(dir, 'docker');
  writeFileSync(
    fake,
    `#!/usr/bin/env bash
case "$1" in
  ps) cat "${dir}/containers" ;;
  inspect) cat "${dir}/state.\${@: -1}" ;;
  restart) echo "\${@: -1}" >> "${dir}/restarts" ;;
esac
`,
  );
  chmodSync(fake, 0o755);
  writeFileSync(join(dir, 'containers'), 'c1 core-api\nc2 keycloak\nc3 web\n');
  writeFileSync(join(dir, 'state.c1'), 'running unhealthy');
  writeFileSync(join(dir, 'state.c2'), 'restarting unhealthy');
  writeFileSync(join(dir, 'state.c3'), 'running healthy');
  writeFileSync(join(dir, 'lock'), '');
  const env = (now) => ({
    ...process.env,
    DOCKER: fake,
    HR_DEV_DATA: dir,
    WATCHDOG_STATE: join(dir, 'state'),
    WATCHDOG_NOW: String(now),
    DIVALHR_HOST_LOCK: join(dir, 'lock'),
    DIVALHR_HOST_LOCK_HELD: '',
  });
  const tick = (now) => run('bash', [join(OPS, 'watchdog.sh')], { env: env(now) });
  const restarts = () =>
    existsSync(join(dir, 'restarts'))
      ? readFileSync(join(dir, 'restarts'), 'utf8').trim().split('\n')
      : [];
  return { dir, tick, restarts };
}

test(
  'watchdog: restarts only after 3 consecutive unhealthy runs, never exited/restarting ones',
  { skip: !hasFlock },
  () => {
    const { tick, restarts } = watchdogFixture();
    let t = 1_000_000;
    assert.match(tick(t).stdout, /core-api unhealthy \(1\/3\)/);
    assert.match(tick((t += 60)).stdout, /\(2\/3\)/);
    assert.deepEqual(restarts(), []);
    assert.match(tick((t += 60)).stdout, /restarted core-api/);
    assert.deepEqual(
      restarts(),
      ['c1'],
      'only the running unhealthy container; never keycloak (restarting)',
    );
  },
);

test(
  'watchdog: a healthy observation resets the count; cooldown and hourly budget bound restarts',
  { skip: !hasFlock },
  () => {
    const { dir, tick, restarts } = watchdogFixture();
    let t = 2_000_000;
    tick(t);
    tick((t += 60));
    writeFileSync(join(dir, 'state.c1'), 'running healthy');
    tick((t += 60));
    writeFileSync(join(dir, 'state.c1'), 'running unhealthy');
    tick((t += 60));
    tick((t += 60));
    assert.deepEqual(restarts(), [], 'the count restarted after the healthy observation');
    tick((t += 60));
    assert.equal(restarts().length, 1);
    // Within the 10-minute cooldown: no restart even after three more unhealthy runs.
    for (let i = 0; i < 4; i++) tick((t += 60));
    assert.equal(restarts().length, 1);
    assert.match(tick((t += 60)).stdout, /cooldown/);
    // After the cooldown, restarts continue up to three per hour, then stop.
    for (let i = 0; i < 40; i++) tick((t += 60));
    assert.equal(restarts().length, 3);
    assert.match(tick((t += 60)).stdout, /budget exhausted.*operator attention required/);
  },
);

test(
  'watchdog: does nothing while another operation holds the host lock',
  { skip: !hasFlock },
  () => {
    const { dir, restarts } = watchdogFixture();
    const result = run(
      'bash',
      [
        '-c',
        `flock -n '${join(dir, 'lock')}' bash -c 'for i in 1 2 3 4; do "$0" ; done' '${join(OPS, 'watchdog.sh')}'`,
      ],
      {
        env: {
          ...process.env,
          DOCKER: join(dir, 'docker'),
          HR_DEV_DATA: dir,
          WATCHDOG_STATE: join(dir, 'state'),
          DIVALHR_HOST_LOCK: join(dir, 'lock'),
          DIVALHR_HOST_LOCK_HELD: '',
        },
      },
    );
    assert.equal(result.stdout.match(/skipped/g)?.length, 4);
    assert.deepEqual(restarts(), []);
    assert.equal(existsSync(join(dir, 'state')), false, 'no state written while the lock is busy');
  },
);

// --- migrations ---------------------------------------------------------------------------------
test('rollback knows every shipped Flyway version, SQL and Java migrations alike', () => {
  const parent = join(ROOT, '..');
  const name = ROOT.replace(/\/$/, '').split('/').pop();
  const result = run('bash', ['-c', `. '${OPS}/lib.sh'; hr_release_migrations '${name}'`], {
    env: { ...process.env, HR_DEV_RELEASES: parent },
  });
  const versions = result.stdout.trim().split('\n');
  const expected = [
    ...readdirSync(join(ROOT, 'apps/core-api/src/main/resources/db/migration')),
    ...readdirSync(join(ROOT, 'apps/core-api/src/main/java/db/migration')),
  ]
    .filter((file) => /^V[0-9_]+__/.test(file))
    .map((file) => file.replace(/^V([0-9_]+)__.*$/, '$1').replaceAll('_', '.'));
  assert.deepEqual([...versions].sort(), [...new Set(expected)].sort());
  assert.ok(versions.includes('14.1'), 'the Java migration V14_1 is included');
});

// --- R66-1: data-volume preparation never formats the wrong disk -----------------------------
const FIXTURES = join(ROOT, 'scripts/ops/fixtures');
function blockWorld(disks, extra = {}) {
  const dir = tmp();
  const bin = join(dir, 'bin');
  spawnSync('mkdir', ['-p', bin, join(dir, 'data')]);
  for (const t of [
    'id',
    'lsblk',
    'findmnt',
    'blkid',
    'wipefs',
    'swapon',
    'mkfs.ext4',
    'mount',
    'mountpoint',
    'systemctl',
  ]) {
    spawnSync('ln', ['-s', join(FIXTURES, 'fake-block-tools.py'), join(bin, t)]);
  }
  writeFileSync(join(dir, 'world.json'), JSON.stringify({ disks, ...extra }));
  writeFileSync(join(dir, 'fstab'), '');
  writeFileSync(join(dir, 'lock'), '');
  writeFileSync(join(dir, 'log'), '');
  const prepare = (...args) =>
    run('bash', [join(OPS, 'prepare-data-volume.sh'), ...args], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        FAKE_WORLD: join(dir, 'world.json'),
        FAKE_LOG: join(dir, 'log'),
        HR_DEV_DATA: join(dir, 'data'),
        HR_DEV_FSTAB: join(dir, 'fstab'),
        HR_DEV_SYSFS: join(dir, 'sys'),
        DIVALHR_HOST_LOCK: join(dir, 'lock'),
      },
    });
  const changes = () => readFileSync(join(dir, 'log'), 'utf8');
  return { dir, prepare, changes };
}
const EBS = 'Amazon Elastic Block Store';
const root = {
  type: 'disk',
  model: EBS,
  serial: 'vol0aaaaaaaaaaaaaaaa',
  children: [{ name: 'nvme0n1p1', mount: '/' }],
};
const blank = {
  type: 'disk',
  model: EBS,
  serial: 'vol0bbbbbbbbbbbbbbbb',
  children: [],
  mount: '',
  probe: '',
};
const VOL = 'vol-0bbbbbbbbbbbbbbbb';

test(
  'R66-1: the root disk and partitioned disks are refused, even when named with --device',
  { skip: !hasFlock },
  () => {
    const { prepare, changes } = blockWorld({ nvme0n1: root, nvme1n1: blank });
    const r1 = prepare(
      '--volume-id',
      'vol-0aaaaaaaaaaaaaaaa',
      '--device',
      '/dev/nvme0n1',
      '--format',
    );
    assert.notEqual(r1.status, 0);
    assert.match(r1.stderr, /partitions|backs a mounted/);
    const r2 = prepare('--volume-id', VOL, '--device', '/dev/nvme0n1', '--format');
    assert.notEqual(r2.status, 0, 'a device that is not the given volume is refused');
    const r3 = prepare('--volume-id', VOL, '--device', '/dev/nvme0n1p1', '--format');
    assert.notEqual(r3.status, 0, 'a partition is refused');
    assert.equal(changes(), '', 'nothing was formatted or mounted');
  },
);

test('R66-1: a partitioned data disk without mounts is refused', { skip: !hasFlock }, () => {
  const partitioned = {
    ...blank,
    children: [{ name: 'nvme1n1p1', mount: '' }],
    probe: 'PTTYPE=gpt\n',
  };
  const { prepare, changes } = blockWorld({ nvme0n1: root, nvme1n1: partitioned });
  const r = prepare('--volume-id', VOL, '--device', '/dev/nvme1n1', '--format');
  assert.notEqual(r.status, 0);
  assert.equal(changes(), '');
});

test('R66-1: any existing signature or partition table is refused', { skip: !hasFlock }, () => {
  for (const disk of [
    { ...blank, probe: 'TYPE=xfs\n' },
    { ...blank, probe: 'PTTYPE=dos\n' },
    { ...blank, probe: 'TYPE=ext4\nLABEL=other\n' },
    { ...blank, probe: '', wipefs: ['0x438,,,LVM2_member'] },
  ]) {
    const { prepare, changes } = blockWorld({ nvme0n1: root, nvme1n1: disk });
    const r = prepare('--volume-id', VOL, '--format');
    assert.notEqual(r.status, 0, JSON.stringify(disk));
    assert.match(r.stderr, /signature|refusing/);
    assert.equal(changes(), '');
  }
});

test('R66-1: a disk mounted elsewhere or backing swap is refused', { skip: !hasFlock }, () => {
  const mounted = blockWorld({ nvme0n1: root, nvme1n1: { ...blank, mount: '/mnt/other' } });
  assert.notEqual(mounted.prepare('--volume-id', VOL, '--format').status, 0);
  assert.equal(mounted.changes(), '');
  const swap = blockWorld({ nvme0n1: root, nvme1n1: blank }, { swap: ['/dev/nvme1n1'] });
  assert.notEqual(swap.prepare('--volume-id', VOL, '--format').status, 0);
  assert.equal(swap.changes(), '');
});

test(
  'R66-1: a blank data disk is formatted only with --format; our own filesystem is reused',
  { skip: !hasFlock },
  () => {
    const fresh = blockWorld({ nvme0n1: root, nvme1n1: blank });
    const without = fresh.prepare('--volume-id', VOL);
    assert.notEqual(without.status, 0);
    assert.match(without.stderr, /--format/);
    assert.equal(fresh.changes(), '');
    const formatted = fresh.prepare('--volume-id', VOL, '--format');
    assert.equal(formatted.status, 0, formatted.stderr);
    assert.match(fresh.changes(), /^mkfs \/dev\/nvme1n1$/m);
    assert.match(
      readFileSync(join(fresh.dir, 'fstab'), 'utf8'),
      /^UUID=\S+ \S+ ext4 defaults,nofail/m,
    );

    const ours = blockWorld({
      nvme0n1: root,
      nvme1n1: { ...blank, probe: 'TYPE=ext4\nLABEL=divalhr-test\n', uuid: 'u-1' },
    });
    const reused = ours.prepare('--volume-id', VOL, '--format');
    assert.equal(reused.status, 0, reused.stderr);
    assert.doesNotMatch(
      ours.changes(),
      /mkfs/,
      'an existing divalhr-test filesystem is never reformatted',
    );
  },
);

// --- R66-4: timer installation is all or nothing ----------------------------------------------
function unitWorld(failEnable) {
  const dir = tmp();
  const bin = join(dir, 'bin');
  spawnSync('mkdir', ['-p', bin, join(dir, 'units')]);
  spawnSync('ln', ['-s', join(FIXTURES, 'fake-block-tools.py'), join(bin, 'id')]);
  writeFileSync(
    join(bin, 'systemctl'),
    `#!/usr/bin/env bash\necho "$*" >> "${join(dir, 'calls')}"\ncase "$1" in\n  enable) ${failEnable ? 'exit 1' : 'exit 0'} ;;\n  is-active) echo active ;;\n  is-enabled) exit 1 ;;\nesac\nexit 0\n`,
  );
  chmodSync(join(bin, 'systemctl'), 0o755);
  writeFileSync(join(dir, 'world.json'), '{"disks": {}}');
  writeFileSync(join(dir, 'lock'), '');
  // A previous, different version of one unit is already installed.
  writeFileSync(join(dir, 'units', 'divalhr-hrdev-backup.timer'), 'previous version\n');
  const install = () =>
    run('bash', [join(OPS, 'install-units.sh')], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        FAKE_WORLD: join(dir, 'world.json'),
        FAKE_LOG: join(dir, 'log'),
        HR_DEV_UNIT_DIR: join(dir, 'units'),
        HR_DEV_SYSTEMCTL: join(bin, 'systemctl'),
      },
    });
  return { dir, install };
}

test('R66-4: install-units installs and enables both timers', () => {
  const { dir, install } = unitWorld(false);
  const r = install();
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.deepEqual(readdirSync(join(dir, 'units')).sort(), [
    'divalhr-hrdev-backup.service',
    'divalhr-hrdev-backup.timer',
    'divalhr-hrdev-watchdog.service',
    'divalhr-hrdev-watchdog.timer',
  ]);
  assert.match(
    readFileSync(join(dir, 'calls'), 'utf8'),
    /^enable --now divalhr-hrdev-watchdog\.timer divalhr-hrdev-backup\.timer$/m,
  );
});

test('R66-4: a failed enable restores the previous unit files and leaves the timers disabled', () => {
  const { dir, install } = unitWorld(true);
  const r = install();
  assert.notEqual(r.status, 0);
  assert.deepEqual(readdirSync(join(dir, 'units')), ['divalhr-hrdev-backup.timer']);
  assert.equal(
    readFileSync(join(dir, 'units', 'divalhr-hrdev-backup.timer'), 'utf8'),
    'previous version\n',
  );
  assert.match(
    readFileSync(join(dir, 'calls'), 'utf8'),
    /^disable --now divalhr-hrdev-watchdog\.timer$/m,
  );
});

test('R66-4: the release becomes current only after its timers are installed', () => {
  const deploy = source('remote-deploy.sh');
  const chain = deploy.slice(deploy.indexOf('hr_log "starting $SHA"'));
  assert.ok(chain.indexOf('&& install_units; then') < chain.indexOf('hr_set_current "$SHA"'));
  assert.doesNotMatch(deploy, /install-units\.sh" \|\| hr_die/);
});

// --- R66-2: rollback always restores both databases ------------------------------------------
test('R66-2: every rollback restores both pre-deploy dumps before starting the previous images', () => {
  const rollback = source('rollback.sh');
  assert.doesNotMatch(rollback, /no-migration/);
  const restore = rollback.indexOf('hr_restore_backup "$FROM" "$backup"');
  const start = rollback.indexOf('hr_compose "$TO" up');
  assert.ok(restore > 0 && restore < start, 'restore happens before the target starts');
  assert.match(rollback, /\[ -n "\$backup" \] \|\| hr_die/);
  assert.match(source('lib.sh'), /for pair in divalhr:divalhr_app keycloak:keycloak/);
});

// --- R66-3: ports 80/443 never land in a shared security group ------------------------------
function awsWorld(environment) {
  const dir = tmp();
  const bin = join(dir, 'bin');
  spawnSync('mkdir', ['-p', bin]);
  spawnSync('ln', ['-s', join(FIXTURES, 'fake-aws.sh'), join(bin, 'aws')]);
  spawnSync('ln', ['-s', join(FIXTURES, 'fake-aws.sh'), join(bin, 'dig')]);
  writeFileSync(join(dir, 'log'), '');
  const aws = (...args) =>
    run('bash', [join(ROOT, 'ops/aws/hr-dev-aws.sh'), ...args], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        FAKE_LOG: join(dir, 'log'),
        ...environment,
      },
    });
  const openWeb = () => aws('open-web', '--yes');
  return { aws, openWeb, calls: () => readFileSync(join(dir, 'log'), 'utf8') };
}

test('R66-3: open-web refuses a web group shared with another instance and changes nothing', () => {
  const { openWeb, calls } = awsWorld({ FAKE_WEB_SG: 'sg-0123456789abc0web', FAKE_SHARED: '1' });
  const r = openWeb();
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /other resources; nothing was changed/);
  assert.doesNotMatch(calls(), /authorize|modify|create-security-group/);
});

test('R66-3: open-web uses a dedicated group and never edits the existing one', () => {
  const { openWeb, calls } = awsWorld({});
  const r = openWeb();
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const log = calls();
  assert.match(log, /^create-security-group$/m);
  assert.match(log, /authorize .*--group-id sg-0123456789abc0web .*FromPort=80/);
  assert.match(log, /authorize .*--group-id sg-0123456789abc0web .*FromPort=443/);
  assert.doesNotMatch(log, /authorize .*sg-0123456789abc0ssh/);
  assert.match(log, /modify .*--groups sg-0123456789abc0ssh sg-0123456789abc0web/);
});

// --- Issue #68: deployment tooling corrections --------------------------------------------------
const DLM_ALLOWED = /^[0-9A-Za-z _-]{1,500}$/;

test('#68: the DLM policy is created with a description AWS accepts', () => {
  const { aws, calls } = awsWorld({});
  const r = aws('snapshots', '--yes');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /created policy policy-/);
  const description = /create-lifecycle-policy description=\[([^\]]*)\]/.exec(calls())?.[1];
  assert.ok(description, 'create-lifecycle-policy was called with a description');
  assert.match(description, DLM_ALLOWED);
  // The fake applies AWS's rule: the description used before #68 is rejected.
  const old = run(
    join(FIXTURES, 'fake-aws.sh'),
    [
      'dlm',
      'create-lifecycle-policy',
      '--description',
      'DivalHR hr-dev data volume, daily, keep 7',
    ],
    { env: { ...process.env, FAKE_LOG: join(tmp(), 'log') } },
  );
  assert.notEqual(old.status, 0);
  assert.match(old.stderr, /InvalidRequestException/);
});

test('#68: an existing DLM policy is kept, and the policy schedule names use the same character set', () => {
  const { aws, calls } = awsWorld({ FAKE_DLM_POLICIES: 'policy-0123456789abcdef0' });
  const r = aws('snapshots', '--yes');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /already exists/);
  assert.doesNotMatch(calls(), /create-lifecycle-policy/);
  const policy = JSON.parse(read('ops/hr-dev/aws/dlm-policy.json'));
  for (const schedule of policy.Schedules) assert.match(schedule.Name, DLM_ALLOWED);
});

const deployLib = (script, environment = {}) =>
  run('bash', ['-c', `set -u; . "$LIB"; ${script}`], {
    env: { ...process.env, LIB: join(OPS, 'deploy-lib.sh'), ...environment },
  });
// A fake instance: state/ is root 0700, so only the sudo -n read returns the release.
const FAKE_INSTANCE = `
rsh() {
  case "$1" in
    "sudo -n cat /srv/divalhr-test/state/current-release 2>/dev/null") printf '%s\\n' "$RUNNING" ;;
    "sudo -n /srv/divalhr-test/current/ops/hr-dev/evidence-host.sh")
      printf '== checks\\n%s\\n' "$EVIDENCE"; [ "$EVIDENCE" = "ALL HOST CHECKS PASSED" ] ;;
    *) return 1 ;;
  esac
}`;

test('#68: a successful deployment is reported as deployed, reading the release with sudo -n', () => {
  const out = tmp();
  const ok = deployLib(`${FAKE_INSTANCE}\nhr_deploy_finish 0 "$SHA" "$OUT"`, {
    SHA,
    OUT: out,
    RUNNING: SHA,
    EVIDENCE: 'ALL HOST CHECKS PASSED',
  });
  assert.equal(ok.status, 0, ok.stderr + ok.stdout);
  assert.match(ok.stdout, new RegExp(`DEPLOYED ${SHA} to https://hr-dev\\.dival\\.ai`));
  assert.doesNotMatch(ok.stdout, /DEPLOYMENT FAILED/);
  assert.match(readFileSync(join(out, 'evidence-host.txt'), 'utf8'), /ALL HOST CHECKS PASSED/);

  const cases = [
    {
      rc: '1',
      running: SHA,
      evidence: 'ALL HOST CHECKS PASSED',
      expect: /DEPLOYMENT FAILED \(exit 1\)/,
    },
    {
      rc: '0',
      running: 'b'.repeat(40),
      evidence: 'ALL HOST CHECKS PASSED',
      expect: /DEPLOYMENT FAILED \(exit 0\); running release is b{40}/,
    },
    {
      rc: '0',
      running: '',
      evidence: 'ALL HOST CHECKS PASSED',
      expect: /DEPLOYMENT FAILED \(exit 0\); running release is none/,
    },
    {
      rc: '0',
      running: SHA,
      evidence: 'FAIL port 5432',
      expect: /DEPLOYED[\s\S]*WARNING: host evidence reported FAIL lines/,
    },
  ];
  for (const c of cases) {
    const r = deployLib(`${FAKE_INSTANCE}\nhr_deploy_finish "$RC" "$SHA" "$OUT"`, {
      SHA,
      OUT: tmp(),
      RC: c.rc,
      RUNNING: c.running,
      EVIDENCE: c.evidence,
    });
    assert.equal(r.status, 1, JSON.stringify(c));
    assert.match(r.stdout, c.expect);
  }
  // deploy.sh itself never reads the root-only state directory without sudo.
  const deploy = source('deploy.sh');
  assert.match(deploy, /deploy-lib\.sh/);
  assert.match(deploy, /hr_deploy_finish "\$RC" "\$SHA" "\$OUT"/);
  assert.doesNotMatch(deploy, /rsh '(cat|head|tail) \/srv\/divalhr-test\/state\//);
});

test('#68: the log follower prints every line exactly once, blank lines included', () => {
  // Three polls of a log that grows with the blank lines Docker's build output contains.
  const polls = [
    '#1 [internal] load build definition\n#1 DONE 0.0s\n\n#2 [web] build',
    '#1 [internal] load build definition\n#1 DONE 0.0s\n\n#2 [web] build\n#2 DONE 1.0s\n\n\n#3 exporting',
    '#1 [internal] load build definition\n#1 DONE 0.0s\n\n#2 [web] build\n#2 DONE 1.0s\n\n\n#3 exporting\n\nstarting\n12:13:56Z deployed',
  ];
  const r = deployLib(
    `SEEN=0
     for LINES in "$P1" "$P2" "$P3" "$P3"; do
       N=$(hr_log_line_count "$LINES")
       if [ "$N" -gt "$SEEN" ]; then hr_log_new_lines "$LINES" "$SEEN"; SEEN=$N; fi
     done`,
    { P1: polls[0], P2: polls[1], P3: polls[2] },
  );
  assert.equal(r.status, 0, r.stderr);
  const expected =
    polls[2]
      .split('\n')
      .map((line) => `  ${line}`)
      .join('\n') + '\n';
  assert.equal(r.stdout, expected);
  const counts = deployLib('hr_log_line_count ""; hr_log_line_count "a"; hr_log_line_count "$X"', {
    X: 'a\n\nb',
  });
  assert.equal(counts.stdout, '0\n1\n3\n');
});

test('#68: the follower reads only complete lines of the remote log, then the exit code', () => {
  const home = tmp();
  const dir = join(home, 'divalhr-deploy', 'RUN1');
  spawnSync('mkdir', ['-p', dir]);
  const poll = () => {
    const command = deployLib('hr_deploy_log_command RUN1').stdout;
    return run('bash', ['-c', command], { env: { ...process.env, HOME: home } }).stdout;
  };
  assert.equal(poll(), '@@EXIT \n');
  writeFileSync(join(dir, 'deploy.log'), 'one\n\nthree\npart');
  assert.equal(poll(), 'one\n\nthree\n@@EXIT \n');
  writeFileSync(join(dir, 'deploy.log'), 'one\n\nthree\npartial line\n');
  writeFileSync(join(dir, 'exit'), '0\n');
  assert.equal(poll(), 'one\n\nthree\npartial line\n@@EXIT 0\n');
});

// --- R157-1 (MVP-101): the deterministic summary capability --------------------------------------
test('R157-1: compose enables the deterministic capability with no secret and no external model', () => {
  const core = compose.slice(compose.indexOf('\n  core-api:'), compose.indexOf('\n  ai-service:'));
  const ai = compose.slice(compose.indexOf('\n  ai-service:'), compose.indexOf('\n  web:'));
  assert.match(core, /DIVALHR_AI_SERVICE_URL: http:\/\/ai-service:8090/);
  assert.match(
    core,
    /DIVALHR_AI_SERVICE_TOKEN_URL: http:\/\/idp-internal:8081\/identity\/realms\/divalhr-test\//,
  );
  assert.match(core, /DIVALHR_AI_SERVICE_CLIENT_ID: divalhr-core-ai/);
  assert.match(ai, /DIVALHR_AI_SUMMARY_PROVIDER_MODE: deterministic/);
  assert.match(
    ai,
    /DIVALHR_AI_SERVICE_AUTH_ISSUER: \$\{HR_DEV_ORIGIN:\?\}\/identity\/realms\/divalhr-test/,
  );
  assert.match(ai, /DIVALHR_AI_SERVICE_AUTH_JWKS_URL: http:\/\/idp-internal:8081\//);
  // The client secret is a file read through Spring's configtree, never an environment value; the
  // AI service holds no secret and no provider configuration at all.
  const live = compose
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');
  assert.doesNotMatch(live, /DIVALHR_AI_SERVICE_CLIENT_SECRET/);
  assert.doesNotMatch(
    ai.replace(/^\s*#.*$/gm, ''),
    /PROVIDER_(BASE_URL|MODEL|API_KEY)|API_KEY|SECRET|openai/i,
  );
  assert.doesNotMatch(compose, /dev-only/i);
  const init = source('init-secrets.sh');
  assert.match(init, /put "\$S\/ops\/ai-service-client-secret" 0 random/);
  assert.match(
    init,
    /put "\$S\/core\/DIVALHR_AI_SERVICE_CLIENT_SECRET" 10001 same_as "\$S\/ops\/ai-service-client-secret"/,
  );
  assert.match(
    read('apps/core-api/src/main/resources/application.yaml'),
    /\$\{DIVALHR_AI_SERVICE_CLIENT_SECRET:\}/,
  );
});

test('R157-1: the deployment provisions the client, then proves it, and nothing public reaches the AI operation', () => {
  const remote = source('remote-deploy.sh');
  const order = [
    'keycloak-admin-setup.sh',
    'keycloak-ai-client.sh',
    'http-checks.sh',
    'backchannel-check.sh',
    'ai-capability-check.sh',
    'install_units;',
  ].map((name) => remote.indexOf(name, remote.indexOf('hr_compose "$SHA" up')));
  assert.ok(
    order.every((at) => at > 0),
    'every step is part of the checks',
  );
  assert.deepEqual(
    [...order].sort((a, b) => a - b),
    order,
    'provision before the checks that use it',
  );
  assert.match(
    remote,
    /DIVALHR_AI_SERVICE_CLIENT_SECRET/,
    'an existing environment gains the secret',
  );
  for (const name of ['keycloak-ai-client.sh']) {
    assert.match(source(name), /divalhr_lock "/);
    assert.match(source(name), /hr_require_root/);
  }
  assert.match(source('http-checks.sh'), /\/ai\/api\/v1\/internal\/operational-summary/);
  const caddy = read('infrastructure/hr-dev/caddy/Caddyfile');
  assert.match(caddy, /handle \/ai\/api\/v1\/system\/\*/);
  assert.doesNotMatch(caddy, /internal\/operational-summary/);
  for (const name of ['keycloak_ai_client.py', 'ai_capability_check.py']) {
    for (const line of readFileSync(join(OPS, name), 'utf8')
      .split('\n')
      .filter((l) => l.includes('print('))) {
      assert.doesNotMatch(line, /secret\b|\{token|token\)|password/i, line);
    }
  }
});

/** A fake Keycloak admin API for the realm: in-memory clients, roles and mappings. */
async function fakeKeycloak() {
  const state = { clients: [], roles: [], mapped: [], scoped: [], log: [], bodies: [] };
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const path = url.pathname;
      const json = raw && req.headers['content-type']?.includes('json') ? JSON.parse(raw) : null;
      state.log.push(`${req.method} ${path}`);
      if (json) state.bodies.push(raw);
      const send = (code, body) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(body === undefined ? '' : JSON.stringify(body));
      };
      const base = '/admin/realms/divalhr-test';
      let m;
      if (path === '/realms/master/protocol/openid-connect/token')
        return send(200, { access_token: 'op-token' });
      if (path === `${base}/clients` && req.method === 'GET') {
        return send(
          200,
          state.clients.filter((c) => c.clientId === url.searchParams.get('clientId')),
        );
      }
      if (path === `${base}/clients` && req.method === 'POST') {
        state.clients.push({ ...json, id: `id-${json.clientId}` });
        return send(201);
      }
      if ((m = path.match(new RegExp(`^${base}/clients/([^/]+)$`))) && req.method === 'PUT') {
        const at = state.clients.findIndex((c) => c.id === m[1]);
        state.clients[at] = { ...state.clients[at], ...json };
        return send(204);
      }
      if ((m = path.match(new RegExp(`^${base}/clients/([^/]+)/roles(?:/([^/]+))?$`)))) {
        if (req.method === 'POST') {
          state.roles.push({ ...json, id: `r-${json.name}` });
          return send(201);
        }
        const role = state.roles.find((r) => r.name === m[2]);
        return role ? send(200, role) : send(404, { error: 'nf' });
      }
      if ((m = path.match(new RegExp(`^${base}/clients/([^/]+)/service-account-user$`))))
        return send(200, { id: `sa-${m[1]}` });
      if ((m = path.match(new RegExp(`^${base}/users/([^/]+)/role-mappings/clients/([^/]+)$`)))) {
        if (req.method === 'POST') {
          state.mapped.push(...json);
          return send(204);
        }
        return send(200, state.mapped);
      }
      if ((m = path.match(new RegExp(`^${base}/users/([^/]+)/role-mappings$`)))) {
        return send(200, {
          clientMappings: state.mapped.length
            ? { 'divalhr-ai-service': { mappings: state.mapped } }
            : {},
        });
      }
      if (
        (m = path.match(new RegExp(`^${base}/clients/([^/]+)/scope-mappings/clients/([^/]+)$`)))
      ) {
        if (req.method === 'POST') {
          state.scoped.push(...json);
          return send(204);
        }
        return send(200, state.scoped);
      }
      return send(404, { error: 'unexpected' });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { state, server, base: `http://127.0.0.1:${server.address().port}` };
}

const runAsync = (command, args) =>
  new Promise((resolve) => {
    const child = spawn(command, args, { encoding: 'utf8' });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });

function aiSecrets(secret) {
  const dir = tmp();
  mkdirSync(join(dir, 'ops'), { recursive: true });
  writeFileSync(
    join(dir, 'ops/kc-admin.env'),
    'KC_ADMIN_USER=op\nKC_ADMIN_PASSWORD=op-password-value\n',
  );
  if (secret !== null) writeFileSync(join(dir, 'ops/ai-service-client-secret'), `${secret}\n`);
  return dir;
}

test('R157-1: keycloak_ai_client.py provisions the client idempotently and never prints the secret', async () => {
  const secret = ['Zk3pQ9vLm2', 'XcTr8WnB5y', 'Hd7GsJf1Aa', 'Eu4Io6'].join('');
  const fake = await fakeKeycloak();
  try {
    const dir = aiSecrets(secret);
    const first = await runAsync('python3', [join(OPS, 'keycloak_ai_client.py'), fake.base, dir]);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.match(first.stdout, /capability client: created/);
    assert.match(first.stdout, /caller client: created/);
    assert.match(first.stdout, /capability role: created/);
    assert.match(first.stdout, /service account role: granted/);
    assert.match(first.stdout, /scope mapping: added/);
    assert.match(first.stdout, /capability: verified/);
    assert.doesNotMatch(first.stdout + first.stderr, new RegExp(secret));
    const caller = fake.state.clients.find((c) => c.clientId === 'divalhr-core-ai');
    assert.equal(caller.secret, secret, 'the secret reaches Keycloak in the request body');
    assert.equal(caller.publicClient, false);
    assert.equal(caller.serviceAccountsEnabled, true);
    assert.equal(caller.standardFlowEnabled, false);
    assert.equal(caller.directAccessGrantsEnabled, false);
    assert.equal(caller.fullScopeAllowed, false);
    assert.equal(caller.attributes['access.token.lifespan'], '120');
    assert.deepEqual(
      caller.protocolMappers.map((mapper) => mapper.config['included.custom.audience']),
      ['divalhr-ai-service'],
    );
    assert.equal(
      fake.state.clients.find((c) => c.clientId === 'divalhr-ai-service').serviceAccountsEnabled,
      false,
    );

    const second = await runAsync('python3', [join(OPS, 'keycloak_ai_client.py'), fake.base, dir]);
    assert.equal(second.status, 0, second.stdout + second.stderr);
    assert.match(second.stdout, /caller client: reconciled/);
    assert.match(second.stdout, /capability role: present/);
    assert.match(second.stdout, /service account role: present/);
    assert.match(second.stdout, /scope mapping: present/);
    assert.equal(fake.state.clients.length, 2);
    assert.equal(fake.state.mapped.length, 1);
    assert.equal(fake.state.scoped.length, 1);
    assert.doesNotMatch(second.stdout + second.stderr, new RegExp(secret));
  } finally {
    fake.server.close();
  }
});

test('R157-1: keycloak_ai_client.py refuses a missing, short or development secret before any request', async () => {
  const fake = await fakeKeycloak();
  try {
    for (const secret of [null, 'short-secret', `dev-only-${'x'.repeat(40)}`]) {
      const dir = aiSecrets(secret);
      const result = await runAsync('python3', [
        join(OPS, 'keycloak_ai_client.py'),
        fake.base,
        dir,
      ]);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /^STOP: /m);
      if (secret) assert.doesNotMatch(result.stdout + result.stderr, new RegExp(secret));
    }
    assert.deepEqual(fake.state.log, [], 'nothing was sent to Keycloak');
  } finally {
    fake.server.close();
  }
});

/**
 * A fake Keycloak admin API for the realm settings and the reset flows. Like the real one it
 * lists a flow's executions flattened (a sub-flow's steps follow its row at the next `level`),
 * refuses to add or remove a step in a built-in flow, and copies a flow with its sub-flow.
 */
async function fakeRealmAdmin({ legacy = true, extraStep = false, bound = null } = {}) {
  let next = 1;
  const row = (extra) => ({ id: `row-${next++}`, ...extra });
  const state = {
    realm: {
      resetCredentialsFlow: 'reset credentials',
      loginTheme: legacy ? null : 'divalhr',
      displayName: legacy ? 'DivalHR — TEST ENVIRONMENT (synthetic data only)' : 'DivalHR',
      eventsEnabled: legacy,
      eventsListeners: legacy ? ['jboss-logging'] : ['divalhr-security-events'],
      resetPasswordAllowed: !legacy,
      actionTokenGeneratedByUserLifespan: legacy ? 300 : 900,
      smtpServer: { host: 'mailpit' },
    },
    // The realm's own messages: an unrelated one each, which the alignment must keep.
    localization: {
      en: {
        divalhrMfaEnrollmentRequired: 'mfa-en',
        ...(legacy
          ? {}
          : { divalhrSignInFailed: 'Sign-in failed. Check your details and try again.' }),
      },
      fr: {
        divalhrMfaEnrollmentRequired: 'mfa-fr',
        ...(legacy
          ? {}
          : {
              divalhrSignInFailed: 'Connexion impossible. Vérifiez vos informations et réessayez.',
            }),
      },
    },
    flows: {
      'reset credentials': {
        builtIn: true,
        rows: [
          row({ providerId: 'reset-credentials-choose-user', requirement: 'REQUIRED' }),
          row({ providerId: 'reset-credential-email', requirement: 'REQUIRED' }),
          row({ providerId: 'reset-password', requirement: 'REQUIRED' }),
          row({
            authenticationFlow: true,
            displayName: 'Reset - Conditional OTP',
            requirement: legacy ? 'DISABLED' : 'CONDITIONAL',
          }),
        ],
      },
      'Reset - Conditional OTP': {
        builtIn: true,
        rows: [
          row({ providerId: 'conditional-user-configured', requirement: 'REQUIRED' }),
          legacy
            ? row({ providerId: 'reset-otp', requirement: 'REQUIRED' })
            : row({ providerId: 'auth-otp-form', requirement: 'REQUIRED' }),
        ],
      },
    },
    log: [],
    nestedRowsServed: 0,
  };
  if (extraStep)
    state.flows['Reset - Conditional OTP'].rows.push(
      row({ providerId: 'webauthn-authenticator', requirement: 'REQUIRED' }),
    );
  const copyFlow = (source, name) => {
    state.flows[name] = {
      builtIn: false,
      rows: source.rows.map((r) => {
        if (!r.authenticationFlow) return { ...r, id: `row-${next++}` };
        const subName = `${name} ${r.displayName}`;
        copyFlow(state.flows[r.displayName], subName);
        return { ...r, id: `row-${next++}`, displayName: subName };
      }),
    };
  };
  if (bound) {
    copyFlow(state.flows['reset credentials'], bound);
    state.realm.resetCredentialsFlow = bound;
  }
  // Keycloak's shape: one flat list, each row with its level and index; sub-flow steps follow it.
  const flatten = (alias, level = 0) =>
    state.flows[alias].rows.flatMap((r, index) => {
      const own = { ...r, level, index };
      if (!r.authenticationFlow) return [own];
      const inner = flatten(r.displayName, level + 1);
      state.nestedRowsServed += inner.length;
      return [own, ...inner];
    });
  const find = (id) =>
    Object.values(state.flows)
      .flatMap((f) => f.rows)
      .find((r) => r.id === id);
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      const json = raw && req.headers['content-type']?.includes('json') ? JSON.parse(raw) : null;
      state.log.push(`${req.method} ${path}`);
      const send = (code, body) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(body === undefined ? '' : JSON.stringify(body));
      };
      const base = '/admin/realms/divalhr-test';
      let m;
      if (path === '/realms/master/protocol/openid-connect/token')
        return send(200, { access_token: 'op-token' });
      if (path === '/admin/serverinfo' && req.method === 'GET')
        return send(200, {
          providers: {
            eventsListener: {
              providers: state.listenerMissing
                ? { 'jboss-logging': {} }
                : { 'jboss-logging': {}, 'divalhr-security-events': {} },
            },
          },
        });
      if (path === base && req.method === 'GET') return send(200, state.realm);
      if (path === base && req.method === 'PUT') {
        if (json.resetCredentialsFlow && !state.flows[json.resetCredentialsFlow])
          return send(400, { error: 'no such flow' });
        Object.assign(state.realm, json);
        return send(204);
      }
      if (path === `${base}/authentication/flows` && req.method === 'GET')
        return send(
          200,
          Object.entries(state.flows).map(([alias, f]) => ({ alias, builtIn: f.builtIn })),
        );
      if ((m = path.match(new RegExp(`^${base}/localization/(en|fr)$`)))) {
        if (req.method === 'GET') return send(200, state.localization[m[1]]);
        if (req.method === 'POST') {
          if (state.refuseMessages) return send(500, { error: 'refused' });
          state.localization[m[1]] = { ...json };
          return send(204);
        }
      }
      if ((m = path.match(new RegExp(`^${base}/authentication/flows/([^/]+)/copy$`)))) {
        if (req.method === 'POST' && state.flows[m[1]] && !state.flows[json.newName]) {
          copyFlow(state.flows[m[1]], json.newName);
          return send(201);
        }
        return send(409, { error: 'conflict' });
      }
      if ((m = path.match(new RegExp(`^${base}/authentication/flows/([^/]+)/executions$`)))) {
        if (!state.flows[m[1]]) return send(404, { error: 'nf' });
        if (req.method === 'GET') return send(200, flatten(m[1]));
        if (req.method === 'PUT') {
          find(json.id).requirement = json.requirement;
          return send(202);
        }
      }
      if (
        (m = path.match(new RegExp(`^${base}/authentication/flows/([^/]+)/executions/execution$`)))
      ) {
        const flow = state.flows[m[1]];
        if (req.method === 'POST' && flow) {
          if (flow.builtIn)
            return send(400, { errorMessage: 'It is illegal to add execution to a built in flow' });
          flow.rows.push(row({ providerId: json.provider, requirement: 'DISABLED' }));
          return send(201);
        }
      }
      if (
        (m = path.match(new RegExp(`^${base}/authentication/executions/([^/]+)$`))) &&
        req.method === 'DELETE'
      ) {
        const flow = Object.values(state.flows).find((f) => f.rows.some((r) => r.id === m[1]));
        if (!flow || flow.builtIn)
          return send(400, {
            errorMessage: 'It is illegal to remove execution from a built in flow',
          });
        flow.rows = flow.rows.filter((r) => r.id !== m[1]);
        return send(204);
      }
      return send(404, { error: 'unexpected' });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { state, server, base: `http://127.0.0.1:${server.address().port}` };
}

const MUTATING = /^(POST|PUT|DELETE) \/admin\//;
const ALIGNED = 'divalhr reset credentials';
const INNER = `${ALIGNED} Reset - Conditional OTP`;
const steps = (flow) => flow.rows.map((r) => [r.providerId ?? r.displayName, r.requirement]);
const ALIGN = join(OPS, 'keycloak_realm_align.py');
const writes = (fake) => fake.state.log.filter((line) => MUTATING.test(line));

test('LAUNCH-003: keycloak_realm_align.py copies, aligns and binds the reset flow of a legacy realm, then changes nothing', async () => {
  const fake = await fakeRealmAdmin({ legacy: true });
  try {
    const dir = aiSecrets(null);
    const first = await runAsync('python3', [ALIGN, fake.base, dir]);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.match(first.stdout, /reset flow copy: created/);
    assert.match(
      first.stdout,
      /reset OTP flow before: conditional-user-configured=REQUIRED, reset-otp=REQUIRED/,
    );
    assert.match(first.stdout, /code step: added/);
    assert.match(first.stdout, /reset-otp step: removed/);
    assert.match(
      first.stdout,
      /realm settings: actionTokenGeneratedByUserLifespan, displayName, eventsEnabled, eventsListeners, loginTheme, resetCredentialsFlow, resetPasswordAllowed set/,
    );
    assert.match(first.stdout, /sign-in message en: set/);
    assert.match(first.stdout, /sign-in message fr: set/);
    assert.match(first.stdout, /reset second factor: verified/);
    const { state } = fake;
    assert.equal(state.realm.actionTokenGeneratedByUserLifespan, 900);
    assert.deepEqual(state.localization, {
      en: {
        divalhrMfaEnrollmentRequired: 'mfa-en',
        divalhrSignInFailed: 'Sign-in failed. Check your details and try again.',
      },
      fr: {
        divalhrMfaEnrollmentRequired: 'mfa-fr',
        divalhrSignInFailed: 'Connexion impossible. Vérifiez vos informations et réessayez.',
      },
    });
    assert.ok(state.nestedRowsServed > 0, 'the fake served nested sub-flow rows, as Keycloak does');
    assert.equal(state.realm.resetCredentialsFlow, ALIGNED);
    assert.equal(state.realm.loginTheme, 'divalhr');
    assert.equal(state.realm.displayName, 'DivalHR');
    assert.deepEqual(state.realm.eventsListeners, ['divalhr-security-events']);
    assert.equal(state.realm.eventsEnabled, false);
    assert.equal(state.realm.resetPasswordAllowed, true);
    assert.deepEqual(
      state.realm.smtpServer,
      { host: 'mailpit' },
      'nothing else in the realm changed',
    );
    assert.deepEqual(steps(state.flows[ALIGNED]), [
      ['reset-credentials-choose-user', 'REQUIRED'],
      ['reset-credential-email', 'REQUIRED'],
      ['reset-password', 'REQUIRED'],
      [INNER, 'CONDITIONAL'],
    ]);
    assert.deepEqual(steps(state.flows[INNER]), [
      ['conditional-user-configured', 'REQUIRED'],
      ['auth-otp-form', 'REQUIRED'],
    ]);
    assert.deepEqual(
      steps(state.flows['Reset - Conditional OTP']).map(([name]) => name),
      ['conditional-user-configured', 'reset-otp'],
      'the built-in flow is untouched, so binding back to it is the rollback',
    );
    const all = writes(fake);
    assert.equal(
      all.filter((line) => line === 'PUT /admin/realms/divalhr-test').length,
      1,
      'one realm write',
    );
    assert.equal(
      all.lastIndexOf('PUT /admin/realms/divalhr-test'),
      all.length - 1,
      'password reset is allowed and bound only after the copied flow is aligned',
    );
    assert.ok(
      state.log.every((line) => !/\/(users|clients|sessions|credentials)\b/.test(line)),
      'no user, client, session or credential is touched',
    );

    state.log.length = 0;
    const second = await runAsync('python3', [ALIGN, fake.base, dir]);
    assert.equal(second.status, 0, second.stdout + second.stderr);
    assert.match(second.stdout, /reset flow: present/);
    assert.match(second.stdout, /realm settings: present/);
    assert.deepEqual(writes(fake), [], 'an aligned realm is not written again');
    assert.doesNotMatch(
      first.stdout + second.stdout + first.stderr + second.stderr,
      /op-token|op-password/,
    );
  } finally {
    fake.server.close();
  }
});

test("LAUNCH-003: keycloak_realm_align.py reads only the flow's own steps from the flattened list", async () => {
  // The sub-flow's steps (conditional-user-configured, reset-otp) are rows of level 1 in the
  // parent's response. Counted as the parent's own steps they made every real flow look malformed.
  const fake = await fakeRealmAdmin({ legacy: false });
  try {
    const result = await runAsync('python3', [ALIGN, fake.base, aiSecrets(null)]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.ok(fake.state.nestedRowsServed > 0);
    assert.deepEqual(writes(fake), []);
  } finally {
    fake.server.close();
  }
});

test('LAUNCH-003: keycloak_realm_align.py verifies the actively bound flow, whatever its alias', async () => {
  const fake = await fakeRealmAdmin({ legacy: false, bound: 'custom reset' });
  try {
    const result = await runAsync('python3', [ALIGN, fake.base, aiSecrets(null)]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /reset flow: present/);
    assert.deepEqual(writes(fake), [], 'the aligned custom flow is left alone');
    assert.equal(fake.state.realm.resetCredentialsFlow, 'custom reset');
    // The same custom flow, misaligned by an operator, is preserved as it is; a verified copy is bound.
    const inner = fake.state.flows['custom reset Reset - Conditional OTP'];
    inner.rows[1].requirement = 'DISABLED';
    fake.state.log.length = 0;
    const repaired = await runAsync('python3', [ALIGN, fake.base, aiSecrets(null)]);
    assert.equal(repaired.status, 0, repaired.stdout + repaired.stderr);
    assert.equal(inner.rows[1].requirement, 'DISABLED', 'the bound custom flow is not edited');
    assert.equal(
      fake.state.realm.resetCredentialsFlow,
      ALIGNED,
      'a verified copy is bound instead',
    );
    const copied = fake.state.flows[ALIGNED].rows.find((r) => r.authenticationFlow).displayName;
    assert.deepEqual(steps(fake.state.flows[copied]), [
      ['conditional-user-configured', 'REQUIRED'],
      ['auth-otp-form', 'REQUIRED'],
    ]);
  } finally {
    fake.server.close();
  }
});

test('R253: a misaligned managed flow that is already bound stops the run and is never edited in place', async () => {
  const fake = await fakeRealmAdmin({ legacy: false, bound: ALIGNED });
  try {
    const inner = fake.state.flows[`${ALIGNED} Reset - Conditional OTP`];
    inner.rows[1].requirement = 'DISABLED';
    const flowsBefore = JSON.stringify(fake.state.flows);
    const realmBefore = JSON.stringify(fake.state.realm);
    const result = await runAsync('python3', [ALIGN, fake.base, aiSecrets(null)]);
    assert.notEqual(result.status, 0, 'the run stops');
    assert.match(result.stdout + result.stderr, /STOP: .*not editing it in place/);
    assert.deepEqual(writes(fake), [], 'no request that changes anything was sent');
    assert.equal(JSON.stringify(fake.state.flows), flowsBefore, 'the bound flow is untouched');
    assert.equal(JSON.stringify(fake.state.realm), realmBefore, 'the realm settings are untouched');
  } finally {
    fake.server.close();
  }
});

test('R253 follow-up: the sign-in messages and the recovery-link lifetime are applied once and keep every other message', async () => {
  const fake = await fakeRealmAdmin({ legacy: true });
  try {
    fake.state.localization.en.anotherOperatorMessage = 'kept-en';
    fake.state.localization.fr.anotherOperatorMessage = 'kept-fr';
    fake.state.realm.actionTokenGeneratedByUserLifespan = 3600;
    const dir = aiSecrets(null);
    const first = await runAsync('python3', [ALIGN, fake.base, dir]);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.equal(fake.state.realm.actionTokenGeneratedByUserLifespan, 900);
    assert.equal(fake.state.localization.en.anotherOperatorMessage, 'kept-en');
    assert.equal(fake.state.localization.fr.anotherOperatorMessage, 'kept-fr');
    assert.equal(fake.state.localization.en.divalhrMfaEnrollmentRequired, 'mfa-en');
    assert.equal(
      fake.state.localization.fr.divalhrSignInFailed,
      'Connexion impossible. Vérifiez vos informations et réessayez.',
    );
    // A second run finds everything in place and writes nothing, to the realm or to the messages.
    fake.state.log.length = 0;
    const second = await runAsync('python3', [ALIGN, fake.base, dir]);
    assert.equal(second.status, 0, second.stdout + second.stderr);
    assert.match(second.stdout, /sign-in message en: present/);
    assert.match(second.stdout, /sign-in message fr: present/);
    assert.deepEqual(writes(fake), []);
  } finally {
    fake.server.close();
  }
});

test('R253 follow-up: a message that differs is corrected, and a failed write stops the run before password reset is enabled', async () => {
  const fake = await fakeRealmAdmin({ legacy: true });
  try {
    fake.state.localization.en.divalhrSignInFailed = 'something else';
    const dir = aiSecrets(null);
    const ok = await runAsync('python3', [ALIGN, fake.base, dir]);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.equal(
      fake.state.localization.en.divalhrSignInFailed,
      'Sign-in failed. Check your details and try again.',
    );
  } finally {
    fake.server.close();
  }
  const broken = await fakeRealmAdmin({ legacy: true });
  try {
    broken.state.refuseMessages = true;
    const result = await runAsync('python3', [ALIGN, broken.base, aiSecrets(null)]);
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, /STOP: saving the en messages returned/);
    assert.equal(broken.state.realm.resetPasswordAllowed, false, 'password reset is still off');
    assert.equal(
      broken.state.realm.resetCredentialsFlow,
      'reset credentials',
      'still bound as before',
    );
  } finally {
    broken.server.close();
  }
});

test('R253 follow-up: the aligned messages are the ones the development realm and the hr-dev template carry', () => {
  const python = source('keycloak_realm_align.py');
  const dev = JSON.parse(read('infrastructure/docker/keycloak/realm-divalhr-dev.json'));
  for (const document of [dev, realm]) {
    assert.equal(document.actionTokenGeneratedByUserLifespan, 900);
    for (const [locale, text] of Object.entries({
      en: 'Sign-in failed. Check your details and try again.',
      fr: 'Connexion impossible. Vérifiez vos informations et réessayez.',
    })) {
      assert.equal(document.localizationTexts[locale].divalhrSignInFailed, text);
      assert.ok(python.includes(`"${locale}": "${text}"`), `${locale} text in the alignment`);
    }
  }
  assert.match(python, /LIFESPAN = 900/);
});

test('LAUNCH-003: keycloak_realm_align.py --stop-before-bind verifies the copy and enables nothing', async () => {
  const fake = await fakeRealmAdmin({ legacy: true });
  try {
    const result = await runAsync('python3', [
      ALIGN,
      fake.base,
      aiSecrets(null),
      '--stop-before-bind',
    ]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /stopped before binding/);
    assert.deepEqual(steps(fake.state.flows[INNER]), [
      ['conditional-user-configured', 'REQUIRED'],
      ['auth-otp-form', 'REQUIRED'],
    ]);
    assert.equal(fake.state.realm.resetCredentialsFlow, 'reset credentials');
    assert.equal(fake.state.realm.resetPasswordAllowed, false);
    assert.equal(fake.state.realm.loginTheme, null);
    assert.equal(
      writes(fake).filter((line) => line === 'PUT /admin/realms/divalhr-test').length,
      0,
    );
  } finally {
    fake.server.close();
  }
});

test('LAUNCH-003: keycloak_realm_align.py --rollback restores the previous safe binding and can be undone by aligning again', async () => {
  const fake = await fakeRealmAdmin({ legacy: true });
  try {
    const dir = aiSecrets(null);
    assert.equal((await runAsync('python3', [ALIGN, fake.base, dir])).status, 0);
    const back = await runAsync('python3', [ALIGN, fake.base, dir, '--rollback']);
    assert.equal(back.status, 0, back.stdout + back.stderr);
    assert.match(
      back.stdout,
      /rollback: reset flow bound to the built-in flow, reset by e-mail off/,
    );
    assert.equal(fake.state.realm.resetCredentialsFlow, 'reset credentials');
    assert.equal(
      fake.state.realm.resetPasswordAllowed,
      false,
      'the legacy flow is never bound with reset on',
    );
    assert.ok(fake.state.flows[ALIGNED], 'the aligned copy is kept');
    fake.state.log.length = 0;
    const again = await runAsync('python3', [ALIGN, fake.base, dir, '--rollback']);
    assert.match(again.stdout, /rollback: nothing to do/);
    assert.deepEqual(writes(fake), []);
    const forward = await runAsync('python3', [ALIGN, fake.base, dir]);
    assert.equal(forward.status, 0, forward.stdout + forward.stderr);
    assert.match(forward.stdout, /reset flow copy: present/);
    assert.equal(fake.state.realm.resetCredentialsFlow, ALIGNED);
    assert.equal(fake.state.realm.resetPasswordAllowed, true);
  } finally {
    fake.server.close();
  }
});

test('LAUNCH-003: keycloak_realm_align.py resumes from an existing copy without making another', async () => {
  const fake = await fakeRealmAdmin({ legacy: true });
  try {
    const dir = aiSecrets(null);
    assert.equal((await runAsync('python3', [ALIGN, fake.base, dir])).status, 0);
    Object.assign(fake.state.realm, {
      resetCredentialsFlow: 'reset credentials',
      loginTheme: null,
      resetPasswordAllowed: false,
    });
    fake.state.log.length = 0;
    const again = await runAsync('python3', [ALIGN, fake.base, dir]);
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.match(again.stdout, /reset flow copy: present/);
    assert.equal(fake.state.log.filter((line) => /\/copy$/.test(line)).length, 0);
    assert.equal(fake.state.realm.resetCredentialsFlow, ALIGNED);
    assert.equal(fake.state.realm.resetPasswordAllowed, true);
  } finally {
    fake.server.close();
  }
});

test('LAUNCH-003: keycloak_realm_align.py leaves a realm imported from the current template alone', async () => {
  const fake = await fakeRealmAdmin({ legacy: false });
  try {
    const result = await runAsync('python3', [ALIGN, fake.base, aiSecrets(null)]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /reset flow: present/);
    assert.match(result.stdout, /realm settings: present/);
    assert.deepEqual(writes(fake), []);
  } finally {
    fake.server.close();
  }
});

test('LAUNCH-003: keycloak_realm_align.py stops on an unexpected flow shape and writes nothing', async () => {
  const fake = await fakeRealmAdmin({ legacy: true, extraStep: true });
  try {
    const result = await runAsync('python3', [ALIGN, fake.base, aiSecrets(null)]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /^STOP: .*unexpected shape/m);
    assert.equal(fake.state.realm.resetPasswordAllowed, false, 'password reset stays off');
    assert.equal(fake.state.realm.resetCredentialsFlow, 'reset credentials');
    assert.equal(fake.state.realm.loginTheme, null);
    assert.deepEqual(writes(fake), [], 'nothing at all was written');
  } finally {
    fake.server.close();
  }
});

test('LAUNCH-003: keycloak_realm_align.py refuses unknown or conflicting options before any request', async () => {
  const fake = await fakeRealmAdmin({ legacy: true });
  try {
    const dir = aiSecrets(null);
    for (const extra of [['--bogus'], ['--rollback', '--stop-before-bind'], ['--realm']]) {
      const result = await runAsync('python3', [ALIGN, fake.base, dir, ...extra]);
      assert.notEqual(result.status, 0, extra.join(' '));
      assert.match(result.stderr, /^STOP: /m);
    }
    assert.deepEqual(fake.state.log, [], 'nothing was sent to Keycloak');
  } finally {
    fake.server.close();
  }
});

/**
 * A multi-realm fake of Keycloak for the isolated migration rehearsal: realms are imported from
 * JSON with their flows exactly as flagged (built-in), users carry credentials, and the flow API
 * behaves as in `fakeRealmAdmin` (flattened levels, no edits to built-in flows, flow copies).
 */
async function fakeKeycloakRealms({ corrupt = false, dropMessages = false } = {}) {
  let next = 1;
  const nid = (prefix) => `${prefix}-${next++}`;
  const state = { realms: {}, log: [] };
  const usedGroupIds = new Set([
    '6d0e7f3a-5b1c-4e2a-9f10-0000000000e1',
    '6d0e7f3a-5b1c-4e2a-9f10-0000000000e2',
  ]);
  const importRealm = (rep) => {
    // Real Keycloak: group ids are unique across all realms, so an import that carries an id the
    // stack already holds is a 409 (what failed the first CI run of the rehearsal).
    for (const group of rep.groups ?? []) {
      if (group.id && usedGroupIds.has(group.id)) return 'conflict';
    }
    const flows = {};
    for (const flow of rep.authenticationFlows ?? []) {
      flows[flow.alias] = {
        builtIn: Boolean(flow.builtIn),
        rows: (flow.authenticationExecutions ?? []).map((e) => ({
          id: nid('row'),
          ...(e.flowAlias
            ? { authenticationFlow: true, displayName: e.flowAlias }
            : { providerId: e.authenticator }),
          requirement: e.requirement,
        })),
      };
    }
    const { authenticationFlows, clients, users, localizationTexts, ...settings } = rep;
    // Keycloak binds the built-in reset flow on import when the file names none, and gives a
    // recovery link five minutes unless the file says otherwise.
    settings.resetCredentialsFlow ??= 'reset credentials';
    settings.actionTokenGeneratedByUserLifespan ??= 300;
    state.realms[rep.realm] = {
      settings,
      flows,
      users: [],
      messages: structuredClone(localizationTexts ?? {}),
    };
  };
  const copyFlow = (realm, source, name) => {
    realm.flows[name] = {
      builtIn: false,
      rows: source.rows.map((r) => {
        if (!r.authenticationFlow) return { ...r, id: nid('row') };
        const subName = `${name} ${r.displayName}`;
        copyFlow(realm, realm.flows[r.displayName], subName);
        return { ...r, id: nid('row'), displayName: subName };
      }),
    };
  };
  const flatten = (realm, alias, level = 0) =>
    realm.flows[alias].rows.flatMap((r, index) => {
      const own = { ...r, level, index };
      return r.authenticationFlow ? [own, ...flatten(realm, r.displayName, level + 1)] : [own];
    });
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const path = decodeURIComponent(url.pathname);
      const json = raw && req.headers['content-type']?.includes('json') ? JSON.parse(raw) : null;
      state.log.push(`${req.method} ${path}`);
      const send = (code, body) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(body === undefined ? '' : JSON.stringify(body));
      };
      if (path === '/realms/master/protocol/openid-connect/token')
        return send(200, { access_token: 'op-token' });
      if (path === '/admin/serverinfo' && req.method === 'GET')
        return send(200, {
          providers: {
            eventsListener: { providers: { 'jboss-logging': {}, 'divalhr-security-events': {} } },
          },
        });
      if (path === '/admin/realms' && req.method === 'POST') {
        if (state.realms[json.realm]) return send(409, { error: 'exists' });
        if (importRealm(json) === 'conflict') return send(409, { error: 'group id exists' });
        return send(201);
      }
      let m = path.match(/^\/admin\/realms\/([^/]+)(\/.*)?$/);
      if (!m) return send(404, { error: 'unexpected' });
      const realm = state.realms[m[1]];
      const rest = m[2] ?? '';
      if (rest === '' && req.method === 'DELETE') {
        if (!realm) return send(404, { error: 'nf' });
        delete state.realms[m[1]];
        return send(204);
      }
      if (!realm) return send(404, { error: 'nf' });
      if (rest === '' && req.method === 'GET') return send(200, { ...realm.settings, realm: m[1] });
      if (rest === '' && req.method === 'PUT') {
        if (json.resetCredentialsFlow && !realm.flows[json.resetCredentialsFlow])
          return send(400, { error: 'no such flow' });
        Object.assign(realm.settings, json);
        if (corrupt) realm.users.forEach((u) => (u.credentials[0].createdDate += 1));
        return send(204);
      }
      if ((m = rest.match(/^\/localization\/(en|fr)$/))) {
        if (req.method === 'GET') return send(200, realm.messages[m[1]] ?? {});
        if (req.method === 'POST') {
          if (!dropMessages) realm.messages[m[1]] = { ...json };
          return send(204);
        }
      }
      if (rest === '/users' && req.method === 'POST') {
        const id = nid('user');
        realm.users.push({
          id,
          username: json.username,
          enabled: json.enabled,
          emailVerified: json.emailVerified,
          createdTimestamp: next * 1000,
          credentials: (json.credentials ?? []).map((c) => ({
            id: nid('cred'),
            type: c.type,
            createdDate: next * 1000,
            userLabel: c.userLabel,
          })),
        });
        return send(201);
      }
      if (rest === '/users' && req.method === 'GET')
        return send(
          200,
          realm.users.map(({ credentials, ...user }) => user),
        );
      if ((m = rest.match(/^\/users\/([^/]+)\/credentials$/)))
        return send(200, realm.users.find((u) => u.id === m[1]).credentials);
      if (rest === '/authentication/flows' && req.method === 'GET')
        return send(
          200,
          // Real Keycloak lists top-level flows only: a sub-flow shows up as a row of its parent.
          Object.entries(realm.flows)
            .filter(
              ([alias]) =>
                !Object.values(realm.flows).some((f) =>
                  f.rows.some((r) => r.authenticationFlow && r.displayName === alias),
                ),
            )
            .map(([alias, f]) => ({ alias, builtIn: f.builtIn })),
        );
      if ((m = rest.match(/^\/authentication\/flows\/([^/]+)\/copy$/)) && req.method === 'POST') {
        if (!realm.flows[m[1]] || realm.flows[json.newName])
          return send(409, { error: 'conflict' });
        copyFlow(realm, realm.flows[m[1]], json.newName);
        return send(201);
      }
      if ((m = rest.match(/^\/authentication\/flows\/([^/]+)\/executions$/))) {
        if (!realm.flows[m[1]]) return send(404, { error: 'nf' });
        if (req.method === 'GET') return send(200, flatten(realm, m[1]));
        if (req.method === 'PUT') {
          Object.values(realm.flows)
            .flatMap((f) => f.rows)
            .find((r) => r.id === json.id).requirement = json.requirement;
          return send(202);
        }
      }
      if (
        (m = rest.match(/^\/authentication\/flows\/([^/]+)\/executions\/execution$/)) &&
        req.method === 'POST'
      ) {
        const flow = realm.flows[m[1]];
        if (!flow || flow.builtIn)
          return send(400, { errorMessage: 'It is illegal to add execution to a built in flow' });
        flow.rows.push({ id: nid('row'), providerId: json.provider, requirement: 'DISABLED' });
        return send(201);
      }
      if ((m = rest.match(/^\/authentication\/executions\/([^/]+)$/)) && req.method === 'DELETE') {
        const flow = Object.values(realm.flows).find((f) => f.rows.some((r) => r.id === m[1]));
        if (!flow || flow.builtIn)
          return send(400, {
            errorMessage: 'It is illegal to remove execution from a built in flow',
          });
        flow.rows = flow.rows.filter((r) => r.id !== m[1]);
        return send(204);
      }
      return send(404, { error: 'unexpected' });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { state, server, base: `http://127.0.0.1:${server.address().port}` };
}

const REHEARSAL = join(OPS, 'realm_align_rehearsal.py');
// Stands in for verify-realm.mjs, which is tested against the real rules in infrastructure/docker/
// keycloak: it reads the fake realm and applies the sign-in and recovery rule, so the helper's own
// logic (what it verifies, and when) is exercised without a Keycloak.
const VERIFIER_STUB = join(tmp(), 'verify-stub.mjs');
writeFileSync(
  VERIFIER_STUB,
  `#!/usr/bin/env node
const base = process.env.KEYCLOAK_URL + '/admin/realms/' + process.env.KEYCLOAK_REALM;
const headers = { Authorization: 'Bearer stand-in' };
const get = async (path) => (await fetch(base + path, { headers })).json();
const realm = await get('');
const texts = { en: await get('/localization/en'), fr: await get('/localization/fr') };
const ok =
  realm.loginTheme === 'divalhr' &&
  realm.resetPasswordAllowed === true &&
  realm.actionTokenGeneratedByUserLifespan <= 900 &&
  ['en', 'fr'].every((l) => typeof texts[l].divalhrSignInFailed === 'string');
console.log('PASS locales-and-messages');
console.log((ok ? 'PASS ' : 'FAIL ') + 'sign-in-theme-and-recovery');
process.exit(ok ? 0 : 1);
`,
  { mode: 0o755 },
);
const rehearse = (fake, env = { HR_DEV_REHEARSAL: '1' }) =>
  new Promise((resolve) => {
    const child = spawn('python3', [REHEARSAL, fake.base, aiSecrets(null)], {
      env: {
        ...process.env,
        HR_DEV_REHEARSAL: '',
        HR_DEV_REHEARSAL_VERIFIER: VERIFIER_STUB,
        ...env,
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });

test('R253-2: the migration rehearsal proves the legacy-to-aligned upgrade and cleans up its own realms', async () => {
  const fake = await fakeKeycloakRealms();
  try {
    const result = await rehearse(fake);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.doesNotMatch(result.stdout, /^FAIL/m);
    for (const proof of [
      /PASS the copied flow is verified aligned while still unbound/,
      /PASS before binding: bound flow, password reset and theme are exactly as they were/,
      /PASS every user, credential and authenticator is unchanged/,
      /PASS the original flows are preserved row for row/,
      /PASS legacy realm: no sign-in failure messages and no 900-second recovery-link lifetime yet/,
      /PASS the recovery-link lifetime is 900 seconds/,
      /PASS the sign-in failure messages are added and every other message is exactly as it was/,
      /PASS the migrated realm passes the complete final realm verification/,
      /PASS a fresh import of the current hr-dev template passes the complete final realm verification/,
      /PASS alignment changes nothing in a fresh import/,
      /PASS control: a realm without the sign-in failure messages fails the final verification/,
      /PASS control: alignment adds the missing messages and the realm then passes/,
      /PASS a second run changes nothing/,
      /PASS rollback: the previous safe binding is back and password reset is off/,
      /PASS aligning again after a rollback reuses the copy/,
      /PASS after the failure nothing changed/,
      /^PASS realm alignment migration$/m,
    ])
      assert.match(result.stdout, proof);
    assert.deepEqual(
      Object.keys(fake.state.realms),
      [],
      'the rehearsal realms are deleted afterwards',
    );
    assert.ok(
      fake.state.log.every((line) => !/\/divalhr-test(\/|$)/.test(line)),
      'no realm other than its own two is touched',
    );
    assert.doesNotMatch(result.stdout + result.stderr, /op-token|op-password/);
  } finally {
    fake.server.close();
  }
});

test('R253-2: the migration rehearsal fails when users or authenticators change during the upgrade', async () => {
  const fake = await fakeKeycloakRealms({ corrupt: true });
  try {
    const result = await rehearse(fake);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /^FAIL .*unchanged/m);
    assert.deepEqual(Object.keys(fake.state.realms), [], 'it still cleans up');
  } finally {
    fake.server.close();
  }
});

test('R253-2: the migration rehearsal fails when the sign-in messages do not end up in the realm', async () => {
  const fake = await fakeKeycloakRealms({ dropMessages: true });
  try {
    const result = await rehearse(fake);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /^FAIL .*(full run succeeds|passes the complete final)/m);
    assert.deepEqual(Object.keys(fake.state.realms), [], 'its realms are still deleted');
  } finally {
    fake.server.close();
  }
});

test('R253-2: the migration rehearsal never runs outside a rehearsal or against a remote Keycloak', async () => {
  const fake = await fakeKeycloakRealms();
  try {
    const noFlag = await rehearse(fake, {});
    assert.notEqual(noFlag.status, 0);
    assert.match(noFlag.stderr, /^STOP: .*HR_DEV_REHEARSAL=1/m);
    const remote = await rehearse({ base: 'http://hr-dev.dival.ai:18180' });
    assert.notEqual(remote.status, 0);
    assert.match(remote.stderr, /^STOP: .*loopback/m);
    assert.deepEqual(fake.state.log, [], 'nothing was sent');
  } finally {
    fake.server.close();
  }
});

test('LAUNCH-003: keycloak_realm_align.py never switches the event listener to one the server lacks', async () => {
  const fake = await fakeRealmAdmin({ legacy: true });
  try {
    fake.state.listenerMissing = true;
    const run = await runAsync('python3', [ALIGN, fake.base, aiSecrets(null)]);
    assert.notEqual(run.status, 0);
    assert.match(
      run.stdout + run.stderr,
      /does not provide the 'divalhr-security-events' event listener/,
    );
    assert.deepEqual(fake.state.realm.eventsListeners, ['jboss-logging']);
    assert.equal(fake.state.realm.eventsEnabled, true);
    assert.equal(fake.state.realm.resetPasswordAllowed, false, 'nothing was bound or enabled');
    assert.deepEqual(writes(fake), [], 'the check comes before the first write of any kind');
  } finally {
    fake.server.close();
  }
});

test('LAUNCH-003: keycloak_realm_align.py checks the listener even when the realm is already aligned', async () => {
  const fake = await fakeRealmAdmin({ legacy: false });
  try {
    const dir = aiSecrets(null);
    assert.equal((await runAsync('python3', [ALIGN, fake.base, dir])).status, 0);
    fake.state.log.length = 0;
    fake.state.listenerMissing = true;
    for (const extra of [[], ['--stop-before-bind']]) {
      const run = await runAsync('python3', [ALIGN, fake.base, dir, ...extra]);
      assert.notEqual(run.status, 0, extra.join(' '));
      assert.match(run.stdout + run.stderr, /does not provide the 'divalhr-security-events'/);
    }
    assert.deepEqual(writes(fake), [], 'no write of any kind when the listener is missing');
  } finally {
    fake.server.close();
  }
});

test('LAUNCH-003: keycloak_realm_align.py replaces only the stock listener and is idempotent', async () => {
  const fake = await fakeRealmAdmin({ legacy: true });
  try {
    fake.state.realm.eventsListeners = ['jboss-logging', 'email-audit'];
    const dir = aiSecrets(null);
    assert.equal((await runAsync('python3', [ALIGN, fake.base, dir])).status, 0);
    assert.deepEqual(fake.state.realm.eventsListeners, ['email-audit', 'divalhr-security-events']);
    assert.equal(fake.state.realm.eventsEnabled, false);
    fake.state.log.length = 0;
    const again = await runAsync('python3', [ALIGN, fake.base, dir]);
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.match(again.stdout, /realm settings: present/);
    assert.equal(
      writes(fake).filter((line) => line === 'PUT /admin/realms/divalhr-test').length,
      0,
      'a second run writes no realm settings',
    );
  } finally {
    fake.server.close();
  }
});

test('R253-2: the legacy realm fixture is the previous template: the current one differs in exactly the aligned settings', () => {
  const legacy = JSON.parse(read('ops/hr-dev/rehearsal/realm-divalhr-test-legacy.json'));
  const current = JSON.parse(JSON.stringify(realm));
  current.resetPasswordAllowed = false;
  delete current.loginTheme;
  current.displayName = legacy.displayName;
  current.eventsEnabled = legacy.eventsEnabled;
  current.eventsListeners = legacy.eventsListeners;
  current.smtpServer.fromDisplayName = legacy.smtpServer.fromDisplayName;
  delete current.actionTokenGeneratedByUserLifespan;
  delete current.localizationTexts.en.divalhrSignInFailed;
  delete current.localizationTexts.fr.divalhrSignInFailed;
  for (const flow of current.authenticationFlows) {
    if (flow.alias !== 'Reset - Conditional OTP') continue;
    flow.description =
      'Flow to determine if the OTP should be reset or not. Set to REQUIRED to force.';
    for (const e of flow.authenticationExecutions)
      if (e.authenticator === 'auth-otp-form') e.authenticator = 'reset-otp';
  }
  assert.deepEqual(current, legacy);
  assert.equal(legacy.resetPasswordAllowed, false);
  assert.ok(JSON.stringify(legacy).includes('"reset-otp"'));
});

test('LAUNCH-003: the hr-dev template and the deployment carry the theme and the reset second factor', () => {
  assert.equal(realm.loginTheme, 'divalhr');
  assert.equal(realm.resetPasswordAllowed, true);
  const steps = (document, alias) =>
    document.authenticationFlows
      .find((flow) => flow.alias === alias)
      .authenticationExecutions.map((e) => [
        e.authenticator ?? e.flowAlias,
        e.requirement,
        e.priority,
      ]);
  const dev = JSON.parse(read('infrastructure/docker/keycloak/realm-divalhr-dev.json'));
  for (const alias of ['Reset - Conditional OTP', 'reset credentials']) {
    assert.deepEqual(
      steps(realm, alias),
      steps(dev, alias),
      `${alias} is the same as the development realm`,
    );
  }
  assert.ok(!JSON.stringify(realm).includes('"reset-otp"'), 'the re-enrolling step is gone');
  const remote = source('remote-deploy.sh');
  const order = ['keycloak-admin-setup.sh', 'keycloak-realm-align.sh', 'http-checks.sh'].map(
    (name) => remote.indexOf(name, remote.indexOf('hr_compose "$SHA" up')),
  );
  assert.ok(order.every((at) => at > 0));
  assert.deepEqual(
    [...order].sort((a, b) => a - b),
    order,
    'aligned after the operator exists, before the checks',
  );
  // R253-2: the upgrade is rehearsed in isolated realms of the rehearsal, never on a live realm.
  const rehearsal = source('rehearse.sh');
  assert.ok(
    rehearsal.indexOf('step realm-verify-final') < rehearsal.indexOf('step realm-align-migration'),
    'the migration rehearsal follows the realm verification',
  );
  const wrapper = source('realm-align-rehearsal.sh');
  assert.match(wrapper, /hr_require_root/);
  assert.match(wrapper, /HR_DEV_REHEARSAL:-\}" = "1" \] \|\| hr_die/);
  assert.match(wrapper, /divalhr_lock "/);
  const helper = source('realm_align_rehearsal.py').replace(/"""[\s\S]*?"""/u, '');
  assert.doesNotMatch(helper, /["']divalhr-test["']/, 'the live realm is never a target');
  assert.match(helper, /divalhr-align-rehearsal-ok/);
  assert.match(
    helper,
    /realm-divalhr-test\.json/,
    'the fresh import uses the actual current template',
  );
  assert.match(
    helper,
    /verify-realm\.mjs/,
    'the migrated and fresh realms get the final verification',
  );
  assert.match(source('keycloak-realm-align.sh'), /"\$@"/, 'the operator can pass --rollback');
  assert.match(source('keycloak-realm-align.sh'), /divalhr_lock "/);
  assert.match(source('keycloak-realm-align.sh'), /hr_require_root/);
  const python = source('keycloak_realm_align.py');
  assert.doesNotMatch(
    python.replace(/"""[\s\S]*?"""/u, ''),
    /\/users|\/clients|\/sessions|credentials\//,
  );
  for (const line of python.split('\n').filter((l) => l.includes('print('))) {
    assert.doesNotMatch(line, /secret\b|\{token|token\)|password/i, line);
  }
});

test('MVP-095A: the payment destination key is a protected file and existing environments gain it', () => {
  const live = compose
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');
  assert.doesNotMatch(live, /DIVALHR_PAYMENT_ENCRYPTION_KEY/);
  assert.match(
    source('init-secrets.sh'),
    /put "\$S\/core\/DIVALHR_PAYMENT_ENCRYPTION_KEY" 10001 random/,
  );
  assert.match(
    source('remote-deploy.sh'),
    /secrets\/core\/DIVALHR_PAYMENT_ENCRYPTION_KEY" \]; then/,
  );
  assert.match(
    read('apps/core-api/src/main/resources/application.yaml'),
    /\$\{DIVALHR_PAYMENT_ENCRYPTION_KEY:\}/,
  );
});

test('MVP-110: webhook key is a protected file, the receiver is isolated, and nothing else changes', () => {
  const live = compose
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');
  // The encryption key is a file (configtree), never an environment value, and never a dev value.
  assert.doesNotMatch(live, /DIVALHR_WEBHOOK_ENCRYPTION_KEY/);
  assert.doesNotMatch(compose, /dev-only/i);
  assert.match(
    source('init-secrets.sh'),
    /put "\$S\/core\/DIVALHR_WEBHOOK_ENCRYPTION_KEY" 10001 random/,
  );
  const remote = source('remote-deploy.sh');
  assert.match(remote, /secrets\/core\/DIVALHR_WEBHOOK_ENCRYPTION_KEY" \]; then/);
  assert.match(remote, /secrets\/core\/DIVALHR_AI_SERVICE_CLIENT_SECRET" \]; then/, 'kept');
  assert.match(
    read('apps/core-api/src/main/resources/application.yaml'),
    /\$\{DIVALHR_WEBHOOK_ENCRYPTION_KEY:\}/,
  );
  // The synthetic receiver: its own internal network shared with Core only, no published port,
  // one exact host and port for the development/test exception, no other egress.
  const hooks = compose.slice(compose.indexOf('\n  hooks:'), compose.indexOf('\nservices:'));
  assert.match(hooks, /internal: true/);
  const receiver = compose.slice(
    compose.indexOf('\n  webhook-receiver:'),
    compose.indexOf('\n  ai-service:'),
  );
  assert.match(receiver, /networks:\n {6}hooks:\n {8}aliases: \[receiver\.hooks\.test\]/);
  assert.doesNotMatch(receiver, /ports:/);
  const core = compose.slice(
    compose.indexOf('\n  core-api:'),
    compose.indexOf('\n  webhook-receiver:'),
  );
  assert.match(core, /networks: \[app, core-data, hooks\]/);
  assert.match(core, /DIVALHR_WEBHOOK_TEST_RECEIVER_HOST: receiver\.hooks\.test/);
  assert.match(core, /DIVALHR_WEBHOOK_TEST_RECEIVER_PORT: '8443'/);
  assert.doesNotMatch(core, /CIDR|0\.0\.0\.0/);
  // No existing network lost `internal: true`; only the edge network is outside-facing.
  const internal = [...compose.matchAll(/^ {4}internal: true$/gm)].length;
  assert.equal(internal, 6);
  assert.equal(
    [...compose.matchAll(/^ {2}[a-z-]+:\n(?: {4}internal: true\n)?(?: {4}ipam:)/gm)].length,
    7,
  );
});

test('MVP-111: messaging secrets are protected files and the synthetic Meta provider is isolated', () => {
  const live = compose
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');
  // The three secrets are files (configtree), never environment values, and never dev values.
  assert.doesNotMatch(live, /DIVALHR_MESSAGING_(ENCRYPTION_KEY|APP_SECRET|VERIFY_TOKEN)/);
  assert.doesNotMatch(compose, /dev-only/i);
  const init = source('init-secrets.sh');
  for (const name of ['ENCRYPTION_KEY', 'APP_SECRET', 'VERIFY_TOKEN']) {
    assert.match(init, new RegExp(`put "\\$S/core/DIVALHR_MESSAGING_${name}" 10001 random`));
  }
  assert.match(init, /put "\$S\/provider\/app-secret" 1000 same_as/);
  assert.match(init, /put "\$S\/provider\/verify-token" 1000 same_as/);
  const remote = source('remote-deploy.sh');
  assert.match(remote, /secrets\/core\/DIVALHR_MESSAGING_ENCRYPTION_KEY" \]/);
  assert.match(remote, /secrets\/core\/DIVALHR_WEBHOOK_ENCRYPTION_KEY" \]; then/, 'kept');
  const yaml = read('apps/core-api/src/main/resources/application.yaml');
  for (const name of ['ENCRYPTION_KEY', 'APP_SECRET', 'VERIFY_TOKEN']) {
    assert.match(yaml, new RegExp(`\\$\\{DIVALHR_MESSAGING_${name}:\\}`));
  }
  // The provider shares the internal `hooks` network with Core only: no published port, no route
  // out, one exact host and port for the development/test exception.
  const provider = compose.slice(
    compose.indexOf('\n  meta-provider:'),
    compose.indexOf('\n  payment-provider:'),
  );
  assert.match(provider, /networks:\n {6}hooks:\n {8}aliases: \[graph\.meta\.test\]/);
  assert.doesNotMatch(provider, /ports:/);
  assert.match(
    provider,
    /PROVIDER_CALLBACK_TARGET: http:\/\/core-api:8080\/api\/v1\/public\/messaging\/whatsapp\/callback/,
  );
  const core = compose.slice(
    compose.indexOf('\n  core-api:'),
    compose.indexOf('\n  webhook-receiver:'),
  );
  assert.match(core, /DIVALHR_MESSAGING_GRAPH_BASE_URL: https:\/\/graph\.meta\.test:8443/);
  assert.match(core, /DIVALHR_MESSAGING_TEST_PROVIDER_HOST: graph\.meta\.test/);
  assert.match(core, /DIVALHR_MESSAGING_TEST_PROVIDER_PORT: '8443'/);
  assert.match(core, /networks: \[app, core-data, hooks\]/);
  assert.doesNotMatch(core, /graph\.facebook\.com/);
});

test('MVP-120B: the partner keys are protected files, the synthetic partner is isolated and existing environments gain the keys', () => {
  const live = compose
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');
  assert.doesNotMatch(live, /DIVALHR_PARTNER_HANDOFF_SIGNING_KEY/);
  assert.doesNotMatch(live, /DIVALHR_PARTNER_CALLBACK_SIGNING_KEY/);
  for (const name of ['HANDOFF', 'CALLBACK']) {
    assert.match(
      source('init-secrets.sh'),
      new RegExp(`put "\\$S\\/core\\/DIVALHR_PARTNER_${name}_SIGNING_KEY" 10001 random`),
    );
    assert.match(
      source('remote-deploy.sh'),
      new RegExp(`secrets\\/core\\/DIVALHR_PARTNER_${name}_SIGNING_KEY" \\]`),
    );
    assert.match(
      read('apps/core-api/src/main/resources/application.yaml'),
      new RegExp(`\\$\\{DIVALHR_PARTNER_${name}_SIGNING_KEY:\\}`),
    );
  }
  assert.match(
    source('init-secrets.sh'),
    /put "\$S\/partner\/handoff-signing-key" 1000 same_as "\$S\/core\/DIVALHR_PARTNER_HANDOFF_SIGNING_KEY"/,
  );
  assert.match(
    source('init-secrets.sh'),
    /put "\$S\/partner\/callback-signing-key" 1000 same_as "\$S\/core\/DIVALHR_PARTNER_CALLBACK_SIGNING_KEY"/,
  );
  const receiver = compose.slice(
    compose.indexOf('\n  partner-receiver:'),
    compose.indexOf('\n  ai-service:'),
  );
  assert.match(receiver, /networks:\n {6}hooks:\n {8}aliases: \[partners\.hooks\.test\]/);
  assert.doesNotMatch(receiver, /ports:/);
  assert.match(receiver, /PARTNER_SIGNING_KEY_FILE: \/run\/secrets\/partner\/handoff-signing-key/);
  assert.match(
    receiver,
    /PARTNER_CALLBACK_KEY_FILE: \/run\/secrets\/partner\/callback-signing-key/,
  );
  assert.match(live, /DIVALHR_PARTNER_SYNTHETIC_HOST: partners\.hooks\.test/);
  assert.match(live, /DIVALHR_PARTNER_SYNTHETIC_PORT: '8444'/);
});

test('MVP-095B: the signing key is a protected file, the synthetic provider is isolated and existing environments gain the key', () => {
  const live = compose
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');
  assert.doesNotMatch(live, /DIVALHR_PAYMENT_SUBMISSION_SIGNING_KEY/);
  assert.match(
    source('init-secrets.sh'),
    /put "\$S\/core\/DIVALHR_PAYMENT_SUBMISSION_SIGNING_KEY" 10001 random/,
  );
  assert.match(
    source('init-secrets.sh'),
    /put "\$S\/provider\/payment-signing-key" 1000 same_as "\$S\/core\/DIVALHR_PAYMENT_SUBMISSION_SIGNING_KEY"/,
  );
  assert.match(
    source('remote-deploy.sh'),
    /secrets\/core\/DIVALHR_PAYMENT_SUBMISSION_SIGNING_KEY" \]/,
  );
  assert.match(
    read('apps/core-api/src/main/resources/application.yaml'),
    /\$\{DIVALHR_PAYMENT_SUBMISSION_SIGNING_KEY:\}/,
  );
  const provider = compose.slice(
    compose.indexOf('\n  payment-provider:'),
    compose.indexOf('\n  ai-service:'),
  );
  assert.match(provider, /networks:\n {6}hooks:\n {8}aliases: \[payments\.hooks\.test\]/);
  assert.doesNotMatch(provider, /ports:/);
  assert.match(
    provider,
    /PROVIDER_SIGNING_KEY_FILE: \/run\/secrets\/provider\/payment-signing-key/,
  );
  assert.match(live, /DIVALHR_PAYMENT_SYNTHETIC_PROVIDER_HOST: payments\.hooks\.test/);
});
