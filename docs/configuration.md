# Toolkit configuration

Toolkit reads only `~/.pi/agent/extensions/pi-openai-toolkit/config.json`. There are no project overrides, environment policy overlays, profiles, `extends`, or wildcard rules. Pi still owns extension loading, provider endpoints, model registration, and credentials. A project-local extension installation does not create project-local Toolkit policy.

This reference describes schema v2. Unversioned legacy configuration remains supported. Configuration schema v2 and Remote Compaction v2 are separate version numbers.

**Provider scope.** Toolkit acts only on Responses API models (`openai-responses`, `openai-codex-responses`, `azure-openai-responses`) and on virtual models that resolve to one. For any other provider API it behaves as if it were not installed: no tools, payload changes, prompt sections, configuration aborts, or notifications, whatever this file selects. Compaction is the one exception: it still uses Pi's native method, including a configured `context.nativeFallback` model.

---

### Start with a small document

Create the file and parent directory if absent. This example states the shipped feature defaults; it is not a conversion of an existing legacy file:

```json
{
  "schemaVersion": 2,
  "defaults": {
    "context": { "mode": "remote-compaction" },
    "webSearch": { "route": "unmanaged" },
    "imageGeneration": {
      "enabled": false,
      "defaultModel": "grok-imagine-image-2.0",
      "allowedModels": ["grok-imagine-image-2.0"]
    },
    "responsesWebSocket": { "enabled": false }
  },
  "models": {},
  "diagnostics": {
    "level": "info",
    "notifyOnLoad": false,
    "captureRequests": false,
    "captureResponses": false,
    "redactSensitiveData": true
  }
}
```

`$schema` is optional editor metadata pointing to the shipped [config.schema.json](../config.schema.json). It does not change runtime schema selection. The editor schema describes canonical spelling; runtime also trims surrounding whitespace in supported strings and deduplicates lists. Runtime validation checks normalized key collisions and image-default membership that the editor schema cannot express.

---

### Resolution and errors

Precedence is built-ins, then `defaults`, then `models["provider/model-id"]`. Keys are exact and case-sensitive. Leading/trailing whitespace is trimmed; conflicting normalized keys are rejected. Model IDs may contain further slashes. No pattern matching or endpoint/capability guessing occurs.

Known nested objects merge by field. Missing fields inherit, arrays replace instead of append, and `false`/`0` retain their meanings. Only optional model references accept `null`: context producer and native-fallback model. Other active settings reject `null`. Defaults do not prohibit exact overrides; an exact model can select a different context mode or search route.

A missing file uses independent built-in defaults. Invalid JSON, an unreadable file, missing/unsupported `schemaVersion` on a v2-shaped document, or mixed legacy/v2 fields are reported distinctly. Unknown v2 policy keys are errors in their owning scope. Invalid selected settings block dependent operations; they never silently pick a more permissive route. Errors in other models remain visible without replacing a valid current model's policy. A valid exact leaf may shadow an invalid default leaf, but cannot hide a malformed containing object or unknown field in that feature scope.

Each public callback, tool execution, compaction, or config command uses an immutable snapshot across its awaited helpers. The next operation reads again. This does not make separate Pi headers, payload, and tool events one atomic transaction. Session state and results stay out of the config file.

---

### Context

Place `context` under `defaults` or an exact `models` entry.

