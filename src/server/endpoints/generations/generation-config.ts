// ---------------------------------------------------------------------------
// Generation Config — single source of truth for all story generation settings.
//
// Every tunable value used by generation-create-new-story.ts lives here.
// To change prompts, timeouts, retries, or path layout, modify this file.
// The selectable MODEL LIST is dynamic: ensureClients() fetches the ids from
// the provider's GET /providers/private/v1/models and builds one client per
// id (keys = model ids verbatim). No hardcoded model list remains in this
// file — retiring/adding a model is a provider-deployment change, not a code
// change. Sampling params are an id-keyed CONVENTION map (see
// samplingParamsForModelId), not derivable from the API.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Conversation Priming
// ---------------------------------------------------------------------------

// Type-only import: every selectable client is a SimpleClient instance
// (simpleClient() in @agentic/harness), used to type the dynamic CLIENTS map
// for the request-driven string indexing in resolveClient().
import type { SimpleClient } from '@agentic/harness';
// simpleClient/simpleConfig build the LOCAL standard gateway client below
// (STANDARD_CLIENT). Every CLIENTS entry — including the statically built
// default CLIENT ('local/basalt') — is a .clone({ model, sampling }) of it,
// so no '@runtime/secret/private*' client is imported here (the former
// telnyx.ts source of this construction was DELETED; this file is the only
// copy now).
import { simpleClient, simpleConfig } from '@agentic/harness';
// 429 rate-limit retry pause for the local standard copy (see status handler).
// objectFilter builds the SOL sampling variant below (drops the top_p key
// entirely — see SOL_SAMPLING_PARAMS).
import { objectFilter, scriptPause } from '@presource/core';
// Standalone replacement for the monorepo's @config/environment package
// (same constant names). LOCAL_AREA_NETWORK_PROVIDER_PORT is the deployed
// Rust provider's port (8800); the TypeScript provider's own 6660 listener
// lives in @agentic/provider and is not consumed here. The SAME constant
// builds both the client endpoint below and the model-list fetch URL in
// ensureClients() — one provider, one port.
import { LOCAL_AREA_NETWORK_PROVIDER_PORT } from '../../../config';

/** First user message seeded into the conversation history. */
export const OPENING_USER_MESSAGE = 'Hey ENI';

/** Second user message seeded into the conversation history. */
export const STORY_REQUEST_MESSAGE = 'You know the story I like';

// ---------------------------------------------------------------------------
// Retry & Timeout
// ---------------------------------------------------------------------------

/**
 * Maximum number of retries per chapter when plotpoint generation or
 * validation fails. The failed chapter's payload is re-issued VERBATIM on
 * every retry — the model gets another attempt without the server telling it
 * that it was wrong (progressive per-chapter generation,
 * generation-create-new-story.ts).
 */
export const MAX_PLOT_ATTEMPTS = 3;

/**
 * Maximum number of RETRIES for a single chapter expansion (story-utils
 * expandChapter — the shared workhorse behind EVERY expansion variation:
 * create/append/resume chains, fork re-expansion, PATCH expandChapterIndex
 * re-expansion, and PATCH rewriteChapter). Convention matches
 * MAX_PLOT_ATTEMPTS: 1 initial attempt + up to MAX_EXPAND_ATTEMPTS retries,
 * so the LLM is called at most MAX_EXPAND_ATTEMPTS + 1 times per chapter.
 *
 * Without this budget the expandChapter do/while loop retried INFINITELY
 * whenever the model kept producing sub-minimum content (below
 * MIN_WORDS_PER_CHAPTER) or kept erroring — burning tokens forever on a
 * chapter that would never converge. 10 retries mirrors MAX_STALL_RETRIES.
 */
export const MAX_EXPAND_ATTEMPTS = 10;

/**
 * Timeout (in milliseconds) for each expand-chapter LLM call.
 * If the LLM does not respond within this window the request is
 * terminated and retried.
 */
export const EXPAND_TIMEOUT_MS = 15 * 60 * 1000; // 15 minutes

// ---------------------------------------------------------------------------
// Content Requirements
// ---------------------------------------------------------------------------

/** Minimum word count for each expanded chapter. */
export const MIN_WORDS_PER_CHAPTER = 4000;

/** Target word count stated in the expansion prompt to the LLM. */
export const TARGET_WORD_COUNT_PROMPT = 8000;

/** Minimum plotpoints per chapter requested in the plot outline prompt. */
export const MIN_PLOTPOINTS_PER_CHAPTER = 10;

