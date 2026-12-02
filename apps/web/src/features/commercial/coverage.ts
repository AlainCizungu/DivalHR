import source from './country-coverage.json';
import type { Lang } from './truth';

/**
 * LAUNCH-003 (Issue #242, E1): the typed view of the single, versioned source of commercial country
 * coverage. The coverage section, the structured data and the truth tests all read it, so a country
 * is never shown, or described to search engines, unless it is approved here with evidence.
 */
export type CoreHrStatus = 'CONTROLLED_ONBOARDING';
export type PayrollStatus = 'NOT_YET_AVAILABLE';

export interface CoverageCountry {
  code: string;
  name: Record<Lang, string>;
  coreHr: CoreHrStatus;
  coreHrCapabilities: string[];
  payroll: PayrollStatus;
  payrollCapability: string;
  evidence: string[];
}

interface CoverageSource {
  version: number;
  coreHrStatuses: Record<CoreHrStatus, Record<Lang, string>>;
  payrollStatuses: Record<PayrollStatus, Record<Lang, string>>;
  countries: CoverageCountry[];
}

const COVERAGE = source as unknown as CoverageSource;

export const COVERAGE_VERSION = COVERAGE.version;
export const COVERAGE_COUNTRIES = COVERAGE.countries;

export function coreHrLabel(status: CoreHrStatus, lang: Lang): string {
  return COVERAGE.coreHrStatuses[status][lang];
}

export function payrollLabel(status: PayrollStatus, lang: Lang): string {
  return COVERAGE.payrollStatuses[status][lang];
}

/**
 * Countries for which core HR is approved, used for structured data. A country is listed in the
 * source only with an approved status, so every entry is served; the truth test enforces it.
 */
export function servedCountries(): readonly CoverageCountry[] {
  return COVERAGE.countries;
}