| Relative field | Default | Contract |
| --- | --- | --- |
| `mode` | `"remote-compaction"` | `"pi"` delegates ordinary context management to Pi; `"remote-compaction"` uses the eligible Responses checkpoint path. |
| `remoteCompaction.model` | `null` | Exact synthetic producer reference on the same effective base URL. `null` uses the active model. An exact current `provider/model-id` reuses its runtime/auth/session directly without another producer selection; a separate producer never changes the selected session model. |
| `remoteCompaction.inputSource` | `"legacy"` | `"legacy"` uses canonical session input without request-time context hooks; `"pi-context-hook"` opts into Pi's ordered context projection. Checkpoint provenance must match. |
| `remoteCompaction.allowContinuityBreak` | `false` | Allow restarting from Pi context after a foreign compaction entry. It does not make malformed opaque checkpoints replayable. |
| `remoteCompaction.apis` | `["openai-responses", "openai-codex-responses", "azure-openai-responses"]` | May narrow this set; `[]` permits no remote-compaction API. Azure uses Pi's resolved `AZURE_OPENAI_*` environment values for the `/openai/v1` Responses path, deployment mapping, and `api-version`; unsupported entries are errors. |
| `nativeFallback.enabled` | `true` | Enable the existing native-method fallback tier. |
| `nativeFallback.model` | `null` | Summary-model reference on the remote-ineligible path. Character-count estimates do not bypass it; resolution, auth or summary failure cancels compaction without retrying the active model. After a remote attempt fails, the existing producer-first selection is retained. Disabled/unset/same-model selections keep Pi's default path. |
| `nativeFallback.thinkingLevel` | `"off"` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`; actual model support still applies. |

Ordinary remote compaction tries V2 first. One automatic standalone `/v1/responses/compact` attempt is available only for the official HTTPS OpenAI endpoint, an `openai-responses` physical producer, public Pi auth metadata explicitly indicating configured non-OAuth auth, and an outgoing Bearer header matching Pi's resolved key. Missing/unknown auth metadata, an unrelated Authorization override, Codex affinity, OAuth, Azure, and third-party gateways do not opt in. A protocol-compatible rejection or invalid successful V2 checkpoint can qualify; auth/subscription, quota/rate-limit, network, abort, and unrelated server failures do not. No protocol selector, credential switch, or capability cache is added; a selected standalone attempt may add latency/cost.

Standalone success preserves the full canonical output window, including retained items, rather than treating retained assistant text as a summary. When actual remote attempts are exhausted, Toolkit warns that no encrypted checkpoint was produced and starts the existing native text-summary chain: the configured remote producer after a remote attempt, or `nativeFallback.model` when remote compaction is unavailable. `nativeFallback.enabled: false` disables only the configured-model tier; disabled/unset/same-model selections still permit Pi's default summary. Explicit summary-model failures and checkpoint-integrity failures cancel. OpenAI subscription-sharing OAuth can reject compaction; separately authenticating native Codex is a different route, not a way to reuse that grant. See the [wire contract](internals.md#remote-compaction-v2-wire-contract).

The effective mode determines `/compact [instructions]` policy. `remote-compaction` uses the same ordinary Remote V2, eligible standalone, configured native and Pi-default chain for manual, threshold and overflow compaction. `pi` keeps Pi's normal native policy for clean sessions. An exact same-model remote producer still uses Remote Compaction; equality is not a native-summary shortcut. Different providers with the same bare model ID remain distinct identities.

For the active physical model, Remote V2 uses Pi's ordinary Responses encoder and ordered provider-payload hooks to preserve system/tool declarations, reasoning signatures, hosted tools, and cache policy. Encoding stops before dispatch; it does not generate an extra model response. Manual instructions are appended to the input rather than replacing the prompt head. A different producer, or a host without the payload projection bridge, keeps the separate-producer serializer. Configuration-update items unsupported by the remote protocol are still removed. None of these paths guarantees a cache hit.

When request-time context hooks contribute history (including hosted-search evidence), or tool loadouts hide declarations, select `remoteCompaction.inputSource: "pi-context-hook"` so compaction uses the final host context projection, including hidden declarations. The `legacy` source intentionally omits those context transforms; using the ordinary encoder alone cannot restore their missing content. Existing checkpoint provenance checks still apply when changing sources. The projection uses current host state, not a saved request: a run-scoped forced prompt cleared by Pi after settlement is not restored for idle manual compaction.

Known remote input/output/cache usage is persisted on Pi's compaction entry, for both V2 and standalone success, using the physical producer's catalog prices. Missing or incomplete usage remains unknown; catalog cost estimates are not billed charges or subscription deductions.

Manual success saves compressed output into the current session and waits for normal user continuation. Toolkit does not switch the selected model/thinking, create another session, synthesize a continuation, or consume/reorder host queues. Pi owns eligibility, scheduling and retry. Existing opaque checkpoints retain their provenance, context-edit, replay and recursive-compaction safety checks.

Remote Windows and its compatibility execution chain have been removed. Any active branch carrying old window or manual-handoff evidence is refused before provider dispatch or compression, including in `pi` or disabled mode. This is not a transparent upgrade of old windows; start a new session. See [removed Remote Windows](#removed-remote-windows).

---

### Compatibility transport

Only `models["provider/model-id"].compatibility.transport` is configurable: `"standard"` is the internal baseline and `"codex-gateway"` is an exact opt-in. There is no global `defaults.compatibility` and no built-in gateway model list.

This selects an existing Toolkit protocol profile, independently of context mode. It does not change Pi's provider, API, endpoint, or model. The same decoded document supplies compatibility for search, image generation, and a separately named compaction producer. A successful config resolution is not a backend capability test. When Pi selects a `pi-virtual` model, Toolkit uses Pi's runtime resolver (when available) to obtain the physical provider/model for capability, authentication, and endpoint checks; if that route cannot be verified, the feature fails closed instead of treating the virtual entry as an OpenAI model.

---

### Responses WebSocket transport

The Responses WebSocket extension is disabled by default. Enable it globally with `defaults.responsesWebSocket.enabled: true`; it is intentionally not a model-scoped override. Restart or reload Pi after changing this setting. An invalid or legacy configuration keeps the feature disabled.

The extension is an API-adapter override, not a provider registration. For requests dispatched through this API adapter, it applies to GPT model IDs whose Pi API is `openai-responses`, regardless of provider name. Providers that bypass the compat API adapter keep their own transport behavior. The active model's `baseUrl`, `apiKey`, configured headers, session id, and payload remain the source of truth.

The extension uses Pi's global `transport` setting, subject to the size-safety exception below:

| Pi `transport` | Behavior |
| --- | --- |
| `auto` | Try `wss://.../responses?model=...` first; allow one original HTTP/SSE fallback per fetch call for a recoverable WS failure before the first valid event is exposed. With a stable session id, reuse the WebSocket and send a continuation delta when possible. |
| `websocket` | Use a request-scoped WebSocket; no transport-error SSE fallback. Oversized frames use HTTP as described below. |
| `websocket-cached` | Keep a session-scoped WebSocket for later turns; no transport-error SSE fallback. Oversized frames use HTTP as described below. |
| `sse` | Bypass the extension and use the original HTTP/SSE adapter. |

