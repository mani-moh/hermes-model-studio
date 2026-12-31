import { Rpc } from "@opencode/plugin/rpc";
import { webTaskInput } from "./web-tasks.js";
import { ERROR_HINTS, ERROR_LABELS } from "./quick-test.js";

// Legacy 4-method RPC contract preserved unchanged for external consumers and contract tests.
export const rpc = {
  id: "local-model-info",
  methods: {
    catalog: {
      input: {
        type: "object",
        properties: { refresh: { type: "boolean" }, catalogOnly: { type: "boolean" } },
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    analysis: {
      input: {
        type: "object",
        properties: { refresh: { type: "boolean" }, pro: { type: "boolean" }, catalogOnly: { type: "boolean" } },
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    connectAnalysis: {
      input: {
        type: "object",
        properties: { key: { type: "string", maxLength: 1024 } },
        required: ["key"],
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    generateText: {
      input: {
        type: "object",
        properties: {
          prompt: { type: "string", maxLength: 8192 },
          model: {
            type: "object",
            properties: {
              providerID: { type: "string" },
              id: { type: "string" },
              variant: { type: "string" },
            },
            required: ["providerID", "id"],
            additionalProperties: false,
          },
        },
        required: ["prompt", "model"],
        additionalProperties: false,
      },
      output: { type: "object" },
    },
  },
  events: {},
} as const;

// Note: OpenCode rejects JSON Schema `pattern` on RPC inputs ("patterns is set to error").
// String format validation happens inside the server handlers.
export const StudioRpc = Rpc.define({
  id: "local-model-info",
  methods: {
    catalog: {
      input: {
        type: "object",
        properties: {
          ...rpc.methods.catalog.input.properties,
          // Compact column payload for the native OpenCode window.
          compact: { type: "boolean" },
        },
        additionalProperties: false,
      },
      output: rpc.methods.catalog.output,
    },
    analysis: rpc.methods.analysis,
    connectAnalysis: rpc.methods.connectAnalysis,
    verificationRoute: {
      input: {type:'object',properties:{providerID:{type:'string'},modelID:{type:'string'},variant:{type:'string'}},required:['providerID','modelID'],additionalProperties:false},
      output: {type:'object'},
    },
    verificationCancel: {
      input: {type:'object',properties:{requestID:{type:'string',maxLength:80}},required:['requestID'],additionalProperties:false},output:{type:'object'},
    },
    publicEvidence: {
      input:{type:'object',properties:{host:{type:'string',maxLength:253},free:{type:'boolean'}},additionalProperties:false},output:{type:'object'},
    },
    generateText: {
      input: {
        ...rpc.methods.generateText.input,
        properties: {
          ...rpc.methods.generateText.input.properties,
          prompt:{type:'string',maxLength:33000},
          verification:{type:'object',properties:{probe:{type:'string',enum:['fingerprint','capability','style','protocol','tokenizer','cache','tool','structured','image','context']},routeFingerprint:{type:'string',maxLength:64},requestID:{type:'string',maxLength:80}},required:['probe','routeFingerprint'],additionalProperties:false},
          maxOutputTokens: { type: "integer", minimum: 1, maximum: 32 },
        },
      },
      output: rpc.methods.generateText.output,
    },
    modelEndpointSet: {
      input: {
        type: "object",
        properties: {
          providerID: { type: "string", minLength: 1, maxLength: 128 },
          modelID: { type: "string", minLength: 1, maxLength: 1024 },
          mode: { type: "string", enum: ["auto", "provider-default", "responses", "chat-completions", "anthropic-messages", "codex-cli", "codex-acp", "claude-cli"] },
        },
        required: ["providerID", "modelID", "mode"],
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    // Lazy per-model endpoint resolution: the inspector asks for one model
    // instead of the catalog shipping endpoint info for every row.
    endpointResolve: {
      input: {
        type: "object",
        properties: {
          providerID: { type: "string", minLength: 1, maxLength: 128 },
          modelID: { type: "string", minLength: 1, maxLength: 1024 },
        },
        required: ["providerID", "modelID"],
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    providersList: {
      input: {
        type: "object",
        properties: { refresh: { type: "boolean" } },
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    providerTest: {
      input: {
        type: "object",
        properties: {
          providerID: { type: "string", maxLength: 128 },
          baseURL: { type: "string", minLength: 1, maxLength: 2048 },
          apiKey: { type: "string", maxLength: 8192 },
          keyId: { type: "string", minLength: 1, maxLength: 128 },
        },
        required: ["baseURL"],
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    providerKeyAdd: {
      input: {
        type: "object",
        properties: {
          providerID: { type: "string", minLength: 1, maxLength: 128 },
          label: { type: "string", minLength: 1, maxLength: 80 },
          apiKey: { type: "string", minLength: 1, maxLength: 8192 },
          scope: { type: "string", enum: ["global", "project"] },
          activate: { type: "boolean" },
        },
        required: ["providerID", "label", "apiKey"],
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    providerKeySelect: {
      input: {
        type: "object",
        properties: {
          providerID: { type: "string", minLength: 1, maxLength: 128 },
          keyId: { type: "string", minLength: 1, maxLength: 128 },
          scope: { type: "string", enum: ["global", "project"] },
        },
        required: ["providerID", "keyId"],
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    providerKeyRemove: {
      input: {
        type: "object",
        properties: {
          providerID: { type: "string", minLength: 1, maxLength: 128 },
          keyId: { type: "string", minLength: 1, maxLength: 128 },
          scope: { type: "string", enum: ["global", "project"] },
        },
        required: ["providerID", "keyId"],
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    providerKeysImport: {
      input: {
        type: "object",
        properties: {
          providerID: { type: "string", minLength: 1, maxLength: 128 },
          entries: {
            type: "array",
            minItems: 1,
            maxItems: 50,
            items: {
              type: "object",
              properties: {
                label: { type: "string", minLength: 1, maxLength: 80 },
                apiKey: { type: "string", minLength: 1, maxLength: 8192 },
              },
              required: ["label", "apiKey"],
              additionalProperties: false,
            },
          },
          scope: { type: "string", enum: ["global", "project"] },
          activateFirst: { type: "boolean" },
        },
        required: ["providerID", "entries"],
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    providerKeysTestAll: {
      input: {
        type: "object",
        properties: {
          providerID: { type: "string", minLength: 1, maxLength: 128 },
          baseURL: { type: "string", minLength: 1, maxLength: 2048 },
          scope: { type: "string", enum: ["global", "project"] },
        },
        required: ["providerID"],
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    providerKeyRotate: {
      input: {
        type: "object",
        properties: {
          providerID: { type: "string", minLength: 1, maxLength: 128 },
          reason: { type: "string", enum: ["manual", "auth_failed", "billing_required", "rate_limited", "error"] },
          cooldownSeconds: { type: "number", minimum: 0, maximum: 86400 },
          scope: { type: "string", enum: ["global", "project"] },
        },
        required: ["providerID"],
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    providerKeyPolicySet: {
      input: {
        type: "object",
        properties: {
          providerID: { type: "string", minLength: 1, maxLength: 128 },
          rotation: { type: "string", enum: ["manual", "failover", "round-robin"] },
          scope: { type: "string", enum: ["global", "project"] },
        },
        required: ["providerID", "rotation"],
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    bridgeHealth: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: { type: "object" },
    },
    providerSave: {
      input: {
        type: "object",
        properties: {
          providerID: { type: "string", minLength: 1, maxLength: 128 },
          baseURL: { type: "string", minLength: 1, maxLength: 2048 },
          name: { type: "string", maxLength: 256 },
          apiKey: { type: "string", maxLength: 8192 },
          scope: { type: "string", enum: ["global", "project"] },
          overwrite: { type: "boolean" },
          discover: { type: "boolean" },
          apiMode: { type: "string", enum: ["auto", "responses", "chat-completions", "anthropic-messages"] },
        },
        required: ["providerID", "baseURL"],
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    providerEndpointSet: {
      input: {
        type: "object",
        properties: {
          providerID: { type: "string", minLength: 1, maxLength: 128 },
          apiMode: { type: "string", enum: ["auto", "responses", "chat-completions", "anthropic-messages"] },
          scope: { type: "string", enum: ["global", "project"] },
        },
        required: ["providerID", "apiMode"],
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    providerRemove: {
      input: {
        type: "object",
        properties: {
          providerID: { type: "string", minLength: 1, maxLength: 128 },
          scope: { type: "string", enum: ["global", "project"] },
        },
        required: ["providerID"],
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    providerRefresh: {
      input: {
        type: "object",
        properties: {
          providerID: { type: "string", minLength: 1, maxLength: 128 },
          clearCache: { type: "boolean" },
        },
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    verificationList: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: { type: "object" },
    },
    verificationSave: {
      input: {
        type: "object",
        properties: {
          ref: { type: "string", minLength: 1, maxLength: 512 },
          entry: { type: "object" },
        },
        required: ["ref", "entry"],
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    verificationImport: {
      input: {
        type: "object",
        properties: {
          records: { type: "object" },
        },
        required: ["records"],
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    verificationClear: {
      input: {
        type: "object",
        properties: {
          ref: { type: "string", maxLength: 512 },
        },
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    styleBankList: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: { type: "object" },
    },
    styleBankEnroll: {
      input: {
        type: "object",
        properties: {
          id: { type: "string", minLength: 1, maxLength: 256 },
          displayName: { type: "string", maxLength: 256 },
          family: { type: "string", maxLength: 64 },
          providerSource: { type: "string", maxLength: 128 },
          vector: { type: "array", items: { type: "number" } },
          signals: { type: "object" },
        },
        required: ["id", "providerSource", "vector"],
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    styleBankRemove: {
      input: {
        type: "object",
        properties: {
          id: { type: "string", minLength: 1, maxLength: 256 },
        },
        required: ["id"],
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    webTasks: { input: webTaskInput, output: { type: "object" } },
    quickTestList: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: { type: "object" },
    },
    quickTestSave: {
      input: {
        type: "object",
        properties: {
          providerID: { type: "string", minLength: 1, maxLength: 128 },
          modelID: { type: "string", minLength: 1, maxLength: 1024 },
          status: { type: "string", enum: ["success", "error"] },
          completionTokens: { type: "number" },
          tokensPerSecond: { type: "number" },
          estimated: { type: "boolean" },
          httpStatus: { type: "number" },
          timeout: { type: "boolean" },
          diagnostic: {
            type: "object",
            additionalProperties: false,
            properties: {
              hint: { type: "string", enum: ERROR_HINTS },
              tag: { type: "string", enum: ERROR_LABELS },
              name: { type: "string", enum: ERROR_LABELS },
              reason: { type: "string", enum: ERROR_LABELS },
              causeName: { type: "string", enum: ERROR_LABELS },
              causeStatus: { type: "integer", minimum: 100, maximum: 599 },
              elapsedMs: { type: "integer", minimum: 0, maximum: 86400000 },
            },
          },
        },
        required: ["providerID", "modelID", "status"],
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    settingsGet: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: { type: "object" },
    },
    settingsUpdate: {
      input: {
        type: "object",
        properties: {
          aaUsePro: { type: "boolean" },
          universalReasoningEfforts: { type: "boolean" },
          defaultProviderScope: { type: "string", enum: ["global", "project"] },
          displayStyle: { type: "string", enum: ["slug", "name"] },
          providerDiscoverOverrides: { type: "object" },
          limitOverride: {
            type: "object",
            properties: {
              providerID: { type: "string", minLength: 1, maxLength: 128 },
              modelID: { type: "string", minLength: 1, maxLength: 1024 },
              limits: {
                type: "object",
                properties: {
                  context: { type: "integer", minimum: 1, maximum: 100000000 },
                  input: { type: "integer", minimum: 1, maximum: 100000000 },
                  output: { type: "integer", minimum: 1, maximum: 100000000 },
                },
                additionalProperties: false,
              },
            },
            required: ["providerID", "limits"],
            additionalProperties: false,
          },
          providerVisibility: {
            type: "object",
            properties: {
              providerID: { type: "string", minLength: 1, maxLength: 128 },
              hidden: { type: "boolean" },
            },
            required: ["providerID", "hidden"],
            additionalProperties: false,
          },
          modelVisibility: {
            type: "object",
            properties: {
              providerID: { type: "string", minLength: 1, maxLength: 128 },
              modelID: { type: "string", minLength: 1, maxLength: 1024 },
              hidden: { type: "boolean" },
            },
            required: ["providerID", "modelID", "hidden"],
            additionalProperties: false,
          },
          aaMatch: {
            type: "object",
            properties: {
              providerID: { type: "string", minLength: 1, maxLength: 128 },
              modelID: { type: "string", minLength: 1, maxLength: 1024 },
              id: { type: "string", maxLength: 512 },
            },
            required: ["providerID", "modelID", "id"],
            additionalProperties: false,
          },
          aaMatchBatch: {
            type: "array",
            minItems: 1,
            maxItems: 100,
            items: {
              type: "object",
              properties: {
                providerID: { type: "string", minLength: 1, maxLength: 128 },
                modelID: { type: "string", minLength: 1, maxLength: 1024 },
                id: { type: "string", maxLength: 512 },
              },
              required: ["providerID", "modelID", "id"],
              additionalProperties: false,
            },
          },
        },
        additionalProperties: false,
      },
      output: { type: "object" },
    },
  },
  events: {
    modelEndpointUpdated: {
      schema: {
        type: "object",
        properties: { providerID: { type: "string" }, modelID: { type: "string" } },
        required: ["providerID", "modelID"],
        additionalProperties: false,
      },
    },
    catalogUpdated: {
      schema: {
        type: "object",
        properties: {
          updatedAt: { type: "string" },
          modelCount: { type: "number" },
        },
        required: ["updatedAt", "modelCount"],
        additionalProperties: false,
      },
    },
    providersUpdated: {
      schema: {
        type: "object",
        properties: {
          updatedAt: { type: "string" },
        },
        required: ["updatedAt"],
        additionalProperties: false,
      },
    },
    verificationUpdated: {
      schema: {
        type: "object",
        properties: {
          ref: { type: "string" },
          checkedAt: { type: "number" },
        },
        required: ["ref", "checkedAt"],
        additionalProperties: false,
      },
    },
    settingsUpdated: {
      schema: {
        type: "object",
        properties: {
          updatedAt: { type: "string" },
        },
        required: ["updatedAt"],
        additionalProperties: false,
      },
    },
  },
});
