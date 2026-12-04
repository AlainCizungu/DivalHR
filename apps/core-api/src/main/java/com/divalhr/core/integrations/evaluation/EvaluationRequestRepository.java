package com.divalhr.core.integrations.evaluation;

import java.sql.Timestamp;
import java.time.Instant;
import java.util.Optional;
import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

/**
 * All SQL of evaluation requests (LAUNCH-003). Every statement is parameterized; nothing here logs
 * or formats a value into SQL text.
 */
@Repository
public class EvaluationRequestRepository {

  /** A stored request as read for a replay. */
  public record Stored(String reference, Instant receivedAt) {}

  /** A stored idempotency record. */
  public record SubmissionRow(String requestFingerprint, UUID requestId) {}

  private final JdbcClient jdbc;

  /**
   * Creates the repository.
   *
   * @param jdbc JDBC client
   */
  public EvaluationRequestRepository(JdbcClient jdbc) {
    this.jdbc = jdbc;
  }

  /**
   * The idempotency record of a key digest.
   *
   * @param keyDigest keyed digest of the idempotency key
   * @return the record
   */
  public Optional<SubmissionRow> findSubmission(String keyDigest) {
    return jdbc.sql(
            """
            SELECT request_fingerprint, request_id
              FROM integrations.evaluation_request_submission WHERE key_digest = :key
            """)
        .param("key", keyDigest)
        .query(
            (rs, n) ->
                new SubmissionRow(
                    rs.getString("request_fingerprint"), rs.getObject("request_id", UUID.class)))
        .optional();
  }

  /**
   * A stored request by internal id.
   *
   * @param id internal id
   * @return reference and time
   */
  public Optional<Stored> findById(UUID id) {
    return jdbc.sql(
            """
            SELECT reference, submitted_at FROM integrations.evaluation_request WHERE id = :id
            """)
        .param("id", id)
        .query(
            (rs, n) ->
                new Stored(rs.getString("reference"), rs.getTimestamp("submitted_at").toInstant()))
        .optional();
  }

  /**
   * Inserts the request in the RECEIVED status with a pending notification.
   *
   * @param id internal id
   * @param reference opaque reference
   * @param request validated request
   * @param ciphertext sealed confidential block
   * @param emailDigest keyed e-mail digest
   * @param at server time
   */
  public void insert(
      UUID id,
      String reference,
      EvaluationRequest request,
      byte[] ciphertext,
      String emailDigest,
      Instant at) {
    jdbc.sql(
            """
            INSERT INTO integrations.evaluation_request
              (id, reference, status, notification_state, intent, operating_country,
               workforce_band, interests, contact_ciphertext, email_digest, submission_locale,
               privacy_notice_version, consent_version, submitted_at, updated_at)
            VALUES (:id, :reference, 'RECEIVED', 'PENDING', :intent, :country, :band,
                    string_to_array(:interests, ','), :cipher, :emailDigest, :locale,
                    :notice, :consent, :at, :at)
            """)
        .param("id", id)
        .param("reference", reference)
        .param("intent", request.intent().name())
        .param("country", request.operatingCountry())
        .param("band", request.workforceBand().name())
        .param(
            "interests",
            String.join(",", request.interests().stream().map(Enum::name).sorted().toList()))
        .param("cipher", ciphertext)
        .param("emailDigest", emailDigest)
        .param("locale", request.locale())
        .param("notice", request.privacyNoticeVersion())
        .param("consent", request.consentVersion())
        .param("at", Timestamp.from(at))
        .update();
  }

  /**
   * Records the idempotency key of a stored request.
   *
   * @param keyDigest keyed digest of the key
   * @param requestFingerprint keyed digest of the request
   * @param id request id
   * @param at server time
   */
  public void insertSubmission(String keyDigest, String requestFingerprint, UUID id, Instant at) {
    jdbc.sql(
            """
            INSERT INTO integrations.evaluation_request_submission
              (key_digest, request_fingerprint, request_id, created_at)
            VALUES (:key, :fingerprint, :id, :at)
            """)
        .param("key", keyDigest)
        .param("fingerprint", requestFingerprint)
        .param("id", id)
        .param("at", Timestamp.from(at))
        .update();
  }
}