The endpoint is derived from the model's base URL by appending `/responses` when needed and switching `https:`/`http:` to `wss:`/`ws:`. The first frame is a standard `response.create` object and incoming frames are passed through Pi's existing Responses event normalizer. For `auto` and `websocket-cached`, Toolkit caches an open socket by session/model/endpoint/auth identity for up to five minutes idle or 55 minutes of age. When the current transcript has the cached request and response as a prefix, the next frame uses `previous_response_id` and only the new input items; if it cannot prove that relationship, it sends the full payload instead. A missing session id or `cacheRetention: "none"` disables reuse. The upstream must support the standard Responses WebSocket contract, including continuation semantics for `previous_response_id`; this does not rewrite a server that only exposes Codex's `/codex/responses` path or Codex-only authentication.

Time spent running tools does not count as idle. The five-minute idle timer restarts after the last overlapping tool call ends. The 55-minute connection age limit still applies, and the upstream can close the socket sooner.

Continuation comparison ignores changes to `max_output_tokens`, completed function/custom-call status, and output-text `logprobs`. The current output limit is still sent unchanged. Other request settings and semantic history fields (including IDs, arguments, annotations, phases, and reasoning signatures) must match. An unexpected prefix mismatch sends full input and warns once until a subsequent successful comparison or expected rebuild rearms the warning.

