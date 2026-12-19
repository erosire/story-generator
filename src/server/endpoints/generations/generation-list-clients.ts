import { asHandlerMethod } from '@underload/service';
import { CLIENTS, ensureClients } from './generation-config';

/**
 * GET /v1/storyboard/clients
 *
 * Returns the ids of every selectable story-generation LLM client
 * (Object.keys of the provider-fetched CLIENTS map in generation-config.ts —
 * model ids verbatim, in the provider's /v1/models response order).
 *
 * ensureClients() is awaited FIRST so the served id set is the provider's
 * CURRENT discoverable list, not the pre-population fallback. Degradation:
 * if the provider is unreachable the populate promise settles with CLIENTS
 * at its static single entry, so this endpoint answers { clients:
 * ['local/basalt'] } — the same id the server default (CLIENT) and the UI
 * default (DEFAULT_CLIENT_ID, src/context/store.tsx) pin.
 *
 * The story-generator UI renders these ids as the top-right client dropdown
 * and sends the user's choice back as `clientId` in every generation payload
 * (POST create/fork, PATCH expand/rewrite). Client ids are intentionally NOT
 * stored in the database — this endpoint is the only way a client discovers
 * the currently available set, keeping the UI in sync with the deployment.
 *
 * Response: { clients: string[] } - e.g. { clients: ['local/basalt', 'token/sol', ...] }.
 */
export const generationListClients = asHandlerMethod(async () => {
    // Populate before reading the keys — cheap after the first call (cached
    // promise in generation-config.ts), one fetch on a cold server.
    await ensureClients();
    return {
        status: 200,
        response: { clients: Object.keys(CLIENTS) }
    };
});
