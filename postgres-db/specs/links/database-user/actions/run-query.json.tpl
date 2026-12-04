{
  "name": "Run query",
  "slug": "run-query",
  "type": "custom",
  "annotations": {},
  "retryable": false,
  "parallelize": true,
  "execution": {
    "mode": "ephemeral",
    "timeout_ms": 20000
  },
  "parameters": {
    "schema": {
      "type": "object",
      "$schema": "http://json-schema.org/draft-07/schema#",
      "required": [
        "sql"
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
        }
      },
      "additionalProperties": false
    },
    "values": {}
  },
  "results": {
    "schema": {},
    "values": {}
  }
}