Size safety takes precedence over all WebSocket modes: an actual UTF-8 `response.create` frame of **15 MiB or more**, measured after continuation slicing, uses the original full HTTP/SSE request. This is an operational safety margin, not a universal provider limit. A large full history with a small valid delta stays on WebSocket. Size routing preserves the original body, headers, signal, images, and reasoning; it neither compacts history nor creates a WebSocket continuation baseline. Without a usable continuation, an oversized request does not open a socket first. A discarded continuation is evicted without closing another request's busy socket. HTTP failures propagate through the original HTTP path.

`/ws-status` shows the current session's full/delta send counts and distinguishes size-routed HTTP from transport-error SSE fallback; it takes no arguments. `/ws-diagnostics [session-id] [json]` inspects the current or explicitly selected session without sending a model request. Text output includes recent compatibility flags, tool positions, and hashed input/settings comparisons after extension rewriting and before delta slicing. JSON returns the retained request receipts and severe-miss history. Each receipt associates its finalized fingerprints, transport, full/delta mode, local connection ordinal, requested/returned tier, completion and raw usage with that same request, including concurrent streams and retries. Eligible requests through this adapter are observed on WebSocket, explicit SSE, SSE fallback and size-routed HTTP; other adapters are not observed.

These are diagnostic observations, not proof of a billed charge, successful completion or a particular upstream cache policy. Missing input/cached usage remains unknown, not zero. A severe miss requires known input of at least 50,000 tokens and a known cached/input ratio below 10%; successful later requests do not immediately discard that evidence.

Sockets, notification listeners, and diagnostics are shared by extension instances in the same process. Session ownership keeps resources alive until its last owner releases them. Transient send statistics and the five-row comparison view clear on the last owner's release; request receipts survive session reload/release in memory. Per session, at most 64 recent receipts and 32 separately retained severe misses are kept, across at most 100 sessions. Recent/transient rows and their prefix-comparison baseline expire 24 hours after request creation; severe misses expire 24 hours after completion. Expiry is applied on diagnostic reads and writes, and an identical request after expiry establishes a new baseline. No raw prompts, tool arguments, response IDs, credentials or cache-key values are retained. Process restart clears all evidence. The commands currently display Chinese text.

The first valid exposed event commits the WS attempt, including `response.created` even before text or tool arguments arrive. After that boundary, Toolkit never switches transport or splices a new generation into the same stream. Local transient WS failures and compatible WS error envelopes containing `stream closed before response.completed` retain their diagnostics with a Pi-recognized transport indication; Pi's native retry settings and budget decide whether to retry the failed step. Authentication, quota/billing, context/invalid-request/policy errors, malformed frames, and cancellation do not authorize Toolkit fallback. An SDK request deadline can cancel startup before a fallback is possible.

The exact `upstream_websocket_lost` error is eligible for Pi-native retry only when all top-level and incremental `additional_tools` declarations (including namespaces) contain supported client tools or read-only search tools. Unknown, malformed, or potentially mutating hosted tools disable that classification, as do explicit safety refusals in the error or its enclosing metadata. An unexpected hosted tool-call event also disables lost-turn replay.

The exact `previous_response_not_found` error is eligible only when it is the first event rejecting a Toolkit-generated continuation delta. Toolkit evicts that connection and lets Pi retry with full history on a new socket. Full requests, started responses, fatal metadata, and unrelated parameters are not reclassified. A repeated rejection of the full retry does not acquire this retry marker. Both cases use Pi's retry budget and cancellation; neither adds a private HTTP retry loop.