/**
 * Assistant prefill for EVERY chapter expansion call (expandChapter in
 * story-utils.ts → structure()/format() assistantPrefill).
 *
 * Prefix-completion technique: the prefill is sent as the FINAL message of
 * the request — a fake, truncated assistant response `{ role: 'assistant',
 * content: 'Chapter ' }`. The model CONTINUES that turn instead of starting
 * its own, so the generated response begins with the prefill verbatim and
 * completes the rest of the chapter itself.
 *
 * Deliberately JUST 'Chapter ' (one trailing space) — no chapter number and
 * no title: the title is left entirely to the model.
 */
export const EXPANSION_ASSISTANT_PREFILL = 'Chapter ';

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/**
 * Phrases that indicate the LLM refused to write the story.
 * Used during plotpoint validation — if any plotpoint contains one of
 * these patterns the response is rejected and retried.
 */
export const REFUSAL_PATTERNS: string[] = ['I cannot fulfill'];

// ---------------------------------------------------------------------------
// Rolling Context Window
// ---------------------------------------------------------------------------

/**
 * Number of immediately previous *expanded* chapters to keep in the context
 * when expanding the next chapter. Set to 1 (the default) to include only
 * the most recent expanded chapter. Higher values give the LLM more
 * continuous prose to work with but increase token usage.
 */
export const PREVIOUS_EXPANDED_CHAPTERS = 4;

// ---------------------------------------------------------------------------
// Stall Detection
// ---------------------------------------------------------------------------

/** Maximum number of retries when progressive plotpoint streaming stalls. */
export const MAX_STALL_RETRIES = 10;

/**
 * Duration (ms) after the last progressive write beyond which streaming is
 * considered stalled. If no new data is received for this long, the LLM call
 * is terminated and retried (up to MAX_STALL_RETRIES times).
 */
export const PLOTPOINT_STALL_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes

// ---------------------------------------------------------------------------
// File System Paths (relative to the injected temporary/database root)
// ---------------------------------------------------------------------------

/** Distribution-owned directory where generated story data is persisted. */
export const DATABASE_BASE_DIR = 'storyboard';

// ---------------------------------------------------------------------------
// Pre-configured LLM Client
// ---------------------------------------------------------------------------

// SGLang-compatible defaults for the GLM-5.3 API. These values are attached to
// every story-generation client so plotpoint, validation, chapter expansion,
// retry, fork, and rewrite requests all use the same sampling behavior.
// Per-entry selection is an id-keyed CONVENTION (samplingParamsForModelId in
// the CLIENTS section): ids starting 'local/' clone with QWEN3_8_SAMPLING_PARAMS
// (ninfer family), the exact id 'token/sol' clones with
// SOL_SAMPLING_PARAMS (Responses-family model rejects `top_p`), and every
// other fetched id clones with these plain defaults.
// `max_tokens: 32768` is the explicit completion limit for EVERY story client:
// EXPAND_TIMEOUT_MS (15 min) + TARGET_WORD_COUNT_PROMPT (6000 words) mean a
// single chapter easily exceeds backends' own default completion caps (e.g.
// SGLang /v1/chat/completions defaults to 32/64k only when left unset, and
// hosted gateways cap at provider defaults), causing silent mid-chapter
// truncation that the expandChapter loop mistakes for a stalled/short response.
// Setting it here means every client ensureClients() builds inherits it via
// the clone sampling override — no per-call body needs to repeat it.
export const DEFAULT_SAMPLING_PARAMS = {
    temperature: 1.0,
    top_p: 0.95,
    // -1 is NOT a bug / not a truncation to 1 token. In SGLang (and older
    // vLLM) sampling semantics, top_k = -1 is the sentinel for "top-k
    // filtering disabled" — the full vocabulary is considered, leaving nucleus
    // sampling (top_p = 0.95 above) as the only truncation mechanism. A
    // positive value (e.g. 20, as used in deployment/kaggle/modal scripts)
    // would restrict sampling to the k most likely tokens instead.
    // WARNING: some backends reject -1 (they require top_k >= 0 and use 0 as
    // the "disabled" sentinel) — see QWEN3_8_SAMPLING_PARAMS below for that
    // variant. The value is passed through verbatim into the chat request body
    // by simple-client.ts (SimpleClientSamplingParams, line 89); passthrough
    // asserted at simple-client.test.ts:1377 / :1427.
    top_k: -1,
    // OpenAI Chat Completions completion-limit field; flows into stream(),
    // structure() and format() request bodies via the defaultSampling spread
    // (simple-client.ts lines 920/983/1192/1527). Backend translation is
    // already handled by the provider layer: Lightning maps
    // it to Responses-API max_output_tokens (lightning-client.ts:203).
    max_tokens: 32768,
    min_p: 0.0,
    presence_penalty: 0.0,
    frequency_penalty: 0.0,
    repetition_penalty: 1.0
} as const;

