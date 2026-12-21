variable "include_change_ticket" {
  description = "Whether a destructive statement asks for a change ticket and the reason for the change (the sql_change_ticket item). Defaults to true."
  type        = bool
  default     = true
  nullable    = false
}

variable "change_ticket_pattern" {
  description = "Regular expression the change ticket's id must match. Defaults to a tracker key such as OPS-1234; null accepts any text."
  type        = string
  default     = "^[A-Z][A-Z0-9]+-[0-9]+$"

  validation {
    condition     = var.change_ticket_pattern == null || can(regexall(var.change_ticket_pattern, ""))
    error_message = "change_ticket_pattern must be a regular expression, or null."
  }
}
