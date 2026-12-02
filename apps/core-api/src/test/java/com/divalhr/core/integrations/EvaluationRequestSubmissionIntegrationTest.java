package com.divalhr.core.integrations;

import static com.divalhr.core.integrations.EvaluationWorld.JSON;
import static com.divalhr.core.integrations.EvaluationWorld.PUBLIC;
import static com.divalhr.core.integrations.EvaluationWorld.body;
import static com.divalhr.core.integrations.EvaluationWorld.code;
import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;

import com.divalhr.core.support.IntegrationTest;
import com.fasterxml.jackson.databind.JsonNode;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.TreeSet;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.test.context.TestPropertySource;
import org.springframework.test.web.servlet.MockMvc;

/**
 * LAUNCH-003 (Issue #242, ADR 0050): the anonymous evaluation request. A safe opaque receipt,
 * encrypted contact data, idempotent replay, an identical answer for repeats and the honeypot,
 * strict validation that never echoes input, no tenant, account or invitation created, and the
 * exactness of the public allowlist. Every value is SYNTHETIC.
 */
@IntegrationTest
@TestPropertySource(
    properties = {
      "divalhr.rate-limit.per-client-requests=1000",
      "divalhr.rate-limit.global-requests=5000",
      "divalhr.evaluation-request.email-attempts-per-hour=1000"
    })
class EvaluationRequestSubmissionIntegrationTest {

  private static final String REFERENCE = "^EV-[0-9A-HJKMNP-TV-Z]{12}$";

  @Autowired private MockMvc mvc;
  @Autowired private JdbcTemplate jdbc;

  private int count(String where, Object... args) {
    Integer total =
        jdbc.queryForObject(
            "SELECT count(*) FROM integrations.evaluation_request WHERE " + where,
            Integer.class,
            args);
    return total == null ? 0 : total;
  }

  private int auditCount() {
    Integer total =
        jdbc.queryForObject(
            "SELECT count(*) FROM platform.audit_event WHERE action LIKE 'evaluation.%'",
            Integer.class);
    return total == null ? 0 : total;
  }

  private int tenantCount() {
    Integer total = jdbc.queryForObject("SELECT count(*) FROM tenant.organization", Integer.class);
    return total == null ? 0 : total;
  }

  @Test
  void aSubmissionReturnsOnlyTheSafeReceiptAndStoresEncryptedContact() throws Exception {
    String email = EvaluationWorld.uniqueEmail();
    String organization = EvaluationWorld.uniqueOrganization();
    Map<String, Object> request = EvaluationWorld.request(organization, email);
    int tenantsBefore = tenantCount();
    MockHttpServletResponse response = EvaluationWorld.submit(mvc, request);

    assertThat(response.getStatus()).isEqualTo(201);
    assertThat(response.getHeader("Cache-Control")).isEqualTo("no-store");
    JsonNode receipt = body(response);
    assertThat(new TreeSet<String>(fieldNames(receipt)))
        .containsExactly("nextStep", "receivedAt", "reference", "status");
    assertThat(receipt.path("reference").asText()).matches(REFERENCE);
    assertThat(receipt.path("status").asText()).isEqualTo("RECEIVED");
    assertThat(response.getContentAsString()).doesNotContain(email).doesNotContain(organization);

    Map<String, Object> row =
        jdbc.queryForMap(
            "SELECT status, notification_state, intent, operating_country, workforce_band,"
                + " email_digest, encode(contact_ciphertext, 'escape') AS cipher,"
                + " privacy_notice_version, consent_version, submission_locale"
                + " FROM integrations.evaluation_request WHERE reference = ?",
            receipt.path("reference").asText());
    assertThat(row.get("status")).isEqualTo("RECEIVED");
    assertThat(row.get("notification_state")).isEqualTo("PENDING");
    assertThat(row.get("intent")).isEqualTo("EVALUATION");
    assertThat(row.get("operating_country")).isEqualTo("CD");
    assertThat(row.get("privacy_notice_version")).isEqualTo("EVALUATION-PRIVACY-1");
    assertThat(row.get("consent_version")).isEqualTo("EVALUATION-REQUEST-CONSENT-1");
    assertThat(String.valueOf(row.get("email_digest")))
        .matches("^[0-9a-f]{64}$")
        .doesNotContain(email);
    assertThat(String.valueOf(row.get("cipher")))
        .doesNotContain(email)
        .doesNotContain(organization)
        .doesNotContain(String.valueOf(request.get("contactName")));
    // A request is only a lead: it creates no tenant.
    assertThat(tenantCount()).isEqualTo(tenantsBefore);
  }

