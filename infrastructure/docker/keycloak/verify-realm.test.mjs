// Unit tests of the read-only realm verification (MVP-011 A4, Issue #31 A3) against the committed
// development realm, served through a fake admin API. Run: node --test infrastructure/docker/keycloak/
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { collect, evaluate, MARKER_ROLE, modeOf, RULES } from './verify-realm.mjs';

const REALM = JSON.parse(
  readFileSync(new URL('./realm-divalhr-dev.json', import.meta.url), 'utf8'),
);
/** The hr-dev realm template, with its two deploy-time placeholders filled by harmless values. */
const HR_DEV_REALM = JSON.parse(
  readFileSync(new URL('../../hr-dev/keycloak/realm-divalhr-test.json', import.meta.url), 'utf8')
    .replaceAll('${HR_DEV_ORIGIN}', 'https://hr-dev.invalid')
    .replaceAll('${DIVALHR_KEYCLOAK_PROVISIONER_SECRET}', 'placeholder'),
);

/** The admin API's flattened executions of a flow, from the export's nested representation. */
function flatten(realm, alias, level = 0) {
  const flow = realm.authenticationFlows.find((f) => f.alias === alias);
  return [...flow.authenticationExecutions]
    .sort((a, b) => a.priority - b.priority)
    .flatMap((e, index) => {
      const row = {
        level,
        index,
        requirement: e.requirement,
        authenticationFlow: e.authenticatorFlow === true,
        ...(e.authenticatorFlow
          ? { displayName: e.flowAlias }
          : { providerId: e.authenticator, displayName: e.authenticator }),
        ...(e.authenticatorConfig ? { authenticationConfig: e.authenticatorConfig } : {}),
      };
      return e.authenticatorFlow ? [row, ...flatten(realm, e.flowAlias, level + 1)] : [row];
    });
}

function userByName(realm, name) {
  return realm.users.find((u) => u.username === name);
}

/** Effective realm roles: direct, from groups, and composites, recursively. */
function effectiveRealmRoles(realm, user) {
  const seen = new Set();
  const visit = (name) => {
    if (seen.has(name)) return;
    seen.add(name);
    const role = realm.roles.realm.find((r) => r.name === name);
    (role?.composites?.realm ?? []).forEach(visit);
  };
  (user.realmRoles ?? []).forEach(visit);
  for (const path of user.groups ?? []) {
    const group = realm.groups.find((g) => g.path === path);
    (group?.realmRoles ?? []).forEach(visit);
  }
  return [...seen];
}

/** Effective roles of one client: direct, from groups, and from realm-role composites. */
function effectiveClientRoles(realm, user, clientId) {
  const roles = new Set(user.clientRoles?.[clientId] ?? []);
  for (const path of user.groups ?? []) {
    const group = realm.groups.find((g) => g.path === path);
    (group?.clientRoles?.[clientId] ?? []).forEach((r) => roles.add(r));
  }
  for (const name of effectiveRealmRoles(realm, user)) {
    const role = realm.roles.realm.find((r) => r.name === name);
    (role?.composites?.client?.[clientId] ?? []).forEach((r) => roles.add(r));
  }
  return [...roles];
}

