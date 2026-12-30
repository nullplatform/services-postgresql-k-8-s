{
  "name": "Describe health",
  "slug": "describe-health",
  "type": "custom",
  "annotations": {
    "execution": "sync",
    "persist_result": false,
    "timeout_ms": 20000
  },
  "retryable": false,
  "parallelize": true,
  "parameters": {
    "schema": {
      "type": "object",
      "$schema": "http://json-schema.org/draft-07/schema#",
      "required": [
        "scope"
      ],
      "uiSchema": {
        "type": "VerticalLayout",
        "elements": [
          {
            "type": "Control",
            "scope": "#/properties/scope"
          }
        ]
      },
      "properties": {
        "scope": {
          "type": "string",
          "title": "Scope",
          "enum": [
            "full",
            "locks"
          ],
          "description": "full: locks, tables, indexes, sizes and connections. locks: only which sessions wait and which ones they wait for. It reads the catalog and the statistics in a read-only transaction, never a table's rows."
        }
      },
      "additionalProperties": false
    },
    "values": {}
  },
  "results": {
    "schema": {
      "type": "object",
      "$schema": "http://json-schema.org/draft-07/schema#",
      "required": [
        "sealed"
      ],
      "properties": {
        "sealed": {
          "type": "object",
          "title": "Sealed result",
          "description": "The result (or the error, with its details) encrypted to the reply_key of the browser tab that asked: X25519 + HKDF-SHA256 + AES-256-GCM, v1. Only that tab can open it.",
          "required": [
            "v",
            "epk",
            "iv",
            "ct"
          ],
          "properties": {
            "v": {
              "type": "integer",
              "const": 1
            },
            "epk": {
              "type": "string",
              "pattern": "^[A-Za-z0-9_-]{43}$"
            },
            "iv": {
              "type": "string",
              "pattern": "^[A-Za-z0-9_-]{16}$"
            },
            "ct": {
              "type": "string",
              "pattern": "^[A-Za-z0-9_-]+$"
            }
          },
          "additionalProperties": false
        }
      },
      "additionalProperties": false
    },
    "values": {}
  }
}