  @Test
  void theIntentIsPreservedAndTheAuditEntryCarriesNoConfidentialData() throws Exception {
    String email = EvaluationWorld.uniqueEmail();
    Map<String, Object> request =
        EvaluationWorld.request(EvaluationWorld.uniqueOrganization(), email);
    request.put("intent", "AVAILABILITY");
    String reference = body(EvaluationWorld.submit(mvc, request)).path("reference").asText();
    assertThat(
            jdbc.queryForObject(
                "SELECT intent FROM integrations.evaluation_request WHERE reference = ?",
                String.class,
                reference))
        .isEqualTo("AVAILABILITY");

    String audit =
        jdbc.queryForObject(
            "SELECT string_agg(metadata::text || action || actor_subject || correlation_id, ' ')"
                + " FROM platform.audit_event WHERE action LIKE 'evaluation.%'",
            String.class);
    assertThat(audit).contains("evaluation.request-submit");
    for (Object sensitive :
        List.of(
            email,
            request.get("organization"),
            request.get("contactName"),
            request.get("message"),
            "127.0.0.1")) {
      assertThat(audit).doesNotContain(String.valueOf(sensitive));
    }
    // No communication is sent in this story: nothing reaches the outbox.
    assertThat(
            jdbc.queryForObject(
                "SELECT count(*) FROM platform.outbox_event WHERE event_type ILIKE '%evaluation%'",
                Integer.class))
        .isZero();
  }

  @Test
  void anExactReplayReturnsTheOriginalReceiptAndChangedInputIsRefused() throws Exception {
    String key = "synthetic-key-" + UUID.randomUUID();
    Map<String, Object> request =
        EvaluationWorld.request(
            EvaluationWorld.uniqueOrganization(), EvaluationWorld.uniqueEmail());
    MockHttpServletResponse first = EvaluationWorld.submit(mvc, request, key);
    MockHttpServletResponse replay = EvaluationWorld.submit(mvc, request, key);

    assertThat(first.getStatus()).isEqualTo(201);
    assertThat(replay.getStatus()).isEqualTo(201);
    assertThat(replay.getHeader("Idempotent-Replayed")).isEqualTo("true");
    assertThat(first.getHeader("Idempotent-Replayed")).isNull();
    assertThat(body(replay)).isEqualTo(body(first));
    assertThat(count("reference = ?", body(first).path("reference").asText())).isEqualTo(1);

    request.put("message", "A different synthetic note for the same key reuse test.");
    MockHttpServletResponse changed = EvaluationWorld.submit(mvc, request, key);
    assertThat(changed.getStatus()).isEqualTo(409);
    assertThat(code(changed)).isEqualTo("EVALUATION_REQUEST_IDEMPOTENCY_REUSED");
  }

  @Test
  void aRepeatedRequestAnswersExactlyLikeANewOne() throws Exception {
    Map<String, Object> request =
        EvaluationWorld.request(
            EvaluationWorld.uniqueOrganization(), EvaluationWorld.uniqueEmail());
    MockHttpServletResponse first = EvaluationWorld.submit(mvc, request);
    MockHttpServletResponse second = EvaluationWorld.submit(mvc, request);

    assertThat(second.getStatus()).isEqualTo(first.getStatus()).isEqualTo(201);
    assertThat(new TreeSet<String>(fieldNames(body(second))))
        .isEqualTo(new TreeSet<String>(fieldNames(body(first))));
    assertThat(body(second).path("status").asText()).isEqualTo(body(first).path("status").asText());
    assertThat(body(second).path("nextStep").asText())
        .isEqualTo(body(first).path("nextStep").asText());
    assertThat(second.getHeader("Idempotent-Replayed")).isNull();
    assertThat(second.getContentAsString()).doesNotContain("DUPLICATE").doesNotContain("duplicate");
  }