function fakeAdminApi(
  realm,
  extensions = ['divalhr-provisioning'],
  listeners = ['jboss-logging', 'divalhr-security-events'],
) {
  // Keycloak creates realm-management itself; the export omits it.
  const clients = () =>
    [...realm.clients, { clientId: 'realm-management' }].map((c) => ({ ...c, id: c.clientId }));
  const get = async (path) => {
    const [resource, query = ''] = path.split('?');
    const params = new URLSearchParams(query);
    const parts = resource.split('/').map(decodeURIComponent);
    if (resource === '') return realm;
    if (parts[1] === 'authentication' && parts[2] === 'flows') return flatten(realm, parts[3]);
    if (parts[1] === 'authentication' && parts[2] === 'config') {
      return realm.authenticatorConfig.find((c) => c.alias === parts[3]);
    }
    if (parts[1] === 'authentication' && parts[2] === 'required-actions') {
      return realm.requiredActions.find((a) => a.alias === parts[3]);
    }
    if (parts[1] === 'clients' && parts.length === 2) {
      return params.has('clientId')
        ? clients().filter((c) => c.clientId === params.get('clientId'))
        : clients();
    }
    if (parts[1] === 'clients' && parts[3] === 'service-account-user') {
      const user = realm.users.find((u) => u.serviceAccountClientId === parts[2]);
      return { ...user, id: user.username };
    }
    if (parts[1] === 'clients' && parts[3] === 'authz') {
      return (
        realm.clients.find((c) => c.clientId === parts[2])?.authorizationSettings?.policies ?? []
      );
    }
    if (parts[1] === 'users' && parts[3] === 'role-mappings' && parts[4] === 'realm') {
      return effectiveRealmRoles(realm, userByName(realm, parts[2])).map((name) => ({ name }));
    }
    if (parts[1] === 'users' && parts[3] === 'role-mappings' && parts[4] === 'clients') {
      return effectiveClientRoles(realm, userByName(realm, parts[2]), parts[5]).map((name) => ({
        name,
      }));
    }
    if (parts[1] === 'users' && parts[3] === 'groups') {
      return (userByName(realm, parts[2]).groups ?? []).map((path) => ({ path }));
    }
    if (parts[1] === 'roles' && parts[3] === 'composites') {
      const role = realm.roles.realm.find((r) => r.name === parts[2]);
      const realmRoles = (role?.composites?.realm ?? []).map((name) => ({ name }));
      if (parts[4] === 'realm') return realmRoles;
      const clientRoles = Object.values(role?.composites?.client ?? {})
        .flat()
        .map((name) => ({ name, clientRole: true }));
      return [...realmRoles, ...clientRoles];
    }
    if (parts[1] === 'groups' && parts.length === 2) {
      return realm.groups
        .filter((g) => g.name === params.get('search'))
        .map((g) => ({ ...g, id: g.name, subGroupCount: (g.subGroups ?? []).length }));
    }
    if (parts[1] === 'groups' && parts[3] === 'role-mappings' && parts.length === 4) {
      const group = realm.groups.find((g) => g.name === parts[2]);
      const clientMappings = Object.fromEntries(
        Object.entries(group.clientRoles ?? {}).map(([c, roles]) => [
          c,
          { mappings: roles.map((name) => ({ name })) },
        ]),
      );
      return {
        realmMappings: (group.realmRoles ?? []).map((name) => ({ name })),
        ...(Object.keys(clientMappings).length ? { clientMappings } : {}),
      };
    }
    if (parts[1] === 'groups' && parts[3] === 'role-mappings' && parts[4] === 'realm') {
      const group = realm.groups.find((g) => g.name === parts[2]);
      return effectiveRealmRoles(realm, { groups: [group.path] }).map((name) => ({ name }));
    }
    if (parts[1] === 'roles' && parts[3] === 'users') {
      return realm.users.filter((u) => (u.realmRoles ?? []).includes(parts[2]));
    }
    if (parts[1] === 'localization') return realm.localizationTexts?.[parts[2]] ?? {};
    throw new Error(`unexpected path ${path}`);
  };
  const getRoot = async (path) => {
    if (path !== '/serverinfo') throw new Error(`unexpected root path ${path}`);
    const providers = Object.fromEntries(extensions.map((id) => [id, {}]));
    const eventsListener = Object.fromEntries(listeners.map((id) => [id, {}]));
    return {
      providers: {
        'realm-restapi-extension': { providers },
        eventsListener: { providers: eventsListener },
      },
    };
  };
  return { get, getRoot };
}

async function statuses(mutate = () => {}, mode = 'final', extensions, base = REALM, listeners) {
  const realm = structuredClone(base);
  mutate(realm);
  const api = fakeAdminApi(realm, extensions, listeners);
  return Object.fromEntries(
    evaluate(await collect(api.get, api.getRoot), mode).map(({ rule, status }) => [rule, status]),
  );
}