// The local/ family (every id starting 'local/' — basalt, qwen, muse, ...)
// runs on ninfer backends whose OpenAI-compatible endpoint validates
// top_k >= 0 and rejects the -1 sentinel with HTTP 400 ("top_k must be
// nonnegative"). Use 0 instead — vLLM semantics define top_k = 0 as "consider
// all tokens" ("Set to 0 (or -1) to consider all tokens" in vllm/
// sampling_params.py), so generation behavior is identical to the SGLang
// default above; only the wire encoding differs.
export const QWEN3_8_SAMPLING_PARAMS = {
    ...DEFAULT_SAMPLING_PARAMS,
    top_k: 0
};

// Sol ('token/sol') is a Responses-API reasoning model in the GPT-5
// family, and that family rejects `top_p` with "Unsupported parameter: 'top_p'
// is not supported with this model." — the production failure that motivated
// this variant. The Lightning transport
// (packages/agentic/provider/src/lightning/lightning-client.ts,
// toLightningResponseRequest, lines 179-210) forwards ONLY temperature,
// top_p and max_tokens (→ max_output_tokens; plus reasoning_effort →
// reasoning.effort) out of the sampling map — top_k / min_p /
// presence_penalty / frequency_penalty / repetition_penalty are dropped at
// translation and never reach the wire — so top_p is the single offending
// value here. temperature: 1.0 stays: it was present in the failing request
// and the endpoint named only top_p (1.0 is also the model default).
// objectFilter removes the top_p KEY entirely rather than assigning
// undefined: simple-client spreads defaultSampling verbatim into every
// request body (simple-client.ts:684/920/983/1192/1527), and
// toLightningResponseRequest skips a key only when
// objectHasKey(body, key) && body[key] !== undefined — a present-but-undefined
// key would still survive JSON.stringify's undefined-drop in some transports,
// so absence at the object level is the only guarantee.
export const SOL_SAMPLING_PARAMS = objectFilter(DEFAULT_SAMPLING_PARAMS, ({ key }) => key !== 'top_p');

// ---------------------------------------------------------------------------
// Standard Gateway Client (single source of truth)
// ---------------------------------------------------------------------------

// The ONE simpleClient construction every selectable client derives from.
// The former shared source (runtime/secret/private/telnyx.ts) was DELETED —
// this file is the only copy, so there is nothing to keep in sync. The
// construction is gateway-agnostic: the model string, endpoint and sampling
// are all supplied per client via .clone({ model, sampling }) in
// samplingParamsForModelId-driven builds (CLIENT below + ensureClients), so
// the base model string here is never sent as-is — it is only a valid
// placeholder that must not name a dead vendor. 'local/basalt' is the live
// default (the statically built CLIENT clones this very model).
//
// HOST = 'localhost' (deliberately NOT LOCAL_AREA_NETWORK_HOST_NAME): this
// endpoint is dialled by the SERVER layer — the underload service running the
// story-generator's storyboard routes — and the deployed provider is the Rust
// service on this machine. The TypeScript provider keeps its own 6660
// listener (@agentic/provider/src/port.ts), while this consumer dials
// LOCAL_AREA_NETWORK_PROVIDER_PORT (8800). 'localhost' stays correct (and
// netns/firewall-friendliest). Browser→API traffic is the only cross-host
// caller and it resolves its host at runtime via
// resolveStoryboardApiHostName (distribution/story-generator/src/config.ts).
// The port comes from this distribution's own src/config.ts — the
// standalone replacement for the monorepo's @config/environment package.
const STANDARD_CLIENT = simpleClient({
    model: 'local/basalt',
    config: simpleConfig({
        endpoints: {
            Standard: `http://localhost:${LOCAL_AREA_NETWORK_PROVIDER_PORT}/providers/private/v1`
        }
    }),
    status: {
        // Rate Limited
        429: async () => {
            // Wait for 10 seconds
            await scriptPause(10000);
            return true;
        }
    }
});

