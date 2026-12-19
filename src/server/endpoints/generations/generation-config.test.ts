// Tests for generation-config.ts's DYNAMIC client contract.
//
// The runtime clients are mocked (same pattern as the pre-dynamic suite) so
// no provider initialization is evaluated. What is under test is the
// distribution-owned contract ONLY:
//   - CLIENTS is keyed by MODEL IDS fetched from the provider's
//     GET /providers/private/v1/models (data[].id, verbatim, in response
//     order) via the cached ensureClients() promise — no hardcoded list.
//   - The sampling convention map: 'local/*' → QWEN3_8_SAMPLING_PARAMS,
//     exact 'token/sol' → SOL_SAMPLING_PARAMS, else DEFAULT.
//   - Degradation: a rejected/non-ok/empty provider response leaves the
//     static single-entry default ('local/basalt'); nothing throws.
//   - resolveClient/parseClientId keep the hasOwnProperty + fallback shape,
//     now against the dynamic key set.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
    const createClient = () => {
        const client: { clone: ReturnType<typeof vi.fn> } = {
            clone: vi.fn()
        };
        client.clone.mockReturnValue(client);
        return client;
    };

    // The standard gateway client inside generation-config.ts is built by
    // simpleClient(simpleConfig(...)) — this mock instance is what those
    // factories hand back, and it is ALSO what every clone (the mocked clone
    // returns itself) hands back. All entries therefore share this one mock
    // instance; what makes per-entry assertions bite is the clone CALL ARGS
    // (model + sampling), not object identity.
    const STANDARD_CLIENT = createClient();

    return {
        STANDARD_CLIENT,
        // simpleClient is called exactly once per module evaluation (the
        // standard client); simpleConfig mirrors the real factory's shape (the
        // raw configuration is stored under `.config`).
        simpleClient: vi.fn(() => STANDARD_CLIENT),
        simpleConfig: vi.fn((configuration: Record<string, unknown>) => ({
            config: configuration
        })),
        // No-op pause so the standard copy's 429 rate-limit handler can be
        // invoked in tests without a real 10-second sleep.
        scriptPause: vi.fn(async () => undefined)
    };
});

// Mock the import paths used by generation-config.ts so no API keys or
// provider initialization are evaluated while the contract is tested. The
// mock surface mirrors the CURRENT named imports of generation-config.ts:
// simpleClient/simpleConfig from '@agentic/harness' build the single standard
// gateway client; every selectable entry (the static default CLIENT included)
// derives from it via .clone({ model, sampling }).
vi.mock('@agentic/harness', () => ({
    simpleClient: mocks.simpleClient,
    simpleConfig: mocks.simpleConfig
}));
// scriptPause is no-op'd (kept with the real module's other exports) so the
// standard copy's 429 rate-limit retry handler runs instantly under test.
vi.mock('@presource/core', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@presource/core')>();
    return { ...actual, scriptPause: mocks.scriptPause };
});

// The distribution's own standalone replacement for @config/environment —
// the deployed Rust provider port baked into the standard client's endpoint
// AND into the ensureClients() model-list fetch URL (same provider).
import { LOCAL_AREA_NETWORK_PROVIDER_PORT } from '../../../config';

// The provider models endpoint generation-config.ts dials (serve.rs shape:
// { object: 'list', data: [{ id, object, created, owned_by, context_length }] }).
const MODELS_URL = `http://localhost:${LOCAL_AREA_NETWORK_PROVIDER_PORT}/providers/private/v1/models`;

// A well-formed /v1/models payload for the given ids (row fields beyond `id`
// are irrelevant to the consumer — populateClients reads `id` only).
const modelsResponse = (ids: string[]) => ({
    ok: true,
    status: 200,
    json: async () => ({
        object: 'list',
        data: ids.map((id) => ({ id, object: 'model', created: 1, owned_by: 'localhost', context_length: 4096 }))
    })
});

type GenerationConfigModule = typeof import('./generation-config');