async function results(mutate = () => {}, extensions) {
  const all = await statuses(mutate, 'final', extensions);
  return Object.fromEntries(Object.entries(all).map(([rule, status]) => [rule, status === 'PASS']));
}

const serviceAccount = (realm) => userByName(realm, 'service-account-divalhr-core-provisioner');
const grantRealmManagement = (realm) => {
  serviceAccount(realm).clientRoles['realm-management'] = ['query-users'];
};

const client = (realm) => realm.clients.find((c) => c.clientId === 'divalhr-web');
const config = (realm, alias) => realm.authenticatorConfig.find((c) => c.alias === alias).config;

test('the committed development realm passes every rule', async () => {
  const all = await results();
  assert.deepEqual(
    Object.keys(all),
    RULES.map(([rule]) => rule),
  );
  assert.deepEqual(
    Object.entries(all).filter(([, pass]) => !pass),
    [],
  );
});

test('each misconfiguration fails its rule', async () => {
  const cases = [
    ['browser-flow-bound', (r) => (r.browserFlow = 'browser')],
    [
      'browser-flow-structure',
      (r) => {
        const flow = r.authenticationFlows.find((f) => f.alias === 'divalhr browser level 2 otp');
        flow.authenticationExecutions[1].requirement = 'DISABLED';
      },
    ],
    ['loa-levels', (r) => (config(r, 'divalhr-loa-2')['loa-condition-level'] = '1')],
    ['loa-levels', (r) => (config(r, 'divalhr-loa-1')['loa-max-age'] = '0')],
    ['level2-only-for-marker-role', (r) => (config(r, 'divalhr-privileged-role').negate = 'true')],
    [
      'unenrolled-privileged-denied',
      (r) => (config(r, 'divalhr-not-enrolled').check_result = 'executed'),
    ],
    ['acr-map-and-client-minimum', (r) => delete client(r).attributes['minimum.acr.value']],
    [
      'acr-map-and-client-minimum',
      (r) => (client(r).attributes['acr.loa.map'] = '{"urn:divalhr:loa:mfa":1}'),
    ],
    ['otp-policy', (r) => (r.otpPolicyCodeReusable = true)],
    ['otp-policy', (r) => (r.otpPolicyLookAheadWindow = 3)],
    [
      'no-self-enrollment',
      (r) => (r.requiredActions.find((a) => a.alias === 'CONFIGURE_TOTP').defaultAction = true),
    ],
    [
      'marker-role-composition',
      (r) => {
        const employee = r.roles.realm.find((role) => role.name === 'employee');
        employee.composite = true;
        employee.composites = { realm: [MARKER_ROLE] };
      },
    ],
    ['marker-role-composition', (r) => r.users[0].realmRoles.push(MARKER_ROLE)],
    [
      'invitation-groups-least-privilege',
      (r) =>
        r.groups.find((g) => g.name === 'divalhr-role-employee').realmRoles.push('platform-admin'),
    ],
    [
      'invitation-groups-least-privilege',
      (r) =>
        (r.groups.find((g) => g.name === 'divalhr-role-tenant-admin').clientRoles = {
          'realm-management': ['manage-users'],
        }),
    ],
    [
      'invitation-groups-least-privilege',
      (r) => {
        const employee = r.roles.realm.find((role) => role.name === 'employee');
        employee.composite = true;
        employee.composites = { client: { 'realm-management': ['view-users'] } };
      },
    ],
    [
      'invitation-groups-least-privilege',
      (r) => (r.groups = r.groups.filter((g) => g.name !== 'divalhr-role-employee')),
    ],
    [
      'web-client-pkce-no-password-or-device-grant',
      (r) => (client(r).directAccessGrantsEnabled = true),
    ],
    ['brute-force-protection', (r) => (r.permanentLockout = true)],
    ['locales-and-messages', (r) => delete r.localizationTexts.fr.divalhrMfaEnrollmentRequired],
    ['login-and-admin-events', (r) => (r.adminEventsDetailsEnabled = true)],
    [
      'password-reset-keeps-second-factor',
      (r) =>
        (r.authenticationFlows
          .find((f) => f.alias === 'reset credentials')
          .authenticationExecutions.find(
            (e) => e.flowAlias === 'Reset - Conditional OTP',
          ).requirement = 'DISABLED'),
    ],
    [
      'password-reset-keeps-second-factor',
      (r) =>
        (r.authenticationFlows
          .find((f) => f.alias === 'Reset - Conditional OTP')
          .authenticationExecutions.find((e) => e.authenticator === 'auth-otp-form').authenticator =
          'reset-otp'),
    ],
    ['sign-in-theme-and-recovery', (r) => delete r.loginTheme],
    ['sign-in-theme-and-recovery', (r) => (r.registrationAllowed = true)],
    ['sign-in-theme-and-recovery', (r) => (r.resetPasswordAllowed = false)],
    ['sign-in-theme-and-recovery', (r) => (r.actionTokenGeneratedByUserLifespan = 86400)],
    ['sign-in-theme-and-recovery', (r) => delete r.localizationTexts.fr.divalhrSignInFailed],
    ['event-log-privacy', (r) => (r.eventsListeners = ['jboss-logging'])],
    ['event-log-privacy', (r) => r.eventsListeners.push('jboss-logging')],
    ['event-log-privacy', (r) => (r.eventsListeners = [])],
    ['event-log-privacy', (r) => (r.eventsEnabled = true)],
    ['event-log-privacy', (r) => delete r.eventsListeners],
  ];
  for (const [rule, mutate] of cases) {
    const all = await results(mutate);
    assert.equal(all[rule], false, rule);
  }
});