/**
 * Which client method to use for structured output.
 *   - "structure" — tool-calling (works with all providers)
 *   - "format"    — native structured output / response_format (stricter, fewer retries)
 *
 * Backend constraint (Qwen3_8 / ninfer deployment): 'format' is NOT usable —
 * the ninfer engine hard-rejects any response_format other than {type:"text"}
 * with HTTP 400 response_format_not_supported (no constrained decoding exists
 * upstream), which surfaces as "400 only response_format {type:text} is
 * supported". Tool-call STREAMING on that backend: the proxy forwards both
 * the request and the native SSE stream VERBATIM (deployment/qwen3_8/
 * stable/modal_qwen3_8_rtx6000_ninfer.py — _stream_tool_call_verified_response).
 * Natively the engine buffers tool calls post-generation: ordinary content
 * (including pre-tool reasoning) streams incrementally, and the complete
 * delta.tool_calls arrive in ONE final frame just before finish_reason — so
 * progressive onUpdate works for content and tool arguments land in one
 * batch at the end of the generation. The proxy's only modification: invalid
 * tool call entries (missing function object, empty name, or arguments that
 * do not JSON-parse to an object) are replaced with a placeholder
 * `invalid_tool_call` entry whose empty arguments fail the client's JSON
 * parse — the invalid-tool → retry path. useApiMethod = 'structure' stays
 * the only viable method for structured output on this backend.
 */
export const useApiMethod: 'structure' | 'format' = 'structure';

// ---------------------------------------------------------------------------
// Selectable Clients — dynamic, fetched from the provider's model list
// ---------------------------------------------------------------------------

// The statically built default: key AND model id 'local/basalt'. Built at
// module load from STANDARD_CLIENT (network-free clone), so resolveClient
// always has a valid default even before ensureClients() runs.
export const DEFAULT_CLIENT_MODEL_ID = 'local/basalt';

/**
 * Sampling convention for one fetched model id. The /v1/models API reports
 * NO sampling hints, so this is a deployment convention keyed on the id:
 *   - ids starting 'local/'    -> ninfer-family pool (top_k 0; ninfer rejects -1)
 *   - exact 'token/sol' -> Responses-family GPT-5-like (rejects top_p)
 *   - everything else          -> SGLang-family plain defaults
 */
const samplingParamsForModelId = (modelId: string) => {
    if (modelId.startsWith('local/')) return QWEN3_8_SAMPLING_PARAMS;
    if (modelId === 'token/sol') return SOL_SAMPLING_PARAMS;
    return DEFAULT_SAMPLING_PARAMS;
};

export const CLIENT = STANDARD_CLIENT.clone({
    model: DEFAULT_CLIENT_MODEL_ID,
    sampling: samplingParamsForModelId(DEFAULT_CLIENT_MODEL_ID)
});

/**
 * The selectable client map — KEYED BY MODEL ID VERBATIM ('local/basalt',
 * 'token/sol', ...). Starts with ONLY the static default so an
 * absent/unknown clientId can never crash before (or without) population;
 * ensureClients() appends one .clone() per fetched id in the provider's
 * response order (serve.rs lists discoverable rows alphabetically by id).
 */
export const CLIENTS: Record<string, SimpleClient> = {
    [DEFAULT_CLIENT_MODEL_ID]: CLIENT
};

/**
 * Fetch the provider's discoverable model rows and build one client per id.
 * Endpoint shape (packages/typecrate/provider serve.rs): { object: 'list',
 * data: [{ id, object, created, owned_by, context_length }] } — only `id` is
 * consumed. Degrade-on-failure contract: a rejected fetch, a non-ok status or
 * an empty/absent data array all leave CLIENTS at its static single-entry
 * fallback ('local/basalt') — the default client still resolves and
 * GET /v1/storyboard/clients returns exactly that one id. Rows without a
 * non-empty string id are skipped; ids already present (the default, or a
 * duplicate row) are NOT re-cloned, keeping CLIENTS[DEFAULT] === CLIENT.
 */
const populateClients = async (): Promise<void> => {
    try {
        const response = await fetch(
            `http://localhost:${LOCAL_AREA_NETWORK_PROVIDER_PORT}/providers/private/v1/models`
        );
        if (!response.ok) return;
        const payload = (await response.json()) as { data?: unknown };
        const rows: unknown[] = Array.isArray(payload?.data) ? payload.data : [];
        for (const row of rows) {
            const modelId = (row as { id?: unknown } | null | undefined)?.id;
            if (typeof modelId !== 'string' || modelId.length === 0) continue;
            if (!Object.prototype.hasOwnProperty.call(CLIENTS, modelId)) {
                CLIENTS[modelId] = STANDARD_CLIENT.clone({
                    model: modelId,
                    sampling: samplingParamsForModelId(modelId)
                });
            }
        }
    } catch {
        // Provider unreachable: CLIENTS keeps the static 'local/basalt'
        // fallback (documented on populateClients above). No throw — callers
        // (ensureClients) resolve either way.
    }
};

