// Generated from services/web-admin/openapi-public.json by server/scripts/gen-public-spec.mjs. Do not edit.
/* eslint-disable */
export const PUBLIC_SPEC: Record<string, any> = {
  "openapi": "3.1.0",
  "info": {
    "title": "ZenConnect public API",
    "version": "1.0.0",
    "summary": "Create and follow callback requests from your own systems; receive signed webhooks.",
    "description": "The public API lets your own systems work with ZenConnect: a web form, a CRM or a script can ask for a customer to be called back, and your systems get signed webhooks when things happen.\n\n**Base address.** Every path below starts with `/api/public/v1` on your ZenConnect server, for example `https://zenconnect.example.com/api/public/v1/callbacks`.\n\n**API keys.** A company administrator or developer creates a key in the console under Integrations, API keys, and picks its scopes and its limit per minute. The key is shown once. Send it on every request:\n\n```\nAuthorization: Bearer zck_<prefix>_<secret>\n```\n\nA key only reaches its own company. A revoked or expired key stops working within 60 seconds. The console shows when each key was last used.\n\n**Scopes.** `callbacks:read` reads callback requests; `callbacks:write` creates and cancels them (and also reads).\n\n**Rate limits.** Each key has its own limit per minute (120 unless the administrator set another). Every answer carries `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset`. Over the limit the answer is 429 with `Retry-After` in seconds.\n\n**Errors.** Errors are RFC 9457 problem documents (`application/problem+json`) with a stable `code`, and `errors` listing each field that needs attention.\n\n**Versions.** The version is in the path (`/v1`). Within v1, fields and endpoints are only added, never removed or changed in meaning, so ignore fields you do not know. A breaking change becomes `/v2`, and v1 keeps working alongside it for at least 12 months. Every answer carries `ZenConnect-Api-Version: 1`.\n\n**Webhooks.** An administrator subscribes a URL to events under Integrations, Webhooks. Deliveries follow Standard Webhooks: headers `webhook-id`, `webhook-timestamp` and `webhook-signature`, where the signature is `v1,` and the base64 HMAC-SHA256 of `<webhook-id>.<webhook-timestamp>.<body>`, keyed with the base64-decoded part of the signing secret after `whsec_`. Check the signature and that the timestamp is within 5 minutes, and use `webhook-id` to ignore a delivery you already handled. Answer 2xx within 10 seconds; anything else is retried for 24 hours (after 10 s, 30 s, 2 min, 10 min, 30 min, then hourly). The events are listed under Webhooks below.\n\nChecking a signature in Node.js:\n\n```\nimport { createHmac, timingSafeEqual } from \"node:crypto\";\nfunction verify(secret, headers, body) {\n  const key = Buffer.from(secret.slice(\"whsec_\".length), \"base64\");\n  const id = headers[\"webhook-id\"], ts = headers[\"webhook-timestamp\"];\n  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;\n  const want = createHmac(\"sha256\", key).update(`${id}.${ts}.${body}`).digest();\n  return headers[\"webhook-signature\"].split(\" \").some((s) => {\n    const got = Buffer.from(s.replace(/^v1,/, \"\"), \"base64\");\n    return got.length === want.length && timingSafeEqual(got, want);\n  });\n}\n```\n\nChecking a signature in Python:\n\n```\nimport base64, hashlib, hmac, time\ndef verify(secret, headers, body: bytes) -> bool:\n    key = base64.b64decode(secret.removeprefix(\"whsec_\"))\n    msg_id, ts = headers[\"webhook-id\"], headers[\"webhook-timestamp\"]\n    if abs(time.time() - int(ts)) > 300:\n        return False\n    want = base64.b64encode(hmac.new(key, f\"{msg_id}.{ts}.\".encode() + body, hashlib.sha256).digest()).decode()\n    return any(hmac.compare_digest(s.removeprefix(\"v1,\"), want) for s in headers[\"webhook-signature\"].split())\n```"
  },
  "servers": [
    {
      "url": "/api/public/v1",
      "description": "This ZenConnect server"
    }
  ],
  "security": [
    {
      "apiKey": []
    }
  ],
  "tags": [
    {
      "name": "Keys",
      "description": "The key you are using."
    },
    {
      "name": "Callbacks",
      "description": "Ask for a customer to be called back, and follow the request."
    }
  ],
  "paths": {
    "/me": {
      "get": {
        "operationId": "getMe",
        "tags": [
          "Keys"
        ],
        "summary": "The key in use",
        "description": "Which company the key belongs to, its scopes and its limit. Needs no scope; handy to check a key works.",
        "responses": {
          "200": {
            "description": "The key",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/KeyInfo"
                }
              }
            },
            "headers": {
              "X-RateLimit-Limit": {
                "description": "Requests this key may make per minute",
                "schema": {
                  "type": "integer"
                }
              },
              "X-RateLimit-Remaining": {
                "description": "Requests left in the current minute",
                "schema": {
                  "type": "integer"
                }
              },
              "X-RateLimit-Reset": {
                "description": "Seconds until the current minute ends",
                "schema": {
                  "type": "integer"
                }
              }
            }
          },
          "401": {
            "$ref": "#/components/responses/Unauthorized"
          },
          "429": {
            "$ref": "#/components/responses/RateLimited"
          }
        }
      }
    },
    "/callbacks": {
      "post": {
        "operationId": "createCallback",
        "tags": [
          "Callbacks"
        ],
        "summary": "Ask for a callback",
        "description": "Records a request to call a customer back and sends the `callback.requested` webhook. Send `external_ref` (your own id for the request) to make a retry safe: the same `external_ref` returns the first request with status 200 instead of creating another. Scope `callbacks:write`.",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/CallbackCreate"
              },
              "example": {
                "phone": "+999555010203",
                "name": "Sample Customer",
                "queue_number": "8001",
                "note": "Asked about order ZC100004",
                "external_ref": "form-2041"
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "The request already made with this external_ref",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Callback"
                }
              }
            },
            "headers": {
              "X-RateLimit-Limit": {
                "description": "Requests this key may make per minute",
                "schema": {
                  "type": "integer"
                }
              },
              "X-RateLimit-Remaining": {
                "description": "Requests left in the current minute",
                "schema": {
                  "type": "integer"
                }
              },
              "X-RateLimit-Reset": {
                "description": "Seconds until the current minute ends",
                "schema": {
                  "type": "integer"
                }
              }
            }
          },
          "201": {
            "description": "Created",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Callback"
                }
              }
            },
            "headers": {
              "X-RateLimit-Limit": {
                "description": "Requests this key may make per minute",
                "schema": {
                  "type": "integer"
                }
              },
              "X-RateLimit-Remaining": {
                "description": "Requests left in the current minute",
                "schema": {
                  "type": "integer"
                }
              },
              "X-RateLimit-Reset": {
                "description": "Seconds until the current minute ends",
                "schema": {
                  "type": "integer"
                }
              }
            }
          },
          "401": {
            "$ref": "#/components/responses/Unauthorized"
          },
          "403": {
            "$ref": "#/components/responses/Forbidden"
          },
          "422": {
            "description": "A field needs attention (see errors)",
            "content": {
              "application/problem+json": {
                "schema": {
                  "$ref": "#/components/schemas/Problem"
                }
              }
            }
          },
          "429": {
            "$ref": "#/components/responses/RateLimited"
          }
        }
      },
      "get": {
        "operationId": "listCallbacks",
        "tags": [
          "Callbacks"
        ],
        "summary": "List callback requests, newest first",
        "description": "Scope `callbacks:read`.",
        "parameters": [
          {
            "name": "status",
            "in": "query",
            "schema": {
              "type": "string",
              "enum": [
                "requested",
                "cancelled",
                "completed"
              ]
            }
          },
          {
            "name": "limit",
            "in": "query",
            "schema": {
              "type": "integer",
              "minimum": 1,
              "maximum": 200,
              "default": 50
            }
          },
          {
            "name": "cursor",
            "in": "query",
            "description": "next_cursor from the previous page",
            "schema": {
              "type": "string"
            }
          }
        ],
        "responses": {
          "200": {
            "description": "A page of requests",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/CallbackList"
                }
              }
            },
            "headers": {
              "X-RateLimit-Limit": {
                "description": "Requests this key may make per minute",
                "schema": {
                  "type": "integer"
                }
              },
              "X-RateLimit-Remaining": {
                "description": "Requests left in the current minute",
                "schema": {
                  "type": "integer"
                }
              },
              "X-RateLimit-Reset": {
                "description": "Seconds until the current minute ends",
                "schema": {
                  "type": "integer"
                }
              }
            }
          },
          "401": {
            "$ref": "#/components/responses/Unauthorized"
          },
          "403": {
            "$ref": "#/components/responses/Forbidden"
          },
          "422": {
            "description": "A filter is not valid",
            "content": {
              "application/problem+json": {
                "schema": {
                  "$ref": "#/components/schemas/Problem"
                }
              }
            }
          },
          "429": {
            "$ref": "#/components/responses/RateLimited"
          }
        }
      }
    },
    "/callbacks/{callback_id}": {
      "get": {
        "operationId": "getCallback",
        "tags": [
          "Callbacks"
        ],
        "summary": "One callback request",
        "description": "Scope `callbacks:read`.",
        "parameters": [
          {
            "name": "callback_id",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string",
              "format": "uuid"
            }
          }
        ],
        "responses": {
          "200": {
            "description": "The request",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Callback"
                }
              }
            },
            "headers": {
              "X-RateLimit-Limit": {
                "description": "Requests this key may make per minute",
                "schema": {
                  "type": "integer"
                }
              },
              "X-RateLimit-Remaining": {
                "description": "Requests left in the current minute",
                "schema": {
                  "type": "integer"
                }
              },
              "X-RateLimit-Reset": {
                "description": "Seconds until the current minute ends",
                "schema": {
                  "type": "integer"
                }
              }
            }
          },
          "401": {
            "$ref": "#/components/responses/Unauthorized"
          },
          "403": {
            "$ref": "#/components/responses/Forbidden"
          },
          "404": {
            "description": "No such request for this company",
            "content": {
              "application/problem+json": {
                "schema": {
                  "$ref": "#/components/schemas/Problem"
                }
              }
            }
          },
          "429": {
            "$ref": "#/components/responses/RateLimited"
          }
        }
      }
    },
    "/callbacks/{callback_id}/cancel": {
      "post": {
        "operationId": "cancelCallback",
        "tags": [
          "Callbacks"
        ],
        "summary": "Cancel a callback request",
        "description": "Cancels a request that is still waiting and sends the `callback.cancelled` webhook. Cancelling again returns the cancelled request. Scope `callbacks:write`.",
        "parameters": [
          {
            "name": "callback_id",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string",
              "format": "uuid"
            }
          }
        ],
        "responses": {
          "200": {
            "description": "The cancelled request",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Callback"
                }
              }
            },
            "headers": {
              "X-RateLimit-Limit": {
                "description": "Requests this key may make per minute",
                "schema": {
                  "type": "integer"
                }
              },
              "X-RateLimit-Remaining": {
                "description": "Requests left in the current minute",
                "schema": {
                  "type": "integer"
                }
              },
              "X-RateLimit-Reset": {
                "description": "Seconds until the current minute ends",
                "schema": {
                  "type": "integer"
                }
              }
            }
          },
          "401": {
            "$ref": "#/components/responses/Unauthorized"
          },
          "403": {
            "$ref": "#/components/responses/Forbidden"
          },
          "404": {
            "description": "No such request for this company",
            "content": {
              "application/problem+json": {
                "schema": {
                  "$ref": "#/components/schemas/Problem"
                }
              }
            }
          },
          "409": {
            "description": "The callback already happened (status completed)",
            "content": {
              "application/problem+json": {
                "schema": {
                  "$ref": "#/components/schemas/Problem"
                }
              }
            }
          },
          "429": {
            "$ref": "#/components/responses/RateLimited"
          }
        }
      }
    }
  },
  "webhooks": {
    "callback.requested": {
      "post": {
        "summary": "A callback was requested",
        "description": "Sent when a callback request is created through this API.",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/CallbackEvent"
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "Any 2xx answer means received"
          }
        },
        "operationId": "on_callback_requested"
      }
    },
    "callback.cancelled": {
      "post": {
        "summary": "A callback request was cancelled",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/CallbackEvent"
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "Any 2xx answer means received"
          }
        },
        "operationId": "on_callback_cancelled"
      }
    },
    "call.started": {
      "post": {
        "summary": "A call started",
        "description": "Also call.answered and call.ended, with the call's numbers, extensions and, when it ended, its duration.",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/Event"
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "Any 2xx answer means received"
          }
        },
        "operationId": "on_call_started"
      }
    },
    "integration.write.queued": {
      "post": {
        "summary": "An AI agent's change waits for a system that is down",
        "description": "Also integration.write.completed when it was sent and integration.write.failed when a person must follow up.",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/Event"
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "Any 2xx answer means received"
          }
        },
        "operationId": "on_integration_write_queued"
      }
    },
    "webhook.test": {
      "post": {
        "summary": "A test sent from the console",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/Event"
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "Any 2xx answer means received"
          }
        },
        "operationId": "on_webhook_test"
      }
    }
  },
  "components": {
    "securitySchemes": {
      "apiKey": {
        "type": "http",
        "scheme": "bearer",
        "bearerFormat": "zck_<prefix>_<secret>",
        "description": "An API key from Integrations, API keys in the console."
      }
    },
    "responses": {
      "Unauthorized": {
        "description": "No key, or the key is not valid, revoked or expired",
        "content": {
          "application/problem+json": {
            "schema": {
              "$ref": "#/components/schemas/Problem"
            }
          }
        },
        "headers": {
          "WWW-Authenticate": {
            "schema": {
              "type": "string"
            }
          }
        }
      },
      "Forbidden": {
        "description": "The key does not have the scope this needs",
        "content": {
          "application/problem+json": {
            "schema": {
              "$ref": "#/components/schemas/Problem"
            }
          }
        }
      },
      "RateLimited": {
        "description": "Over the key's limit per minute",
        "content": {
          "application/problem+json": {
            "schema": {
              "$ref": "#/components/schemas/Problem"
            }
          }
        },
        "headers": {
          "Retry-After": {
            "description": "Seconds to wait",
            "schema": {
              "type": "integer"
            }
          }
        }
      }
    },
    "schemas": {
      "Problem": {
        "type": "object",
        "required": [
          "type",
          "title",
          "status",
          "code"
        ],
        "properties": {
          "type": {
            "type": "string"
          },
          "title": {
            "type": "string"
          },
          "status": {
            "type": "integer"
          },
          "code": {
            "type": "string"
          },
          "detail": {
            "type": "string"
          },
          "errors": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "field": {
                  "type": "string"
                },
                "message": {
                  "type": "string"
                }
              }
            }
          }
        }
      },
      "KeyInfo": {
        "type": "object",
        "required": [
          "key_id",
          "company_id",
          "scopes",
          "rate_per_minute",
          "api_version"
        ],
        "properties": {
          "key_id": {
            "type": "string",
            "format": "uuid"
          },
          "company_id": {
            "type": "string",
            "format": "uuid"
          },
          "scopes": {
            "type": "array",
            "items": {
              "type": "string"
            }
          },
          "rate_per_minute": {
            "type": "integer"
          },
          "api_version": {
            "type": "string"
          }
        }
      },
      "CallbackCreate": {
        "type": "object",
        "required": [
          "phone"
        ],
        "additionalProperties": false,
        "properties": {
          "phone": {
            "type": "string",
            "pattern": "^\\+[0-9]{6,15}$",
            "description": "Number to call, in international format"
          },
          "name": {
            "type": "string",
            "maxLength": 80
          },
          "queue_number": {
            "type": "string",
            "pattern": "^[0-9]{2,8}$",
            "description": "Queue that should make the call (its number)"
          },
          "note": {
            "type": "string",
            "maxLength": 500,
            "description": "What the customer needs, for the agent"
          },
          "not_before": {
            "type": "string",
            "format": "date-time",
            "description": "Do not call before this time"
          },
          "external_ref": {
            "type": "string",
            "minLength": 1,
            "maxLength": 100,
            "description": "Your own id for the request; makes retries safe"
          }
        }
      },
      "Callback": {
        "type": "object",
        "required": [
          "id",
          "phone",
          "status",
          "created_at",
          "updated_at"
        ],
        "properties": {
          "id": {
            "type": "string",
            "format": "uuid"
          },
          "phone": {
            "type": "string"
          },
          "name": {
            "type": [
              "string",
              "null"
            ]
          },
          "queue_number": {
            "type": [
              "string",
              "null"
            ]
          },
          "note": {
            "type": [
              "string",
              "null"
            ]
          },
          "not_before": {
            "type": [
              "string",
              "null"
            ],
            "format": "date-time"
          },
          "external_ref": {
            "type": [
              "string",
              "null"
            ]
          },
          "status": {
            "type": "string",
            "enum": [
              "requested",
              "cancelled",
              "completed"
            ]
          },
          "created_at": {
            "type": "string",
            "format": "date-time"
          },
          "updated_at": {
            "type": "string",
            "format": "date-time"
          }
        }
      },
      "CallbackList": {
        "type": "object",
        "required": [
          "items",
          "next_cursor"
        ],
        "properties": {
          "items": {
            "type": "array",
            "items": {
              "$ref": "#/components/schemas/Callback"
            }
          },
          "next_cursor": {
            "type": [
              "string",
              "null"
            ]
          }
        }
      },
      "Event": {
        "type": "object",
        "required": [
          "specversion",
          "id",
          "type",
          "source",
          "time",
          "tenantid",
          "data"
        ],
        "description": "CloudEvents 1.0 envelope. `id` equals the webhook-id header.",
        "properties": {
          "specversion": {
            "type": "string",
            "const": "1.0"
          },
          "id": {
            "type": "string"
          },
          "type": {
            "type": "string",
            "description": "zc.<event>, for example zc.callback.requested"
          },
          "source": {
            "type": "string"
          },
          "time": {
            "type": "string",
            "format": "date-time"
          },
          "tenantid": {
            "type": "string",
            "format": "uuid",
            "description": "Your company id"
          },
          "data": {
            "type": "object"
          }
        }
      },
      "CallbackEvent": {
        "allOf": [
          {
            "$ref": "#/components/schemas/Event"
          },
          {
            "type": "object",
            "properties": {
              "data": {
                "type": "object",
                "properties": {
                  "callback_id": {
                    "type": "string",
                    "format": "uuid"
                  },
                  "phone": {
                    "type": "string"
                  },
                  "name": {
                    "type": [
                      "string",
                      "null"
                    ]
                  },
                  "queue_number": {
                    "type": [
                      "string",
                      "null"
                    ]
                  },
                  "note": {
                    "type": [
                      "string",
                      "null"
                    ]
                  },
                  "not_before": {
                    "type": [
                      "string",
                      "null"
                    ]
                  },
                  "external_ref": {
                    "type": [
                      "string",
                      "null"
                    ]
                  },
                  "status": {
                    "type": "string"
                  },
                  "source": {
                    "type": "string",
                    "const": "public_api"
                  }
                }
              }
            }
          }
        ]
      }
    }
  }
};