const flow = (realm, alias) => realm.authenticationFlows.find((f) => f.alias === alias);
const fallback = (realm) => flow(realm, 'divalhr browser employee access');
const fallbackStep = (realm, authenticator, configAlias) =>
  fallback(realm).authenticationExecutions.find(
    (e) =>
      e.authenticator === authenticator &&
      (configAlias === undefined || e.authenticatorConfig === configAlias),
  );
const dropStep = (realm, step) => {
  const executions = fallback(realm).authenticationExecutions;
  executions.splice(executions.indexOf(step), 1);
};

test('each employee-access fallback misconfiguration fails (Issue #77)', async () => {
  const cases = [
    [
      'missing positive employee condition',
      (r) => dropStep(r, fallbackStep(r, 'conditional-user-role', 'divalhr-employee-role')),
    ],
    [
      'missing privileged condition',
      (r) => dropStep(r, fallbackStep(r, 'conditional-user-role', 'divalhr-not-privileged-role')),
    ],
    [
      'privileged condition not negated',
      (r) => (config(r, 'divalhr-not-privileged-role').negate = 'false'),
    ],
    ['employee condition negated', (r) => (config(r, 'divalhr-employee-role').negate = 'true')],
    [
      'wrong employee role',
      (r) => (config(r, 'divalhr-employee-role').condUserRole = 'tenant-admin'),
    ],
    [
      'wrong privileged role',
      (r) => (config(r, 'divalhr-not-privileged-role').condUserRole = 'tenant-admin'),
    ],
    [
      'fallback moved ahead of the LoA flows',
      (r) => {
        const forms = flow(r, 'divalhr browser forms').authenticationExecutions;
        forms.find((e) => e.flowAlias === 'divalhr browser employee access').priority = -1;
      },
    ],
    [
      'Allow Access disabled',
      (r) => (fallbackStep(r, 'allow-access-authenticator').requirement = 'DISABLED'),
    ],
    ['Allow Access missing', (r) => dropStep(r, fallbackStep(r, 'allow-access-authenticator'))],
    [
      'Allow Access before the conditions',
      (r) => (fallbackStep(r, 'allow-access-authenticator').priority = -1),
    ],
    [
      'fallback alternative instead of conditional',
      (r) =>
        (flow(r, 'divalhr browser forms').authenticationExecutions.find(
          (e) => e.flowAlias === 'divalhr browser employee access',
        ).requirement = 'ALTERNATIVE'),
    ],
    [
      'unexpected extra execution in the fallback',
      (r) =>
        fallback(r).authenticationExecutions.push({
          authenticator: 'auth-username-password-form',
          authenticatorFlow: false,
          requirement: 'REQUIRED',
          priority: 9,
        }),
    ],
    [
      'LoA condition inside the fallback',
      (r) =>
        fallback(r).authenticationExecutions.push({
          authenticator: 'conditional-level-of-authentication',
          authenticatorConfig: 'divalhr-loa-1',
          authenticatorFlow: false,
          requirement: 'REQUIRED',
          priority: 9,
        }),
    ],
    [
      'Allow Access replaced by another authenticator',
      (r) => (fallbackStep(r, 'allow-access-authenticator').authenticator = 'auth-cookie'),
    ],
    [
      'unexpected extra execution before the fallback',
      (r) =>
        flow(r, 'divalhr browser forms').authenticationExecutions.push({
          authenticator: 'auth-cookie',
          authenticatorFlow: false,
          requirement: 'CONDITIONAL',
          priority: 1.5,
        }),
    ],
    [
      'unexpected extra execution after the fallback',
      (r) =>
        flow(r, 'divalhr browser forms').authenticationExecutions.push({
          authenticator: 'allow-access-authenticator',
          authenticatorFlow: false,
          requirement: 'ALTERNATIVE',
          priority: 9,
        }),
    ],
  ];
  for (const [name, mutate] of cases) {
    const all = await results(mutate);
    assert.equal(all['employee-access-fallback'], false, name);
  }
  // Structural changes are caught twice: by the fallback rule and by the exact flow structure.
  for (const [name, mutate] of cases.filter(([n]) => !/role|negated/.test(n))) {
    assert.equal((await results(mutate))['browser-flow-structure'], false, name);
  }
  // The level-2 role condition is found in its own flow, not as the first role condition anywhere.
  assert.equal(
    (await results((r) => (config(r, 'divalhr-privileged-role').condUserRole = 'employee')))[
      'level2-only-for-marker-role'
    ],
    false,
  );
  assert.equal(
    (
      await results((r) =>
        flow(r, 'divalhr browser level 2 otp').authenticationExecutions.push({
          authenticator: 'conditional-user-role',
          authenticatorConfig: 'divalhr-not-privileged-role',
          authenticatorFlow: false,
          requirement: 'REQUIRED',
          priority: 1.5,
        }),
      )
    )['level2-only-for-marker-role'],
    false,
  );
  assert.equal(
    (await results((r) => (config(r, 'divalhr-employee-role').condUserRole = MARKER_ROLE)))[
      'level2-only-for-marker-role'
    ],
    true,
  );
});

