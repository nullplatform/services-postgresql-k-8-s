################################################################################
# postgres-db service — suggested approval checklist items
#
# An optional catalog of checklist items for the service's write actions (the
# query explorer's run-statement when its kind is destructive), in the item
# format of a checklist specification's definition.items. The service runs
# without it: a checklist is the organization's policy, so the organization
# picks the items it wants and composes its own checklist. The module creates
# nothing, no checklist specification and no approval action: an NRN holds one
# approval action per action and dimensions, evaluated by one checklist, so the
# organization's stack concatenates these items with other services' and its
# own and passes them to tofu-modules' nullplatform/approvals/checklist and
# nullplatform/approvals/action.
#
# Every id starts with "sql_" and every item applies only to run-statement with
# kind destructive, so the list can be concatenated with other services' items
# without a clash, and a statement of kind write matches none of them. The
# worker refuses a statement whose kind does not match it, so the kind is a
# field an approval can rely on.
################################################################################

locals {
  # What every item applies to: a run-statement that changes or removes data.
  destructive_statement = {
    "action_specification.slug" = "run-statement"
    "action.parameters.kind"    = "destructive"
  }

  where_clause = {
    id          = "sql_where_clause"
    type        = "condition"
    behavior    = "gate"
    severity    = "critical"
    title       = "UPDATE and DELETE are limited by a WHERE"
    description = "An UPDATE or DELETE without a WHERE touches every row of the table. This is a hint read from the statement's text: it looks for UPDATE or DELETE anywhere in the statement, and for the word WHERE. A WHERE inside a comment or a string also counts."
    applies_when = merge(local.destructive_statement, {
      "action.parameters.sql" = { "$regex" = "\\b(update|delete)\\b", "$options" = "i" }
    })
    query = {
      "action.parameters.sql" = { "$regex" = "\\bwhere\\b", "$options" = "i" }
    }
  }

  change_ticket = {
    id           = "sql_change_ticket"
    type         = "manual"
    behavior     = "gate"
    severity     = "major"
    title        = "Change ticket"
    description  = "The ticket that asks for this change, and why it is needed."
    applies_when = local.destructive_statement
    inputs = {
      schema = {
        type     = "object"
        required = ["ticket", "reason"]
        properties = {
          ticket = merge(
            { type = "string", title = "Ticket", description = "The id of the ticket in your tracker." },
            var.change_ticket_pattern == null ? {} : { pattern = var.change_ticket_pattern },
          )
          reason = { type = "string", title = "Why", minLength = 10 }
        }
      }
    }
  }

  recovery_plan = {
    id              = "sql_recovery_plan"
    type            = "manual"
    behavior        = "gate"
    severity        = "major"
    title           = "How the data is recovered"
    description     = "Say where the backup is or how to undo the change, or why losing it is acceptable."
    require_comment = true
    applies_when    = local.destructive_statement
  }

  checklist_items = [
    for item in [local.where_clause, local.change_ticket, local.recovery_plan] : item
    if item.id != local.change_ticket.id || var.include_change_ticket
  ]
}
