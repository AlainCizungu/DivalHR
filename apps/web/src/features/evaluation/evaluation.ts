import type { EvaluationRequestSubmission, PartnerLanguage, Problem } from '@divalhr/api-client';

/**
 * LAUNCH-003 (Issue #242, ADR 0050): the free-evaluation, demonstration and availability request.
 * The browser sends only what the contract lets it choose. A request is a conversation starter: it
 * creates no tenant, account, invitation or access. The message and contact details never enter a
 * URL, analytics, browser storage or a log; the honeypot is never part of the form state.
 */

export type Intent = EvaluationRequestSubmission['intent'];
export type WorkforceBand = EvaluationRequestSubmission['workforceBand'];
export type Interest = EvaluationRequestSubmission['interests'][number];

export const INTENTS: readonly Intent[] = ['EVALUATION', 'DEMO', 'AVAILABILITY'];
export const BANDS: readonly WorkforceBand[] = [
  'UNDER_50',
  'FROM_50_TO_199',
  'FROM_200_TO_999',
  'FROM_1000',
];
export const INTERESTS: readonly Interest[] = [
  'CORE_HR',
  'LEAVE_SCHEDULING',
  'ATTENDANCE_TIME',
  'PAYROLL',
  'EMPLOYEE_SERVICES',
  'SECURITY_PRIVACY',
];

/** The identifiers of the exact bilingual notice and acknowledgment displayed to the visitor. */
export const PRIVACY_NOTICE_VERSION = 'EVALUATION-PRIVACY-1';
export const CONSENT_VERSION = 'EVALUATION-REQUEST-CONSENT-1';

/** The query parameter that carries the selected intent from a call to action to the form. */
export const INTENT_PARAM = 'intent';

const BY_PARAM: Record<string, Intent> = {
  evaluation: 'EVALUATION',
  demo: 'DEMO',
  availability: 'AVAILABILITY',
};
const PARAM_OF: Record<Intent, string> = {
  EVALUATION: 'evaluation',
  DEMO: 'demo',
  AVAILABILITY: 'availability',
};

/** The intent a call to action links to. */
export const evaluationPath = (intent: Intent) => `/evaluation?${INTENT_PARAM}=${PARAM_OF[intent]}`;

/** The intent named by the URL; anything else is the default, never an error. */
export function intentFromSearch(search: string): Intent {
  const value = new URLSearchParams(search).get(INTENT_PARAM);
  return (value && BY_PARAM[value]) || 'EVALUATION';
}

export interface Values {
  intent: Intent;
  contactName: string;
  workEmail: string;
  organization: string;
  operatingCountry: string;
  workforceBand: WorkforceBand | '';
  interests: Interest[];
  message: string;
  acknowledgment: boolean;
}

export type Field = keyof Values | 'body';
export type Errors = Partial<Record<Field, string>>;

export const FIELD_ORDER: readonly Field[] = [
  'intent',
  'contactName',
  'workEmail',
  'organization',
  'operatingCountry',
  'workforceBand',
  'interests',
  'message',
  'acknowledgment',
  'body',
];

export const emptyValues = (intent: Intent): Values => ({
  intent,
  contactName: '',
  workEmail: '',
  organization: '',
  operatingCountry: '',
  workforceBand: '',
  interests: [],
  message: '',
  acknowledgment: false,
});