test('each provisioning misconfiguration fails its rule (Issue #31)', async () => {
  assert.equal((await results(() => {}, []))['provisioning-extension-deployed'], false);
  const cases = [
    [
      'provisioning-capability',
      (r) => {
        serviceAccount(r).clientRoles = {};
      },
    ],
    [
      'provisioning-capability',
      (r) => {
        r.clients.find((c) => c.clientId === 'divalhr-web').protocolMappers = [
          {
            name: 'aud',
            protocol: 'openid-connect',
            protocolMapper: 'oidc-audience-mapper',
            config: { 'included.custom.audience': 'divalhr-provisioning' },
          },
        ];
      },
    ],
    [
      'provisioning-capability',
      (r) => {
        r.clients.find((c) => c.clientId === 'divalhr-provisioning').standardFlowEnabled = true;
      },
    ],
    ['provisioner-has-no-broad-admin-rights', grantRealmManagement],
    [
      'provisioner-has-no-broad-admin-rights',
      (r) => {
        // Transitive: a group whose realm role is a composite of an admin role.
        r.roles.realm.push({
          name: 'innocent-helper',
          composite: true,
          composites: { client: { 'realm-management': ['manage-users'] } },
        });
        r.groups.push({ name: 'innocent', path: '/innocent', realmRoles: ['innocent-helper'] });
        serviceAccount(r).groups = ['/innocent'];
      },
    ],
    [
      'provisioner-has-no-broad-admin-rights',
      (r) => {
        serviceAccount(r).realmRoles = ['platform-admin'];
      },
    ],
    [
      'provisioner-has-no-broad-admin-rights',
      (r) => {
        // A fine-grained admin permission (v2) that names the provisioner's service account.
        r.adminPermissionsEnabled = true;
        r.clients.push({
          clientId: 'admin-permissions',
          authorizationSettings: {
            policies: [
              {
                name: 'p',
                type: 'user',
                config: { users: '["service-account-divalhr-core-provisioner"]' },
              },
            ],
          },
        });
      },
    ],
  ];
  for (const [rule, mutate] of cases) {
    const all = await results(mutate);
    assert.equal(all[rule], false, rule);
  }
});

