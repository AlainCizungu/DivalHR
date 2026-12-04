package com.divalhr.core.integrations;

import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.springframework.http.MediaType;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.test.web.servlet.MockMvc;

/**
 * LAUNCH-003 test helpers. Every person, organization and address here is SYNTHETIC: the names are
 * marked and the domains are reserved example domains.
 */
final class EvaluationWorld {

  static final ObjectMapper JSON = new ObjectMapper();
  static final String PUBLIC = "/api/v1/public/evaluation-requests";

  private EvaluationWorld() {}

  static String token() {
    return UUID.randomUUID().toString().replace("-", "").substring(0, 12);
  }

  static String uniqueEmail() {
    return "synthetic-" + token() + "@example.test";
  }

  static String uniqueOrganization() {
    return "Synthetic Organization " + token();
  }

  /** A valid SYNTHETIC evaluation request in English. */
  static Map<String, Object> request(String organization, String email) {
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("intent", "EVALUATION");
    body.put("contactName", "Synthetic Contact " + token());
    body.put("workEmail", email);
    body.put("organization", organization);
    body.put("operatingCountry", "CD");
    body.put("workforceBand", "FROM_50_TO_199");
    body.put("interests", List.of("CORE_HR", "PAYROLL"));
    body.put("message", "Synthetic note about our readiness conversation.");
    body.put("acknowledgment", true);
    body.put("privacyNoticeVersion", "EVALUATION-PRIVACY-1");
    body.put("consentVersion", "EVALUATION-REQUEST-CONSENT-1");
    body.put("locale", "en");
    return body;
  }

  static MockHttpServletResponse submit(MockMvc mvc, Map<String, Object> body, String key)
      throws Exception {
    return mvc.perform(
            post(PUBLIC)
                .header("Idempotency-Key", key)
                .contentType(MediaType.APPLICATION_JSON)
                .content(JSON.writeValueAsString(body)))
        .andReturn()
        .getResponse();
  }

  static MockHttpServletResponse submit(MockMvc mvc, Map<String, Object> body) throws Exception {
    return submit(mvc, body, "synthetic-key-" + UUID.randomUUID());
  }

  static JsonNode body(MockHttpServletResponse response) throws Exception {
    return JSON.readTree(response.getContentAsString());
  }

  static String code(MockHttpServletResponse response) throws Exception {
    return body(response).path("code").asText();
  }
}