// Fresh module instance per test: CLIENTS/clientsPromise are module state, so
// each contract case (populated / failed / pre-population) imports the module
// anew with vi.resetModules(). Mock factories registered via vi.mock persist
// across resets; mock call histories are cleared here so per-import counts
// (simpleClient x1, clone = 1 default + N fetched-new) are exact.
let fetchSpy: ReturnType<typeof vi.fn>;

const freshConfig = async (): Promise<GenerationConfigModule> => {
    vi.resetModules();
    mocks.simpleClient.mockClear();
    mocks.simpleConfig.mockClear();
    mocks.scriptPause.mockClear();
    mocks.STANDARD_CLIENT.clone.mockClear();
    return (await import('./generation-config')) as GenerationConfigModule;
};

beforeEach(() => {
    // Spy the GLOBAL fetch every test controls — populateClients reads it at
    // call time, so stubbing before/after import does not matter.
    fetchSpy = vi.spyOn(globalThis, 'fetch');
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe('generation sampling defaults', () => {
    it('defines the exact SGLang-compatible defaults', async () => {
        // top_k: -1 is the SGLang/vLLM sentinel for "top-k filtering disabled"
        // (full vocabulary considered); it is intentionally negative, not an error.
        // max_tokens: 32768 is the explicit completion limit every story client
        // inherits (long-form expansion would otherwise hit backend default
        // caps and silently truncate mid-chapter).
        const { DEFAULT_SAMPLING_PARAMS } = await import('./generation-config');
        expect(DEFAULT_SAMPLING_PARAMS).toEqual({
            temperature: 1.0,
            top_p: 0.95,
            top_k: -1,
            max_tokens: 32768,
            min_p: 0.0,
            presence_penalty: 0.0,
            frequency_penalty: 0.0,
            repetition_penalty: 1.0
        });
    });

    it('derives the ninfer (local/*) defaults with a nonnegative top_k', async () => {
        // The ninfer backends behind every 'local/' id reject top_k: -1 (HTTP
        // 400 "top_k must be nonnegative"); top_k: 0 is the vLLM-style sentinel
        // for "consider all tokens" — same behavior as -1, compliant encoding.
        const { QWEN3_8_SAMPLING_PARAMS } = await import('./generation-config');
        expect(QWEN3_8_SAMPLING_PARAMS).toEqual({
            temperature: 1.0,
            top_p: 0.95,
            top_k: 0,
            max_tokens: 32768,
            min_p: 0.0,
            presence_penalty: 0.0,
            frequency_penalty: 0.0,
            repetition_penalty: 1.0
        });
    });

    it('drops top_p for the Sol Responses model', async () => {
        // 'token/sol' is a GPT-5-family Responses model that rejects
        // top_p outright: "Unsupported parameter: 'top_p' is not supported with
        // this model." top_p is removed as a KEY (not set to undefined) —
        // simple-client spreads sampling verbatim into request bodies, and the
        // Lightning Responses translation only skips keys absent from the body.
        const { SOL_SAMPLING_PARAMS } = await import('./generation-config');
        expect(SOL_SAMPLING_PARAMS).toEqual({
            temperature: 1.0,
            top_k: -1,
            max_tokens: 32768,
            min_p: 0.0,
            presence_penalty: 0.0,
            frequency_penalty: 0.0,
            repetition_penalty: 1.0
        });
        // toEqual treats undefined-valued keys as equal to absent keys, so the
        // own-property check is what pins true key absence on the wire.
        expect(Object.prototype.hasOwnProperty.call(SOL_SAMPLING_PARAMS, 'top_p')).toBe(false);
        // Every other default survives unchanged.
        expect(Object.keys(SOL_SAMPLING_PARAMS)).toEqual([
            'temperature',
            'top_k',
            'max_tokens',
            'min_p',
            'presence_penalty',
            'frequency_penalty',
            'repetition_penalty'
        ]);
    });
});

describe('EXPANSION_ASSISTANT_PREFILL', () => {
    it('is exactly "Chapter " — one trailing space, no number, no title', async () => {
        // Prefix-completion contract pinned against the REAL (unmocked) config:
        // the literal is mirrored in story-utils.test.ts's generation-config
        // mock, where expandChapter's assistantPrefill passthrough is asserted
        // against the same literal. The trailing space is load-bearing —
        // 'Chapter' alone would run the prefill into the model's next token.
        const { EXPANSION_ASSISTANT_PREFILL } = await import('./generation-config');
        expect(EXPANSION_ASSISTANT_PREFILL).toBe('Chapter ');
    });
});

describe('standard gateway client construction', () => {
    // The standard client is module-private; its construction is pinned
    // through the mocked simpleClient/simpleConfig factories (single call per
    // fresh module import — the helper clears histories first).
    it('is built once with the localhost provider endpoint and the live default model', async () => {
        fetchSpy.mockResolvedValue(modelsResponse(['local/basalt']));
        await freshConfig();

        expect(mocks.simpleClient).toHaveBeenCalledTimes(1);
        expect(mocks.simpleConfig).toHaveBeenCalledTimes(1);
        // Endpoint: machine-local localhost + the deployed Rust provider port
        // from the distribution's own src/config.ts (the TypeScript provider's
        // 6660 listener lives in @agentic/provider and is not consumed here).
        expect(mocks.simpleConfig.mock.calls[0][0]).toEqual({
            endpoints: {
                Standard: `http://localhost:${LOCAL_AREA_NETWORK_PROVIDER_PORT}/providers/private/v1`
            }
        });
        const configuration = mocks.simpleClient.mock.calls[0][0] as {
            model: string;
            config: unknown;
            status: Record<number, () => Promise<boolean>>;
        };
        // The base model string is the LIVE default — it never names a dead
        // vendor and is overridden by every per-entry clone anyway.
        expect(configuration.model).toBe('local/basalt');
        expect(configuration.config).toBe(mocks.simpleConfig.mock.results[0].value);
        expect(Object.keys(configuration.status)).toEqual(['429']);
    });

    it('retries 429 rate limits after a 10-second pause', async () => {
        fetchSpy.mockResolvedValue(modelsResponse(['local/basalt']));
        await freshConfig();

        const configuration = mocks.simpleClient.mock.calls[0][0] as {
            status: Record<number, () => Promise<boolean>>;
        };
        // Handler contract: wait 10 seconds, then return true (retry). scriptPause
        // is mocked, so the wait is a no-op under test.
        await expect(configuration.status[429]()).resolves.toBe(true);
        expect(mocks.scriptPause).toHaveBeenCalledWith(10000);
    });
});

describe('dynamic CLIENTS population (ensureClients)', () => {
    it('does not fetch at import time and starts with ONLY the static default', async () => {
        // The fetch spy would record any import-time call; the contract is
        // "no fetch at import" (service-route-ports.test.ts and friends import
        // the REAL module in graphs without a provider).
        fetchSpy.mockResolvedValue(modelsResponse(['local/basalt', 'sail/glm5']));
        const config = await freshConfig();

        expect(fetchSpy).not.toHaveBeenCalled();
        // Pre-population shape: single static entry, CLIENT is that entry.
        expect(Object.keys(config.CLIENTS)).toEqual(['local/basalt']);
        expect(config.CLIENT).toBe(config.CLIENTS['local/basalt']);
        // The static default is cloned from the standard client with the
        // ninfer-compliant (top_k: 0) variant — exactly ONE clone call so far.
        expect(mocks.STANDARD_CLIENT.clone).toHaveBeenCalledTimes(1);
        expect(mocks.STANDARD_CLIENT.clone).toHaveBeenNthCalledWith(1, {
            model: 'local/basalt',
            sampling: config.QWEN3_8_SAMPLING_PARAMS
        });
        // Selection degrades safely pre-population: unknown ids → default.
        expect(config.resolveClient()).toBe(config.CLIENT);
        expect(config.resolveClient(null)).toBe(config.CLIENT);
        expect(config.resolveClient('')).toBe(config.CLIENT);
        expect(config.resolveClient('sail/glm5')).toBe(config.CLIENT);
        expect(config.resolveClient('toString')).toBe(config.CLIENT);
        expect(config.parseClientId('sail/glm5')).toEqual({
            clientId: undefined,
            error: "Unknown clientId 'sail/glm5'. Available clients: local/basalt"
        });
    });

    it('builds one client per fetched id — keys verbatim, response order, sampling convention', async () => {
        // Response order is the provider's (serve.rs lists discoverable rows
        // alphabetically); 'local/basalt' is included to pin the
        // already-present skip (identity lockstep, no re-clone) and the
        // 'local/*' convention; 'token/sol' pins the SOL variant; the
        // rest pin the plain defaults.
        const fetched = [
            'local/basalt',
            'local/qwen',
            'makora/ds4-flash',
            'sail/kimi3',
            'token/sol',
            'vultr/glm-5.3'
        ];
        fetchSpy.mockResolvedValue(modelsResponse(fetched));
        const config = await freshConfig();

        await config.ensureClients();

        // ONE fetch to the provider models URL — verbatim port + path.
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(fetchSpy).toHaveBeenCalledWith(MODELS_URL);
        // Keys = fetched ids verbatim, in response order; the static default
        // keeps its position (it was first in the fetched list) and its identity.
        expect(Object.keys(config.CLIENTS)).toEqual(fetched);
        expect(config.CLIENTS['local/basalt']).toBe(config.CLIENT);
        // Clone calls: 1 static default + 5 fetched-new ids (basalt skipped),
        // each pinned as { model: <id verbatim>, sampling: <convention> }.
        expect(mocks.STANDARD_CLIENT.clone).toHaveBeenCalledTimes(6);
        expect(mocks.STANDARD_CLIENT.clone).toHaveBeenNthCalledWith(2, {
            model: 'local/qwen',
            sampling: config.QWEN3_8_SAMPLING_PARAMS
        });
        expect(mocks.STANDARD_CLIENT.clone).toHaveBeenNthCalledWith(3, {
            model: 'makora/ds4-flash',
            sampling: config.DEFAULT_SAMPLING_PARAMS
        });
        expect(mocks.STANDARD_CLIENT.clone).toHaveBeenNthCalledWith(4, {
            model: 'sail/kimi3',
            sampling: config.DEFAULT_SAMPLING_PARAMS
        });
        expect(mocks.STANDARD_CLIENT.clone).toHaveBeenNthCalledWith(5, {
            model: 'token/sol',
            sampling: config.SOL_SAMPLING_PARAMS
        });
        expect(mocks.STANDARD_CLIENT.clone).toHaveBeenNthCalledWith(6, {
            model: 'vultr/glm-5.3',
            sampling: config.DEFAULT_SAMPLING_PARAMS
        });
        // Selection now echoes fetched ids; the parseClientId available-list
        // is the dynamic key set (response order).
        expect(config.parseClientId('token/sol')).toEqual({ clientId: 'token/sol' });
        expect(config.parseClientId('local/qwen')).toEqual({ clientId: 'local/qwen' });
        expect(config.parseClientId('BASALT')).toEqual({
            clientId: undefined,
            error: `Unknown clientId 'BASALT'. Available clients: ${fetched.join(', ')}`
        });
        // Retired shorthand keys are unknown ids now — the hasOwnProperty
        // guard rejects them (prototype names included).
        expect(config.parseClientId('toString')).toEqual({
            clientId: undefined,
            error: `Unknown clientId 'toString'. Available clients: ${fetched.join(', ')}`
        });
    });

    it('reuses the cached populate promise (one fetch across concurrent + later calls)', async () => {
        fetchSpy.mockResolvedValue(modelsResponse(['local/basalt', 'vultr/glm-5.3']));
        const config = await freshConfig();

        // Concurrent callers share the ONE in-flight fetch.
        await Promise.all([config.ensureClients(), config.ensureClients(), config.ensureClients()]);
        await config.ensureClients();

        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(Object.keys(config.CLIENTS)).toEqual(['local/basalt', 'vultr/glm-5.3']);
    });

    it('skips malformed rows and duplicate ids without throwing', async () => {
        fetchSpy.mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => ({
                object: 'list',
                data: [
                    { id: 'local/basalt' }, // duplicate of the static default
                    { id: '' }, // empty id — skipped
                    { id: 42 }, // non-string id — skipped
                    null, // malformed row — skipped
                    { object: 'model' }, // id-less row — skipped
                    { id: 'sail/glm5' }
                ]
            })
        });
        const config = await freshConfig();

        await config.ensureClients();

        expect(Object.keys(config.CLIENTS)).toEqual(['local/basalt', 'sail/glm5']);
        expect(config.CLIENTS['local/basalt']).toBe(config.CLIENT);
    });

    it('caches a rejected fetch and keeps the static fallback (no throw)', async () => {
        fetchSpy.mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:8800'));
        const config = await freshConfig();

        // Never rejects — callers (handlers) resolve either way.
        await expect(config.ensureClients()).resolves.toBeUndefined();
        await config.ensureClients();
        expect(fetchSpy).toHaveBeenCalledTimes(1);

        expect(Object.keys(config.CLIENTS)).toEqual(['local/basalt']);
        expect(config.resolveClient('local/qwen')).toBe(config.CLIENT);
        expect(config.parseClientId('local/qwen')).toEqual({
            clientId: undefined,
            error: "Unknown clientId 'local/qwen'. Available clients: local/basalt"
        });
    });

    it('keeps the static fallback on a non-ok status, empty data, and a missing data key', async () => {
        // Each degradation shape needs a fresh module (the settle is cached).
        const shapes = [
            { ok: false, status: 503, json: async () => ({ object: 'list', data: [] }) },
            { ok: true, status: 200, json: async () => ({ object: 'list', data: [] }) },
            { ok: true, status: 200, json: async () => ({ object: 'list' }) }
        ];
        for (const shape of shapes) {
            fetchSpy.mockResolvedValue(shape);
            const config = await freshConfig();
            await config.ensureClients();
            expect(Object.keys(config.CLIENTS)).toEqual(['local/basalt']);
        }
    });
});