  @Test
  void theHoneypotAnswersLikeASuccessAndCreatesNothing() throws Exception {
    Map<String, Object> request =
        EvaluationWorld.request(
            EvaluationWorld.uniqueOrganization(), EvaluationWorld.uniqueEmail());
    request.put("faxNumber", "bot-filled-this");
    int auditBefore = auditCount();
    MockHttpServletResponse response = EvaluationWorld.submit(mvc, request);

    assertThat(response.getStatus()).isEqualTo(201);
    JsonNode receipt = body(response);
    assertThat(new TreeSet<String>(fieldNames(receipt)))
        .containsExactly("nextStep", "receivedAt", "reference", "status");
    assertThat(receipt.path("reference").asText()).matches(REFERENCE);
    assertThat(count("reference = ?", receipt.path("reference").asText())).isZero();
    assertThat(auditCount()).isEqualTo(auditBefore);
  }

  @Test
  void validationIsStrictAndNeverEchoesInput() throws Exception {
    String email = EvaluationWorld.uniqueEmail();
    String organization = EvaluationWorld.uniqueOrganization();
    List<Map<String, Object>> bad = new ArrayList<>();
    for (String forbidden :
        List.of("password", "salary", "bankAccount", "nationalId", "payrollFile")) {
      Map<String, Object> unknown = EvaluationWorld.request(organization, email);
      unknown.put(forbidden, "synthetic-secret-value");
      bad.add(unknown);
    }
    Map<String, Object> intent = EvaluationWorld.request(organization, email);
    intent.put("intent", "FREE_TENANT");
    bad.add(intent);
    Map<String, Object> country = EvaluationWorld.request(organization, email);
    country.put("operatingCountry", "ZZ");
    bad.add(country);
    Map<String, Object> band = EvaluationWorld.request(organization, email);
    band.put("workforceBand", "ABOUT_A_LOT");
    bad.add(band);
    Map<String, Object> interests = EvaluationWorld.request(organization, email);
    interests.put("interests", List.of());
    bad.add(interests);
    Map<String, Object> repeated = EvaluationWorld.request(organization, email);
    repeated.put("interests", List.of("CORE_HR", "CORE_HR"));
    bad.add(repeated);
    Map<String, Object> mail = EvaluationWorld.request(organization, email);
    mail.put("workEmail", "not-an-email");
    bad.add(mail);
    Map<String, Object> locale = EvaluationWorld.request(organization, email);
    locale.put("locale", "de");
    bad.add(locale);
    Map<String, Object> longMessage = EvaluationWorld.request(organization, email);
    longMessage.put("message", "x".repeat(1001));
    bad.add(longMessage);
    Map<String, Object> notice = EvaluationWorld.request(organization, email);
    notice.put("privacyNoticeVersion", "2026-10");
    bad.add(notice);
    Map<String, Object> consent = EvaluationWorld.request(organization, email);
    consent.put("consentVersion", "ARBITRARY-CLIENT-VERSION");
    bad.add(consent);
    for (Map<String, Object> request : bad) {
      MockHttpServletResponse response = EvaluationWorld.submit(mvc, request);
      assertThat(response.getStatus()).isEqualTo(400);
      assertThat(code(response)).isEqualTo("EVALUATION_REQUEST_INVALID");
      assertThat(response.getContentAsString())
          .doesNotContain(email)
          .doesNotContain(organization)
          .doesNotContain("synthetic-secret-value")
          .doesNotContain("FREE_TENANT")
          .doesNotContain("ARBITRARY-CLIENT-VERSION");
    }
    assertThat(
            count(
                "email_digest IS NOT NULL AND status = 'RECEIVED' AND intent = 'EVALUATION'"
                    + " AND operating_country = 'ZZ'"))
        .isZero();
  }