A failed connection is evicted. Any permitted fallback receives the original complete effective request, not a cached input delta; a new WS connection also starts from the full request. Pi remains responsible for effective context, completed tool results, failed-attempt history, tool execution, and usage. This prevents Toolkit from replaying completed tools as part of recovery, but does not guarantee idempotency if the model explicitly requests the same operation again. Direct SSE and errors from the original fallback SSE path are unchanged. Recovery depends on backend health and Pi's native retry policy; it is not token-level resumption or an unlimited retry loop.

This feature does not write Pi settings, model files, auth files, or global extensions. To keep the Toolkit adapter disabled, set `defaults.responsesWebSocket.enabled` to `false` or omit it. Once enabled, Pi's global `transport: "sse"` still bypasses the WebSocket path for a request.

---

### Provider-specific Responses endpoints

Toolkit consumes provider registration, endpoint, model, credential, and provider-scoped environment values from Pi. Keep those details in Pi's model and authentication stores; Toolkit configuration selects the feature policy and exact model overrides. Pi's complete `auth.env` object is preserved through Toolkit authentication and request setup, including compaction, replay, fallback, and hosted-tool boundaries.

#### Azure OpenAI Responses

Pi's `azure-openai-responses` API uses Azure's Responses endpoint. Toolkit uses Pi's resolved provider authentication and environment values for the base URL, deployment mapping, and `api-version`. Azure Responses requests use the `api-key` header and do not forward an inherited bearer `Authorization` header.

Set the API key and either a resource name or a full base URL before starting Pi. `AZURE_OPENAI_API_VERSION` defaults to `v1`, and `AZURE_OPENAI_DEPLOYMENT_NAME_MAP` maps the model ID selected in Pi to an Azure deployment name.

PowerShell:

```powershell
$env:AZURE_OPENAI_API_KEY = "replace-with-your-azure-key"
$env:AZURE_OPENAI_RESOURCE_NAME = "replace-with-your-resource"
$env:AZURE_OPENAI_API_VERSION = "2025-01-01"
$env:AZURE_OPENAI_DEPLOYMENT_NAME_MAP = "model-id=replace-with-deployment"
```

POSIX shell:

```bash
export AZURE_OPENAI_API_KEY="replace-with-your-azure-key"
export AZURE_OPENAI_RESOURCE_NAME="replace-with-your-resource"
export AZURE_OPENAI_API_VERSION="2025-01-01"
export AZURE_OPENAI_DEPLOYMENT_NAME_MAP="model-id=replace-with-deployment"
```

Use `AZURE_OPENAI_BASE_URL` instead of `AZURE_OPENAI_RESOURCE_NAME` when the full resource URL is already known, for example `https://your-resource.openai.azure.com`. Toolkit normalizes the resource root to `/openai/v1` and appends `api-version` to both the Responses and compact URLs.

Provider-scoped values can also be stored in Pi's `~/.pi/agent/auth.json`:

```json
{
  "azure-openai-responses": {
    "type": "api_key",
    "key": "$AZURE_OPENAI_API_KEY",
    "env": {
      "AZURE_OPENAI_RESOURCE_NAME": "replace-with-your-resource",
      "AZURE_OPENAI_API_VERSION": "2025-01-01",
      "AZURE_OPENAI_DEPLOYMENT_NAME_MAP": "model-id=replace-with-deployment"
    }
  }
}
```

Pi resolves the credential and complete `env` object for each request; provider-scoped values take priority over the process environment. Keep `auth.json` private. The selected Pi model ID may differ from the Azure deployment name when the mapping is configured.

Enable the Azure Responses API in the Toolkit policy and start Pi with the registered model ID:

```json
{
  "schemaVersion": 2,
  "defaults": {
    "context": {
      "mode": "remote-compaction",
      "remoteCompaction": {
        "apis": ["azure-openai-responses"]
      }
    },
    "webSearch": { "route": "hosted" }
  }
}
```

```bash
pi --model azure-openai-responses/<model-id>
```

