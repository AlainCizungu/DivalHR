import type { EvaluationRequestReceipt, PartnerLanguage } from '@divalhr/api-client';
import { useId, useMemo, useRef, useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation } from 'react-router';
import { useApi } from '../../app/ApiProvider';
import { useIdempotencyKey } from '../hierarchy/useIdempotencyKey';
import { CheckGroup, Field, RadioGroup } from '../partners/PartnerFields';
import { AUTOCOMPLETE, countryOptions, isCountryCode } from '../partners/partners';
import {
  BANDS,
  FIELD_ORDER,
  INTENTS,
  INTERESTS,
  NETWORK_FAILURE,
  emptyValues,
  failureOf,
  fieldErrorsFromProblem,
  intentFromSearch,
  toSubmission,
  validate,
  type Errors,
  type Failure,
  type Field as FieldName,
  type Intent,
  type Values,
} from './evaluation';

type Phase =
  | { kind: 'editing' }
  | { kind: 'submitting' }
  | { kind: 'failed'; failure: Failure }
  | { kind: 'done'; receipt: EvaluationRequestReceipt };

const localeOf = (language: string): PartnerLanguage => (language.startsWith('fr') ? 'fr' : 'en');

/**
 * LAUNCH-003: the one bilingual conversion flow behind "Start a free evaluation", "Request a demo"
 * and "Ask about availability in your country". The selected intent travels in the URL and is kept
 * (and changeable) here. The page collects the fixed contract fields, keeps what was typed across
 * ordinary validation errors, and ends on a neutral confirmation that shows only the opaque
 * reference and time. Nothing typed is kept in browser storage, and the hidden honeypot is read from
 * the DOM at submit time only: it is never state and never shown.
 */
