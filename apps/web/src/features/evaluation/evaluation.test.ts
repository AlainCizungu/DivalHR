import { describe, expect, it } from 'vitest';
import {
  CONSENT_VERSION,
  PRIVACY_NOTICE_VERSION,
  emptyValues,
  evaluationPath,
  failureOf,
  fieldErrorsFromProblem,
  intentFromSearch,
  toSubmission,
  validate,
  type Values,
} from './evaluation';

const country = (code: string) => code === 'CD' || code === 'FR';

const valid = (): Values => ({
  ...emptyValues('EVALUATION'),
  contactName: ' Synthetic Contact ',
  workEmail: 'synthetic@example.test',
  organization: 'Synthetic Organization',
  operatingCountry: 'CD',
  workforceBand: 'FROM_50_TO_199',
  interests: ['CORE_HR'],
  acknowledgment: true,
});

describe('evaluation request model', () => {
  it('keeps the intent in the URL and falls back safely', () => {
    expect(evaluationPath('EVALUATION')).toBe('/evaluation?intent=evaluation');
    expect(evaluationPath('DEMO')).toBe('/evaluation?intent=demo');
    expect(evaluationPath('AVAILABILITY')).toBe('/evaluation?intent=availability');
    expect(intentFromSearch('?intent=demo')).toBe('DEMO');
    expect(intentFromSearch('?intent=availability')).toBe('AVAILABILITY');
    expect(intentFromSearch('?intent=free-tenant')).toBe('EVALUATION');
    expect(intentFromSearch('')).toBe('EVALUATION');
  });

  it('accepts a complete request and refuses each missing or malformed field', () => {
    expect(validate(valid(), country)).toEqual({});
    const errors = validate(emptyValues('DEMO'), country);
    expect(Object.keys(errors).sort()).toEqual(
      [
        'acknowledgment',
        'contactName',
        'interests',
        'operatingCountry',
        'organization',
        'workEmail',
        'workforceBand',
      ].sort(),
    );
    expect(validate({ ...valid(), workEmail: 'nope' }, country).workEmail).toBe('FORMAT');
    expect(validate({ ...valid(), operatingCountry: 'ZZ' }, country).operatingCountry).toBe(
      'FORMAT',
    );
    expect(validate({ ...valid(), message: 'x'.repeat(1001) }, country).message).toBe('LENGTH');
    expect(validate({ ...valid(), contactName: 'A' }, country).contactName).toBe('LENGTH');
  });

  it('builds exactly the contract body: trimmed, versioned, empty honeypot, null for no message', () => {
    const body = toSubmission(valid(), 'fr');
    expect(body).toEqual({
      intent: 'EVALUATION',
      contactName: 'Synthetic Contact',
      workEmail: 'synthetic@example.test',
      organization: 'Synthetic Organization',
      operatingCountry: 'CD',
      workforceBand: 'FROM_50_TO_199',
      interests: ['CORE_HR'],
      message: null,
      acknowledgment: true,
      privacyNoticeVersion: PRIVACY_NOTICE_VERSION,
      consentVersion: CONSENT_VERSION,
      locale: 'fr',
      faxNumber: '',
    });
    expect(PRIVACY_NOTICE_VERSION).toBe('EVALUATION-PRIVACY-1');
    expect(CONSENT_VERSION).toBe('EVALUATION-REQUEST-CONSENT-1');
  });

  it('reads field errors from a problem as names and constraint codes only', () => {
    expect(
      fieldErrorsFromProblem({
        params: {
          fields: [
            { field: 'workEmail', constraint: 'FORMAT' },
            { field: 'salary', constraint: 'UNKNOWN_PROPERTY' },
            { field: 'interests', constraint: 'weird' },
          ],
        },
      }),
    ).toEqual({ workEmail: 'FORMAT', body: 'UNKNOWN_PROPERTY', interests: 'FORMAT' });
    expect(fieldErrorsFromProblem(undefined)).toBeNull();
  });

  it('maps failures to safe messages from the closed set of codes', () => {
    const response = (status: number, retry?: string) =>
      new Response(null, { status, headers: retry ? { 'Retry-After': retry } : {} });
    expect(
      failureOf(response(429, '30'), { code: 'EVALUATION_REQUEST_RATE_LIMITED' }),
    ).toMatchObject({
      kind: 'rateLimited',
      retryAfter: 30,
      messageKey: 'errors.EVALUATION_REQUEST_RATE_LIMITED',
    });
    expect(failureOf(response(409), { code: 'EVALUATION_REQUEST_IDEMPOTENCY_REUSED' }).kind).toBe(
      'stale',
    );
    expect(failureOf(response(400), { code: 'EVALUATION_REQUEST_INVALID' }).kind).toBe('invalid');
    expect(failureOf(response(503), undefined).messageKey).toBe('evaluation.unavailable');
    expect(failureOf(response(500), { code: 'SOMETHING_ELSE', detail: 'leak' })).toMatchObject({
      kind: 'general',
      messageKey: 'errors.generic',
    });
  });
});
