package com.divalhr.core.integrations.evaluation;

/**
 * The only privacy-notice and consent identifiers an evaluation request may record (LAUNCH-003, ADR
 * 0050). They are stable semantic identifiers for the exact bilingual notice the web form displays,
 * not dates: changing the displayed wording requires a new identifier here, in the contract, in the
 * web constants and in the database constraint. Any other client-supplied value is refused, never
 * recorded.
 */
public final class EvaluationConsentVersions {

  /** The privacy notice shown beside the evaluation form. */
  public static final String PRIVACY_NOTICE = "EVALUATION-PRIVACY-1";

  /** The acknowledgment the visitor ticks before submitting. */
  public static final String CONSENT = "EVALUATION-REQUEST-CONSENT-1";

  private EvaluationConsentVersions() {}
}