test('pre-cutover mode reports only the broad-rights rule as pending, never as passing (A3)', async () => {
  const final = await statuses(grantRealmManagement, 'final');
  assert.equal(final['provisioner-has-no-broad-admin-rights'], 'FAIL');
  const pre = await statuses(grantRealmManagement, 'pre-cutover');
  assert.equal(pre['provisioner-has-no-broad-admin-rights'], 'PENDING');
  assert.deepEqual(
    Object.entries(pre).filter(([, status]) => status !== 'PASS'),
    [['provisioner-has-no-broad-admin-rights', 'PENDING']],
  );
  // Every other failure stays a failure in pre-cutover mode.
  const missing = await statuses(grantRealmManagement, 'pre-cutover', []);
  assert.equal(missing['provisioning-extension-deployed'], 'FAIL');
  // Once the rights are gone, both modes pass.
  assert.equal(
    (await statuses(() => {}, 'pre-cutover'))['provisioner-has-no-broad-admin-rights'],
    'PASS',
  );
  assert.throws(() => modeOf(['--mode=relaxed'], {}));
  assert.equal(modeOf([], {}), 'final');
  assert.equal(modeOf([], { KEYCLOAK_VERIFY_MODE: 'pre-cutover' }), 'pre-cutover');
});

test('results carry rule names and outcomes only', async () => {
  const realm = structuredClone(REALM);
  const api = fakeAdminApi(realm);
  const output = JSON.stringify(evaluate(await collect(api.get, api.getRoot)));
  for (const secret of ['dev-only-', 'totp', 'urn:divalhr', 'HmacSHA1', 'service-account']) {
    assert.equal(output.includes(secret), false, secret);
  }
});

/**
 * hr-dev binds a copy of the built-in reset flow of its own, because Keycloak refuses to change the
 * steps of a built-in flow. Keycloak names the copy's sub-flow after the copy.
 */
const COPY = 'divalhr reset credentials';
const bindCopy = (realm) => {
  const original = flow(realm, 'reset credentials');
  const sub = flow(realm, 'Reset - Conditional OTP');
  const copiedSub = { ...structuredClone(sub), alias: `${COPY} Reset - Conditional OTP` };
  const copy = structuredClone(original);
  copy.alias = COPY;
  copy.builtIn = false;
  copy.authenticationExecutions.find((e) => e.flowAlias === 'Reset - Conditional OTP').flowAlias =
    copiedSub.alias;
  realm.authenticationFlows.push(copy, copiedSub);
  realm.resetCredentialsFlow = COPY;
};

test('the verification reads the reset flow the realm is bound to, including a copy', async () => {
  assert.equal((await statuses(bindCopy))['password-reset-keeps-second-factor'], 'PASS');
  // The built-in flow keeps its old shape (as after a migration): the bound copy is what counts.
  const migrated = (r) => {
    bindCopy(r);
    flow(r, 'Reset - Conditional OTP').authenticationExecutions.find(
      (e) => e.authenticator === 'auth-otp-form',
    ).authenticator = 'reset-otp';
  };
  assert.equal((await statuses(migrated))['password-reset-keeps-second-factor'], 'PASS');
});