The exact model must still be registered in Pi's model catalog and authenticated through Pi. Keep provider registration and credentials in Pi's own configuration.

---

### Web Search

`defaults.webSearch.route` and `models[exact].webSearch.route` accept:

| Route | Behavior |
| --- | --- |
| `unmanaged` | Default. Release Toolkit ownership and remove Toolkit-owned standalone exposure. Third-party search and unrelated network tools remain possible. |
| `local` | Restore the original local tool state and remove native/standalone search conflicts from provider payloads. Never activate a previously inactive local tool. |
| `hosted` | Use native Responses search with source annotations; suppress conflicting local and standalone tools. |
| `standalone-alpha` | Experimental, explicit opt-in. Expose sequential `web_run` and call the provider-relative `/alpha/search` endpoint once per execution. |

Toolkit supplies search instructions through its `pi_openai_toolkit_web_search` structured system-prompt section. It updates or removes only that section, preserving other extensions' sections and Pi's incremental prompt/tool updates.

There is no v2 search master switch. `local` and `unmanaged` differ in payload cleanup and ownership. Missing auth, an unavailable route, a tool conflict, or invalid selected policy does not trigger another route. Hosted Responses search also accepts Pi's Azure Responses API; standalone-alpha remains restricted to the verified OpenAI/Codex `/alpha/search` routes. Standalone supports `search_query`, `image_query`, `open`, `click`, `find`, `screenshot`, `finance`, `weather`, `sports`, and `time`, with `response_length`. It sends a bounded command envelope rather than the full transcript; follow-up references depend on the provider's session/reference handling. The gateway must expose the endpoint and its standalone-search capability.

Hosted-search history capture on `openai-responses` and `openai-codex-responses` requires Pi **0.99.0+** and raw `provider_stream_event` delivery. Other package features retain the Pi 0.87.0 minimum. If a hosted-search request receives no raw events, Toolkit warns once per session through the UI or stderr; search can still run, but new evidence cannot be persisted. Capture starts at the active turn/request boundary because raw response creation can precede normalized assistant-message events.

Returned search calls and citations are stored as branch-scoped extension records, with hidden context summaries. Raw replay requires matching provider/API/model and a verified, unchanged, contiguous assistant projection. Edited, ambiguous, unsupported, or compacted-away output is not reconstructed; available summaries remain labeled evidence. Existing records can still be read on older runtimes. Missing historical searches, page bodies, and HTTP statuses cannot be recovered from answer text, and a completed tool call does not prove page access succeeded.

---

### Codex Fast default

```json
{
  "schemaVersion": 2,
  "defaults": {
    "codexFast": { "defaultEnabled": true }
  }
}
```

`defaultEnabled` is global and defaults to `false`. Set it to `true` to request Priority (`service_tier: "priority"`) on eligible routes when the current session branch has no saved Fast preference. This may increase usage or cost and does not enable Super Fast. Ineligible routes are unchanged.

An explicit `/fast` or `/superfast` choice (including OFF) takes precedence and survives reload/resume for that branch. New or forked sessions use the configured default rather than inheriting a source session’s preference. Reload Pi after editing the setting.

---

### Images

Image settings are global-only under `defaults.imageGeneration`. `enabled` defaults to `false`. `defaultModel` defaults to `"grok-imagine-image-2.0"`; `allowedModels` defaults to `["grok-imagine-image-2.0"]`.

`api` selects the image endpoint globally. Omit it (including in legacy configurations) to keep `"images"`. An invalid v2 value blocks the image feature.

| `api` | Request | Result |
| --- | --- | --- |
| `"images"` (default) | Standalone `/images/generations` or `/images/edits` (Codex: `/codex/images/...`); top-level `model` is the image model. | `data[].b64_json` |
| `"responses"` | Separate request to the provider’s Responses endpoint. Top-level `model` is the active routing model; `tools[].model` is the selected image model. Approved editing references are sent as `input_image` content. | Completed `image_generation_call.result` |

