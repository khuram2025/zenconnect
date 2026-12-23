// Generated from services/web-admin/openapi-public.json by server/scripts/gen-public-spec.mjs. Do not edit.
/* eslint-disable */
export const PUBLIC_SPEC: Record<string, any> = {
  "openapi": "3.1.0",
  "info": {
    "title": "ZenConnect public API",
    "version": "1.1.0",
    "summary": "Read people, queues and calls, ask for callbacks and receive signed webhooks, from your own systems.",
    "description": "The public API lets your own systems work with ZenConnect: a web form, a CRM or a script can look up people, queues and calls, ask for a customer to be called back, and get signed webhooks when things happen.\n\n**Base address.** Every path below starts with `/api/public/v1` on your ZenConnect server, for example `https://zenconnect.example.com/api/public/v1/callbacks`.\n\n**API keys.** A company administrator or developer creates a key in the console under Integrations, API keys, and picks its scopes and its limit per minute. The key is shown once. Send it on every request:\n\n```\nAuthorization: Bearer zck_<prefix>_<secret>\n```\n\nA key only reaches its own company. A revoked or expired key stops working within 60 seconds. The console shows when each key was last used.\n\n**Scopes.** Give a key only what its system needs:\n\n- `directory:read` reads people and their extensions\n- `queues:read` reads queues and their live figures\n- `calls:read` reads the call list, with callers' numbers, and call totals\n- `callbacks:read` reads callback requests; `callbacks:write` creates and cancels them (and also reads)\n- `directory:write` is for directory sync (SCIM 2.0), a separate address described in the administrator guide\n\n**Lists.** Long lists come in pages. Send `limit` (1 to 200, 50 without it) and, for the next page, `cursor` with the `next_cursor` of the page you have. The last page has `next_cursor` null.\n\n**Times** are ISO 8601 with a zone, for example `2027-01-31T08:00:00Z`; answers are in UTC. Phone numbers are given as the phone system saw them: an outside number usually starts with `+`, an extension is 3 to 6 digits.\n\n**Rate limits.** Each key has its own limit per minute (120 unless the administrator set another). Every answer carries `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset`. Over the limit the answer is 429 with `Retry-After` in seconds.\n\n**Errors.** Errors are RFC 9457 problem documents (`application/problem+json`) with a stable `code`, and `errors` listing each field that needs attention.\n\n**Versions.** The version is in the path (`/v1`). Within v1, fields and endpoints are only added, never removed or changed in meaning, so ignore fields you do not know. A breaking change becomes `/v2`, and v1 keeps working alongside it for at least 12 months. Every answer carries `ZenConnect-Api-Version: 1`.\n\n**Outside AI tools.** An AI assistant can use ZenConnect through the open Model Context Protocol (MCP) at `/api/public/mcp`. It needs its own key, which an administrator makes by approving the tool under Integrations, API & webhooks; the keys above do not work there and its key does not work here. An AI tool that takes no key can sign in with OAuth, where the administrator allows it.\n\n**Webhooks.** An administrator subscribes a URL to events under Integrations, Webhooks. Deliveries follow Standard Webhooks: headers `webhook-id`, `webhook-timestamp` and `webhook-signature`, where the signature is `v1,` and the base64 HMAC-SHA256 of `<webhook-id>.<webhook-timestamp>.<body>`, keyed with the base64-decoded part of the signing secret after `whsec_`. Check the signature and that the timestamp is within 5 minutes, and use `webhook-id` to ignore a delivery you already handled. Answer 2xx within 10 seconds; anything else is retried for 24 hours (after 10 s, 30 s, 2 min, 10 min, 30 min, then hourly). The events are listed under Webhooks below.\n\nChecking a signature in Node.js:\n\n```\nimport { createHmac, timingSafeEqual } from \"node:crypto\";\nfunction verify(secret, headers, body) {\n  const key = Buffer.from(secret.slice(\"whsec_\".length), \"base64\");\n  const id = headers[\"webhook-id\"], ts = headers[\"webhook-timestamp\"];\n  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;\n  const want = createHmac(\"sha256\", key).update(`${id}.${ts}.${body}`).digest();\n  return headers[\"webhook-signature\"].split(\" \").some((s) => {\n    const got = Buffer.from(s.replace(/^v1,/, \"\"), \"base64\");\n    return got.length === want.length && timingSafeEqual(got, want);\n  });\n}\n```\n\nChecking a signature in Python:\n\n```\nimport base64, hashlib, hmac, time\ndef verify(secret, headers, body: bytes) -> bool:\n    key = base64.b64decode(secret.removeprefix(\"whsec_\"))\n    msg_id, ts = headers[\"webhook-id\"], headers[\"webhook-timestamp\"]\n    if abs(time.time() - int(ts)) > 300:\n        return False\n    want = base64.b64encode(hmac.new(key, f\"{msg_id}.{ts}.\".encode() + body, hashlib.sha256).digest()).decode()\n    return any(hmac.compare_digest(s.removeprefix(\"v1,\"), want) for s in headers[\"webhook-signature\"].split())\n```"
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
      "name": "People",
      "description": "The company's people and extensions."
    },
    {
      "name": "Queues",
      "description": "Queues and what is happening in them now."
    },
    {
      "name": "Calls",
      "description": "Calls that have ended, and totals."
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
    "/people": {
      "get": {
        "operationId": "listPeople",
        "tags": [
          "People"
        ],
        "summary": "List people and their extensions",
        "description": "By extension, lowest first. People marked hidden in the company directory are left out. Scope `directory:read`.",
        "parameters": [
          {
            "name": "q",
            "in": "query",
            "description": "The start of an extension, or part of a name or e-mail address",
            "schema": {
              "type": "string",
              "maxLength": 60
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
            "description": "A page of people",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/PersonList"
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
            "description": "A filter is not valid (see errors)",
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
    "/people/{extension}": {
      "get": {
        "operationId": "getPerson",
        "tags": [
          "People"
        ],
        "summary": "One extension",
        "description": "Scope `directory:read`.",
        "parameters": [
          {
            "name": "extension",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string"
            }
          }
        ],
        "responses": {
          "200": {
            "description": "The extension and who has it",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Person"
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
            "description": "No such extension, or its owner is hidden",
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
    "/queues": {
      "get": {
        "operationId": "listQueues",
        "tags": [
          "Queues"
        ],
        "summary": "List queues with their live figures",
        "description": "`live` holds the figures at this moment, and is null while the queue service cannot be reached. Asking more than once every 2 seconds gives the same figures. Scope `queues:read`.",
        "responses": {
          "200": {
            "description": "Every queue",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/QueueList"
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
          "429": {
            "$ref": "#/components/responses/RateLimited"
          }
        }
      }
    },
    "/queues/{queue_number}": {
      "get": {
        "operationId": "getQueue",
        "tags": [
          "Queues"
        ],
        "summary": "One queue with its live figures",
        "description": "Scope `queues:read`.",
        "parameters": [
          {
            "name": "queue_number",
            "in": "path",
            "required": true,
            "schema": {
              "type": "string"
            }
          }
        ],
        "responses": {
          "200": {
            "description": "The queue",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Queue"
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
            "description": "No queue has this number",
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
    "/calls": {
      "get": {
        "operationId": "listCalls",
        "tags": [
          "Calls"
        ],
        "summary": "List calls, newest first",
        "description": "A call is listed once it has ended. The answers hold callers' phone numbers, so give this scope only to systems that need them. Scope `calls:read`.",
        "parameters": [
          {
            "name": "from",
            "in": "query",
            "description": "Start of the period. Without it, 7 days before `to`",
            "schema": {
              "type": "string",
              "format": "date-time"
            }
          },
          {
            "name": "to",
            "in": "query",
            "description": "End of the period. Without it, now. At most 92 days after `from`",
            "schema": {
              "type": "string",
              "format": "date-time"
            }
          },
          {
            "name": "direction",
            "in": "query",
            "schema": {
              "type": "string",
              "enum": [
                "inbound",
                "outbound",
                "internal"
              ]
            }
          },
          {
            "name": "status",
            "in": "query",
            "schema": {
              "type": "string",
              "enum": [
                "answered",
                "menu_only",
                "missed",
                "no_answer",
                "busy",
                "failed"
              ]
            }
          },
          {
            "name": "extension",
            "in": "query",
            "description": "Calls this extension made, was called on or answered",
            "schema": {
              "type": "string"
            }
          },
          {
            "name": "queue_number",
            "in": "query",
            "description": "Calls that went through this queue",
            "schema": {
              "type": "string"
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
            "description": "A page of calls",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/CallList"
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
            "description": "A filter is not valid (see errors)",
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
    "/calls/summary": {
      "get": {
        "operationId": "getCallSummary",
        "tags": [
          "Calls"
        ],
        "summary": "Count calls",
        "description": "Totals for the same filters as the call list, in all and for each queue. Holds no phone numbers. Scope `calls:read`.",
        "parameters": [
          {
            "name": "from",
            "in": "query",
            "description": "Start of the period. Without it, 7 days before `to`",
            "schema": {
              "type": "string",
              "format": "date-time"
            }
          },
          {
            "name": "to",
            "in": "query",
            "description": "End of the period. Without it, now. At most 92 days after `from`",
            "schema": {
              "type": "string",
              "format": "date-time"
            }
          },
          {
            "name": "direction",
            "in": "query",
            "schema": {
              "type": "string",
              "enum": [
                "inbound",
                "outbound",
                "internal"
              ]
            }
          },
          {
            "name": "status",
            "in": "query",
            "schema": {
              "type": "string",
              "enum": [
                "answered",
                "menu_only",
                "missed",
                "no_answer",
                "busy",
                "failed"
              ]
            }
          },
          {
            "name": "extension",
            "in": "query",
            "description": "Calls this extension made, was called on or answered",
            "schema": {
              "type": "string"
            }
          },
          {
            "name": "queue_number",
            "in": "query",
            "description": "Calls that went through this queue",
            "schema": {
              "type": "string"
            }
          }
        ],
        "responses": {
          "200": {
            "description": "The totals",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/CallSummary"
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
            "description": "A filter is not valid (see errors)",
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
    "/calls/{call_id}": {
      "get": {
        "operationId": "getCall",
        "tags": [
          "Calls"
        ],
        "summary": "One call",
        "description": "`id` is also the `call_id` in the call events your webhooks receive. Scope `calls:read`.",
        "parameters": [
          {
            "name": "call_id",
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
            "description": "The call",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Call"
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
            "description": "No such call for this company, or it has not ended",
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
                    "enum": [
                      "public_api",
                      "ai_tool"
                    ],
                    "description": "`ai_tool`: asked for by an outside AI tool the company approved"
                  }
                }
              }
            }
          }
        ]
      },
      "Person": {
        "type": "object",
        "required": [
          "extension",
          "name",
          "email",
          "departments"
        ],
        "properties": {
          "extension": {
            "type": "string"
          },
          "name": {
            "type": "string"
          },
          "email": {
            "type": [
              "string",
              "null"
            ]
          },
          "departments": {
            "type": "array",
            "items": {
              "type": "string"
            }
          }
        }
      },
      "PersonList": {
        "type": "object",
        "required": [
          "items",
          "next_cursor"
        ],
        "properties": {
          "items": {
            "type": "array",
            "items": {
              "$ref": "#/components/schemas/Person"
            }
          },
          "next_cursor": {
            "type": [
              "string",
              "null"
            ],
            "description": "Send it as `cursor` for the next page; null on the last page"
          }
        }
      },
      "Queue": {
        "type": "object",
        "required": [
          "number",
          "name",
          "enabled",
          "answer_target_seconds",
          "live"
        ],
        "properties": {
          "number": {
            "type": "string"
          },
          "name": {
            "type": "string"
          },
          "enabled": {
            "type": "boolean"
          },
          "answer_target_seconds": {
            "type": "integer",
            "description": "Calls answered within this time count towards the service level"
          },
          "live": {
            "type": [
              "object",
              "null"
            ],
            "description": "Figures at this moment; null while they cannot be read",
            "required": [
              "waiting",
              "longest_wait_seconds",
              "agents_signed_in",
              "agents_available",
              "agents_on_call",
              "offered_today",
              "answered_today",
              "abandoned_today",
              "service_level_pct",
              "average_wait_seconds",
              "at"
            ],
            "properties": {
              "waiting": {
                "type": "integer"
              },
              "longest_wait_seconds": {
                "type": "integer"
              },
              "agents_signed_in": {
                "type": "integer"
              },
              "agents_available": {
                "type": "integer"
              },
              "agents_on_call": {
                "type": "integer"
              },
              "offered_today": {
                "type": "integer"
              },
              "answered_today": {
                "type": "integer"
              },
              "abandoned_today": {
                "type": "integer"
              },
              "service_level_pct": {
                "type": [
                  "number",
                  "null"
                ]
              },
              "average_wait_seconds": {
                "type": [
                  "number",
                  "null"
                ]
              },
              "at": {
                "type": "string",
                "format": "date-time"
              }
            }
          }
        }
      },
      "QueueList": {
        "type": "object",
        "required": [
          "items"
        ],
        "properties": {
          "items": {
            "type": "array",
            "items": {
              "$ref": "#/components/schemas/Queue"
            }
          }
        }
      },
      "Call": {
        "type": "object",
        "required": [
          "id",
          "started_at",
          "answered_at",
          "ended_at",
          "direction",
          "status",
          "duration_seconds",
          "talk_seconds",
          "ring_seconds",
          "from",
          "to",
          "company_number",
          "queue",
          "answered_by",
          "recorded"
        ],
        "properties": {
          "id": {
            "type": "string",
            "format": "uuid"
          },
          "started_at": {
            "type": "string",
            "format": "date-time"
          },
          "answered_at": {
            "type": [
              "string",
              "null"
            ],
            "format": "date-time"
          },
          "ended_at": {
            "type": "string",
            "format": "date-time"
          },
          "direction": {
            "type": "string",
            "enum": [
              "inbound",
              "outbound",
              "internal"
            ]
          },
          "status": {
            "type": "string",
            "enum": [
              "answered",
              "menu_only",
              "missed",
              "no_answer",
              "busy",
              "failed"
            ],
            "description": "`menu_only`: the caller reached the phone menu and nobody else"
          },
          "duration_seconds": {
            "type": "integer"
          },
          "talk_seconds": {
            "type": "integer"
          },
          "ring_seconds": {
            "type": [
              "integer",
              "null"
            ]
          },
          "from": {
            "type": "object",
            "description": "Who called",
            "required": [
              "number",
              "name",
              "extension"
            ],
            "properties": {
              "number": {
                "type": [
                  "string",
                  "null"
                ]
              },
              "name": {
                "type": [
                  "string",
                  "null"
                ]
              },
              "extension": {
                "type": [
                  "string",
                  "null"
                ]
              }
            }
          },
          "to": {
            "type": "object",
            "description": "Who was called",
            "required": [
              "number",
              "name",
              "extension"
            ],
            "properties": {
              "number": {
                "type": [
                  "string",
                  "null"
                ]
              },
              "name": {
                "type": [
                  "string",
                  "null"
                ]
              },
              "extension": {
                "type": [
                  "string",
                  "null"
                ]
              }
            }
          },
          "company_number": {
            "type": [
              "string",
              "null"
            ],
            "description": "The company number the caller dialled, when the call went on to another number"
          },
          "queue": {
            "type": [
              "object",
              "null"
            ],
            "required": [
              "number",
              "name"
            ],
            "properties": {
              "number": {
                "type": [
                  "string",
                  "null"
                ]
              },
              "name": {
                "type": [
                  "string",
                  "null"
                ]
              }
            }
          },
          "answered_by": {
            "type": [
              "object",
              "null"
            ],
            "required": [
              "extension",
              "name"
            ],
            "properties": {
              "extension": {
                "type": "string"
              },
              "name": {
                "type": [
                  "string",
                  "null"
                ]
              }
            }
          },
          "recorded": {
            "type": "boolean"
          }
        }
      },
      "CallList": {
        "type": "object",
        "required": [
          "items",
          "next_cursor"
        ],
        "properties": {
          "items": {
            "type": "array",
            "items": {
              "$ref": "#/components/schemas/Call"
            }
          },
          "next_cursor": {
            "type": [
              "string",
              "null"
            ],
            "description": "Send it as `cursor` for the next page; null on the last page"
          }
        }
      },
      "CallSummary": {
        "type": "object",
        "required": [
          "from",
          "to",
          "total",
          "answered",
          "menu_only",
          "missed",
          "no_answer",
          "busy",
          "failed",
          "inbound",
          "outbound",
          "internal",
          "talk_seconds",
          "average_talk_seconds",
          "average_ring_seconds",
          "by_queue"
        ],
        "properties": {
          "from": {
            "type": "string",
            "format": "date-time"
          },
          "to": {
            "type": "string",
            "format": "date-time"
          },
          "total": {
            "type": "integer"
          },
          "answered": {
            "type": "integer"
          },
          "menu_only": {
            "type": "integer"
          },
          "missed": {
            "type": "integer"
          },
          "no_answer": {
            "type": "integer"
          },
          "busy": {
            "type": "integer"
          },
          "failed": {
            "type": "integer"
          },
          "inbound": {
            "type": "integer"
          },
          "outbound": {
            "type": "integer"
          },
          "internal": {
            "type": "integer"
          },
          "talk_seconds": {
            "type": "integer"
          },
          "average_talk_seconds": {
            "type": [
              "integer",
              "null"
            ]
          },
          "average_ring_seconds": {
            "type": [
              "integer",
              "null"
            ]
          },
          "by_queue": {
            "type": "array",
            "items": {
              "type": "object",
              "required": [
                "number",
                "name",
                "total",
                "answered",
                "missed"
              ],
              "properties": {
                "number": {
                  "type": [
                    "string",
                    "null"
                  ]
                },
                "name": {
                  "type": [
                    "string",
                    "null"
                  ]
                },
                "total": {
                  "type": "integer"
                },
                "answered": {
                  "type": "integer"
                },
                "missed": {
                  "type": "integer"
                }
              }
            }
          }
        }
      }
    }
  }
};
