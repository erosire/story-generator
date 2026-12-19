// Tests for the /v1/storyboard/clients endpoint (generation-list-clients.ts).
//
// The endpoint must expose exactly the selectable LLM client ids that
// generation-config.ts serves — the keys of the PROVIDER-FETCHED CLIENTS map
// (model ids verbatim, response order), after awaiting ensureClients(). The
// story-generator UI renders these ids as the top-right client dropdown and
// submits the user's choice as `clientId` in every generation payload.
//
// The runtime clients are mocked (same pattern as generation-config.test.ts)
// so no API keys or provider initialization are evaluated; global fetch is
// stubbed per test to drive populateClients(). The handler itself is trivial
// but its CONTRACT (populate-first, exact fetched id set, 200, no
// body/path requirements, static fallback on provider failure) is the part
// under test.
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
    // returns itself) hands back.
    const STANDARD_CLIENT = createClient();

    return {
        STANDARD_CLIENT,
        simpleClient: vi.fn(() => STANDARD_CLIENT),
        simpleConfig: vi.fn((configuration: Record<string, unknown>) => ({
            config: configuration
        }))
    };
});

// Mock surface mirrors the CURRENT named imports of generation-config.ts:
// simpleClient/simpleConfig from '@agentic/harness' build the single standard
// gateway client; the static default and every populated entry derive from
// it via .clone({ model, sampling }).
vi.mock('@agentic/harness', () => ({
    simpleClient: mocks.simpleClient,
    simpleConfig: mocks.simpleConfig
}));

// The provider models endpoint (serve.rs shape) — generation-config.ts dials
// it inside populateClients; the handler under test never fetches directly.
import { LOCAL_AREA_NETWORK_PROVIDER_PORT } from '../../../config';

const MODELS_URL = `http://localhost:${LOCAL_AREA_NETWORK_PROVIDER_PORT}/providers/private/v1/models`;

const modelsResponse = (ids: string[]) => ({
    ok: true,
    status: 200,
    json: async () => ({
        object: 'list',
        data: ids.map((id) => ({ id, object: 'model', created: 1, owned_by: 'localhost', context_length: 4096 }))
    })
});

// Fresh module instance per test: CLIENTS/clientsPromise are module state
// (the populate settle is cached), so every case re-imports handler + config
// after vi.resetModules().
type Handler = (ctx: unknown, parameters: unknown, variables: unknown) => Promise<{ status: number; response: { clients?: string[] } }>;

const freshHandler = async (): Promise<Handler> => {
    vi.resetModules();
    const { generationListClients } = await import('./generation-list-clients');
    return generationListClients as unknown as Handler;
};

let fetchSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch');
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe('generationListClients', () => {
    it('awaits population and returns the fetched model ids verbatim, in response order', async () => {
        // The provider's discoverable set (alphabetical, as serve.rs lists):
        // the served id set IS this list — keys are model ids, not shorthand.
        const fetched = ['local/basalt', 'local/qwen', 'sail/glm5', 'token/sol', 'vultr/glm-5.3'];
        fetchSpy.mockResolvedValue(modelsResponse(fetched));
        const handler = await freshHandler();

        const result = await handler({} as any, { path: {}, query: {}, body: {} } as any, {} as any);

        expect(result.status).toBe(200);
        expect(fetchSpy).toHaveBeenCalledWith(MODELS_URL);
        // Explicit literal, NOT Object.keys of anything: the endpoint's whole
        // contract is the exact id set + order the UI dropdown renders.
        expect(result.response.clients).toEqual(fetched);
    });

    it('returns the static single-entry fallback when the provider is unreachable', async () => {
        // Degradation contract (generation-config.ts populateClients): a
        // rejected fetch settles the cached promise with CLIENTS at its
        // static default — the list endpoint answers with exactly that one
        // id (the same id CLIENT/DEFAULT_CLIENT_ID pin), never an error.
        fetchSpy.mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:8800'));
        const handler = await freshHandler();

        const result = await handler({} as any, { path: {}, query: {}, body: {} } as any, {} as any);

        expect(result.status).toBe(200);
        expect(result.response.clients).toEqual(['local/basalt']);
    });

    it('returns a plain string array with no extra properties', async () => {
        fetchSpy.mockResolvedValue(modelsResponse(['local/basalt', 'vultr/glm-5.3']));
        const handler = await freshHandler();

        const result = await handler({} as any, { path: {}, query: {}, body: {} } as any, {} as any);

        expect(result.response).toEqual({ clients: expect.any(Array) });
        expect(result.response.clients).toEqual(['local/basalt', 'vultr/glm-5.3']);
        for (const clientId of result.response.clients!) {
            expect(typeof clientId).toBe('string');
            expect(clientId.length).toBeGreaterThan(0);
        }
    });

    it('requires no path parameters or body (client ids are a server deployment detail)', async () => {
        // Missing path/body must not affect the response — the route is a
        // simple collection listing with no routing variables.
        fetchSpy.mockResolvedValue(modelsResponse(['local/basalt', 'local/qwen', 'sail/glm5']));
        const handler = await freshHandler();

        const result = await handler({} as any, {} as any, {} as any);

        expect(result.status).toBe(200);
        expect(Array.isArray(result.response.clients)).toBe(true);
        // 3 fetched ids (mocked provider set for this test).
        expect(result.response.clients).toEqual(['local/basalt', 'local/qwen', 'sail/glm5']);
    });
});