describe('parseClientId value typing (dynamic key set)', () => {
    it('treats an absent value as the legal default-client signal', async () => {
        const { parseClientId } = await freshConfig();
        expect(parseClientId(undefined)).toEqual({});
        expect(parseClientId(null)).toEqual({});
    });

    it('rejects non-string clientId values with the type error', async () => {
        const { parseClientId } = await freshConfig();
        expect(parseClientId(7).error).toBe('clientId must be a non-empty string');
        expect(parseClientId('').error).toBe('clientId must be a non-empty string');
        expect(parseClientId({}).error).toBe('clientId must be a non-empty string');
        expect(parseClientId([]).error).toBe('clientId must be a non-empty string');
        expect(parseClientId(true).error).toBe('clientId must be a non-empty string');
    });

    it('accepts the fetched id verbatim and rejects everything else', async () => {
        fetchSpy.mockResolvedValue(modelsResponse(['local/basalt', 'token/sol']));
        const config = await freshConfig();
        await config.ensureClients();

        expect(config.parseClientId('local/basalt')).toEqual({ clientId: 'local/basalt' });
        expect(config.parseClientId('token/sol')).toEqual({ clientId: 'token/sol' });
        // The old shorthand keys and dead-vendor ids are unknown now — the
        // available-list is the dynamic key set, not a stale literal.
        expect(config.parseClientId('BASALT')).toEqual({
            clientId: undefined,
            error: "Unknown clientId 'BASALT'. Available clients: local/basalt, token/sol"
        });
        expect(config.parseClientId('Qwen3_8')).toEqual({
            clientId: undefined,
            error: "Unknown clientId 'Qwen3_8'. Available clients: local/basalt, token/sol"
        });
        expect(config.parseClientId('STRATA')).toEqual({
            clientId: undefined,
            error: "Unknown clientId 'STRATA'. Available clients: local/basalt, token/sol"
        });
    });
});