Image model IDs must be 1–256 characters after normalization. The nonempty allowlist must contain the default; a per-call `model` must also be on the list. Validation precedes auth, reference preparation and dispatch. Both APIs require backend support and must return one validated PNG, JPEG or WebP per request. The artifact extension is based on detected format. The Images route omits `quality: "auto"` for gateway compatibility. There is no automatic API fallback, which could repeat a paid operation. Each `batchSize` item (1–10) is dispatched separately; partial success preserves saved images, and batches cannot use a single-file `outputPath`. Configuration does not grant permission to upload local files.

Image input limits are declared in Pi's model metadata, not in Toolkit policy. For example:

```json
{
  "providers": {
    "my-gateway": {
      "baseUrl": "https://your-gateway.example/v1",
      "api": "openai-responses",
      "apiKey": "$MY_GATEWAY_KEY",
      "models": [{
        "id": "vision-model",
        "name": "Vision Model",
        "input": ["text", "image"],
        "inputLimits": {
          "images": {
            "resize": {
              "maxWidth": 1568,
              "maxHeight": 1568,
              "maxBytes": 524288,
              "jpegQuality": 80
            },
            "maxPerMessage": 4,
            "maxPerRequest": 8
          }
        }
      }]
    }
  }
}
```

At the compaction and replay boundary, Toolkit applies the declared resize profile before dispatch, counts images per message and request, and fails closed when a limit cannot be satisfied. It creates new input values without mutating the persisted session or original provider payload.

---

### Removed Remote Windows

Remote Windows, `remote-windows` mode, `new_context`, `get_context_remaining`, `history`, `notes`, window metadata/reminders/rollover, and old manual model-selection recovery have been removed. No alpha history/notes/thread-hint requests or replacement handoff driver remain. Shared Codex gateway compatibility for ordinary compaction, images and other retained features is unchanged.

Old window sessions are intentionally not continuable. Toolkit checks only the current branch for reserved window messages, cleanup strategies/sentinel, or old manual-compaction records, even if malformed or superseded by a later checkpoint. Such branches cannot send model requests or compact; start a new session. A clean branch before those records is not blocked by evidence on an abandoned sibling. Existing local/remote files are never deleted, rewritten, migrated or repaired automatically, and saved temporary selections are not restored. The extension must be loaded to enforce this boundary; removing it does not turn window markers into native Pi cutoffs.

Dormant v2 `context.remoteWindows` and legacy `leaveManagedMode` / `contextReminderThresholdPercent` values are ignored as opaque retired settings with warnings, not effective policy. Remove them manually. Explicit `mode: "remote-windows"` or legacy `contextManagement: "remote"` is a context error, including after whitespace normalization: explicitly choose `pi` or `remote-compaction`. Toolkit does not silently substitute a potentially paid route. Migration previews flag removed behavior for manual review and do not write configuration or sessions.

---

### Removed Auto Mode

Auto Mode, `/auto`, and `--auto` have been removed. Toolkit no longer performs this feature's tool-call review, background classification, or review confirmations. No replacement approval gate is installed.

Legacy root `autoMode`, v2 `defaults.autoMode`, and exact-model `autoMode` sections are ignored with an explicit removal warning, regardless of their contents. They do not invalidate other valid settings. The editor schema retains only deprecated compatibility entries, not the old controls. Remove these sections and any `--auto` launcher argument manually; Toolkit does not rewrite your configuration, session history, or saved review artifacts. Unrelated invalid settings and mixed legacy/v2 documents still fail validation.

---

### Diagnostics and inspection

Diagnostics are plugin-wide, not model-scoped.

