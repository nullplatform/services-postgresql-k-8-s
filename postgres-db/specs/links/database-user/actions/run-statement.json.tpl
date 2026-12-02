{
  "name": "Run statement",
  "slug": "run-statement",
  "type": "custom",
  "annotations": {},
  "retryable": false,
  "parallelize": false,
  "parameters": {
    "schema": {
      "type": "object",
      "$schema": "http://json-schema.org/draft-07/schema#",
      "required": [
        "sql",
        "kind"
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
            "scope": "#/properties/kind"
          }
        ]
      },
      "properties": {
        "sql": {
          "type": "string",
          "title": "SQL",
          "minLength": 1,
          "maxLength": 20000,
          "description": "One statement that writes (INSERT, UPDATE, DELETE, CREATE, DROP\u2026). It runs on the link's database and is committed; an approval configured for link actions can gate it first."
        },
        "kind": {
          "type": "string",
          "title": "Kind",
          "enum": [
            "write",
            "destructive"
          ],
          "description": "write: only adds (INSERT, CREATE TABLE\u2026). destructive: changes or removes data (UPDATE, DELETE, DROP, TRUNCATE, ALTER\u2026), or acts on the server or other sessions (pg_terminate_backend, advisory locks, dblink\u2026). The worker checks it against the statement and refuses one that does not match, so an approval rule can rely on it."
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
      "properties": {
        "command": {
          "type": [
            "string",
            "null"
          ],
          "title": "Command"
        },
        "rows_affected": {
          "type": [
            "integer",
            "null"
          ],
          "title": "Rows affected"
        },
        "row_count": {
          "type": "integer",
          "title": "Rows returned",
          "description": "How many rows the statement answered with (RETURNING), counted up to 50; the rows themselves are not kept."
        },
        "truncated": {
          "type": "boolean",
          "title": "Truncated",
          "description": "The statement answered with more rows than were counted."
        },
        "elapsed_ms": {
          "type": "integer",
          "title": "Elapsed (ms)"
        },
        "error": {
          "type": "object",
          "title": "Error",
          "description": "The worker's code and its own message: what the database said is not kept, only its SQLSTATE and position."
        },
        "claim": {
          "type": "string",
          "title": "Claim",
          "description": "The worker run that took the action (a random id): the one that reads its own claim back runs it."
        }
      }
    },
    "values": {}
  }
}
