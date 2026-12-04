// LAUNCH-003 (Issue #242, E1): the country-coverage source of truth. Runs under `node --test` (pnpm ops:test).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const COMMERCIAL = join(ROOT, 'apps/web/src/features/commercial');
const read = (path) => readFileSync(join(ROOT, path), 'utf8');
const json = (path) => JSON.parse(read(path));

const coverage = json('apps/web/src/features/commercial/country-coverage.json');
const truth = json('apps/web/src/features/commercial/launch-truth.json');
const forbidden = json('apps/web/src/features/commercial/forbidden-claims.json');
const CLAIMS = forbidden.claims.map((claim) => new RegExp(claim, forbidden.flags));
const capability = new Map(truth.capabilities.map((c) => [c.id, c]));

function locale(lang) {
  return json(`packages/localization/locales/${lang}/common.json`).commercial;
}

test('the coverage source is versioned, approved, and lists only the approved country (DRC)', () => {
  assert.equal(coverage.version, 1);
  assert.match(coverage.approved.on, /^\d{4}-\d{2}-\d{2}$/u);
  assert.ok(coverage.approved.by.length > 10);
  assert.deepEqual(
    coverage.countries.map((country) => country.code),
    ['CD'],
    'only explicitly approved countries are listed; no broad Africa list',
  );
  assert.equal(coverage.otherCountries.status, 'INQUIRY_ONLY');
});

test('every listed country has bilingual names, evidence for each status, and real capability references', () => {
  for (const country of coverage.countries) {
    assert.ok(country.name.en && country.name.fr, `${country.code} needs both names`);
    assert.ok(country.evidence.length >= 2, `${country.code} needs evidence`);
    assert.ok(coverage.coreHrStatuses[country.coreHr], `${country.code} core HR status`);
    assert.ok(coverage.payrollStatuses[country.payroll], `${country.code} payroll status`);
    for (const id of [...country.coreHrCapabilities, country.payrollCapability]) {
      assert.ok(capability.has(id), `${country.code}: unknown capability ${id}`);
    }
    // Controlled onboarding requires every core HR capability to be available today.
    for (const id of country.coreHrCapabilities) {
      assert.equal(capability.get(id).status, 'PILOT_AVAILABLE', `${id} must be available`);
    }
  }
});

test('payroll is never shown as available for a country until a verified statutory pack is active', () => {
  const pack = capability.get('statutory-rule-packs');
  assert.notEqual(pack.status, 'PILOT_AVAILABLE');
  for (const country of coverage.countries) {
    assert.equal(country.payroll, 'NOT_YET_AVAILABLE');
    assert.equal(country.payrollCapability, 'statutory-rule-packs');
  }
  assert.match(pack.evidence, /DRAFT and inactive/u);
});

test('visitor coverage copy exists in both languages, makes no forbidden or internal claim, and pairs with an availability request', () => {
  const INTERNAL =
    /pilot|pilote|bêta|\bbeta\b|preview|aperçu|roadmap|feuille de route|hr-dev|backlog|release|migration|CD-SALARY/iu;
  for (const lang of ['en', 'fr']) {
    const c = locale(lang);
    const text = JSON.stringify([c.coverage, c.cta.availability, c.cta.availabilitySubject]);
    for (const claim of CLAIMS) assert.doesNotMatch(text, claim, `${lang}: ${claim}`);
    assert.doesNotMatch(text, INTERNAL, `${lang}: internal wording`);
    assert.ok(c.cta.availability.length > 10);
    assert.ok(c.coverage.disclosure.length > 20);
  }
  assert.match(locale('en').cta.availability, /availability in your country/iu);
});

test('structured data and static metadata name no country beyond the coverage source', () => {
  const metadata = read('apps/web/src/features/commercial/metadata.ts');
  assert.match(metadata, /servedCountries\(\)/u);
  assert.doesNotMatch(metadata, /Congo|Kenya|Nigeria|Ghana|Senegal|Cameroon|Côte/u);
  const html = read('apps/web/index.html');
  assert.doesNotMatch(html, /areaServed/u);
  assert.ok(COMMERCIAL.length > 0);
});