const EMAIL = /^[A-Za-z0-9._%+'-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/u;

/** Client-side checks that mirror the contract; Core enforces the same rules independently. */
export function validate(values: Values, isCountry: (code: string) => boolean): Errors {
  const errors: Errors = {};
  const length = (field: 'contactName' | 'organization', min: number, max: number) => {
    const size = values[field].trim().length;
    if (size === 0) errors[field] = 'REQUIRED';
    else if (size < min || size > max) errors[field] = 'LENGTH';
  };
  length('contactName', 2, 150);
  length('organization', 2, 200);
  const email = values.workEmail.trim();
  if (email === '') errors.workEmail = 'REQUIRED';
  else if (email.length > 254 || !EMAIL.test(email)) errors.workEmail = 'FORMAT';
  if (values.operatingCountry === '') errors.operatingCountry = 'REQUIRED';
  else if (!isCountry(values.operatingCountry)) errors.operatingCountry = 'FORMAT';
  if (values.workforceBand === '') errors.workforceBand = 'REQUIRED';
  if (values.interests.length === 0) errors.interests = 'REQUIRED';
  if (values.message.trim().length > 1000) errors.message = 'LENGTH';
  if (!values.acknowledgment) errors.acknowledgment = 'REQUIRED';
  return errors;
}

export function toSubmission(values: Values, locale: PartnerLanguage): EvaluationRequestSubmission {
  const message = values.message.trim();
  return {
    intent: values.intent,
    contactName: values.contactName.trim(),
    workEmail: values.workEmail.trim(),
    organization: values.organization.trim(),
    operatingCountry: values.operatingCountry,
    workforceBand: values.workforceBand as WorkforceBand,
    interests: values.interests,
    message: message === '' ? null : message,
    acknowledgment: values.acknowledgment,
    privacyNoticeVersion: PRIVACY_NOTICE_VERSION,
    consentVersion: CONSENT_VERSION,
    locale,
    faxNumber: '',
  };
}

const FIELD_SET: ReadonlySet<string> = new Set(FIELD_ORDER);
const CONSTRAINTS: ReadonlySet<string> = new Set([
  'REQUIRED',
  'LENGTH',
  'FORMAT',
  'RANGE',
  'DUPLICATE',
  'UNKNOWN_PROPERTY',
]);

/** Field errors from an EVALUATION_REQUEST_INVALID problem: names and constraint codes only. */
export function fieldErrorsFromProblem(problem: Partial<Problem> | undefined): Errors | null {
  const fields = (problem?.params as { fields?: unknown } | undefined)?.fields;
  if (!Array.isArray(fields)) return null;
  const errors: Errors = {};
  for (const entry of fields as { field?: unknown; constraint?: unknown }[]) {
    if (typeof entry.field !== 'string' || typeof entry.constraint !== 'string') continue;
    const field = FIELD_SET.has(entry.field) ? (entry.field as Field) : 'body';
    errors[field] ??= CONSTRAINTS.has(entry.constraint) ? entry.constraint : 'FORMAT';
  }
  return Object.keys(errors).length > 0 ? errors : null;
}

/** Closed set of codes this feature renders; each has an EN and FR message under `errors`. */
const CODES: ReadonlySet<string> = new Set([
  'EVALUATION_REQUEST_INVALID',
  'EVALUATION_REQUEST_CONSENT_REQUIRED',
  'EVALUATION_REQUEST_IDEMPOTENCY_REUSED',
  'EVALUATION_REQUEST_RATE_LIMITED',
]);

export interface Failure {
  kind: 'invalid' | 'rateLimited' | 'stale' | 'unavailable' | 'general';
  messageKey: string;
  code?: string;
  retryAfter?: number;
  correlationId?: string;
}

export const NETWORK_FAILURE: Failure = { kind: 'general', messageKey: 'errors.network' };

/** Maps a Problem response; only contract codes are shown, never anything the server echoes. */
export function failureOf(response: Response, error: unknown): Failure {
  const problem = error as Partial<Problem> | undefined;
  const code = problem?.code;
  const retry = Number(response.headers.get('Retry-After'));
  const base = {
    correlationId: problem?.correlationId,
    retryAfter: Number.isFinite(retry) && retry > 0 ? retry : undefined,
  };
  if (code && CODES.has(code)) {
    const kind: Failure['kind'] =
      code === 'EVALUATION_REQUEST_RATE_LIMITED'
        ? 'rateLimited'
        : code === 'EVALUATION_REQUEST_IDEMPOTENCY_REUSED'
          ? 'stale'
          : 'invalid';
    return { ...base, kind, code, messageKey: `errors.${code}` };
  }
  if (response.status === 503) {
    return { ...base, kind: 'unavailable', messageKey: 'evaluation.unavailable' };
  }
  if (response.status === 429) {
    return { ...base, kind: 'rateLimited', messageKey: 'errors.EVALUATION_REQUEST_RATE_LIMITED' };
  }
  return { ...base, kind: 'general', messageKey: 'errors.generic' };
}
