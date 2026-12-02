-- =============================================================================================
-- V59 (LAUNCH-003, Issue #242): commercial evaluation requests.
--
-- ADR 0050. An anonymous visitor asks for a free evaluation, a demonstration or the availability of DivalHR in their
-- country. This is a single stored lead lifecycle and nothing else: it creates no tenant, account, invitation, partner
-- relationship or access, and it is not a CRM. Contact name, work e-mail, organization and the optional message are
-- confidential: they are stored only as AES-GCM ciphertext (the key lives outside the database). Only a keyed one-way
-- e-mail digest is kept, for the per-address rate limit. The notification columns make the row its own outbox: a later
-- notifier reads rows whose notification_state is PENDING and never needs more than the opaque reference.
--
-- Privileges: like V43 to V58 this migration issues no GRANT or REVOKE; the authority is in the triggers below.
-- =============================================================================================

CREATE TABLE integrations.evaluation_request (
    id                      uuid        NOT NULL,
    reference               text        NOT NULL,
    status                  text        NOT NULL,
    notification_state      text        NOT NULL,
    intent                  text        NOT NULL,
    operating_country       text        NOT NULL,
    workforce_band          text        NOT NULL,
    interests               text[]      NOT NULL,
    contact_ciphertext      bytea       NOT NULL,
    email_digest            char(64)    NOT NULL,
    submission_locale       text        NOT NULL,
    privacy_notice_version  text        NOT NULL,
    consent_version         text        NOT NULL,
    submitted_at            timestamptz NOT NULL,
    updated_at              timestamptz NOT NULL,
    CONSTRAINT integrations_evaluation_request_pkey PRIMARY KEY (id),
    CONSTRAINT integrations_evaluation_request_reference_key UNIQUE (reference),
    CONSTRAINT integrations_evaluation_request_reference CHECK (reference ~ '^EV-[0-9A-HJKMNP-TV-Z]{12}$'),
    CONSTRAINT integrations_evaluation_request_status CHECK (status IN ('RECEIVED', 'CONTACTED', 'CLOSED')),
    CONSTRAINT integrations_evaluation_request_notification CHECK (notification_state IN ('PENDING', 'SENT')),
    CONSTRAINT integrations_evaluation_request_intent CHECK (intent IN ('EVALUATION', 'DEMO', 'AVAILABILITY')),
    CONSTRAINT integrations_evaluation_request_country CHECK (operating_country ~ '^[A-Z]{2}$'),
    CONSTRAINT integrations_evaluation_request_band CHECK (workforce_band IN
        ('UNDER_50', 'FROM_50_TO_199', 'FROM_200_TO_999', 'FROM_1000')),
    CONSTRAINT integrations_evaluation_request_interests CHECK (
        cardinality(interests) BETWEEN 1 AND 6
        AND interests <@ ARRAY['CORE_HR', 'LEAVE_SCHEDULING', 'ATTENDANCE_TIME', 'PAYROLL', 'EMPLOYEE_SERVICES',
                               'SECURITY_PRIVACY']::text[]),
    CONSTRAINT integrations_evaluation_request_cipher CHECK (octet_length(contact_ciphertext) BETWEEN 40 AND 4096),
    CONSTRAINT integrations_evaluation_request_email_digest CHECK (email_digest ~ '^[0-9a-f]{64}$'),
    CONSTRAINT integrations_evaluation_request_locale CHECK (submission_locale IN ('en', 'fr')),
    CONSTRAINT integrations_evaluation_request_notice CHECK (privacy_notice_version = 'EVALUATION-PRIVACY-1'),
    CONSTRAINT integrations_evaluation_request_consent CHECK (consent_version = 'EVALUATION-REQUEST-CONSENT-1'),
    CONSTRAINT integrations_evaluation_request_times CHECK (updated_at >= submitted_at)
);

COMMENT ON TABLE integrations.evaluation_request IS
    'LAUNCH-003 commercial evaluation request (Confidential business contact data). contact_ciphertext holds contact '
    'name, work e-mail, organization and the optional message (AES-GCM, key outside the database). email_digest is a '
    'keyed one-way value for rate limiting only. Creates no tenant, account, invitation or access. notification_state '
    'PENDING is the outbox marker. No automatic deletion and no invented retention period.';

CREATE INDEX integrations_evaluation_request_queue
    ON integrations.evaluation_request (status, submitted_at DESC, id DESC);
CREATE INDEX integrations_evaluation_request_pending
    ON integrations.evaluation_request (submitted_at, id) WHERE notification_state = 'PENDING';

CREATE FUNCTION integrations.evaluation_request_guard() RETURNS trigger LANGUAGE plpgsql AS
$fn$
BEGIN
    IF (NEW.id, NEW.reference, NEW.intent, NEW.operating_country, NEW.workforce_band, NEW.interests,
        NEW.contact_ciphertext, NEW.email_digest, NEW.submission_locale, NEW.privacy_notice_version,
        NEW.consent_version, NEW.submitted_at)
        IS DISTINCT FROM
       (OLD.id, OLD.reference, OLD.intent, OLD.operating_country, OLD.workforce_band, OLD.interests,
        OLD.contact_ciphertext, OLD.email_digest, OLD.submission_locale, OLD.privacy_notice_version,
        OLD.consent_version, OLD.submitted_at) THEN
        RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'integrations_evaluation_request_immutable',
            MESSAGE = 'an evaluation request keeps its submitted content; only status and notification change';
    END IF;
    RETURN NEW;
END
$fn$;

CREATE FUNCTION integrations.evaluation_request_immutable() RETURNS trigger LANGUAGE plpgsql AS
$fn$
BEGIN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'integrations_evaluation_request_never_deleted',
        MESSAGE = 'evaluation-request evidence is never deleted, truncated or replaced';
END
$fn$;

CREATE TRIGGER integrations_evaluation_request_guard BEFORE UPDATE ON integrations.evaluation_request
    FOR EACH ROW EXECUTE FUNCTION integrations.evaluation_request_guard();
CREATE TRIGGER integrations_evaluation_request_no_delete BEFORE DELETE ON integrations.evaluation_request
    FOR EACH ROW EXECUTE FUNCTION integrations.evaluation_request_immutable();
CREATE TRIGGER integrations_evaluation_request_no_truncate BEFORE TRUNCATE ON integrations.evaluation_request
    FOR EACH STATEMENT EXECUTE FUNCTION integrations.evaluation_request_immutable();

-- Idempotency: one stored key per request, keyed digest only.
CREATE TABLE integrations.evaluation_request_submission (
    key_digest          char(64)    NOT NULL,
    request_fingerprint char(64)    NOT NULL,
    request_id          uuid        NOT NULL,
    created_at          timestamptz NOT NULL,
    CONSTRAINT integrations_evaluation_request_submission_pkey PRIMARY KEY (key_digest),
    CONSTRAINT integrations_evaluation_request_submission_request FOREIGN KEY (request_id)
        REFERENCES integrations.evaluation_request (id),
    CONSTRAINT integrations_evaluation_request_submission_key CHECK (key_digest ~ '^[0-9a-f]{64}$'),
    CONSTRAINT integrations_evaluation_request_submission_fingerprint CHECK (request_fingerprint ~ '^[0-9a-f]{64}$')
);

CREATE TRIGGER integrations_evaluation_request_submission_no_update BEFORE UPDATE ON integrations.evaluation_request_submission
    FOR EACH ROW EXECUTE FUNCTION integrations.evaluation_request_immutable();
CREATE TRIGGER integrations_evaluation_request_submission_no_delete BEFORE DELETE ON integrations.evaluation_request_submission
    FOR EACH ROW EXECUTE FUNCTION integrations.evaluation_request_immutable();
CREATE TRIGGER integrations_evaluation_request_submission_no_truncate BEFORE TRUNCATE ON integrations.evaluation_request_submission
    FOR EACH STATEMENT EXECUTE FUNCTION integrations.evaluation_request_immutable();
