package com.divalhr.core.integrations.evaluation;

import com.divalhr.core.integrations.evaluation.EvaluationDomain.Intent;
import com.divalhr.core.integrations.evaluation.EvaluationDomain.Interest;
import com.divalhr.core.integrations.evaluation.EvaluationDomain.WorkforceBand;
import java.util.List;

/**
 * A validated, trimmed evaluation request (LAUNCH-003). Every value is a visitor assertion. Its
 * {@link #toString()} is deliberately opaque so a stray log line can never carry contact data or
 * the message.
 *
 * @param intent what was asked for
 * @param contactName contact person (confidential)
 * @param workEmail work e-mail (confidential)
 * @param organization organization (confidential)
 * @param operatingCountry ISO country
 * @param workforceBand approximate workforce size
 * @param interests areas of interest
 * @param message optional short message (confidential) or {@code null}
 * @param privacyNoticeVersion accepted privacy notice version
 * @param consentVersion accepted consent version
 * @param locale submission locale
 */
public record EvaluationRequest(
    Intent intent,
    String contactName,
    String workEmail,
    String organization,
    String operatingCountry,
    WorkforceBand workforceBand,
    List<Interest> interests,
    String message,
    String privacyNoticeVersion,
    String consentVersion,
    String locale) {

  /** Copies the list defensively. */
  public EvaluationRequest {
    interests = List.copyOf(interests);
  }

  /**
   * The canonical text of the request, used only to fingerprint it for idempotency.
   *
   * @return canonical text (never logged)
   */
  String canonical() {
    StringBuilder text = new StringBuilder();
    text.append(intent).append('\n');
    text.append(contactName).append('\n');
    text.append(workEmail).append('\n');
    text.append(organization).append('\n');
    text.append(operatingCountry).append('\n');
    text.append(workforceBand).append('\n');
    interests.stream().map(Enum::name).sorted().forEach(name -> text.append(name).append(','));
    text.append('\n').append(message == null ? "" : message).append('\n');
    text.append(privacyNoticeVersion).append('\n').append(consentVersion).append('\n');
    text.append(locale);
    return text.toString();
  }

  @Override
  public String toString() {
    return "EvaluationRequest[redacted]";
  }
}