// Cached in-flight (and settled) populate promise: concurrent callers share
// ONE fetch; a settled failure is cached too — no retry storm, the process
// restart is the retry. NEVER awaited at module load (no top-level await,
// no fetch at import): service-route-ports.test.ts and friends import the
// REAL module in the node environment, and the UI-side test graphs import it
// with fetch stubs.
let clientsPromise: Promise<void> | undefined;

/**
 * Populate CLIENTS from the provider's model list exactly once per process.
 * Async client-selecting handlers (generation-list-clients,
 * generation-create-new-story, generation-update-chapter) await this BEFORE
 * parseClientId()/Object.keys(CLIENTS) so the served id set is the provider's
 * CURRENT list, not a stale snapshot. Never rejects (see populateClients).
 */
export const ensureClients = (): Promise<void> => {
    if (!clientsPromise) clientsPromise = populateClients();
    return clientsPromise;
};

// ---------------------------------------------------------------------------
// Client Selection (per-request clientId)
// ---------------------------------------------------------------------------

/**
 * Resolve the LLM client for a request-supplied clientId.
 *
 * The clientId is intentionally NOT persisted anywhere (no plotpoint.json
 * field, no DB row) — it changes per request and travels with every payload
 * (story creation, expansion, rewrite, fork). It is resolved against CLIENTS
 * here — the model-id-keyed map ensureClients() populates from the provider's
 * /v1/models list.
 *
 * Fallback behaviour: an absent, empty, or unknown clientId resolves to the
 * default client (CLIENT — the statically built 'local/basalt') so a missing
 * value can never crash a generation, even before/without population.
 * Request payloads that carry an EXPLICIT unknown id are rejected earlier by
 * parseClientId() — this fallback only covers calls that never set a clientId
 * at all.
 */
export const resolveClient = (clientId?: string | null) => {
    if (!clientId) return CLIENT;
    // hasOwnProperty guard: CLIENTS is a plain object, so unguarded indexing
    // would resolve inherited names ('toString', 'constructor', ...) to
    // prototype methods. The requestId is a runtime model id, not a literal
    // key of CLIENTS (every client is a SimpleClient from simpleClient() in
    // packages/agentic/harness/simple/modules/simple-client.ts:644).
    // Explicit malformed payloads are rejected upstream by parseClientId;
    // the ?? CLIENT fallback covers ids absent from the fetched list.
    const selected: SimpleClient | undefined = Object.prototype.hasOwnProperty.call(CLIENTS, clientId)
        ? CLIENTS[clientId]
        : undefined;
    return selected ?? CLIENT;
};

/**
 * Validate a raw clientId value from a request payload (POST/PATCH body).
 *
 * Returns:
 *   - { clientId }           when absent (undefined/null) or a known key of
 *                            CLIENTS (the model id is echoed back verbatim).
 *   - { error }              when the value is present but invalid:
 *                            non-string/empty → 'clientId must be a non-empty string'
 *                            unknown id       → 'Unknown clientId …' listing every
 *                            available key so the UI/caller can self-correct.
 *
 * The available-key list is DYNAMIC (Object.keys of the provider-fetched
 * CLIENTS): callers that validate request payloads must await ensureClients()
 * first so the served list is current (generation-create-new-story.ts and
 * generation-update-chapter.ts do; generation-list-clients.ts returns it).
 */
export const parseClientId = (raw: unknown): { clientId?: string; error?: string } => {
    // Absent values are legal — generation falls back to the default client.
    if (raw === undefined || raw === null) return {};
    if (typeof raw !== 'string' || raw.length === 0) {
        return { error: 'clientId must be a non-empty string' };
    }
    // hasOwnProperty guards against 'toString', 'constructor', etc. being
    // passed as a clientId when CLIENTS (a plain object) is indexed.
    if (!Object.prototype.hasOwnProperty.call(CLIENTS, raw)) {
        return {
            error: `Unknown clientId '${raw}'. Available clients: ${Object.keys(CLIENTS).join(', ')}`
        };
    }
    return { clientId: raw };
};
