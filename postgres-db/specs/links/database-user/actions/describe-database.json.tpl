{
  "name": "Describe database",
  "slug": "describe-database",
  "type": "custom",
  "annotations": {
    "execution": "ephemeral",
    "timeout_ms": 20000
  },
  "retryable": false,
  "parallelize": true,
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
