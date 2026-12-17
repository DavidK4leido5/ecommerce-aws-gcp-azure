# Optional monthly cost budget (account-wide COST budget, no tag filter because
# cost allocation tags must be activated separately). Created only when
# enable_budget = true AND budget_alert_email is non-empty AND
# budget_limit_usd > 0. A limit of "0" disables budget creation (useful to keep
# the email setting while opting out); AWS Budgets requires a positive limit.
#
# Full-stack demo estimate is roughly USD 150-155/month on-demand at baseline, up to ~190-195 fully scaled out (see README);
# the default 100 USD budget with 80% actual / 100% forecasted alerts gives an
# early warning. Adjust budget_limit_usd as needed.

locals {
  budget_enabled = var.enable_budget && var.budget_alert_email != "" && tonumber(var.budget_limit_usd) > 0
}

resource "aws_budgets_budget" "monthly" {
  count = local.budget_enabled ? 1 : 0

  name         = "${local.name_prefix}-monthly-budget"
  budget_type  = "COST"
  limit_amount = var.budget_limit_usd
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  dynamic "notification" {
    for_each = [
      {
        comparison_operator = "GREATER_THAN"
        threshold           = "80"
        threshold_type      = "PERCENTAGE"
        notification_type   = "ACTUAL"
      },
      {
        comparison_operator = "GREATER_THAN"
        threshold           = "100"
        threshold_type      = "PERCENTAGE"
        notification_type   = "FORECASTED"
      },
    ]

    content {
      comparison_operator        = notification.value.comparison_operator
      threshold                  = notification.value.threshold
      threshold_type             = notification.value.threshold_type
      notification_type          = notification.value.notification_type
      subscriber_email_addresses = [var.budget_alert_email]
    }
  }
}