| Field | Default | Contract |
| --- | --- | --- |
| `level` | `"info"` | `error`, `warn`, `info`, or `debug`. Debug enables lifecycle/compaction debug artifacts. Configuration issues and operation-blocking failures remain visible at every level. |
| `notifyOnLoad` | `false` | Optional informational load notification. |
| `captureRequests` | `false` | Independently opt into provider request artifacts. |
| `captureResponses` | `false` | Independently capture compact responses; this is not an ordinary chat-response logger. |
| `redactSensitiveData` | `true` | Optional additional redaction. Critical credentials, account IDs, and opaque encrypted data are always redacted. |
| `artifactRoot` | `"~/.pi/agent/artifacts/pi-openai-toolkit/compaction"` | Relative paths resolve against the canonical config directory, not the current project. |

`/toolkit-config` (or `show`) displays effective values with built-in/default/exact/legacy origins. `/toolkit-config validate` reports document issues, including unrelated model entries. Reports are bounded and redacted; unknown field names are masked. Repeated issue notifications are deduplicated within a session and do not depend on compaction enablement or debug mode.

`/toolkit-config migration-preview` analyzes a legacy file without changing it. These are human commands using Pi's UI; no model tool, new headless stdout protocol, network probe, auth lookup, tool mutation, or persistent state write is added. Headless operation failures and typed resolution issues remain observable. A truncated candidate is not usable JSON.

---

### Legacy compatibility and migration

Do not combine unversioned roots (`compaction`, `webSearch`, `imageGeneration`, `autoMode`) with `schemaVersion: 2`. Remaining legacy features are retained through a compatibility adapter, including nullable model clears, legacy image-list defaults, and source-dependent hosted-search failure handling. Invalid selected legacy route values are now blocked instead of disappearing into another selection.

The preview maps recognized fields into a candidate, supplies leaf origins, lists unmapped/dormant paths, and reports `ready`, `needs-review`, `already-v2`, or `unavailable`. `ready` means no known semantic difference was found in recognized active policy; it is not authorization to apply or proof of provider support. Unknown names are masked and their values are never copied into the report. The original source bytes remain the authoritative copy of unknown and dormant content.

| Legacy input | v2 destination |
| --- | --- |
| `compaction.enabled` | `defaults.context.mode`; removed `contextManagement: "remote"` requires manual review, not automatic substitution |
| `compaction.remoteCompactModel`, `remoteV2ContextSource`, `allowCompactionContinuityBreak`, `responsesApis` | `defaults.context.remoteCompaction` fields |
| `compaction.nativeFallback` | `defaults.context.nativeFallback` |
| `compaction.leaveManagedMode`, `contextReminderThresholdPercent` | Removed; omit with retirement guidance and manual review |
| `compaction.gatewayContextModels` | Exact `models[key].compatibility.transport` |
| `webSearch.defaultRoute`, `routes`, `models` | Default/exact search route candidates, subject to review below |
| `imageGeneration.models` | `allowedModels` plus an explicit default taken from the legacy first entry |
| `autoMode` | Removed; omitted from the candidate with a warning and `needs-review` |
| Legacy compaction debug/capture/path settings | `diagnostics` |

The preview cannot claim universal lossless conversion:

- A legacy hosted allowlist ignores unsupported APIs and malformed payloads; explicit v2 selection fails closed, but only for Responses API models. An unsupported provider API stays unmanaged instead of aborting the request. Moving a list entry to an exact hosted route changes those failure paths.
- Disabled legacy features can retain dormant model lists/routes. A simplified v2 policy cannot preserve enable-later intent without review.
- Gateway compatibility is now shared independently of context mode; review effects on compaction and image affinity.
- Unknown fields, invalid normalization, or candidate validation failures require review. `remoteV2ContextSource: "legacy"` remains `inputSource: "legacy"`; preview does not upgrade checkpoint provenance or opt any model into standalone search.

There is no automatic migration, writer, or `--write` option. Before a separately approved manual cutover, back up the original bytes and verify that every installed Toolkit copy supports v2. Older copies, including 0.14.13, do not support this format. Updating source in a checkout does not update an installed package. Keep the legacy file until that cutover is ready.