export function EvaluationRequestPage() {
  const { t, i18n } = useTranslation();
  const { publicCore } = useApi();
  const location = useLocation();
  const ids = useId();
  const locale = localeOf(i18n.resolvedLanguage ?? i18n.language);
  const [values, setValues] = useState<Values>(() =>
    emptyValues(intentFromSearch(location.search)),
  );
  const [errors, setErrors] = useState<Errors>({});
  const [phase, setPhase] = useState<Phase>({ kind: 'editing' });
  const summaryRef = useRef<HTMLDivElement>(null);
  const doneRef = useRef<HTMLHeadingElement>(null);
  const honeypotRef = useRef<HTMLInputElement>(null);
  const submitting = useRef(false);
  const idempotency = useIdempotencyKey();

  const fid = (field: string) => `${ids}-${field}`;
  const label = (field: Exclude<FieldName, 'body' | 'intent'>) =>
    t(`evaluation.fields.${field}.label`);
  const help = (field: Exclude<FieldName, 'body' | 'intent'>) =>
    t(`evaluation.fields.${field}.help`);
  const message = (field: FieldName) =>
    errors[field] ? t(`evaluation.validation.${errors[field]}`) : null;
  const update = (patch: Partial<Values>) => {
    setValues((current) => ({ ...current, ...patch }));
  };
  const showErrors = (next: Errors) => {
    setErrors(next);
    requestAnimationFrame(() => summaryRef.current?.focus());
  };

  const countries = countryOptions(locale);
  const countryElements = useMemo(
    () =>
      countries.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      )),
    [countries],
  );

  const onSubmit = async (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting.current) return;
    const clientErrors = validate(values, isCountryCode);
    if (Object.keys(clientErrors).length > 0) {
      showErrors(clientErrors);
      return;
    }
    setErrors({});
    const body = { ...toSubmission(values, locale), faxNumber: honeypotRef.current?.value ?? '' };
    submitting.current = true;
    setPhase({ kind: 'submitting' });
    try {
      const { data, error, response } = await publicCore.POST('/public/evaluation-requests', {
        params: { header: { 'Idempotency-Key': idempotency.keyFor(body) } },
        body,
      });
      if (data) {
        idempotency.reset();
        setValues(emptyValues(values.intent));
        setPhase({ kind: 'done', receipt: data });
        requestAnimationFrame(() => doneRef.current?.focus());
        return;
      }
      const failure = failureOf(response, error);
      if (failure.code === 'EVALUATION_REQUEST_IDEMPOTENCY_REUSED') idempotency.reset();
      const fields =
        failure.code === 'EVALUATION_REQUEST_CONSENT_REQUIRED'
          ? { acknowledgment: 'REQUIRED' }
          : fieldErrorsFromProblem(error);
      setPhase({ kind: 'failed', failure });
      showErrors(fields ?? {});
    } catch {
      setPhase({ kind: 'failed', failure: NETWORK_FAILURE });
      requestAnimationFrame(() => summaryRef.current?.focus());
    } finally {
      submitting.current = false;
    }
  };

  if (phase.kind === 'done') {
    return (
      <section
        className="commercial-container evaluation"
        aria-labelledby={fid('done')}
        data-testid="evaluation-confirmation"
      >
        <h1 id={fid('done')} ref={doneRef} tabIndex={-1}>
          {t('evaluation.confirmation.title')}
        </h1>
        <p role="status">{t('evaluation.confirmation.body')}</p>
        <dl className="card summary">
          <dt>{t('evaluation.confirmation.reference')}</dt>
          <dd data-testid="evaluation-reference">{phase.receipt.reference}</dd>
          <dt>{t('evaluation.confirmation.receivedAt')}</dt>
          <dd>
            <time dateTime={phase.receipt.receivedAt}>
              {new Intl.DateTimeFormat(i18n.language, {
                dateStyle: 'long',
                timeStyle: 'short',
              }).format(new Date(phase.receipt.receivedAt))}
            </time>
          </dd>
        </dl>
        <p data-testid="evaluation-next-step">
          {t(`evaluation.confirmation.nextStep.${phase.receipt.nextStep}`)}
        </p>
        <p>
          <Link className="button button--secondary" to="/">
            {t('evaluation.confirmation.home')}
          </Link>
        </p>
      </section>
    );
  }

  const errorFields = FIELD_ORDER.filter((field) => errors[field]);
  const failure = phase.kind === 'failed' ? phase.failure : null;
  const busy = phase.kind === 'submitting';
  const text = (
    field: 'contactName' | 'workEmail' | 'organization',
    props: {
      type?: 'text' | 'email';
      autoComplete: (typeof AUTOCOMPLETE)[keyof typeof AUTOCOMPLETE];
      maxLength: number;
    },
  ) => (
    <Field id={fid(field)} label={label(field)} help={help(field)} error={message(field)} required>
      {(describedBy) => (
        <input
          id={fid(field)}
          name={field}
          type={props.type ?? 'text'}
          inputMode={props.type === 'email' ? 'email' : undefined}
          autoComplete={props.autoComplete}
          maxLength={props.maxLength}
          required
          value={values[field]}
          aria-invalid={errors[field] ? true : undefined}
          aria-describedby={describedBy}
          onChange={(event) => {
            update({ [field]: event.target.value });
          }}
        />
      )}
    </Field>
  );

  return (
    <section
      className="commercial-container evaluation"
      aria-labelledby={fid('title')}
      data-testid="evaluation-page"
      data-intent={values.intent}
    >
      <h1 id={fid('title')}>{t(`evaluation.intents.${values.intent}.title`)}</h1>
      <p className="muted">{t(`evaluation.intents.${values.intent}.description`)}</p>
      <p className="card" data-testid="evaluation-boundary">
        {t('evaluation.boundary')}
      </p>

      <div ref={summaryRef} tabIndex={-1} className="form-summary">
        {errorFields.length > 0 && (
          <div role="alert" className="error-summary" data-testid="evaluation-error-summary">
            <p>{t('evaluation.errorSummary')}</p>
            <ul>
              {errorFields.map((field) => (
                <li key={field}>
                  {field === 'body' || field === 'intent' ? (
                    message(field)
                  ) : (
                    <a href={`#${fid(field)}`}>
                      {label(field)}: {message(field)}
                    </a>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}
        {failure && (
          <div
            role="alert"
            className="error-summary"
            data-testid="evaluation-failure"
            data-kind={failure.kind}
            data-code={failure.code}
          >
            <p>{t(failure.messageKey)}</p>
            {failure.retryAfter !== undefined && (
              <p>{t('employees.retryAfter', { count: failure.retryAfter })}</p>
            )}
            {failure.correlationId && (
              <p className="muted">{t('employees.reference', { id: failure.correlationId })}</p>
            )}
          </div>
        )}
      </div>

      <form noValidate onSubmit={(event) => void onSubmit(event)} aria-busy={busy}>
        <p className="muted">{t('evaluation.requiredNote')}</p>
        <RadioGroup
          id={fid('intent')}
          name="intent"
          legend={t('evaluation.intentLegend')}
          options={INTENTS.map((intent) => ({
            value: intent,
            label: t(`evaluation.intents.${intent}.label`),
          }))}
          value={values.intent}
          onChange={(next) => {
            update({ intent: next as Intent });
          }}
        />
        {text('contactName', { autoComplete: AUTOCOMPLETE.name, maxLength: 150 })}
        {text('workEmail', { type: 'email', autoComplete: AUTOCOMPLETE.email, maxLength: 254 })}
        {text('organization', { autoComplete: AUTOCOMPLETE.organization, maxLength: 200 })}
        <Field
          id={fid('operatingCountry')}
          label={label('operatingCountry')}
          help={help('operatingCountry')}
          error={message('operatingCountry')}
          required
        >
          {(describedBy) => (
            <select
              id={fid('operatingCountry')}
              name="operatingCountry"
              required
              autoComplete="country"
              value={values.operatingCountry}
              aria-invalid={errors.operatingCountry ? true : undefined}
              aria-describedby={describedBy}
              onChange={(event) => {
                update({ operatingCountry: event.target.value });
              }}
            >
              <option value="">{t('evaluation.select')}</option>
              {countryElements}
            </select>
          )}
        </Field>
        <Field
          id={fid('workforceBand')}
          label={label('workforceBand')}
          help={help('workforceBand')}
          error={message('workforceBand')}
          required
        >
          {(describedBy) => (
            <select
              id={fid('workforceBand')}
              name="workforceBand"
              required
              value={values.workforceBand}
              aria-invalid={errors.workforceBand ? true : undefined}
              aria-describedby={describedBy}
              onChange={(event) => {
                update({ workforceBand: event.target.value as Values['workforceBand'] });
              }}
            >
              <option value="">{t('evaluation.select')}</option>
              {BANDS.map((band) => (
                <option key={band} value={band}>
                  {t(`evaluation.bands.${band}`)}
                </option>
              ))}
            </select>
          )}
        </Field>
        <CheckGroup
          id={fid('interests')}
          legend={label('interests')}
          help={help('interests')}
          error={message('interests')}
          options={INTERESTS.map((interest) => ({
            value: interest,
            label: t(`evaluation.interests.${interest}`),
          }))}
          selected={values.interests}
          onChange={(next) => {
            update({ interests: next as Values['interests'] });
          }}
        />
        <Field
          id={fid('message')}
          label={label('message')}
          help={help('message')}
          error={message('message')}
        >
          {(describedBy) => (
            <textarea
              id={fid('message')}
              name="message"
              rows={4}
              maxLength={1000}
              value={values.message}
              aria-invalid={errors.message ? true : undefined}
              aria-describedby={describedBy}
              onChange={(event) => {
                update({ message: event.target.value });
              }}
            />
          )}
        </Field>

        <section
          className="card"
          aria-labelledby={fid('notice-title')}
          data-testid="evaluation-notice"
        >
          <h2 id={fid('notice-title')}>{t('evaluation.notice.title')}</h2>
          <p>{t('evaluation.notice.body')}</p>
        </section>
        <fieldset
          className="field"
          aria-describedby={errors.acknowledgment ? fid('acknowledgment-error') : undefined}
        >
          <legend className="visually-hidden">{label('acknowledgment')}</legend>
          <label className="choice">
            <input
              id={fid('acknowledgment')}
              type="checkbox"
              name="acknowledgment"
              checked={values.acknowledgment}
              aria-invalid={errors.acknowledgment ? true : undefined}
              onChange={(event) => {
                update({ acknowledgment: event.target.checked });
              }}
            />
            {label('acknowledgment')}
          </label>
          <p className="field__help">{help('acknowledgment')}</p>
          {errors.acknowledgment && (
            <p id={fid('acknowledgment-error')} className="field__error">
              {message('acknowledgment')}
            </p>
          )}
        </fieldset>

        {/* Honeypot: off-screen, inert, out of the tab order and the accessibility tree. */}
        <div className="partner-trap" aria-hidden="true" inert data-testid="evaluation-trap">
          <input
            ref={honeypotRef}
            type="text"
            name="faxNumber"
            tabIndex={-1}
            autoComplete="off"
            defaultValue=""
          />
        </div>

        <button type="submit" className="button" disabled={busy}>
          {t(busy ? 'evaluation.submitting' : 'evaluation.submit')}
        </button>
      </form>
    </section>
  );
}
