# The items this module exports: unique ids with the sql_ prefix, the fields of a
# checklist specification's items, and every item applying only to run-statement
# with kind destructive. The module has no provider: nothing reaches an API.
# Run with `tofu init -backend=false && tofu test`.

run "ids_are_unique_and_prefixed" {
  command = plan

  assert {
    condition     = length(distinct([for item in output.checklist_items : item.id])) == length(output.checklist_items)
    error_message = "every item id is unique"
  }
  assert {
    condition     = alltrue([for item in output.checklist_items : startswith(item.id, "sql_")])
    error_message = "every item id starts with sql_, so a concatenation with other services' items never clashes"
  }
  assert {
    condition     = [for item in output.checklist_items : item.id] == ["sql_where_clause", "sql_change_ticket", "sql_recovery_plan"]
    error_message = "by default the module exports the WHERE check, the change ticket and the recovery plan"
  }
}

run "items_have_the_item_fields" {
  command = plan

  assert {
    condition = alltrue([
      for item in output.checklist_items : alltrue([
        for field in ["id", "type", "behavior", "severity", "title", "description", "applies_when"] : contains(keys(item), field)
      ])
    ])
    error_message = "every item has id, type, behavior, severity, title, description and applies_when"
  }
  assert {
    condition     = alltrue([for item in output.checklist_items : can(regex("^[a-z][a-z0-9_]{0,63}$", item.id))])
    error_message = "an item id is a lowercase letter followed by up to 63 lowercase letters, digits or underscores"
  }
  assert {
    condition     = alltrue([for item in output.checklist_items : contains(["condition", "manual"], item.type) && item.behavior == "gate"])
    error_message = "every item is a condition or manual gate"
  }
  assert {
    condition     = alltrue([for item in output.checklist_items : contains(["critical", "major", "minor", "info"], item.severity)])
    error_message = "severity is critical, major, minor or info"
  }
  assert {
    condition     = alltrue([for item in output.checklist_items : item.type != "condition" || contains(keys(item), "query")])
    error_message = "a condition item has a query"
  }
  assert {
    condition     = length(regexall(":null", jsonencode(output.checklist_items))) == 0
    error_message = "no item sends a null field"
  }
}

run "every_item_applies_only_to_a_destructive_run_statement" {
  command = plan

  assert {
    condition     = alltrue([for item in output.checklist_items : item.applies_when["action_specification.slug"] == "run-statement"])
    error_message = "every item applies only to run-statement"
  }
  assert {
    condition     = alltrue([for item in output.checklist_items : item.applies_when["action.parameters.kind"] == "destructive"])
    error_message = "every item applies only to a statement of kind destructive"
  }
}

run "where_clause_checks_update_and_delete" {
  command = plan

  assert {
    condition = one([for item in output.checklist_items : item if item.id == "sql_where_clause"]) == {
      id          = "sql_where_clause"
      type        = "condition"
      behavior    = "gate"
      severity    = "critical"
      title       = "UPDATE and DELETE are limited by a WHERE"
      description = "An UPDATE or DELETE without a WHERE touches every row of the table. This is a hint read from the statement's text: it looks for UPDATE or DELETE anywhere in the statement, and for the word WHERE. A WHERE inside a comment or a string also counts."
      applies_when = {
        "action_specification.slug" = "run-statement"
        "action.parameters.kind"    = "destructive"
        "action.parameters.sql"     = { "$regex" = "\\b(update|delete)\\b", "$options" = "i" }
      }
      query = { "action.parameters.sql" = { "$regex" = "\\bwhere\\b", "$options" = "i" } }
    }
    error_message = "sql_where_clause applies to a statement with UPDATE or DELETE anywhere and passes when it has a WHERE"
  }
}

# The samples run the item's patterns with tofu's regex, with the "i" option as (?i). The patterns
# use only word boundaries, a group and an alternation.
run "where_clause_reads_the_words_anywhere" {
  command = plan

  assert {
    condition = alltrue([
      for sql in [
        "  update accounts set active = false",
        "-- cleanup\nDELETE FROM sessions",
        "WITH old AS (SELECT id FROM sessions) DELETE FROM sessions USING old",
      ] : length(regexall("(?i)${one([for item in output.checklist_items : item.applies_when["action.parameters.sql"]["$regex"] if item.id == "sql_where_clause"])}", sql)) > 0
    ])
    error_message = "sql_where_clause applies to an UPDATE or DELETE after a comment or a WITH"
  }
  assert {
    condition = alltrue([
      for sql in ["DROP TABLE updated_rows", "TRUNCATE deleted_rows"] :
      length(regexall("(?i)${one([for item in output.checklist_items : item.applies_when["action.parameters.sql"]["$regex"] if item.id == "sql_where_clause"])}", sql)) == 0
    ])
    error_message = "sql_where_clause does not apply to a word that only starts with update or delete"
  }
  assert {
    condition = [
      for sql in ["DELETE FROM sessions WHERE id = 1", "DELETE FROM sessions -- where", "DELETE FROM sessions", "DELETE FROM somewhere"] :
      length(regexall("(?i)${one([for item in output.checklist_items : item.query["action.parameters.sql"]["$regex"] if item.id == "sql_where_clause"])}", sql)) > 0
    ] == [true, true, false, false]
    error_message = "sql_where_clause passes on the word WHERE, also inside a comment, and not on a word that ends in where"
  }
}

run "manual_items_ask_for_a_ticket_and_a_recovery_plan" {
  command = plan

  assert {
    condition     = one([for item in output.checklist_items : item.inputs.schema.required if item.id == "sql_change_ticket"]) == ["ticket", "reason"]
    error_message = "sql_change_ticket asks for the ticket and the reason"
  }
  assert {
    condition     = one([for item in output.checklist_items : item.inputs.schema.properties.ticket.pattern if item.id == "sql_change_ticket"]) == "^[A-Z][A-Z0-9]+-[0-9]+$"
    error_message = "by default the ticket is a tracker key"
  }
  assert {
    condition     = one([for item in output.checklist_items : item.require_comment if item.id == "sql_recovery_plan"]) == true
    error_message = "sql_recovery_plan requires a comment"
  }
}

run "change_ticket_can_be_left_out" {
  command = plan

  variables {
    include_change_ticket = false
  }

  assert {
    condition     = [for item in output.checklist_items : item.id] == ["sql_where_clause", "sql_recovery_plan"]
    error_message = "without include_change_ticket the module exports the WHERE check and the recovery plan"
  }
}

run "change_ticket_pattern_can_be_dropped" {
  command = plan

  variables {
    change_ticket_pattern = null
  }

  assert {
    condition     = !contains(keys(one([for item in output.checklist_items : item.inputs.schema.properties.ticket if item.id == "sql_change_ticket"])), "pattern")
    error_message = "with a null pattern the ticket accepts any text"
  }
}

run "change_ticket_pattern_is_validated" {
  command = plan

  variables {
    change_ticket_pattern = "^(CHG[0-9]+"
  }

  expect_failures = [var.change_ticket_pattern]
}
