package com.divalhr.core.integrations;

import static com.divalhr.core.integrations.EvaluationWorld.code;
import static org.assertj.core.api.Assertions.assertThat;

import com.divalhr.core.support.IntegrationTest;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.test.context.TestPropertySource;
import org.springframework.test.web.servlet.MockMvc;

/**
 * LAUNCH-003 (ADR 0050): the public limits. A per-client limit and a per-work-e-mail limit, both
 * answering the dedicated code with {@code Retry-After}; an exact replay is never refused; the
 * e-mail limit counts attempts and never consults stored requests, so it cannot reveal whether a
 * visitor already asked. Every value is SYNTHETIC.
 */
@IntegrationTest
@TestPropertySource(
    properties = {
      "divalhr.rate-limit.per-client-requests=7",
      "divalhr.evaluation-request.email-attempts-per-hour=2"
    })
class EvaluationRequestLimitsIntegrationTest {

  @Autowired private MockMvc mvc;
  @Autowired private JdbcTemplate jdbc;

  private int count(Object organization) {
    String name = String.valueOf(organization);
    Integer total =
        jdbc.queryForObject(
            "SELECT count(*) FROM integrations.evaluation_request r"
                + " WHERE r.id IN (SELECT request_id FROM integrations.evaluation_request_submission)"
                + " AND encode(r.contact_ciphertext, 'escape') LIKE ?",
            Integer.class,
            "%" + name + "%");
    return total == null ? 0 : total;
  }

  @Test
  void theEmailLimitAndTheClientLimitAnswerWithTheDedicatedCode() throws Exception {
    String email = EvaluationWorld.uniqueEmail();
    String replayKey = "synthetic-key-" + UUID.randomUUID();
    Map<String, Object> first =
        EvaluationWorld.request(EvaluationWorld.uniqueOrganization(), email);

    assertThat(EvaluationWorld.submit(mvc, first, replayKey).getStatus()).isEqualTo(201);
    assertThat(
            EvaluationWorld.submit(
                    mvc, EvaluationWorld.request(EvaluationWorld.uniqueOrganization(), email))
                .getStatus())
        .isEqualTo(201);

    // Third attempt with the same work e-mail: refused.
    Map<String, Object> third =
        EvaluationWorld.request(EvaluationWorld.uniqueOrganization(), email);
    MockHttpServletResponse limited = EvaluationWorld.submit(mvc, third);
    assertThat(limited.getStatus()).isEqualTo(429);
    assertThat(code(limited)).isEqualTo("EVALUATION_REQUEST_RATE_LIMITED");
    assertThat(Long.parseLong(limited.getHeader("Retry-After"))).isPositive();
    assertThat(limited.getContentAsString()).doesNotContain(email);

    // An exact replay is a lookup, not a new attempt.
    MockHttpServletResponse replay = EvaluationWorld.submit(mvc, first, replayKey);
    assertThat(replay.getStatus()).isEqualTo(201);
    assertThat(replay.getHeader("Idempotent-Replayed")).isEqualTo("true");

    // Other addresses pass until the client limit (7 requests per window) is reached.
    int refused = 0;
    for (int i = 0; i < 8; i++) {
      MockHttpServletResponse response =
          EvaluationWorld.submit(
              mvc,
              EvaluationWorld.request(
                  EvaluationWorld.uniqueOrganization(), EvaluationWorld.uniqueEmail()));
      if (response.getStatus() == 429) {
        refused++;
        assertThat(code(response)).isEqualTo("EVALUATION_REQUEST_RATE_LIMITED");
      }
    }
    assertThat(refused).isPositive();
    assertThat(count(third.get("organization"))).isZero();
  }
}
