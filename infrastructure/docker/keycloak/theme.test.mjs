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

test('the brand header is dark on the light page, at least 4.5:1 (launch follow-up, Issue #249)', () => {
  const css = read('resources/css/divalhr.css');
  const header = /#kc-header-wrapper\s*\{[^}]*color:\s*(#[0-9a-fA-F]{6})\s*!important/.exec(css);
  assert.ok(header, 'the stylesheet sets the brand header colour (the parent uses !important)');
  const page = /body,\s*\.pf-v5-c-login\s*\{[^}]*background:\s*(#[0-9a-fA-F]{6})/.exec(css);
  assert.ok(page, 'the stylesheet sets the page background');
  assert.ok(contrast(header[1], page[1]) >= 4.5, `${header[1]} on ${page[1]}`);
  // The failure this replaces: the parent's white header on this page was about 1.1:1.
  assert.ok(contrast('#ffffff', page[1]) < 1.5);
});

test('the theme layers tokens over keycloak.v2 and replaces no template or script (parent regression)', () => {
  const css = read('resources/css/divalhr.css');
  assert.doesNotMatch(css, /@import|url\(/, 'no extra stylesheet or asset is pulled in');
  assert.match(css, /a:focus-visible,[\s\S]*outline: 3px solid/, 'focus outlines are kept');
  const files = readdirSync(fileURLToPath(dir), { recursive: true });
  assert.deepEqual(
    files.filter((f) => /\.(ftl|js|html)$/u.test(String(f))),
    [],
    'no FreeMarker template, script or page is replaced',
  );
});
