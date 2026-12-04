// LAUNCH-003 E3/E4: the DivalHR sign-in theme. Run: node --test infrastructure/docker/keycloak/theme.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
