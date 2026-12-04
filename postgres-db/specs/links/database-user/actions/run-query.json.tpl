{
  "name": "Run query",
  "slug": "run-query",
  "type": "custom",
  "annotations": {},
  "retryable": false,
  "parallelize": true,
  "parameters": {
    "schema": {
      "type": "object",
      "$schema": "http://json-schema.org/draft-07/schema#",
      "required": [
        "sql",
        "reply_key"
      ],
      "uiSchema": {
        "type": "VerticalLayout",
        "elements": [
          {
            "type": "Control",
            "scope": "#/properties/sql",
            "options": {
              "multi": true
            }
          },
          {
            "type": "Control",
            "scope": "#/properties/limit"
          },
          {
            "type": "Control",
            "scope": "#/properties/reply_key"
          }
        ]
      },
      "properties": {
        "sql": {
          "type": "string",
          "title": "SQL",
          "minLength": 1,
          "maxLength": 20000,
          "description": "One statement that reads (SELECT, WITH, SHOW, EXPLAIN…). It runs on the link's database in a read-only transaction; a statement that writes is refused and runs only as the link's run-statement action."
        },
        "limit": {
          "type": "integer",
          "title": "Row limit",
          "minimum": 1,
          "maximum": 1000,
          "default": 200,
          "description": "How many rows the answer holds at most."
        },
        "reply_key": {
          "type": "string",
          "title": "Reply key",
          "pattern": "^[A-Za-z0-9_-]{43}$",
          "description": "The X25519 public key (base64url, no padding) the explorer made for this one action: the result is sealed to it. A public key, not a secret."
        }
      },
      "additionalProperties": false
    },
    "values": {}
  },
  "results": {
    "schema": {
      "type": "object",
      "required": [],
      "additionalProperties": false,
      "properties": {
        "claim": {
          "type": "string",
          "title": "Claim",
          "description": "The worker run that took the action (a random id): only the run whose claim is still stored reports its result."
        },
        "sealed": {
          "type": "object",
          "title": "Sealed result",
          "description": "The result (or the error, with the database's own words) encrypted to the reply_key of the browser tab that asked: X25519 + HKDF-SHA256 + AES-256-GCM, v1. Only that tab can open it.",
          "required": [
            "v",
            "epk",
            "iv",
            "ct"
          ],
          "additionalProperties": false,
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
          }
        },
        "error": {
          "type": "object",
          "title": "Error",
          "description": "Only the worker's code. The message, and the database's words, are in the sealed result.",
          "required": [
            "code"
          ],
          "additionalProperties": false,
          "properties": {
            "code": {
              "type": "string"
            }
          }
        }
      }
    },
    "values": {}
  }
}