  @Test
  void consentMustBeAcknowledged() throws Exception {
    Map<String, Object> request =
        EvaluationWorld.request(
            EvaluationWorld.uniqueOrganization(), EvaluationWorld.uniqueEmail());
    request.put("acknowledgment", false);
    MockHttpServletResponse response = EvaluationWorld.submit(mvc, request);
    assertThat(response.getStatus()).isEqualTo(400);
    assertThat(code(response)).isEqualTo("EVALUATION_REQUEST_CONSENT_REQUIRED");
  }

  @Test
  void theIdempotencyKeyIsRequiredAndTheBodyIsBounded() throws Exception {
    Map<String, Object> request =
        EvaluationWorld.request(
            EvaluationWorld.uniqueOrganization(), EvaluationWorld.uniqueEmail());
    MockHttpServletResponse missing =
        mvc.perform(
                post(PUBLIC)
                    .contentType(MediaType.APPLICATION_JSON)
                    .content(JSON.writeValueAsString(request)))
            .andReturn()
            .getResponse();
    assertThat(missing.getStatus()).isEqualTo(400);
    assertThat(code(missing)).isEqualTo("EVALUATION_REQUEST_INVALID");

    Map<String, Object> large =
        EvaluationWorld.request(
            EvaluationWorld.uniqueOrganization(), EvaluationWorld.uniqueEmail());
    large.put("message", "x".repeat(20_000));
    MockHttpServletResponse tooLarge = EvaluationWorld.submit(mvc, large);
    assertThat(tooLarge.getStatus()).isEqualTo(400);
    assertThat(code(tooLarge)).isEqualTo("EVALUATION_REQUEST_INVALID");

    MockHttpServletResponse notJson =
        mvc.perform(
                post(PUBLIC)
                    .header("Idempotency-Key", "synthetic-key-" + UUID.randomUUID())
                    .contentType(MediaType.TEXT_PLAIN)
                    .content("hello"))
            .andReturn()
            .getResponse();
    assertThat(notJson.getStatus()).isEqualTo(400);
  }

  @Test
  void onlyTheExactSubmissionRouteIsPublic() throws Exception {
    assertThat(mvc.perform(get(PUBLIC)).andReturn().getResponse().getStatus()).isIn(401, 403, 405);
    assertThat(
            mvc.perform(
                    post(PUBLIC + "/EV-ABCDEFGHJKMN")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{}"))
                .andReturn()
                .getResponse()
                .getStatus())
        .isIn(401, 403, 404);
  }

  @Test
  void storedEvidenceCannotBeDeletedOrRewritten() {
    String email = EvaluationWorld.uniqueEmail();
    String reference;
    try {
      reference =
          body(EvaluationWorld.submit(
                  mvc, EvaluationWorld.request(EvaluationWorld.uniqueOrganization(), email)))
              .path("reference")
              .asText();
    } catch (Exception failure) {
      throw new IllegalStateException(failure);
    }
    org.junit.jupiter.api.Assertions.assertThrows(
        org.springframework.dao.DataAccessException.class,
        () ->
            jdbc.update(
                "DELETE FROM integrations.evaluation_request WHERE reference = ?", reference));
    org.junit.jupiter.api.Assertions.assertThrows(
        org.springframework.dao.DataAccessException.class,
        () ->
            jdbc.update(
                "UPDATE integrations.evaluation_request SET operating_country = 'FR'"
                    + " WHERE reference = ?",
                reference));
    // Only the lifecycle columns may change.
    assertThat(
            jdbc.update(
                "UPDATE integrations.evaluation_request SET status = 'CONTACTED',"
                    + " notification_state = 'SENT', updated_at = now() WHERE reference = ?",
                reference))
        .isEqualTo(1);
  }

  private static List<String> fieldNames(JsonNode node) {
    List<String> names = new ArrayList<>();
    node.fieldNames().forEachRemaining(names::add);
    return names;
  }
}
