package com.divalhr.core.integrations.evaluation;

import io.swagger.v3.oas.annotations.media.Schema;
import java.time.Instant;
import java.util.List;

/**
 * Request and response bodies of the evaluation-request API (LAUNCH-003). Property names equal the
 * design contract exactly ({@code ApiContractDriftTest}). Responses never carry an internal id.
 */
public final class EvaluationRequestBodies {

  private EvaluationRequestBodies() {}

  /**
   * Documentation shape of the anonymous submission body. The controller reads the raw bytes and
   * validates them strictly, so this type exists only to publish the schema.
   */
  @Schema(name = "EvaluationRequestSubmission")
  public record Submission(
      String intent,
      String contactName,
      String workEmail,
      String organization,
      String operatingCountry,
      String workforceBand,
      List<String> interests,
      String message,
      Boolean acknowledgment,
      String privacyNoticeVersion,
      String consentVersion,
      String locale,
      String faxNumber) {}

  /** The safe receipt of a submission. */
  @Schema(name = "EvaluationRequestReceipt")
  public record Receipt(String reference, Instant receivedAt, String status, String nextStep) {}
}
