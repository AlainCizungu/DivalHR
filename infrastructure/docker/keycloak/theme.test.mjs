// LAUNCH-003 E3/E4: the DivalHR sign-in theme. Run: node --test infrastructure/docker/keycloak/theme.test.mjs
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const dir = new URL('./themes/divalhr/login/', import.meta.url);
const read = (path) => readFileSync(new URL(path, dir), 'utf8');

function messages(locale) {
  const out = {};
  for (const line of read(`messages/messages_${locale}.properties`).split('\n')) {
    if (!line.trim() || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    assert.ok(i > 0, `malformed line: ${line}`);
    const key = line.slice(0, i);
    assert.equal(key in out, false, `duplicate key ${key} (${locale})`);
    out[key] = line.slice(i + 1);
  }
  return out;
}

test('the theme extends keycloak.v2 and loads its own stylesheet after the parent one', () => {
  const props = read('theme.properties');
  assert.match(props, /^parent=keycloak\.v2$/m);
  assert.match(props, /^styles=css\/styles\.css css\/divalhr\.css$/m);
  assert.ok(read('resources/css/divalhr.css').length > 0);
});

test('English and French define the same keys, none empty', () => {
  const en = messages('en');
  const fr = messages('fr');
  assert.deepEqual(Object.keys(fr).sort(), Object.keys(en).sort());
  for (const [k, v] of [...Object.entries(en), ...Object.entries(fr)]) {
    assert.notEqual(v.trim(), '', k);
  }
});

test('every failed sign-in shows one generic text, so no account is revealed (E4)', () => {
  for (const locale of ['en', 'fr']) {
    const m = messages(locale);
    const generic = m.invalidUserMessage;
    for (const key of [
      'invalidUsernameOrEmailMessage',
      'invalidPasswordMessage',
      'accountTemporarilyDisabledMessage',
      'accountPermanentlyDisabledMessage',
      'accountDisabledMessage',
    ]) {
      assert.equal(m[key], generic, `${key} (${locale})`);
    }
  }
});

test('the reset confirmation never says whether the address matched, in both languages (E4)', () => {
  for (const locale of ['en', 'fr']) {
    const m = messages(locale);
    assert.equal(m.emailSent, m.emailSentMessage);
    assert.match(m.emailSent, /If that address|Si cette adresse/);
  }
});

test('visitor-facing copy carries no internal or pre-release wording', () => {
  const text = [
    read('messages/messages_en.properties'),
    read('messages/messages_fr.properties'),
  ].join('\n');
  assert.doesNotMatch(text, /\b(pilot|beta|preview|roadmap|release candidate|coming next)\b/i);
});

/** WCAG 2.x relative luminance and contrast ratio of two #rrggbb colours. */
function contrast(a, b) {
  const luminance = (hex) => {
    const [r, g, bl] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
    const lin = (c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(bl);
  };
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

test('the brand wordmark is light on the navy panel, at least 4.5:1, and body text is dark on white', () => {
  const css = read('resources/css/divalhr.css');
  const word = /#kc-header-wrapper\s*\{[^}]*color:\s*(#[0-9a-fA-F]{6})\s*!important/.exec(css);
  assert.ok(word, 'the stylesheet sets the brand wordmark colour (the parent uses !important)');
  const navy = /--dv-navy:\s*(#[0-9a-fA-F]{6})/.exec(css);
  assert.ok(navy, 'the stylesheet sets the brand panel colour');
  assert.ok(contrast(word[1], navy[1]) >= 4.5, `${word[1]} on ${navy[1]}`);
  const token = (name) => new RegExp(`--dv-${name}:\\s*(#[0-9a-fA-F]{6})`).exec(css)?.[1];
  assert.ok(contrast(token('ink'), '#ffffff') >= 4.5, 'ink on white');
  assert.ok(contrast(token('muted'), '#ffffff') >= 4.5, 'muted text on white');
  assert.ok(contrast(token('muted'), token('surface')) >= 4.5, 'muted text on the page surface');
  assert.ok(contrast('#ffffff', token('violet')) >= 4.5, 'button text on violet');
  assert.ok(contrast(token('violet-d'), '#ffffff') >= 4.5, 'link and outline button text on white');
  assert.ok(contrast('#e6eef5', navy[1]) >= 4.5, 'brand panel copy on navy');
});

test("only the shell template and one repaired template are overridden; forms and scripts stay Keycloak's own", () => {
  const css = read('resources/css/divalhr.css');
  assert.doesNotMatch(
    css,
    /@import|url\(\s*["']?https?:/,
    'no extra stylesheet or remote asset is pulled in',
  );
  assert.match(css, /a:focus-visible,[\s\S]*outline: 3px solid/, 'focus outlines are kept');
  const files = readdirSync(fileURLToPath(dir), { recursive: true }).map(String);
  assert.deepEqual(files.filter((f) => /\.(ftl|js|html)$/u.test(f)).sort(), [
    'login-config-totp.ftl',
    'template.ftl',
  ]);
  assert.deepEqual(
    files.filter((f) => /\.js$/u.test(f)),
    [],
    'no script is replaced',
  );
});

test('the shell template: labelled attempted-username, no realm display name, no environment wording (LAUNCH-003)', () => {
  const tpl = read('template.ftl');
  assert.match(
    tpl,
    /id="kc-attempted-username"[^>]*aria-label=/,
    'the read-only username input has an accessible name',
  );
  assert.doesNotMatch(
    tpl,
    /displayName/,
    'neither the header nor the title shows the realm display name',
  );
  assert.match(tpl, /<title>[\s\S]*?dvBrandName[\s\S]*?<\/title>/);
  const all = [
    tpl,
    read('messages/messages_en.properties'),
    read('messages/messages_fr.properties'),
    read('theme.properties'),
  ].join('\n');
  assert.doesNotMatch(
    all.replace(/^#.*$/gm, ''),
    /development|test environment|synthetic|staging|sandbox|d\u00e9veloppement/i,
  );
});

test('the Request access journey links the existing evaluation intake and enables no self-registration (LAUNCH-003)', () => {
  const tpl = read('template.ftl');
  assert.match(tpl, /id="dv-request-access" href="\$\{dvAccessUrl\}"/);
  assert.match(read('theme.properties'), /^dvRequestAccessPath=\/evaluation\?intent=evaluation$/m);
  assert.doesNotMatch(
    tpl,
    /url\.registrationUrl|realm\.registrationAllowed/,
    'the shell never offers registration',
  );
  for (const locale of ['en', 'fr']) {
    const m = messages(locale);
    assert.ok(m.dvAccessCta && m.dvAccessInvitation && m.dvAccessEmployer, locale);
  }
  assert.match(messages('en').dvAccessInvitation, /invites you|invitation/);
  assert.match(messages('fr').dvAccessInvitation, /invite|invitation/);
});

test('the TOTP set-up labels point at the real inputs (WCAG 1.3.1)', () => {
  const tpl = read('login-config-totp.ftl');
  assert.match(tpl, /for="totp"/);
  assert.match(tpl, /for="userLabel"/);
  assert.doesNotMatch(tpl, /form-vertical-name/);
});
