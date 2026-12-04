package com.divalhr.core.integrations.evaluation;

import com.divalhr.core.integrations.evaluation.EvaluationDomain.Intent;
import com.divalhr.core.integrations.evaluation.EvaluationDomain.Interest;
import com.divalhr.core.integrations.evaluation.EvaluationDomain.WorkforceBand;
import com.divalhr.core.integrations.partner.PartnerCountries;
import com.divalhr.core.platform.error.ApiException;
import com.divalhr.core.platform.error.ErrorCode;
import com.divalhr.core.platform.error.FieldErrors.Constraint;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;
import tools.jackson.databind.JsonNode;

/**
 * Strict validation of an evaluation-request body. Unknown properties, wrong types, values outside
 * the closed catalogues and over-long text are refused with field names and constraint codes only:
 * a value is never echoed. The honeypot is handled before this runs. Properties that would carry
 * employee data, payroll files, compensation, banking details, passwords or government identifiers
 * are not in the contract and are therefore refused as unknown.
 */
final class EvaluationRequestParser {

  /** The only accepted properties (the hidden honeypot included). */
  static final Set<String> PROPERTIES =
      Set.of(
          "intent",
          "contactName",
          "workEmail",
          "organization",
          "operatingCountry",
          "workforceBand",
          "interests",
          "message",
          "acknowledgment",
          "privacyNoticeVersion",
          "consentVersion",
          "locale",
          "faxNumber");

  private static final Pattern EMAIL =
      Pattern.compile("^[A-Za-z0-9._%+'-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$");
  private static final Set<String> LANGUAGES = Set.of("en", "fr");

  private final List<Map<String, String>> fields = new ArrayList<>();
  private boolean acknowledged;

  private EvaluationRequestParser() {}

  /**
   * Validates a parsed JSON object.
   *
   * @param root the parsed body
   * @return the validated request
   * @throws ApiException {@link ErrorCode#EVALUATION_REQUEST_INVALID} or {@link
   *     ErrorCode#EVALUATION_REQUEST_CONSENT_REQUIRED}
   */
  static EvaluationRequest parse(JsonNode root) {
    return new EvaluationRequestParser().run(root);
  }

  private EvaluationRequest run(JsonNode root) {
    if (root == null || !root.isObject()) {
      add("body", Constraint.FORMAT);
      throw invalid();
    }
    for (String name : root.propertyNames()) {
      if (!PROPERTIES.contains(name)) {
        add("body", Constraint.UNKNOWN_PROPERTY);
        break;
      }
    }
    Intent intent = enumValue(root, "intent", Intent.class);
    String contactName = text(root, "contactName", 2, 150, true, false);
    String email = email(root);
    String organization = text(root, "organization", 2, 200, true, false);
    String country = country(root);
    WorkforceBand band = enumValue(root, "workforceBand", WorkforceBand.class);
    List<Interest> interests = interests(root);
    String message = text(root, "message", 0, 1000, false, true);
    String notice = member(root, "privacyNoticeVersion", EvaluationConsentVersions.PRIVACY_NOTICE);
    String consent = member(root, "consentVersion", EvaluationConsentVersions.CONSENT);
    String locale = locale(root);
    acknowledgment(root);
    if (!fields.isEmpty()) {
      throw invalid();
    }
    if (!acknowledged) {
      throw new ApiException(ErrorCode.EVALUATION_REQUEST_CONSENT_REQUIRED, Map.of());
    }
    return new EvaluationRequest(
        intent,
        contactName,
        email,
        organization,
        country,
        band,
        interests,
        message,
        notice,
        consent,
        locale);
  }

  private ApiException invalid() {
    return new ApiException(
        ErrorCode.EVALUATION_REQUEST_INVALID, Map.of("fields", List.copyOf(fields)));
  }

  private void add(String field, Constraint constraint) {
    fields.add(Map.of("field", field, "constraint", constraint.name()));
  }

  private String text(
      JsonNode root, String name, int min, int max, boolean required, boolean multiline) {
    JsonNode node = root.get(name);
    if (node == null || node.isNull()) {
      if (required) {
        add(name, Constraint.REQUIRED);
      }
      return null;
    }
    if (!node.isString()) {
      add(name, Constraint.FORMAT);
      return null;
    }
    String value = node.asString().strip();
    if (value.isEmpty() && !required) {
      return null;
    }
    if (value.length() < min || value.length() > max) {
      add(name, Constraint.LENGTH);
      return null;
    }
    boolean control =
        value
            .chars()
            .anyMatch(
                c ->
                    Character.isISOControl(c)
                        && !(multiline && (c == '\n' || c == '\r' || c == '\t')));
    if (control) {
      add(name, Constraint.FORMAT);
      return null;
    }
    return value;
  }

  private String email(JsonNode root) {
    String value = text(root, "workEmail", 3, 254, true, false);
    if (value != null && !EMAIL.matcher(value).matches()) {
      add("workEmail", Constraint.FORMAT);
      return null;
    }
    return value;
  }

  private String country(JsonNode root) {
    JsonNode node = root.get("operatingCountry");
    if (node == null || node.isNull()) {
      add("operatingCountry", Constraint.REQUIRED);
      return null;
    }
    if (!node.isString() || !PartnerCountries.contains(node.asString())) {
      add("operatingCountry", Constraint.FORMAT);
      return null;
    }
    return node.asString();
  }

  private String member(JsonNode root, String name, String expected) {
    JsonNode node = root.get(name);
    if (node == null || node.isNull()) {
      add(name, Constraint.REQUIRED);
      return null;
    }
    if (!node.isString() || !expected.equals(node.asString())) {
      add(name, Constraint.FORMAT);
      return null;
    }
    return expected;
  }

  private String locale(JsonNode root) {
    JsonNode node = root.get("locale");
    if (node == null || node.isNull()) {
      add("locale", Constraint.REQUIRED);
      return null;
    }
    if (!node.isString() || !LANGUAGES.contains(node.asString())) {
      add("locale", Constraint.FORMAT);
      return null;
    }
    return node.asString();
  }

  private <E extends Enum<E>> E enumValue(JsonNode root, String name, Class<E> type) {
    JsonNode node = root.get(name);
    if (node == null || node.isNull()) {
      add(name, Constraint.REQUIRED);
      return null;
    }
    E value = node.isString() ? EvaluationDomain.parse(type, node.asString()) : null;
    if (value == null) {
      add(name, Constraint.FORMAT);
    }
    return value;
  }

  private List<Interest> interests(JsonNode root) {
    JsonNode node = root.get("interests");
    if (node == null || node.isNull()) {
      add("interests", Constraint.REQUIRED);
      return List.of();
    }
    if (!node.isArray() || node.size() < 1 || node.size() > Interest.values().length) {
      add("interests", node.isArray() ? Constraint.LENGTH : Constraint.FORMAT);
      return List.of();
    }
    List<Interest> values = new ArrayList<>();
    for (JsonNode item : node) {
      Interest value =
          item.isString() ? EvaluationDomain.parse(Interest.class, item.asString()) : null;
      if (value == null) {
        add("interests", Constraint.FORMAT);
        return List.of();
      }
      if (values.contains(value)) {
        add("interests", Constraint.DUPLICATE);
        return List.of();
      }
      values.add(value);
    }
    return values;
  }

  private void acknowledgment(JsonNode root) {
    JsonNode node = root.get("acknowledgment");
    if (node == null || node.isNull()) {
      add("acknowledgment", Constraint.REQUIRED);
    } else if (!node.isBoolean()) {
      add("acknowledgment", Constraint.FORMAT);
    } else {
      acknowledged = node.booleanValue();
    }
  }
}
