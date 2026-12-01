# OPS-PROD-003 (Issue #243): the cost guard of the controlled pilot. The budget and its notifications
# are free within the AWS Budgets allowance. The limit is the architect's ceiling for the projected
# monthly baseline; an actual spend of 80 percent, an actual spend of the limit or a forecast of the
# limit notifies the monitored operations address. The budget covers the whole account unless the
# account has activated the Environment cost-allocation tag and budget_filter_by_tag is set.

resource "aws_budgets_budget" "monthly" {
  name         = "${var.name_prefix}-monthly-cost"
  budget_type  = "COST"
  limit_amount = tostring(var.monthly_budget_usd)
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  dynamic "cost_filter" {
    for_each = var.budget_filter_by_tag ? [1] : []

    content {
      name   = "TagKeyValue"
      values = ["user:Environment$production"]
    }
  }

  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 80
    threshold_type             = "PERCENTAGE"
    notification_type          = "ACTUAL"
    subscriber_email_addresses = [var.alarm_email]
  }

  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 100
    threshold_type             = "PERCENTAGE"
    notification_type          = "ACTUAL"
    subscriber_email_addresses = [var.alarm_email]
  }

  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 100
    threshold_type             = "PERCENTAGE"
    notification_type          = "FORECASTED"
    subscriber_email_addresses = [var.alarm_email]
  }
}
