package com.divalhr.core.integrations.evaluation;

/** Closed catalogues of the evaluation request (LAUNCH-003, ADR 0050). */
public final class EvaluationDomain {

  private EvaluationDomain() {}

  /** What the visitor asked for; the call to action that led to the form. */
  public enum Intent {
    /** A free, no-cost business and readiness conversation. */
    EVALUATION,
    /** A demonstration. */
    DEMO,
    /** The availability of DivalHR in the visitor's country. */
    AVAILABILITY
  }

  /** Approximate size of the workforce. */
  public enum WorkforceBand {
    /** Fewer than 50 people. */
    UNDER_50,
    /** 50 to 199 people. */
    FROM_50_TO_199,
    /** 200 to 999 people. */
    FROM_200_TO_999,
    /** 1,000 people or more. */
    FROM_1000
  }

  /** Areas of interest. */
  public enum Interest {
    /** Core HR. */
    CORE_HR,
    /** Leave and scheduling. */
    LEAVE_SCHEDULING,
    /** Attendance and time. */
    ATTENDANCE_TIME,
    /** Payroll preparation. */
    PAYROLL,
    /** Employee services. */
    EMPLOYEE_SERVICES,
    /** Security and privacy. */
    SECURITY_PRIVACY
  }

  /**
   * Parses an exact constant name.
   *
   * @param type enum type
   * @param raw candidate text
   * @param <E> enum type
   * @return the constant, or {@code null}
   */
  public static <E extends Enum<E>> E parse(Class<E> type, String raw) {
    if (raw == null) {
      return null;
    }
    for (E constant : type.getEnumConstants()) {
      if (constant.name().equals(raw)) {
        return constant;
      }
    }
    return null;
  }
}
