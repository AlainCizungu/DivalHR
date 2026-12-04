import { resources } from '@divalhr/localization';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderWithSession } from '../../test/renderWithSession';
import { stub, type Recorded, type Reply } from '../payslips/stub';
import { EvaluationRequestPage } from './EvaluationRequestPage';

vi.setConfig({ testTimeout: 30_000 });

const RECEIPT = {
  reference: 'EV-ABCDEFGHJKMN',
  receivedAt: '2026-12-02T09:30:00Z',
  status: 'RECEIVED',
  nextStep: 'DIVALHR_WILL_CONTACT_WORK_EMAIL',
};
const problem = (code: string, status: number, params: object = {}) => ({
  type: 'about:blank',
  title: 'x',
  status,
  code,
  params,
  correlationId: 'corr-12345678',
});

afterEach(() => {
  vi.unstubAllGlobals();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

async function open(locale: 'en' | 'fr' = 'en', search = '') {
  await renderWithSession(
    <EvaluationRequestPage />,
    { kind: 'anonymous' },
    locale,
    `/evaluation${search}`,
  );
  return { user: userEvent.setup(), c: resources[locale].common.evaluation };
}

type Strings = (typeof resources)['en']['common']['evaluation'];

async function fillValid(user: ReturnType<typeof userEvent.setup>, c: Strings) {
  const f = c.fields;
  await user.type(screen.getByLabelText(f.contactName.label), 'Synthetic Contact');
  await user.type(screen.getByLabelText(f.workEmail.label), 'synthetic@example.test');
  await user.type(screen.getByLabelText(f.organization.label), 'Synthetic Organization');
  await user.selectOptions(screen.getByLabelText(f.operatingCountry.label), 'CD');
  await user.selectOptions(screen.getByLabelText(f.workforceBand.label), 'FROM_50_TO_199');
  await user.click(screen.getByRole('checkbox', { name: c.interests.CORE_HR }));
  await user.click(screen.getByRole('checkbox', { name: c.interests.PAYROLL }));
  await user.click(screen.getByRole('checkbox', { name: f.acknowledgment.label }));
}

const posts = (requests: Recorded[]) => requests.filter((r) => r.method === 'POST');

describe.each(['en', 'fr'] as const)('evaluation request page (%s)', (locale) => {
  it.each([
    ['', 'EVALUATION'],
    ['?intent=evaluation', 'EVALUATION'],
    ['?intent=demo', 'DEMO'],
    ['?intent=availability', 'AVAILABILITY'],
    ['?intent=anything-else', 'EVALUATION'],
  ] as const)('keeps the selected intent (%s)', async (search, intent) => {
    const { c } = await open(locale, search);
    expect(screen.getByTestId('evaluation-page')).toHaveAttribute('data-intent', intent);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(c.intents[intent].title);
    expect(screen.getByRole('radio', { name: c.intents[intent].label })).toBeChecked();
  });

  it('states the boundary and the privacy notice, and asks for no sensitive data', async () => {
    const { c } = await open(locale);
    expect(screen.getByTestId('evaluation-boundary')).toHaveTextContent(c.boundary);
    expect(screen.getByTestId('evaluation-notice')).toHaveTextContent(c.notice.body);
    const form = document.querySelector('form') as HTMLFormElement;
    expect(form.querySelector('input[type="password"], input[type="file"]')).toBeNull();
    const names = [...form.querySelectorAll<HTMLInputElement>('input, select, textarea')].map(
      (control) => control.name,
    );
    expect(names.filter(Boolean)).toEqual(
      expect.arrayContaining([
        'intent',
        'contactName',
        'workEmail',
        'organization',
        'operatingCountry',
        'workforceBand',
        'message',
        'acknowledgment',
        'faxNumber',
      ]),
    );
    expect(names.join(' ')).not.toMatch(/salary|bank|password|national|payroll/iu);
  });

  it('hides the honeypot from sight, keyboard and assistive technology', async () => {
    await open(locale);
    const trap = screen.getByTestId('evaluation-trap');
    expect(trap).toHaveAttribute('aria-hidden', 'true');
    expect(trap).toHaveAttribute('inert');
    const input = trap.querySelector('input') as HTMLInputElement;
    expect(input).toHaveAttribute('tabindex', '-1');
    expect(screen.queryAllByRole('textbox').includes(input)).toBe(false);
  });

  it('sends nothing until the form is valid and names each missing field', async () => {
    const requests = stub(() => ({ status: 201, body: RECEIPT }));
    const { user, c } = await open(locale);
    await user.click(screen.getByRole('button', { name: c.submit }));
    const summary = await screen.findByTestId('evaluation-error-summary');
    expect(within(summary).getAllByRole('link').length).toBeGreaterThanOrEqual(6);
    expect(posts(requests)).toHaveLength(0);
  });

  it('submits the contract body once with an idempotency key and shows only the safe receipt', async () => {
    const requests = stub(() => ({ status: 201, body: RECEIPT }));
    const { user, c } = await open(locale, '?intent=demo');
    await fillValid(user, c);
    await user.click(screen.getByRole('button', { name: c.submit }));

    const confirmation = await screen.findByTestId('evaluation-confirmation');
    expect(confirmation).toHaveTextContent(RECEIPT.reference);
    expect(screen.getByTestId('evaluation-next-step')).toHaveTextContent(
      c.confirmation.nextStep.DIVALHR_WILL_CONTACT_WORK_EMAIL,
    );
    expect(confirmation.textContent).not.toContain('synthetic@example.test');
    const sent = posts(requests);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.path).toBe('/public/evaluation-requests');
    expect(sent[0]?.key).toMatch(/^web-/u);
    expect(JSON.parse(sent[0]?.body ?? '{}')).toMatchObject({
      intent: 'DEMO',
      operatingCountry: 'CD',
      workforceBand: 'FROM_50_TO_199',
      interests: ['CORE_HR', 'PAYROLL'],
      message: null,
      acknowledgment: true,
      privacyNoticeVersion: 'EVALUATION-PRIVACY-1',
      consentVersion: 'EVALUATION-REQUEST-CONSENT-1',
      locale,
      faxNumber: '',
    });
    // Nothing typed is kept in the browser or in the URL.
    expect(window.sessionStorage.length).toBe(0);
    expect(window.location.href).not.toContain('synthetic');
  });

  it.each([
    ['EVALUATION_REQUEST_RATE_LIMITED', 429],
    ['EVALUATION_REQUEST_INVALID', 400],
    ['EVALUATION_REQUEST_IDEMPOTENCY_REUSED', 409],
  ] as const)('shows the %s message and keeps what was typed', async (code, status) => {
    const reply: Reply = {
      status,
      body: problem(code, status, { fields: [{ field: 'workEmail', constraint: 'FORMAT' }] }),
    };
    stub(() => reply);
    const { user, c } = await open(locale);
    await fillValid(user, c);
    await user.click(screen.getByRole('button', { name: c.submit }));
    const failure = await screen.findByTestId('evaluation-failure');
    expect(failure).toHaveAttribute('data-code', code);
    expect(failure).toHaveTextContent(resources[locale].common.errors[code]);
    expect(screen.getByLabelText(c.fields.organization.label)).toHaveValue(
      'Synthetic Organization',
    );
  });

  it('shows the network failure without losing the form', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new TypeError('offline'))),
    );
    const { user, c } = await open(locale);
    await fillValid(user, c);
    await user.click(screen.getByRole('button', { name: c.submit }));
    await waitFor(() => {
      expect(screen.getByTestId('evaluation-failure')).toHaveAttribute('data-kind', 'general');
    });
    expect(screen.getByLabelText(c.fields.workEmail.label)).toHaveValue('synthetic@example.test');
  });

  it('has no accessibility violations that a DOM-only check can find', async () => {
    await open(locale);
    const results = await axe.run(document.body, {
      rules: { 'color-contrast': { enabled: false } },
    });
    expect(results.violations.map((violation) => violation.id)).toEqual([]);
  });
});