test('a bound reset flow without the second factor fails, whichever flow it is', async () => {
  const cases = [
    [
      'a bound copy whose sub-flow is disabled',
      (r) => {
        bindCopy(r);
        flow(r, COPY).authenticationExecutions.find((e) => e.flowAlias).requirement = 'DISABLED';
      },
    ],
    [
      'a bound copy that re-enrols the authenticator',
      (r) => {
        bindCopy(r);
        flow(r, `${COPY} Reset - Conditional OTP`).authenticationExecutions.find(
          (e) => e.authenticator === 'auth-otp-form',
        ).authenticator = 'reset-otp';
      },
    ],
    [
      'a bound copy with a missing guard',
      (r) => {
        bindCopy(r);
        const inner = flow(r, `${COPY} Reset - Conditional OTP`).authenticationExecutions;
        inner.splice(0, 1);
      },
    ],
    [
      'a bound copy with an extra step',
      (r) => {
        bindCopy(r);
        flow(r, `${COPY} Reset - Conditional OTP`).authenticationExecutions.push({
          authenticator: 'webauthn-authenticator',
          authenticatorFlow: false,
          requirement: 'REQUIRED',
          priority: 90,
        });
      },
    ],
    [
      'a bound flow whose sub-flow row points at an unrelated flow',
      (r) => {
        bindCopy(r);
        flow(r, COPY).authenticationExecutions.find((e) => e.flowAlias).flowAlias =
          'divalhr browser level 2 otp';
      },
    ],
    [
      'the legacy built-in flow still bound (a good copy exists but is not bound)',
      (r) => {
        bindCopy(r);
        r.resetCredentialsFlow = 'reset credentials';
        flow(r, 'Reset - Conditional OTP').authenticationExecutions.find(
          (e) => e.authenticator === 'auth-otp-form',
        ).authenticator = 'reset-otp';
      },
    ],
  ];
  for (const [name, mutate] of cases) {
    assert.equal((await statuses(mutate))['password-reset-keeps-second-factor'], 'FAIL', name);
  }
});

test('the actual hr-dev realm template passes every rule on a fresh import', async () => {
  const all = await statuses(() => {}, 'final', undefined, HR_DEV_REALM);
  assert.deepEqual(
    Object.entries(all).filter(([, status]) => status !== 'PASS'),
    [],
  );
});

test('a missing sign-in or recovery setting in the hr-dev template fails CI, not first on AWS', async () => {
  const cases = [
    ['no English sign-in failure text', (r) => delete r.localizationTexts.en.divalhrSignInFailed],
    ['no French sign-in failure text', (r) => delete r.localizationTexts.fr.divalhrSignInFailed],
    [
      'an empty French sign-in failure text',
      (r) => (r.localizationTexts.fr.divalhrSignInFailed = ' '),
    ],
    ['no explicit recovery-link lifetime', (r) => delete r.actionTokenGeneratedByUserLifespan],
    [
      'a recovery-link lifetime over 15 minutes',
      (r) => (r.actionTokenGeneratedByUserLifespan = 3600),
    ],
    ['no sign-in theme', (r) => delete r.loginTheme],
    ['password reset off', (r) => (r.resetPasswordAllowed = false)],
    ['self-registration on', (r) => (r.registrationAllowed = true)],
  ];
  for (const [name, mutate] of cases) {
    const all = await statuses(mutate, 'final', undefined, HR_DEV_REALM);
    assert.equal(all['sign-in-theme-and-recovery'], 'FAIL', name);
  }
});

test('event-log-privacy: the realm must not use the listener when the server does not provide it', async () => {
  const all = await statuses(undefined, 'final', undefined, REALM, ['jboss-logging']);
  assert.equal(all['event-log-privacy'], 'FAIL');
  const ok = await statuses(undefined, 'final', undefined, REALM, ['divalhr-security-events']);
  assert.equal(ok['event-log-privacy'], 'PASS');
});
