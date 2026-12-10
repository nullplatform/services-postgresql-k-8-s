{
  "name": "Describe database",
  "slug": "describe-database",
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
      "required": [],
      "uiSchema": {
        "type": "VerticalLayout",
        "elements": []
      },
      "properties": {},
      "additionalProperties": false
    },
    "values": {}
  },
  "results": {
    "schema": {},
    "values": {}
  }
}
