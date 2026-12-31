// Per-file jsdom environment options (parsed by vitest's docblock scanner):
// run this file's window at the HTTPS origin matching the deployed GitHub
// Pages shape, so the integrated suite exercises the app exactly as it is
// served in production. hostname stays 'localhost', so
// resolveStoryboardApiHostName and every other origin-derived behavior is
// identical to the rest of the suite; only location.protocol differs.
// NOTE: never write the directive's @-prefixed literal into a COMMENT in a
// test file — the scanner would try to JSON.parse whatever follows it.
// @vitest-environment-options {"url": "https://localhost:3000/"}
//
// Tests for the Story Generator dashboard.
//
// Covers the integrated UI behaviour:
//   - initial empty state ("Select one") with input area visible
//   - sidebar lists stories and can be toggled
//   - Generate creates a new story and POSTs to the server
//   - a 404 right after POST keeps polling until the first 200 with chapters
//   - auto-refresh picks up new stories from the server
//   - the [->] action opens the in-place append-chapters dialog (notes +
//     chapter count + Append) and POSTs the append envelope to the same
//     storyId; server 400s keep the dialog open with the error inline
//   - the action bar's LEFT icon-only Copy control writes the entire story's
//     plotpoints to the clipboard — "[Story title]" header + one
//     "Chapter N:" dash-list block per chapter, nothing else — and flashes
//     accent / "Copied!" for ~1.6s; it hides when no chapter carries
//     plotpoints
//   - the ▶ resume action appears when a story's plotline sits below its
//     target (interrupted generation) and POSTs the resume envelope; server
//     400s surface inline via the content-error banner
//   - the per-chapter delete (trash) button opens a confirmation dialog; only
//     the confirm PATCHes { deleteChapterIndex, deleteChapterRevisionIndex }
//     for the dropdown-selected revision — deleting the last revision returns
//     the chapter to plotlines-only (expandable again); cancel sends nothing
//   - the "Delete Chapter" pill is revealed by SHOWING a chapter's plotpoints
//     (hidden while collapsed); confirming PATCHes { removeChapterIndex } and
//     the story shrinks to the renumbered chapter list; cancel sends nothing
//   - the story stats bar (total chapters / total words / estimated tokens)
//     renders before the chapter listing
//   - the Terminate control inside the processing banner PATCHes
//     { abortJob: true } to the story URL and retires the banner on success
//   - the sidebar sorts by the USER-ACTION timestamp (lastActionedAt): triggering
//     a data-mutating action (re-expand PATCH) moves that story to the top, while
//     read-only viewing (selection) NEVER reorders the list
//
// fetch is mocked globally. Poll interval is overridden via configOverrides to a
// tiny value so the loop advances quickly under real timers.

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StoryGeneratorApp } from './App';
import {
    cancelPendingStorageWrites,
    didLastMirrorWriteFail,
    saveRecordsToStorage
} from './context/store';
// storyCacheResetForTests wipes the fake IndexedDB mirror between tests;
// storyCacheSet seeds a mirror payload the way saveRecordsToStorage's
// fire-and-forget mirror call would; storyCacheGet reads the mirror back in
// the mobile-storage tests (see src/context/storyCache.ts).
import { storyCacheGet, storyCacheResetForTests, storyCacheSet } from './context/storyCache';
import { injectGlobalStyles } from './styles/global';

const BASE_URL = 'http://test.local/v1/storyboard/generations';
const POLL_INTERVAL_MS = 10;

// Read the CURRENT per-story records cache layout ('storyGenerator:story:<storyId>'
// keys — one key per story, see saveRecordsToStorage in src/context/store.tsx)
// as one concatenated string, so assertions can check "some cached story
// payload contains X" without knowing which story key holds it. The legacy
// single-blob key ('storyGenerator:records') is intentionally NOT included —
// it only exists pre-migration and is removed on first load.
const readRecordsCacheRaw = (): string => {
    const chunks: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && key.startsWith('storyGenerator:story:')) {
            chunks.push(localStorage.getItem(key) ?? '');
        }
    }
    return chunks.join('\n');
};

const mockResponse = (status: number, body: unknown) =>
    ({
        ok: status >= 200 && status < 300,
        status,
        json: async () => body
    }) as any;

// Read the injected Emotion rule block for a styled element's generated class
// (the styled() factory emits `css-<hash>` classes whose flat rules live in
// the injected <style> tags — textContent in emotion's non-speedy test mode,
// the parsed CSSOM otherwise; both are collected so the helper works either
// way). Returns the rule slice from the class selector through its closing
// brace (emotion's class rules are flat — no nested braces).
const readEmotionRule = (element: Element): string => {
    const emotionClass = element.className.split(/\s+/).find((name) => name.startsWith('css-'));
    expect(emotionClass).toBeTruthy();
    let rules = '';
    Array.from(document.querySelectorAll('style')).forEach((tag) => {
        rules += `${tag.textContent ?? ''}\n`;
    });
    Array.from(document.styleSheets).forEach((sheet) => {
        try {
            Array.from((sheet as CSSStyleSheet).cssRules).forEach((rule) => {
                rules += `${rule.cssText}\n`;
            });
        } catch {
            // Locked/cross-origin sheets — the textContent pass covers them.
        }
    });
    const at = rules.indexOf(`.${emotionClass}`);
    expect(at).not.toBe(-1);
    const end = rules.indexOf('}', at);
    return rules.slice(at, end === -1 ? at + 600 : end + 1);
};

describe('StoryGeneratorApp', () => {
    // Default fetch mock: GET / returns an empty story list. Individual
    // tests override specific calls as needed. Setting a sane default avoids
    // BootstrapLayer catch-paths and the act() warnings that come from
    // an unresolved promise firing setState after the test completes.
    beforeEach(() => {
        // Clear localStorage to prevent cross-test contamination from the
        // auto-persist useEffect (scheduleSaveRecordsToStorage) in the store.
        localStorage.clear();
        vi.stubGlobal(
            'fetch',
            vi.fn((url: string, init?: any) => {
                if (!init || init.method === 'GET') {
                    return Promise.resolve(mockResponse(200, { stories: [] }));
                }
                return Promise.resolve(mockResponse(200, {}));
            })
        );
    });
    afterEach(() => {
        // Restore real timers defensively: the fake-timer tests
        // (auto-refresh, background-job animation) call vi.useRealTimers()
        // at the END of their body — a mid-body assertion failure would
        // otherwise leak fake timers into every subsequent test in this
        // file (timers control the sidebar refresh + poll loops).
        vi.useRealTimers();
        // Unmount FIRST so the store's records-persist effect cannot fire a
        // mirror write after teardown (the unmount latch flips didHydrateRef).
        // Vitest's globals:true auto-cleanup runs afterEach hooks BEFORE the
        // global teardown, but our FIRST afterEach hook (the IndexedDB mirror
        // reset below) runs before that auto-cleanup — an unmount here is the
        // deterministic way to guarantee no post-reset put lands.
        cleanup();
        cancelPendingStorageWrites();
        localStorage.clear();
        vi.unstubAllGlobals();
    });
    // Wipe the IndexedDB mirror after every test too: BootstrapLayer now
    // RECOVERS records from the mirror when localStorage boots empty, so a
    // previous test's mirrored records would otherwise leak into the next
    // test's fresh render (symptom: ghost story tabs from earlier tests).
    // storyCacheResetForTests is a no-op when IndexedDB is unavailable.
    afterEach(async () => {
        await storyCacheResetForTests();
    });

    it('renders the empty state and input area before any story is created', async () => {
        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        // Empty state — matches the hardcoded "Select one" in StoryContent.
        expect(screen.getByTestId('content-empty').textContent).toBe('Select one');
        // Input area is always visible — user can type a storyline and click Generate.
        expect(screen.getByTestId('storyline-input')).toBeDefined();
        // Sidebar is present with the "Stories" label + package version suffix
        // ("Stories v1.0.2"). The version comes from the compile-time
        // __APP_VERSION__ constant (vite.config.ts / vitest.config.ts `define`
        // reads package.json) — asserting against the SAME constant keeps this
        // test version-agnostic so package version bumps never break it
        // (same pattern as ScriptingSpaceFormatter's footer version test).
        expect(screen.getByTestId('sidebar')).toBeDefined();
        expect(screen.getByTestId('sidebar-version').textContent).toBe(`v${__APP_VERSION__}`);
        // The top-right LLM client dropdown is always rendered. Before the
        // server's client list arrives it offers only the default client id
        // (localStorage cleared in beforeEach → DEFAULT_CLIENT_ID 'local/basalt').
        const clientSelect = screen.getByTestId('client-select') as HTMLSelectElement;
        expect(clientSelect).toBeDefined();
        expect(clientSelect.value).toBe('local/basalt');
        const clientLabel = screen.getByTestId('client-select-label');
        expect(clientLabel.textContent).toBe('local/basalt');
        expect(clientSelect.parentElement?.contains(clientLabel)).toBe(true);
        // The selected label alone determines the closed control's width; the
        // native select is an absolute overlay and cannot size it to other options.
        expect(readEmotionRule(clientSelect)).toContain('position:absolute');
        expect(readEmotionRule(clientSelect)).toContain('width:100%');
        expect(readEmotionRule(clientLabel)).toContain('white-space:nowrap');
        // The native select opts into the dark color scheme (inline, so the UA
        // paints the options popup dark) and carries the plain-text sg-select
        // class hook.
        expect(clientSelect.className).toContain('sg-select');
        expect(clientSelect.className).not.toContain('sg-input');
        expect(clientSelect.style.colorScheme).toBe('dark');
        injectGlobalStyles();
        const sheet = document.querySelector('style[data-sg-styles]')?.textContent ?? '';
        // Closed control: no arrow or boxed input frame, just inline text.
        expect(sheet).toContain('.sg-select {');
        expect(sheet).toMatch(/\.sg-select\s*{[^}]*appearance:\s*none/);
        expect(sheet).toMatch(/\.sg-select\s*{[^}]*padding:\s*0/);
        expect(sheet).toMatch(/\.sg-select\s*{[^}]*background-color:\s*transparent/);
        expect(sheet).toMatch(/\.sg-select\s*{[^}]*border:\s*0/);
        expect(sheet).toMatch(/\.sg-select\s*{[^}]*color:\s*#f0f3ff/);
        // Option popup entries retain an opaque dark surface + light text
        // (Firefox and embedded webviews paint the popup from <option> elements).
        expect(sheet).toMatch(/\.sg-select option\s*{[^}]*background-color:\s*#141c36/);
        expect(sheet).toMatch(/\.sg-select option\s*{[^}]*color:\s*#f0f3ff/);
    });

    it('offers the server-listed clients in the top-right dropdown and posts the chosen clientId on Generate', async () => {
        const fetchMock = globalThis.fetch as any;
        // The clients route is a sibling of the generations route with the
        // trailing segment swapped (see fetchClientOptions in src/api/storyboard.ts).
        const CLIENTS_URL = `${BASE_URL.replace(/\/generations$/, '/clients')}`;
        fetchMock.mockImplementation((url: string, init?: any) => {
            if (init?.method === 'POST') {
                const storyId = String(url.split('/').pop() ?? '');
                return Promise.resolve(mockResponse(200, { storyId }));
            }
            if (url === CLIENTS_URL) {
                // Server advertises its fetched model ids (generation-config.ts
                // CLIENTS keys = the provider's /v1/models ids, verbatim).
                return Promise.resolve(mockResponse(200, { clients: ['local/basalt', 'sail/glm5', 'vultr/glm-5.3'] }));
            }
            return Promise.resolve(mockResponse(200, { chapters: [], meta: null }));
        });

        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        const clientSelect = screen.getByTestId('client-select') as HTMLSelectElement;
        // Default selection is the package default client id.
        expect(clientSelect.value).toBe('local/basalt');

        // The options fetch resolves and replaces the options list.
        await waitFor(() => {
            const options = Array.from(clientSelect.querySelectorAll('option')).map((o) => o.value);
            expect(options).toEqual(['local/basalt', 'sail/glm5', 'vultr/glm-5.3']);
        });

        // Pick a different LLM client.
        fireEvent.change(clientSelect, { target: { value: 'sail/glm5' } });
        expect(clientSelect.value).toBe('sail/glm5');
        expect(screen.getByTestId('client-select-label').textContent).toBe('sail/glm5');

        // Focus the storyline input to reveal the controls, fill the form, generate.
        fireEvent.focus(screen.getByTestId('storyline-input'));
        await waitFor(() => {
            expect(screen.getByTestId('generate-button')).toBeDefined();
        });
        fireEvent.change(screen.getByTestId('storyline-input'), {
            target: { value: 'A test story for SAIL' }
        });
        fireEvent.change(screen.getByTestId('chapter-count-input'), {
            target: { value: '2' }
        });
        await act(async () => {
            fireEvent.click(screen.getByTestId('generate-button'));
        });

        // The POST body carries the dropdown selection — the server validates
        // it and uses the matching client for this generation only.
        await waitFor(() => {
            const postCall = fetchMock.mock.calls.find(([, init]: any[]) => init?.method === 'POST');
            expect(postCall).toBeDefined();
            expect(JSON.parse(postCall![1].body)).toEqual({
                storyline: 'A test story for SAIL',
                chapterCount: 2,
                clientId: 'sail/glm5'
            });
        });
    });

    // ── "auto expand" checkbox (footer input, src/features/input.tsx) ────────
    // R1: an accessible checkbox beside Generate, default UNCHECKED. When
    // checked the POST body carries autoExpand: true and the server chains
    // chapter expansion after plotline completion with the same client
    // (generation-create-new-story.ts autoExpand branch); unchecked requests
    // keep the exact legacy wire shape (no autoExpand key — pinned by the
    // exact-body assertion in the dropdown test above).
    it('renders the auto expand checkbox beside Generate, unchecked by default', async () => {
        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        // The checkbox lives in the ControlRow, which renders only once the
        // storyline input is focused.
        fireEvent.focus(screen.getByTestId('storyline-input'));
        await waitFor(() => {
            expect(screen.getByTestId('generate-button')).toBeDefined();
        });

        // The MUI root span carries the test id (unknown props spread to the
        // Checkbox root); the NATIVE input is resolved through its
        // accessible name (slotProps.input.aria-label in input.tsx) — read
        // and toggle the real checkbox state through it.
        const checkboxRoot = screen.getByTestId('auto-expand-checkbox');
        expect(checkboxRoot).toBeDefined();
        const checkbox = screen.getByLabelText('auto expand') as HTMLInputElement;
        expect(checkbox.checked).toBe(false);
        // The visible label text is the feature name, verbatim (R1).
        expect(screen.getByTestId('auto-expand-control').textContent).toContain('auto expand');
    });

    it('posts autoExpand: true when the checkbox is checked before Generate', async () => {
        const fetchMock = globalThis.fetch as any;
        fetchMock.mockImplementation((url: string, init?: any) => {
            if (init?.method === 'POST') {
                const storyId = String(url.split('/').pop() ?? '');
                return Promise.resolve(mockResponse(200, { storyId }));
            }
            return Promise.resolve(mockResponse(200, { chapters: [], meta: null }));
        });

        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        fireEvent.focus(screen.getByTestId('storyline-input'));
        await waitFor(() => {
            expect(screen.getByTestId('generate-button')).toBeDefined();
        });
        fireEvent.change(screen.getByTestId('storyline-input'), {
            target: { value: 'A test story with auto expand' }
        });
        // Toggle via the native input (clicking it flips checked and fires
        // the change MUI's controlled Checkbox forwards to setAutoExpand).
        fireEvent.click(screen.getByLabelText('auto expand'));
        expect((screen.getByLabelText('auto expand') as HTMLInputElement).checked).toBe(true);

        await act(async () => {
            fireEvent.click(screen.getByTestId('generate-button'));
        });

        // Exact POST body: the checked flag rides along with the captured
        // clientId (default 'local/basalt' — no dropdown interaction here).
        await waitFor(() => {
            const postCall = fetchMock.mock.calls.find(([, init]: any[]) => init?.method === 'POST');
            expect(postCall).toBeDefined();
            expect(JSON.parse(postCall![1].body)).toEqual({
                storyline: 'A test story with auto expand',
                chapterCount: 3,
                clientId: 'local/basalt',
                autoExpand: true
            });
        });
    });

    // Retries the /v1/storyboard/clients fetch against a STALE deployment:
    // the first response is a 404 (route not deployed yet), the retry after
    // CLIENTS_FETCH_RETRY_MS (10s, see features/header.tsx) hits the
    // updated server and fills the dropdown with every CLIENTS key — no page
    // reload required. Fake timers advance the retry delay deterministically.
    it('recovers the full client list when the server first 404s (stale deployment) and recovers without a page reload', async () => {
        vi.useFakeTimers();
        const fetchMock = globalThis.fetch as any;
        const CLIENTS_URL = `${BASE_URL.replace(/\/generations$/, '/clients')}`;
        let clientsCalls = 0;
        // Full id set from the server's provider-fetched CLIENTS map
        // (generation-config.ts) — model ids verbatim, default first.
        const ALL_CLIENTS = ['local/basalt', 'nvidia/glm-5.3', 'sail/glm5', 'sail/kimi3', 'token/sol', 'vultr/glm-5.3-flash'];
        fetchMock.mockImplementation((url: string, init?: any) => {
            if (url === CLIENTS_URL && (!init || init.method === 'GET')) {
                clientsCalls++;
                // Attempt 1: stale deployment predates the clients route → 404.
                if (clientsCalls === 1) {
                    return Promise.resolve(mockResponse(404, { error: 'Not Found' }));
                }
                // Attempt 2 (retry after the deployment restarts): full list.
                return Promise.resolve(mockResponse(200, { clients: ALL_CLIENTS }));
            }
            return Promise.resolve(mockResponse(200, init && init.method === 'POST' ? {} : { stories: [] }));
        });

        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        const clientSelect = screen.getByTestId('client-select') as HTMLSelectElement;
        const readOptions = () => Array.from(clientSelect.querySelectorAll('option')).map((o) => o.value);

        // Flush microtasks (fake timers: a 0ms advance runs the pending promise
        // chain of the first, 404-ing fetch) — the dropdown still offers only
        // the default id: the exact stale-deployment symptom.
        await act(async () => {
            for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(0);
        });
        expect(readOptions()).toEqual(['local/basalt']);

        // Advance past CLIENTS_FETCH_RETRY_MS (10s) to fire the first retry.
        await act(async () => {
            await vi.advanceTimersByTimeAsync(10 * 1000);
        });

        // The retry found the route and the dropdown now mirrors every client.
        expect(readOptions()).toEqual(ALL_CLIENTS);
        expect(clientsCalls).toBe(2);
        vi.useRealTimers();
    });

    // StrictMode regression (dev-only failure mode): React 18 StrictMode runs
    // mount effect → cleanup → re-mount effect. The clients-fetch effect must
    // NOT use a shared "did fetch" ref guard — the guard makes the StrictMode
    // re-run return early, orphaning the first run's in-flight fetch whose
    // closure was already disposed by its cleanup. The browser still completes
    // that request (307 → 200 in DevTools) but its response is dropped, and no
    // fetch is ever re-issued, so the dropdown stays pinned to the default
    // clientId forever. Render inside <StrictMode> (like main.tsx does) and
    // assert the full server list still lands in the dropdown.
    it('populates the client dropdown under React.StrictMode double-invocation (no orphaned disposed fetch)', async () => {
        const fetchMock = globalThis.fetch as any;
        const CLIENTS_URL = `${BASE_URL.replace(/\/generations$/, '/clients')}`;
        let clientsCalls = 0;
        // Full id set from the server's provider-fetched CLIENTS map
        // (generation-config.ts) — model ids verbatim, default first.
        const ALL_CLIENTS = ['local/basalt', 'nvidia/glm-5.3', 'sail/glm5', 'sail/kimi3', 'token/sol', 'vultr/glm-5.3-flash'];
        fetchMock.mockImplementation((url: string, init?: any) => {
            if (url === CLIENTS_URL && (!init || init.method === 'GET')) {
                clientsCalls++;
                // Every attempt succeeds, exactly like the real deployment:
                // the drop can only come from the component ignoring the
                // response (disposed closure), not from the network.
                return Promise.resolve(mockResponse(200, { clients: ALL_CLIENTS }));
            }
            return Promise.resolve(mockResponse(200, { stories: [] }));
        });

        // main.tsx wraps <App /> in <React.StrictMode> — replicate it so the
        // double mount/cleanup/mount lifecycle is exercised.
        render(
            <StrictMode>
                <StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />
            </StrictMode>
        );

        const clientSelect = screen.getByTestId('client-select') as HTMLSelectElement;
        // Before any fetch resolves the dropdown offers only the default id.
        expect(clientSelect.value).toBe('local/basalt');

        // The StrictMode remount's own fetch must complete and populate the
        // dropdown with every client — not just the first (disposed) attempt,
        // which would leave the options pinned to local/basalt.
        await waitFor(() => {
            const options = Array.from(clientSelect.querySelectorAll('option')).map((o) => o.value);
            expect(options).toEqual(ALL_CLIENTS);
        });
        // StrictMode issues the effect twice; both attempts must have hit the
        // endpoint (the first one's result is intentionally discarded).
        expect(clientsCalls).toBe(2);
    });

    // The user's last dropdown choice must survive a full reload: the store
    // persists config.clientId to localStorage (key 'storyGenerator:clientId')
    // and StoryStoreProvider restores it ahead of the DEFAULT_CLIENT_ID
    // fallback and ahead of the server's client list (localStorage > default).
    it('persists the selected clientId to localStorage and restores it on the next mount', async () => {
        const view = render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        const clientSelect = screen.getByTestId('client-select') as HTMLSelectElement;
        expect(clientSelect.value).toBe('local/basalt'); // no stored choice yet → default
        // Default fetch mock answers the clients URL with 200 { stories: [] } →
        // fetchClientOptions degrades to [] (no clients key), so the option
        // list stays pinned to the selected id and 'sail/glm5' is not
        // selectable. Simulate the server advertising it to make meaningful.
        (globalThis.fetch as any).mockImplementation((url: string, init?: any) => {
            if (url === `${BASE_URL.replace(/\/generations$/, '/clients')}`) {
                return Promise.resolve(mockResponse(200, { clients: ['local/basalt', 'sail/glm5'] }));
            }
            return Promise.resolve(mockResponse(200, { stories: [] }));
        });
        // Re-mount triggers a fresh options fetch with the new mock.
        view.unmount();
        const view2 = render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);
        const select2 = screen.getByTestId('client-select') as HTMLSelectElement;
        await waitFor(() => {
            const options = Array.from(select2.querySelectorAll('option')).map((o) => o.value);
            expect(options).toEqual(['local/basalt', 'sail/glm5']);
        });

        // Choose sail/glm5 — the change handler persists it SYNCHRONOUSLY (the
        // write completes before the event dispatch returns). This is the real
        // durability contract: passive useEffect writes are deferred and can be
        // skipped when the page reloads/unloads before the flush, which lost
        // the user's selection in production. (jsdom fireEvent/act flushes
        // passive effects too, so this line cannot fail for an effect-based
        // write in isolation — the reload-restore round-trip below is the
        // regression guard; keep both.)
        fireEvent.change(select2, { target: { value: 'sail/glm5' } });
        expect(localStorage.getItem('storyGenerator:clientId')).toBe('sail/glm5');
        await waitFor(() => {
            expect(localStorage.getItem('storyGenerator:clientId')).toBe('sail/glm5');
        });
        view2.unmount();

        // A brand-new mount (page reload) restores the persisted choice.
        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);
        const select3 = screen.getByTestId('client-select') as HTMLSelectElement;
        // The provider reads localStorage before any options fetch resolves,
        // so the FIRST render already reflects the user's previous choice.
        expect(select3.value).toBe('sail/glm5');
    });

    it('toggles the sidebar open and closed via the hamburger icon', async () => {
        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        const toggle = screen.getByTestId('sidebar-toggle');
        const panel = screen.getByTestId('sidebar-panel');

        // Sidebar starts open — panel has width 12.5rem.
        expect(panel).toBeDefined();
        expect(panel.style.width).toBe('12.5rem');

        // Click toggle to close.
        fireEvent.click(toggle);
        await waitFor(() => {
            expect(panel.style.width).toBe('0px');
        });

        // Click toggle to reopen.
        fireEvent.click(toggle);
        await waitFor(() => {
            expect(panel.style.width).toBe('12.5rem');
        });
    });

    it('opens a solid rename dialog with accessible controls for the selected story', async () => {
        // Seed one complete local entry so the title action is available without
        // depending on bootstrap timing or a server-provided story list.
        const story = {
            id: 1,
            storyId: 'rename-story-1',
            storyName: 'Original title',
            title: 'Original title',
            storyline: 'A story to rename.',
            // No chapters are needed for this header-only interaction, and a
            // zero request count keeps the content poller out of the test.
            chapterRequested: 0,
            chapterCompleted: 0,
            createdDate: '2026-08-01T12:00:00.000Z',
            status: 'generating' as const,
            // Content is empty but initialized so StoryContent can read
            // its chapter count while the rename interaction is under test.
            data: { chapters: [], meta: null },
            isProcessing: false,
            error: '',
            isRemote: false
        };

        render(
            <StoryGeneratorApp
                configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }}
                initialStore={{ records: [story], selected: story }}
            />
        );

        // Clicking the selected header title opens the focused rename surface.
        fireEvent.click(screen.getByTestId('story-title'));

        const dialog = screen.getByTestId('rename-dialog');
        const input = screen.getByTestId('rename-input') as HTMLInputElement;
        const confirm = screen.getByTestId('rename-confirm') as HTMLButtonElement;

        // The dialog exposes its modal relationship and starts with the selected
        // title, while the input and primary action use their dedicated styles.
        expect(dialog.getAttribute('role')).toBe('dialog');
        expect(dialog.getAttribute('aria-modal')).toBe('true');
        expect(dialog.getAttribute('aria-labelledby')).toBe('rename-dialog-title');
        expect(input.value).toBe('Original title');
        expect(input.maxLength).toBe(255);
        // MUI TextField/Button merge their own classes with the hook classes —
        // the contract is that the hooks are present, not exclusive.
        expect(input.className).toContain('sg-dialog-input');
        expect(confirm.className).toContain('sg-dialog-confirm');
        expect(confirm.disabled).toBe(false);

        // Whitespace-only input is not a valid title and disables confirmation.
        fireEvent.change(input, { target: { value: '   ' } });
        expect(confirm.disabled).toBe(true);

        // The boundary is inclusive, while a programmatically supplied 256th
        // character disables and blocks submission despite native maxLength.
        fireEvent.change(input, { target: { value: 'T'.repeat(255) } });
        expect(confirm.disabled).toBe(false);
        fireEvent.change(input, { target: { value: 'T'.repeat(256) } });
        expect(confirm.disabled).toBe(true);
        fireEvent.click(confirm);
        expect(
            (globalThis.fetch as any).mock.calls.some(([, init]: any[]) => init?.method === 'PATCH')
        ).toBe(false);

        // A non-empty title restores the primary action, and cancel closes the
        // dialog without changing the title shown in the header.
        fireEvent.change(input, { target: { value: 'Renamed story' } });
        expect(confirm.disabled).toBe(false);
        fireEvent.click(screen.getByTestId('rename-cancel'));
        expect(screen.queryByTestId('rename-dialog')).toBeNull();
        expect(screen.getByTestId('story-title').textContent).toBe('Original title');
    });

    // Read the sidebar tile order (top-to-bottom) as an array of testids.
    // Tiles are <button data-testid="story-tab-<storyId>"> elements; DOM order
    // IS the sorted display order (see StorySidebar's last-actioned sort).
    const readSidebarOrder = () =>
        screen
            .getAllByRole('button')
            .filter((b) => b.dataset.testid?.startsWith('story-tab-'))
            .map((b) => b.dataset.testid);

    it('does NOT reorder the sidebar when a story is selected (viewing is not an action)', async () => {
        // Viewing contract: lastActionedAt tracks data-MUTATING user actions
        // (POST/PATCH flows only). Selecting a tile is read-only (GET) and
        // must change the selection without touching the sort order —
        // otherwise the list would shuffle under the user's cursor just
        // because they clicked a story open.
        const dayMs = 86_400_000;
        // Most recently CREATED — stays on top (createdDate sort fallback).
        const storyRecent = {
            id: 1,
            storyId: 'recent-story',
            storyName: 'Recent Tale',
            title: 'Recent Tale',
            storyline: '',
            chapterRequested: 1,
            chapterCompleted: 0,
            createdDate: new Date(Date.now() - dayMs).toISOString(),
            // Data pre-seeded so the selection catch-up effect stays quiet —
            // this test isolates the SELECTION behaviour, not the fetch path.
            data: { chapters: [], meta: null },
            status: 'generating' as const,
            isProcessing: false,
            error: '',
            isRemote: true
        };
        // Older story — starts at the bottom.
        const storyOld = {
            id: 2,
            storyId: 'old-story',
            storyName: 'Old Tale',
            title: 'Old Tale',
            storyline: '',
            chapterRequested: 1,
            chapterCompleted: 0,
            createdDate: new Date(Date.now() - 2 * dayMs).toISOString(),
            data: { chapters: [], meta: null },
            status: 'generating' as const,
            isProcessing: false,
            error: '',
            isRemote: true
        };

        render(
            <StoryGeneratorApp
                configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }}
                initialStore={{ records: [storyRecent, storyOld] }}
            />
        );

        // Baseline: the newer-CREATED story is on top (createdDate is the
        // sorting fallback for never-actioned stories).
        expect(readSidebarOrder()).toEqual(['story-tab-recent-story', 'story-tab-old-story']);

        // Read-only action: select the older story's tile.
        fireEvent.click(screen.getByTestId('story-tab-old-story'));

        // The selection took effect...
        await waitFor(() => {
            expect(screen.getByTestId('story-tab-old-story').getAttribute('aria-pressed')).toBe('true');
        });
        // ...but the ordering is UNCHANGED — viewing never bumps
        // lastActionedAt, so the older story stays where it was.
        expect(readSidebarOrder()).toEqual(['story-tab-recent-story', 'story-tab-old-story']);
    });

    it('orders a newer server update first without reordering on selection', async () => {
        const dayMs = 86_400_000;
        const serverUpdated = {
            id: 2,
            storyId: 'updated-story',
            storyName: 'Updated Tale',
            title: 'Updated Tale',
            storyline: '',
            chapterRequested: 1,
            chapterCompleted: 0,
            createdDate: new Date(Date.now() - 2 * dayMs).toISOString(),
            lastUpdatedAt: new Date().toISOString(),
            data: { chapters: [], meta: null },
            status: 'generating' as const,
            isProcessing: false,
            error: '',
            isRemote: true
        };
        const recentlyCreated = {
            id: 1,
            storyId: 'recent-story',
            storyName: 'Recent Tale',
            title: 'Recent Tale',
            storyline: '',
            chapterRequested: 1,
            chapterCompleted: 0,
            createdDate: new Date(Date.now() - dayMs).toISOString(),
            data: { chapters: [], meta: null },
            status: 'generating' as const,
            isProcessing: false,
            error: '',
            isRemote: true
        };

        render(
            <StoryGeneratorApp
                configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }}
                initialStore={{ records: [recentlyCreated, serverUpdated] }}
            />
        );

        expect(readSidebarOrder()).toEqual(['story-tab-updated-story', 'story-tab-recent-story']);

        fireEvent.click(screen.getByTestId('story-tab-recent-story'));
        await waitFor(() => {
            expect(screen.getByTestId('story-tab-recent-story').getAttribute('aria-pressed')).toBe('true');
        });
        expect(readSidebarOrder()).toEqual(['story-tab-updated-story', 'story-tab-recent-story']);
    });

    it('reorders through a real list sync using numeric mixed-precision timestamps', async () => {
        const makeStory = (id: number, storyId: string, createdDate: string, lastUpdatedAt: string) => ({
            id,
            storyId,
            storyName: `${storyId} title`,
            title: `${storyId} title`,
            storyline: '',
            chapterRequested: 1,
            chapterCompleted: 0,
            createdDate,
            lastUpdatedAt,
            data: { chapters: [], meta: null },
            status: 'generating' as const,
            isProcessing: false,
            error: '',
            isRemote: true
        });
        const recent = makeStory(1, 'recent-story', '2026-08-03T00:00:00Z', '2026-08-04T00:00:00Z');
        const older = makeStory(2, 'older-story', '2026-08-01T00:00:00Z', '2026-08-01T00:00:00Z');
        let resolveList!: (response: any) => void;
        const listResponse = new Promise<any>((resolve) => {
            resolveList = resolve;
        });
        const fetchMock = globalThis.fetch as any;
        fetchMock.mockImplementation((url: string, init?: any) => {
            if (!init || init.method === 'GET') {
                if (url === BASE_URL || url === `${BASE_URL}/`) return listResponse;
                return Promise.resolve(mockResponse(200, { chapters: [], meta: null }));
            }
            return Promise.resolve(mockResponse(200, {}));
        });

        render(
            <StoryGeneratorApp
                configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }}
                initialStore={{ records: [recent, older] }}
            />
        );
        expect(readSidebarOrder()).toEqual(['story-tab-recent-story', 'story-tab-older-story']);
        await waitFor(() => {
            expect(
                fetchMock.mock.calls.some(
                    ([url, init]: any[]) => (url === BASE_URL || url === `${BASE_URL}/`) && (!init || init.method === 'GET')
                )
            ).toBe(true);
        });

        // mergeServerStoryList receives a newer server mtime for the older
        // story. The .500 fraction must beat the whole-second timestamp
        // numerically, rather than losing to it through ISO text ordering.
        resolveList(
            mockResponse(200, {
                stories: [
                    {
                        storyId: 'recent-story',
                        storyName: 'recent-story title',
                        chapterRequested: 1,
                        chapterCompleted: 0,
                        createdDate: recent.createdDate,
                        lastUpdatedDate: '2026-08-04T00:00:00Z',
                        status: 'generating'
                    },
                    {
                        storyId: 'older-story',
                        storyName: 'older-story title',
                        chapterRequested: 1,
                        chapterCompleted: 0,
                        createdDate: older.createdDate,
                        lastUpdatedDate: '2026-08-04T00:00:00.500Z',
                        status: 'generating'
                    }
                ]
            })
        );
        await waitFor(() => {
            expect(readSidebarOrder()).toEqual(['story-tab-older-story', 'story-tab-recent-story']);
        });
    });

    it('moves the story to the top of the sidebar when a chapter action (re-expand) is triggered', async () => {
        const fetchMock = globalThis.fetch as any;
        const dayMs = 86_400_000;
        // Selected story: sits at the BOTTOM by createdDate and holds one
        // pending chapter that can be re-expanded.
        const storySelected = {
            id: 2,
            storyId: 'old-story',
            storyName: 'Old Tale',
            title: 'Old Tale',
            storyline: 'An old storyline',
            chapterRequested: 2,
            chapterCompleted: 0,
            createdDate: new Date(Date.now() - 2 * dayMs).toISOString(),
            data: {
                chapters: [
                    {
                        chapterNumber: '1',
                        chapterIndex: 0,
                        title: 'Old Chapter',
                        plotpoints: ['beat one'],
                        expanded: false,
                        canReExpand: true
                    }
                ],
                meta: { storyline: 'An old storyline', chapterCount: 2, createdAt: new Date(Date.now() - 2 * dayMs).toISOString() }
            },
            status: 'generating' as const,
            isProcessing: false,
            error: '',
            isRemote: true
        };
        // Idle story: newer by createdDate, starts on top, never actioned.
        const storyIdle = {
            id: 1,
            storyId: 'recent-story',
            storyName: 'Recent Tale',
            title: 'Recent Tale',
            storyline: '',
            chapterRequested: 1,
            chapterCompleted: 0,
            createdDate: new Date(Date.now() - dayMs).toISOString(),
            data: { chapters: [], meta: null },
            status: 'generating' as const,
            isProcessing: false,
            error: '',
            isRemote: true
        };

        fetchMock.mockImplementation((url: string, init?: any) => {
            if (init?.method === 'PATCH') {
                // Re-expand PATCH accepted — background job started.
                return Promise.resolve(
                    mockResponse(200, {
                        storyId: 'old-story',
                        expandChapterIndex: 0,
                        chapterNumber: '1',
                        title: 'Old Chapter',
                        message: 'ok'
                    })
                );
            }
            if (!init || init.method === 'GET') {
                if (url === BASE_URL || url === `${BASE_URL}/`) {
                    // Collection endpoint: empty list (keeps the seeded records).
                    return Promise.resolve(mockResponse(200, { stories: [] }));
                }
                // Per-story GET: the chapter now expanded with one revision —
                // this is what the re-expand completion poller waits for.
                return Promise.resolve(
                    mockResponse(200, {
                        chapters: [
                            {
                                chapterNumber: '1',
                                chapterIndex: 0,
                                title: 'Old Chapter',
                                plotpoints: ['beat one'],
                                expanded: true,
                                canReExpand: true,
                                revisions: [{ content: '## Old Chapter\n\nExpanded body', wordCount: 2, generationTimeMs: 100 }]
                            }
                        ],
                        meta: { storyline: 'An old storyline', chapterCount: 2, createdAt: storySelected.createdDate }
                    })
                );
            }
            return Promise.resolve(mockResponse(200, {}));
        });

        render(
            <StoryGeneratorApp
                // activePollIntervalMs drives the re-expand completion poller —
                // 10ms keeps the test fast under real timers.
                configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS, activePollIntervalMs: POLL_INTERVAL_MS }}
                initialStore={{ records: [storyIdle, storySelected], selected: storySelected }}
            />
        );

        // Baseline: the idle (newer-created) story is on top — the selected
        // story has NOT been actioned yet.
        expect(readSidebarOrder()).toEqual(['story-tab-recent-story', 'story-tab-old-story']);

        // User action: re-expand chapter 1 of the SELECTED (bottom) story.
        // The auto-expand-latest effect opens chapter 0, which renders the
        // per-chapter action bar containing the re-expand button.
        const reexpandButton = await waitFor(() => {
            const button = screen.getByTestId('chapter-0-reexpand');
            expect(button).toBeDefined();
            return button;
        });
        await act(async () => {
            fireEvent.click(reexpandButton);
        });

        // The PATCH fired for the right story...
        await waitFor(() => {
            const patch = fetchMock.mock.calls.find(([, init]: any[]) => init?.method === 'PATCH');
            expect(patch).toBeDefined();
            expect(patch![0]).toBe(`${BASE_URL}/old-story`);
            expect(JSON.parse(patch![1].body).expandChapterIndex).toBe(0);
        });

        // ...and the user action bumped old-story's lastActionedAt (= now),
        // moving it above the untouched story even though its createdDate is
        // a full day older. This is the "last actioned on top" contract for
        // generation-triggering actions (expand/rewrite/append/resume/fork).
        await waitFor(() => {
            expect(readSidebarOrder()).toEqual(['story-tab-old-story', 'story-tab-recent-story']);
        });
    });

    it('clamps the local fork title to 255 characters', async () => {
        const fetchMock = globalThis.fetch as any;
        const sourceName = 'T'.repeat(255);
        const sourceStory = {
            id: 1,
            storyId: 'legacy-ui-story',
            storyName: sourceName,
            title: sourceName,
            storyline: 'Legacy storyline',
            chapterRequested: 1,
            chapterCompleted: 0,
            createdDate: '2026-08-01T12:00:00.000Z',
            data: {
                chapters: [
                    {
                        chapterNumber: '1',
                        chapterIndex: 0,
                        title: 'Chapter One',
                        plotpoints: ['Plot one'],
                        expanded: false,
                        canReExpand: true
                    }
                ],
                meta: { storyline: 'Legacy storyline', chapterCount: 1, createdAt: '2026-08-01T12:00:00.000Z' }
            },
            status: 'generating' as const,
            isProcessing: false,
            error: '',
            isRemote: true
        };
        let forkStoryId = '';
        fetchMock.mockImplementation((url: string, init?: any) => {
            if (init?.method === 'POST') {
                forkStoryId = String(url.split('/').pop() ?? '');
                return Promise.resolve(mockResponse(200, { storyId: forkStoryId }));
            }
            if (!init || init.method === 'GET') {
                if (url.includes(sourceStory.storyId)) {
                    return Promise.resolve(mockResponse(200, sourceStory.data));
                }
                return Promise.resolve(mockResponse(200, { stories: [] }));
            }
            return Promise.resolve(mockResponse(200, {}));
        });

        render(
            <StoryGeneratorApp
                configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }}
                initialStore={{ records: [sourceStory], selected: sourceStory }}
            />
        );
        const forkButton = await waitFor(() => screen.getByTestId('chapter-0-fork'));
        await act(async () => {
            fireEvent.click(forkButton);
        });

        const expectedTitle = `fork-${'T'.repeat(250)}`;
        await waitFor(() => {
            expect(forkStoryId.startsWith('fork-')).toBe(true);
            expect(screen.getByText(expectedTitle).textContent).toBe(expectedTitle);
        });
        expect(expectedTitle).toHaveLength(255);
        const post = fetchMock.mock.calls.find(([, init]: any[]) => init?.method === 'POST');
        expect(JSON.parse(post![1].body)).toEqual({
            forkFrom: { sourceStoryId: sourceStory.storyId, chapterIndex: 0 },
            clientId: 'local/basalt'
        });
    });

    it('creates a new story when Generate is clicked with valid input', async () => {
        const fetchMock = globalThis.fetch as any;
        fetchMock.mockImplementation((url: string, init?: any) => {
            if (init?.method === 'POST') {
                const storyId = String(url.split('/').pop() ?? '');
                return Promise.resolve(mockResponse(200, { storyId }));
            }
            return Promise.resolve(mockResponse(200, { chapters: [], meta: null }));
        });

        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        // Focus the textarea to reveal controls.
        fireEvent.focus(screen.getByTestId('storyline-input'));
        await waitFor(() => {
            expect(screen.getByTestId('generate-button')).toBeDefined();
            expect(screen.getByTestId('chapter-count-input')).toBeDefined();
        });

        fireEvent.change(screen.getByTestId('storyline-input'), {
            target: { value: 'A test story' }
        });
        fireEvent.change(screen.getByTestId('chapter-count-input'), {
            target: { value: '3' }
        });
        await act(async () => {
            fireEvent.click(screen.getByTestId('generate-button'));
        });

        // A new sidebar item should have been created and selected.
        await waitFor(() => {
            const tabs = screen.getAllByRole('button').filter((b) => b.dataset.testid?.startsWith('story-tab-'));
            expect(tabs.length).toBe(1);
            expect(tabs[0].getAttribute('aria-pressed')).toBe('true');
        });

        // The POST should have been made.
        //
        // The payload carries the top-right dropdown selection as clientId
        // (store.config.clientId, default 'local/basalt' — localStorage is
        // cleared in beforeEach so the package default always applies in tests).
        await waitFor(() => {
            const postCall = fetchMock.mock.calls.find(([, init]: any[]) => init?.method === 'POST');
            expect(postCall).toBeDefined();
            expect(JSON.parse(postCall![1].body)).toEqual({
                storyline: 'A test story',
                chapterCount: 3,
                clientId: 'local/basalt'
            });
        });
    });

    it('POSTs the storyline + chapterCount to the server on Generate and starts polling', async () => {
        const fetchMock = globalThis.fetch as any;
        fetchMock.mockImplementation((url: string, init?: any) => {
            if (init?.method === 'POST') {
                const storyId = String(url.split('/').pop() ?? '');
                return Promise.resolve(mockResponse(200, { storyId }));
            }
            const storyId = String(url.split('/').pop() ?? '');
            fetchMock.__counts = fetchMock.__counts ?? {};
            fetchMock.__counts[storyId] = (fetchMock.__counts[storyId] ?? 0) + 1;
            const c = fetchMock.__counts[storyId];
            const chapters = Array.from({ length: Math.min(c, 3) }, (_, i) => ({
                chapterNumber: String(i + 1),
                chapterIndex: i,
                title: `Chapter ${i + 1}`,
                plotpoints: [`Plot point ${i + 1}`],
                expanded: true,
                revisions: [
                    { content: `## Chapter ${i + 1}\n\nbody`, wordCount: 1, generationTimeMs: 1000 }
                ]
            }));
            return Promise.resolve(mockResponse(200, { chapters, meta: { storyline: 'test', chapterCount: 3, createdAt: '2026-07-01' } }));
        });

        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        fireEvent.focus(screen.getByTestId('storyline-input'));
        await waitFor(() => {
            expect(screen.getByTestId('generate-button')).toBeDefined();
            expect(screen.getByTestId('chapter-count-input')).toBeDefined();
        });

        fireEvent.change(screen.getByTestId('storyline-input'), {
            target: { value: 'A sci-fi adventure on Mars.' }
        });
        fireEvent.change(screen.getByTestId('chapter-count-input'), {
            target: { value: '3' }
        });
        await act(async () => {
            fireEvent.click(screen.getByTestId('generate-button'));
        });

        // Generate creates a new sidebar item — wait for it to appear.
        await waitFor(() => {
            const tabButton = screen.getAllByRole('button').find((b) => b.dataset.testid?.startsWith('story-tab-'));
            expect(tabButton).toBeDefined();
        });
        const tabButton = screen.getAllByRole('button').find((b) => b.dataset.testid?.startsWith('story-tab-'))!;
        const storyId = (tabButton.dataset.testid ?? '').replace('story-tab-', '');
        expect(storyId.length).toBeGreaterThan(0);

        // The POST should have been made.
        await waitFor(() => {
            const postCall = fetchMock.mock.calls.find(([, init]: any[]) => init?.method === 'POST');
            expect(postCall).toBeDefined();
            expect(postCall![0]).toBe(`${BASE_URL}/${storyId}`);
            // clientId is the store's default client id (localStorage cleared
            // in beforeEach → DEFAULT_CLIENT_ID = 'local/basalt').
            expect(JSON.parse(postCall![1].body)).toEqual({
                storyline: 'A sci-fi adventure on Mars.',
                chapterCount: 3,
                clientId: 'local/basalt'
            });
        });

        // After polling completes, three chapters should be rendered as individual collapsibles.
        await waitFor(() => {
            expect(screen.queryByTestId('chapter-0')).toBeDefined();
            expect(screen.queryByTestId('chapter-1')).toBeDefined();
            expect(screen.queryByTestId('chapter-2')).toBeDefined();
        });

        // The latest chapter (chapter 2) should be expanded by default
        expect(screen.getByTestId('chapter-2-toggle').getAttribute('aria-expanded')).toBe('true');
        // Expanded chapter shows content
        expect(screen.getByTestId('chapter-2-content')).toBeDefined();
        // Plotpoints Collapsible exists but is collapsed (since chapter is expanded)
        expect(screen.getByTestId('chapter-2-plotpoints')).toBeDefined();
        expect(screen.getByTestId('chapter-2-plotpoints-toggle').getAttribute('aria-expanded')).toBe('false');

        // Expand chapter 1 to verify its content is shown
        fireEvent.click(screen.getByTestId('chapter-1-toggle'));
        await waitFor(() => {
            expect(screen.getByTestId('chapter-1-content')).toBeDefined();
        });
        // Chapter 1 is expanded, so its plotpoints Collapsible is collapsed by default
        expect(screen.getByTestId('chapter-1-plotpoints-toggle').getAttribute('aria-expanded')).toBe('false');

        // Toggle chapter 2 to collapse it
        fireEvent.click(screen.getByTestId('chapter-2-toggle'));
        expect(screen.queryByTestId('chapter-2-body')).toBeNull();
    });

    it('shows an inline validation error when storyline is empty on submit', async () => {
        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        fireEvent.focus(screen.getByTestId('storyline-input'));
        await waitFor(() => {
            expect(screen.getByTestId('generate-button')).toBeDefined();
        });
        fireEvent.change(screen.getByTestId('chapter-count-input'), {
            target: { value: '1' }
        });
        await act(async () => {
            fireEvent.click(screen.getByTestId('generate-button'));
        });

        expect(screen.getByTestId('input-error').textContent).toBe('storyline is required');
        const postCalls = (globalThis.fetch as any).mock.calls.filter(
            ([, init]: any[]) => init?.method === 'POST'
        );
        expect(postCalls).toEqual([]);
    });

    // Bootstrap: GET / returns existing story metadata on mount → seeded as sidebar items.
    it('loads existing stories from the collection endpoint on mount and selects the first', async () => {
        (globalThis.fetch as any).mockImplementation((url: string, init?: any) => {
            if (!init || init.method === 'GET') {
                if (url === BASE_URL || url === `${BASE_URL}/`) {
                    return Promise.resolve(
                        mockResponse(200, {
                            stories: [
                                { storyId: 'aaaa-1111', chapterRequested: 3, chapterCompleted: 0, createdDate: '2026-07-03T12:00:00Z', status: 'generating' },
                                { storyId: 'bbbb-2222', chapterRequested: 5, chapterCompleted: 0, createdDate: '2026-07-02T10:00:00Z', status: 'generating' }
                            ]
                        })
                    );
                }
                return Promise.resolve(mockResponse(200, { chapters: [], meta: null }));
            }
            return Promise.resolve(mockResponse(200, {}));
        });

        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        // Wait for both items to be seeded by BootstrapLayer.
        await waitFor(() => {
            expect(screen.getByTestId('story-tab-aaaa-1111')).toBeDefined();
            expect(screen.getByTestId('story-tab-bbbb-2222')).toBeDefined();
        });

        // The first loaded story is auto-selected — its content shows the
        // chapters list with "No chapters yet." since the mock returns empty chapters.
        await waitFor(() => {
            expect(screen.getByTestId('chapters-list').textContent).toContain('No chapters yet.');
        });
    });

    // Selecting a remote UUID triggers polling that hydrates its data.
    it('polls the selected remote story until chapters are stable', async () => {
        (globalThis.fetch as any).mockImplementation((url: string, init?: any) => {
            if (!init || init.method === 'GET') {
                if (url === BASE_URL || url === `${BASE_URL}/`) {
                    return Promise.resolve(
                        mockResponse(200, {
                            stories: [
                                { storyId: 'remote-uuid-1', chapterRequested: 1, chapterCompleted: 0, createdDate: '2026-07-03T12:00:00Z', status: 'generating' }
                            ]
                        })
                    );
                }
                return Promise.resolve(
                    mockResponse(200, {
                        chapters: [
                            {
                                chapterNumber: '1',
                                chapterIndex: 0,
                                title: 'Ch1',
                                plotpoints: ['plot'],
                                expanded: true,
                                revisions: [
                                    { content: '## Ch1\n\nbody', wordCount: 5, generationTimeMs: 1000 }
                                ]
                            }
                        ],
                        meta: { storyline: 'Remote story', chapterCount: 1, createdAt: '2026-07-03T12:00:00Z' }
                    })
                );
            }
            return Promise.resolve(mockResponse(200, {}));
        });

        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        await waitFor(() => {
            expect(screen.getByTestId('story-tab-remote-uuid-1')).toBeDefined();
            expect(screen.getByTestId('chapter-0-content').textContent).toContain('Ch1');
            // Plotpoints Collapsible exists (chapter is expanded, so plotpoints are collapsed)
            expect(screen.getByTestId('chapter-0-plotpoints')).toBeDefined();
        });

        // After two stable polls, isProcessing flips false so the badge stops.
        await waitFor(() => {
            const tab = screen.getByTestId('story-tab-remote-uuid-1');
            expect(tab.querySelector('svg[data-icon="hourglass"]')).toBeNull();
        });
    });

    // Auto-refresh picks up new stories that appear on the server after mount.
    it('auto-refreshes the sidebar to pick up new stories from the server', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        let listResponse = { stories: [{ storyId: 'first-uuid', chapterRequested: 2, chapterCompleted: 0, createdDate: '2026-07-03T12:00:00Z', status: 'generating' }] };
        (globalThis.fetch as any).mockImplementation((url: string, init?: any) => {
            if (!init || init.method === 'GET') {
                if (url === BASE_URL || url === `${BASE_URL}/`) {
                    return Promise.resolve(mockResponse(200, listResponse));
                }
                return Promise.resolve(mockResponse(200, { chapters: [], meta: null }));
            }
            return Promise.resolve(mockResponse(200, {}));
        });

        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        // Wait for the initial bootstrap to load first-uuid.
        await waitFor(() => expect(screen.getByTestId('story-tab-first-uuid')).toBeDefined());

        // Simulate a new story appearing on the server.
        listResponse = {
            stories: [
                { storyId: 'first-uuid', chapterRequested: 2, chapterCompleted: 0, createdDate: '2026-07-03T12:00:00Z', status: 'generating' },
                { storyId: 'second-uuid', chapterRequested: 4, chapterCompleted: 0, createdDate: '2026-07-03T13:00:00Z', status: 'generating' }
            ]
        };

        // Trigger auto-refresh by advancing timers past REFRESH_INTERVAL_MS (30s).
        await act(async () => {
            vi.advanceTimersByTime(31_000);
        });

        // After the refresh resolves, second-uuid should appear as a new sidebar item.
        await waitFor(() => {
            expect(screen.getByTestId('story-tab-first-uuid')).toBeDefined();
            expect(screen.getByTestId('story-tab-second-uuid')).toBeDefined();
        });

        // Selection is preserved on first-uuid.
        expect(screen.getByTestId('story-tab-first-uuid').getAttribute('aria-pressed')).toBe('true');
        expect(screen.getByTestId('story-tab-second-uuid').getAttribute('aria-pressed')).toBe('false');

        vi.useRealTimers();
    });

    // ── Cached-locally icon on the sidebar tiles ───────────────────────────
    // Each tile shows a small disk icon (data-testid "story-cached-<storyId>")
    // when the story's content is cached in this browser (entry.data non-null
    // — hydrated from localStorage or fetched into the store this session).
    // Server-metadata-only entries (data === null) start with the cloud-off
    // "not saved locally" variant — and stay that way until the story is
    // VIEWED: there is NO progressive background prefetch (the background
    // cache layer was removed — only the story being viewed is cached), so
    // the icon flips to the disk only via the selection catch-up GET.
    it('scopes a browser-cache write warning to only the story key that failed', () => {
        const cachedData = { chapters: [], meta: null };
        const failed = {
            id: 29,
            storyId: 'failed-cache-copy',
            title: 'Failed Cache Copy',
            storyline: '',
            chapterRequested: 1,
            chapterCompleted: 1,
            createdDate: '2026-08-13T08:00:00.000Z',
            status: 'completed' as const,
            data: cachedData,
            isProcessing: false,
            error: '',
            isRemote: true
        };
        const saved = {
            ...failed,
            id: 30,
            storyId: 'saved-cache-copy',
            title: 'Saved Cache Copy'
        };

        render(
            <StoryGeneratorApp
                configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }}
                initialStore={{
                    records: [failed, saved],
                    cacheWriteFailed: true,
                    cacheWriteFailedStoryIds: ['failed-cache-copy']
                }}
            />
        );

        expect(screen.getByTestId('story-cached-failed-cache-copy').getAttribute('title')).toContain(
            'Browser cache copy write failed for this story'
        );
        expect(screen.getByTestId('story-cached-saved-cache-copy').getAttribute('title')).toBe('Cached locally');
        expect(screen.getByTestId('cache-warning').textContent).toContain('Browser cache copy failed for some stories');
        expect(screen.getByTestId('cache-warning').textContent).not.toContain(
            'stories will not be saved on this device'
        );
    });

    it('shows the cached-locally icon on cached stories and fetches the viewed one on selection', async () => {
        const fetchMock = globalThis.fetch as any;
        // One server story with NO cached data (metadata-only, never fetched
        // in this browser) and one cache-only story holding full chapter data
        // from the localStorage records cache.
        fetchMock.mockImplementation((url: string, init?: any) => {
            if (!init || init.method === 'GET') {
                if (url === BASE_URL || url === `${BASE_URL}/`) {
                    return Promise.resolve(
                        mockResponse(200, {
                            stories: [
                                { storyId: 'meta-only-1', storyName: 'Meta Tale', chapterRequested: 1, chapterCompleted: 0, createdDate: '2026-08-13T09:00:00Z', status: 'generating' }
                            ]
                        })
                    );
                }
                return Promise.resolve(mockResponse(200, { chapters: [], meta: null }));
            }
            return Promise.resolve(mockResponse(200, {}));
        });
        seedRecordsCache([
            {
                id: 31,
                storyId: 'cached-icon-1',
                storyName: 'Cached Icon Tale',
                title: 'Cached Icon Tale',
                storyline: 'a cached storyline',
                chapterRequested: 1,
                chapterCompleted: 1,
                createdDate: '2026-08-12T09:00:00.000Z',
                status: 'completed',
                data: {
                    chapters: [
                        {
                            chapterNumber: '1',
                            chapterIndex: 0,
                            title: 'Cached Chapter',
                            plotpoints: ['cached plot'],
                            expanded: true,
                            canReExpand: true,
                            revisions: [{ content: '## Cached Chapter\n\ncached body', wordCount: 2, generationTimeMs: 500 }]
                        }
                    ],
                    meta: { storyline: 'a cached storyline', chapterCount: 1, createdAt: '2026-08-12T09:00:00Z' }
                },
                isRemote: false
            }
        ]);

        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        // The cached story's tile carries the disk icon straight from the
        // localStorage hydration (cache-first render, no server round-trip).
        // testid pattern: "story-cached-<storyId>" → story-cached-cached-icon-1.
        expect(screen.getByTestId('story-cached-cached-icon-1')).toBeDefined();
        // The icon is labelled for accessibility / hover tooltip.
        expect(screen.getByTestId('story-cached-cached-icon-1').getAttribute('title')).toBe('Cached locally');

        // After the server list sync, the metadata-only story appears with
        // the cloud-off "not saved locally" variant (its data is null —
        // nothing cached in this browser yet). Same testid slot.
        await waitFor(() => {
            expect(screen.getByTestId('story-tab-meta-only-1')).toBeDefined();
        });
        // Give any would-be background prefetch a beat to fire — with the
        // progressive prefetch removed the story must stay metadata-only
        // until the user actually views it.
        await act(async () => {
            await new Promise((r) => setTimeout(r, 50));
        });
        expect(screen.getByTestId('story-cached-meta-only-1').getAttribute('title')).toBe(
            'Not saved locally — open this story once while the server is reachable to cache it'
        );
        // No per-story GET for the un-viewed story: only the LIST was fetched.
        const prefetchGets = fetchMock.mock.calls.filter(
            ([url]: any[]) => String(url) === `${BASE_URL}/meta-only-1`
        );
        expect(prefetchGets).toEqual([]);

        // Viewing the story (tile click → selectionNonce bump → the content
        // feature's forced catch-up GET) is what caches it: the payload lands
        // in the store, the records-persist effect caches it, and the icon
        // flips to the disk "Cached locally" variant.
        await act(async () => {
            fireEvent.click(screen.getByTestId('story-tab-meta-only-1'));
        });
        await waitFor(() => {
            expect(screen.getByTestId('story-cached-meta-only-1').getAttribute('title')).toBe('Cached locally');
        });
        // …and the fetched payload is durable in the per-story records cache.
        expect(readRecordsCacheRaw()).toContain('"storyId":"meta-only-1"');
    });

    // The icon appears on a story that had NO cached data once its content is
    // fetched into the store (the records-persist effect then caches it) —
    // the icon tracks the live cached state, not just the hydration snapshot.
    it('gains the cached-locally icon after the story data is fetched into the store', async () => {
        // The per-story GET is held unresolved until the test releases it, so
        // the pre-fetch assertion below is deterministic: the boot-time
        // selection catch-up fires immediately, but its data cannot land in
        // the store (and flip the icon on) until we resolve the gate.
        let releaseStoryData: (value?: unknown) => void = () => {};
        const storyDataGate = new Promise((resolve) => {
            releaseStoryData = resolve;
        });
        (globalThis.fetch as any).mockImplementation((url: string, init?: any) => {
            if (!init || init.method === 'GET') {
                if (url === BASE_URL || url === `${BASE_URL}/`) {
                    return Promise.resolve(
                        mockResponse(200, {
                            stories: [
                                { storyId: 'fetch-icon-1', storyName: 'Fetch Icon Tale', chapterRequested: 1, chapterCompleted: 0, createdDate: '2026-08-13T09:00:00Z', status: 'generating' }
                            ]
                        })
                    );
                }
                // Per-story GET — gated until the test releases it.
                return storyDataGate.then(() =>
                    Promise.resolve(
                        mockResponse(200, {
                            chapters: [
                                {
                                    chapterNumber: '1',
                                    chapterIndex: 0,
                                    title: 'Ch1',
                                    plotpoints: ['plot'],
                                    expanded: true,
                                    revisions: [{ content: '## Ch1\n\nbody', wordCount: 2, generationTimeMs: 1000 }]
                                }
                            ],
                            meta: { storyline: 'Fetch Icon Tale', chapterCount: 1, createdAt: '2026-08-13T09:00:00Z' }
                        })
                    )
                );
            }
            return Promise.resolve(mockResponse(200, {}));
        });

        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        // Before the fetch lands: the freshly synced entry is metadata-only →
        // no icon. (The catch-up GET is in flight but gated, so the store
        // still holds data === null here — deterministic.)
        await waitFor(() => {
            expect(screen.getByTestId('story-tab-fetch-icon-1')).toBeDefined();
        });
        await act(async () => {
            await new Promise((r) => setTimeout(r, 30));
        });
        // The story still holds data === null → the cloud-off "not saved
        // locally" variant occupies the indicator slot (same testid).
        const preFetchIcon = screen.queryByTestId('story-cached-fetch-icon-1');
        expect(preFetchIcon).not.toBeNull();
        expect(preFetchIcon!.getAttribute('title')).toBe(
            'Not saved locally — open this story once while the server is reachable to cache it'
        );

        // Release the per-story GET → the catch-up effect stores the story
        // data → the tile now carries the cached-locally icon.
        await act(async () => {
            releaseStoryData();
        });
        await waitFor(() => {
            expect(screen.getByTestId('story-cached-fetch-icon-1')).toBeDefined();
        });
    });

    // The sidebar tile animates while the SERVER's in-memory job registry
    // reports a live background thread for the story (StoryMeta.processing).
    // This covers jobs started by OTHER sessions/devices: the animating
    // session never set isProcessing itself — the flag arrives via the list
    // merge. When the job finishes (processing drops out of the list
    // response), the animation stops.
    //
    // chapterRequested stays 0 so StoryContent's own poll loop runs in
    // stable-poll mode and terminates immediately (2 identical empty polls) —
    // isProcessing drops to false on its own, which isolates the animation
    // source under test to the server-side serverProcessing flag.
    it('animates the sidebar tile while the server reports a background job and stops when it finishes', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        let listResponse = {
            stories: [
                {
                    storyId: 'bg-job-uuid',
                    chapterRequested: 0,
                    chapterCompleted: 0,
                    createdDate: '2026-07-03T12:00:00Z',
                    status: 'generating',
                    // Server job registry says: a background thread is live.
                    processing: true
                }
            ],
            jobs: [{ jobId: 'job-1', storyId: 'bg-job-uuid', kind: 'create', startedAt: '2026-07-03T12:00:01Z' }]
        };
        (globalThis.fetch as any).mockImplementation((url: string, init?: any) => {
            if (!init || init.method === 'GET') {
                if (url === BASE_URL || url === `${BASE_URL}/`) {
                    return Promise.resolve(mockResponse(200, listResponse));
                }
                return Promise.resolve(mockResponse(200, { chapters: [], meta: null }));
            }
            return Promise.resolve(mockResponse(200, {}));
        });

        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        // Wait for the entry's own poll loop to settle first (isProcessing
        // flips false after two stable polls) so the animation below comes
        // purely from the server's registry flag.
        await waitFor(() => {
            const tab = screen.getByTestId('story-tab-bg-job-uuid');
            expect(tab.querySelector('svg[data-icon="hourglass"]')).not.toBeNull();
            expect(tab.querySelector('.sg-spinner')).not.toBeNull();
            expect(tab.className).toContain('sg-story-processing');
        });

        // The background job finished on the server — the registry is now
        // blank for this story (in-memory, blank slate semantics).
        listResponse = {
            stories: [
                {
                    storyId: 'bg-job-uuid',
                    chapterRequested: 0,
                    chapterCompleted: 0,
                    createdDate: '2026-07-03T12:00:00Z',
                    status: 'generating',
                    processing: false
                }
            ],
            jobs: []
        };

        // Trigger the sidebar auto-refresh in bounded 5s stages (the ACTIVE
        // refresh cadence while the server reports the job). A single 31s
        // advance can flake under parallel-suite CPU load — the fake-timer
        // interval callback's async fetch chain must flush before the DOM
        // updates, and a one-shot advance leaves only waitFor's default 1s
        // real-time budget for that flush. Staged advances re-check the tile
        // after each round so the loop exits as soon as the cleared sync
        // lands (40 stages = 200s of virtual time, far beyond any realistic
        // flush latency).
        let animationStopped = false;
        for (let i = 0; i < 40 && !animationStopped; i++) {
            await act(async () => {
                vi.advanceTimersByTime(5_000);
            });
            // After the sync the tile's animation stops: badge, spinner
            // ring, and pulse class are all gone (the hourglass icon's
            // absence keeps the badge-stops contract).
            const tab = screen.getByTestId('story-tab-bg-job-uuid');
            animationStopped =
                tab.querySelector('svg[data-icon="hourglass"]') === null &&
                tab.querySelector('.sg-spinner') === null &&
                !tab.className.includes('sg-story-processing');
        }
        expect(animationStopped).toBe(true);

        vi.useRealTimers();
    });

    // The "Stories" header shows a live count of background threads: the
    // server registry snapshot (list response `jobs` array — one entry per
    // running thread, across ALL stories) drives the exact count.
    it('shows the server job count in the Stories header and clears it when the jobs finish', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        // Two stories, one job each → the header chip must read exactly
        // "2" (2 threads in flight on the server).
        let listResponse = {
            stories: [
                {
                    storyId: 'job-count-a',
                    chapterRequested: 0,
                    chapterCompleted: 0,
                    createdDate: '2026-07-03T12:00:00Z',
                    status: 'generating',
                    processing: true
                },
                {
                    storyId: 'job-count-b',
                    chapterRequested: 0,
                    chapterCompleted: 0,
                    createdDate: '2026-07-03T11:00:00Z',
                    status: 'generating',
                    processing: true
                }
            ],
            jobs: [
                { jobId: 'job-1', storyId: 'job-count-a', kind: 'create', startedAt: '2026-07-03T12:00:01Z' },
                { jobId: 'job-2', storyId: 'job-count-b', kind: 'create', startedAt: '2026-07-03T11:00:01Z' }
            ]
        };
        (globalThis.fetch as any).mockImplementation((url: string, init?: any) => {
            if (!init || init.method === 'GET') {
                if (url === BASE_URL || url === `${BASE_URL}/`) {
                    return Promise.resolve(mockResponse(200, listResponse));
                }
                return Promise.resolve(mockResponse(200, { chapters: [], meta: null }));
            }
            return Promise.resolve(mockResponse(200, {}));
        });

        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        await waitFor(() => {
            expect(screen.getByTestId('sidebar-job-count').textContent).toBe('2');
        });

        // Both jobs finish on the server — the registry snapshot empties and
        // the per-story flags drop. After the next sync the chip disappears
        // entirely (idle server shows the bare "Stories" label).
        listResponse = {
            stories: [
                {
                    storyId: 'job-count-a',
                    chapterRequested: 0,
                    chapterCompleted: 0,
                    createdDate: '2026-07-03T12:00:00Z',
                    status: 'generating',
                    processing: false
                },
                {
                    storyId: 'job-count-b',
                    chapterRequested: 0,
                    chapterCompleted: 0,
                    createdDate: '2026-07-03T11:00:00Z',
                    status: 'generating',
                    processing: false
                }
            ],
            jobs: []
        };

        // Trigger the sidebar auto-refresh in bounded stages. A single 31s
        // advance relies on the fake-timer interval callback's async fetch
        // chain flushing within the following waitFor window — under
        // parallel-suite CPU load that flush can slip past waitFor's default
        // 1s budget and the test flakes. Advancing 5s at a time (the ACTIVE
        // refresh cadence while jobs are live) and re-checking the DOM after
        // each stage makes the wait deterministic: the loop exits the moment
        // the cleared registry sync lands, and the 40-stage bound (200s of
        // virtual time) far exceeds any realistic flush latency.
        let chipCleared = false;
        for (let i = 0; i < 40 && !chipCleared; i++) {
            await act(async () => {
                vi.advanceTimersByTime(5_000);
            });
            // After the sync the chip disappears entirely (idle server shows
            // the bare "Stories" label) — the registry snapshot reports zero
            // live threads and both per-story flags are retired by the merge.
            chipCleared = screen.queryByTestId('sidebar-job-count') === null;
        }
        expect(chipCleared).toBe(true);

        vi.useRealTimers();
    });

    // The count must be INSTANT for jobs this session just started: Generate
    // sets isProcessing synchronously (StoryInput), which must count
    // toward the header chip BEFORE any list sync reports the job — the idle
    // refresh cadence is 30s, so a snapshot-only count would lag badly here.
    it('counts a just-started local job in the Stories header before any list sync reports it', async () => {
        const fetchMock = globalThis.fetch as any;
        fetchMock.mockImplementation((url: string, init?: any) => {
            if (init?.method === 'POST') {
                const storyId = String(url.split('/').pop() ?? '');
                return Promise.resolve(mockResponse(200, { storyId }));
            }
            if (!init || init.method === 'GET') {
                if (url === BASE_URL || url === `${BASE_URL}/`) {
                    // List syncs report NO jobs — the count below can only come
                    // from this session's local isProcessing flag.
                    return Promise.resolve(mockResponse(200, { stories: [], jobs: [] }));
                }
                // Story-data GET: chapterRequested=2 is never satisfied
                // (chapters stays empty), so the poll loop — and isProcessing —
                // stays alive for the assertion window.
                return Promise.resolve(
                    mockResponse(200, { chapters: [], meta: { storyline: '', chapterCount: 2, createdAt: '2026-07-03T12:00:00Z' } })
                );
            }
            return Promise.resolve(mockResponse(200, {}));
        });

        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        fireEvent.focus(screen.getByTestId('storyline-input'));
        await waitFor(() => {
            expect(screen.getByTestId('generate-button')).toBeDefined();
        });
        fireEvent.change(screen.getByTestId('storyline-input'), {
            target: { value: 'Local job count story' }
        });
        fireEvent.change(screen.getByTestId('chapter-count-input'), {
            target: { value: '2' }
        });
        await act(async () => {
            fireEvent.click(screen.getByTestId('generate-button'));
        });

        await waitFor(() => {
            expect(screen.getByTestId('sidebar-job-count').textContent).toBe('1');
        });
    });

    // POLLING CONTRACT — an idle story (no isProcessing, no serverProcessing)
    // must NOT be polled at all: its files only change while a background job
    // writes them, so a polling loop without a job is pure server load (the
    // old behavior re-armed the loop forever via the pollCycle timer).
    it('does not poll the selected story while no background job runs for it', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        const fetchMock = globalThis.fetch as any;
        // Fully generated, fully cached story — nothing in flight anywhere.
        const story = {
            id: 1,
            storyId: 'seed-idle-1',
            storyline: 'Idle story',
            title: 'Idle story',
            chapterRequested: 3,
            chapterCompleted: 3,
            createdDate: '2026-08-01T12:00:00.000Z',
            status: 'completed' as const,
            data: {
                chapters: [
                    {
                        chapterNumber: '1',
                        chapterIndex: 0,
                        title: 'Ch1',
                        plotpoints: ['plot1'],
                        expanded: true,
                        canReExpand: true,
                        revisions: [{ content: '## Ch1\n\nbody', wordCount: 5, generationTimeMs: 1000 }]
                    }
                ],
                meta: { storyline: 'Idle story', chapterCount: 3, createdAt: '2026-08-01T12:00:00Z' }
            },
            isProcessing: false,
            error: '',
            isRemote: true
        };
        fetchMock.mockImplementation((url: string, init?: any) => {
            if (!init || init.method === 'GET') {
                if (url === BASE_URL || url === `${BASE_URL}/`) {
                    // Empty list → the seeded record stays (merge returns null).
                    return Promise.resolve(mockResponse(200, { stories: [], jobs: [] }));
                }
                // Any per-story GET would satisfy any target instantly — if a
                // loop were running, the count below would grow.
                return Promise.resolve(mockResponse(200, { chapters: [], meta: null }));
            }
            return Promise.resolve(mockResponse(200, {}));
        });

        render(
            <StoryGeneratorApp
                configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS, activePollIntervalMs: 100 }}
                initialStore={{ records: [story] as any, selected: story as any }}
            />
        );

        // Cached content renders instantly (no fetch needed).
        await waitFor(() => {
            expect(screen.getByTestId('chapter-0-content').textContent).toContain('body');
        });

        const countStoryGets = () =>
            fetchMock.mock.calls.filter(([url]: any[]) => String(url) === `${BASE_URL}/seed-idle-1`).length;

        await act(async () => {
            vi.advanceTimersByTime(31_000);
        });

        // EXACT: zero story GETs ever — not even the configured 100ms active
        // cadence leaks into the idle state.
        expect(countStoryGets()).toBe(0);
        // The sidebar list sync DID run (bootstrap + one 30s refresh), proving
        // the timers advanced while the story stayed unpollted.
        const listGets = fetchMock.mock.calls.filter(
            ([url, init]: any[]) => (url === BASE_URL || url === `${BASE_URL}/`) && (!init || init.method === 'GET')
        ).length;
        expect(listGets).toBe(2);

        vi.useRealTimers();
    });

    // POLLING CONTRACT — while the registry reports a live job for the story,
    // the loop polls at the FAST active cadence and stops polling entirely
    // once the registry no longer reports the story.
    it('polls the selected story at the fast active cadence while a job runs, then stops when it ends', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        const fetchMock = globalThis.fetch as any;
        let listResponse = {
            stories: [
                {
                    storyId: 'seed-active-1',
                    chapterRequested: 5,
                    chapterCompleted: 0,
                    createdDate: '2026-08-01T12:00:00.000Z',
                    status: 'generating',
                    processing: true
                }
            ],
            jobs: [{ jobId: 'job-1', storyId: 'seed-active-1', kind: 'create', startedAt: '2026-08-01T12:00:01Z' }]
        };
        fetchMock.mockImplementation((url: string, init?: any) => {
            if (!init || init.method === 'GET') {
                if (url === BASE_URL || url === `${BASE_URL}/`) {
                    return Promise.resolve(mockResponse(200, listResponse));
                }
                // 1 pending chapter of a 5-chapter target — the loop's target
                // condition is never met, so it keeps polling while the job
                // flag lives and any growth in the fetch count comes purely
                // from the polling cadence.
                return Promise.resolve(
                    mockResponse(200, {
                        chapters: [
                            { chapterNumber: '1', chapterIndex: 0, title: 'Ch1', plotpoints: ['plot1'], expanded: false, canReExpand: true }
                        ],
                        meta: { storyline: 'Active story', chapterCount: 5, createdAt: '2026-08-01T12:00:00Z' }
                    })
                );
            }
            return Promise.resolve(mockResponse(200, {}));
        });

        render(
            <StoryGeneratorApp
                configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS, activePollIntervalMs: 1000 }}
            />
        );

        // Bootstrap seeds the story with processing=true → the job-gated loop
        // starts and polls at the 1s active cadence (vs the 10ms idle override
        // — which is irrelevant here since idle stories don't poll at all).
        await waitFor(() => {
            expect(screen.getByTestId('story-tab-seed-active-1')).toBeDefined();
        });
        await act(async () => {
            vi.advanceTimersByTime(3_100);
        });
        const storyGetsDuringJob = fetchMock.mock.calls.filter(([url]: any[]) => String(url) === `${BASE_URL}/seed-active-1`).length;
        // Rounds at t=0 (loop start), t=1s, t=2s, t=3s → at least 4 rounds
        // within 3.1s proves the FAST cadence (the old 10s default would
        // yield at most 1).
        expect(storyGetsDuringJob).toBeGreaterThanOrEqual(4);

        // The job ends on the server — the registry stops reporting it.
        listResponse = {
            stories: [
                {
                    storyId: 'seed-active-1',
                    chapterRequested: 5,
                    chapterCompleted: 0,
                    createdDate: '2026-08-01T12:00:00.000Z',
                    status: 'generating',
                    processing: false
                }
            ],
            jobs: []
        };

        await act(async () => {
            vi.advanceTimersByTime(10_000);
        });

        // The tile animation follows the registry verdict down (both flags
        // retired by the merge — serverProcessing directly, isProcessing via
        // the registry-authoritative retirement).
        await waitFor(() => {
            expect(screen.getByTestId('story-tab-seed-active-1').querySelector('svg[data-icon="hourglass"]')).toBeNull();
        });

        // Allow any single in-flight round (started before the flag drop) to
        // settle, then snapshot.
        await act(async () => {
            vi.advanceTimersByTime(2_000);
        });
        const storyGetsAfterJob = fetchMock.mock.calls.filter(([url]: any[]) => String(url) === `${BASE_URL}/seed-active-1`).length;

        // Ten more seconds with NO job — the count must be EXACTLY unchanged:
        // no polling without a background thread.
        await act(async () => {
            vi.advanceTimersByTime(10_000);
        });
        expect(fetchMock.mock.calls.filter(([url]: any[]) => String(url) === `${BASE_URL}/seed-active-1`).length).toBe(storyGetsAfterJob);

        vi.useRealTimers();
    });

    // BootstrapLayer failure (server down) sets a non-blocking loadWarning.
    it('shows a load warning when the collection endpoint fetch fails, but the dashboard is still usable', async () => {
        (globalThis.fetch as any).mockImplementation((url: string, init?: any) => {
            if (!init || init.method === 'GET') {
                if (url === BASE_URL || url === `${BASE_URL}/`) {
                    return Promise.resolve(mockResponse(500, { error: 'server on fire' }));
                }
                return Promise.resolve(mockResponse(200, { chapters: [], meta: null }));
            }
            return Promise.resolve(mockResponse(200, {}));
        });

        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        await waitFor(() => {
            const warning = screen.getByTestId('load-warning');
            expect(warning.textContent).toContain('server on fire');
        });

        // The empty state is still shown — bootstrap failure does not crash.
        expect(screen.getByTestId('content-empty').textContent).toBe('Select one');
        // Input area is still available — user can create a new story via Generate.
        expect(screen.getByTestId('storyline-input')).toBeDefined();
    });

    // The "[->]" action button now opens a dialog (mirroring the footer
    // generation box) that extends the SELECTED story in place: notes
    // textarea + chapter count + Append button. Submitting POSTs
    // { append: { chapterCount, notes? }, clientId } to the SAME storyId.
    const seedAppendStory = (fetchMock: any, appendFetchImpl?: (url: string, init: any) => any) => {
        // Two pending-plotpoint chapters so the chapter list renders and the
        // story is pollable (chapterRequested > 0). meta.chapterCount (2) is
        // the base the dialog's "X + new = total" copy and the success-path
        // chapterRequested update derive from.
        const chapters = [
            {
                chapterNumber: '1',
                chapterIndex: 0,
                title: 'Ch1',
                plotpoints: ['plot1'],
                expanded: true,
                canReExpand: true,
                revisions: [{ content: '## Ch1\n\nbody', wordCount: 5, generationTimeMs: 1000 }]
            },
            {
                chapterNumber: '2',
                chapterIndex: 1,
                title: 'Ch2',
                plotpoints: ['plot2'],
                expanded: true,
                canReExpand: true,
                revisions: [{ content: '## Ch2\n\nbody', wordCount: 5, generationTimeMs: 1000 }]
            }
        ];
        const meta = { storyline: 'Seed story', chapterCount: 2, createdAt: '2026-08-01T12:00:00Z' };
        fetchMock.mockImplementation((url: string, init?: any) => {
            if (init?.method === 'POST' && appendFetchImpl) {
                return appendFetchImpl(url, init);
            }
            if (!init || init.method === 'GET') {
                if (url === BASE_URL || url === `${BASE_URL}/`) {
                    return Promise.resolve(mockResponse(200, { stories: [] }));
                }
                return Promise.resolve(mockResponse(200, { chapters, meta }));
            }
            // Default POST: the storyId echoed from the URL tail (append ok).
            return Promise.resolve(mockResponse(200, { storyId: String(url.split('/').pop() ?? ''), appended: 0 }));
        });

        const story = {
            id: 1,
            storyId: 'append-story-1',
            storyline: 'Seed story',
            title: 'Seed story',
            chapterRequested: 2,
            chapterCompleted: 2,
            createdDate: '2026-08-01T12:00:00.000Z',
            status: 'completed' as const,
            data: { chapters, meta },
            isProcessing: false,
            error: '',
            isRemote: true
        };
        return story;
    };

    it('opens the append dialog from the [->] action, POSTs the append envelope to the same storyId, and closes on success', async () => {
        const fetchMock = globalThis.fetch as any;
        const story = seedAppendStory(fetchMock);

        render(
            <StoryGeneratorApp
                configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }}
                initialStore={{ records: [story], selected: story }}
            />
        );

        // The [->] action (extend-plotpoints-button) appears when the story
        // has at least one chapter.
        await waitFor(() => {
            expect(screen.getByTestId('extend-plotpoints-button')).toBeDefined();
        });

        // Click the [->] action — the append dialog opens on demand.
        fireEvent.click(screen.getByTestId('extend-plotpoints-button'));
        await waitFor(() => {
            expect(screen.getByTestId('append-dialog')).toBeDefined();
        });

        // The dialog mirrors the footer box: notes textarea + chapters input +
        // a primary Append button, with the story's current size in the copy.
        const notes = screen.getByTestId('append-notes-input') as HTMLTextAreaElement;
        const count = screen.getByTestId('append-count-input') as HTMLInputElement;
        expect(notes).toBeDefined();
        expect(notes.value).toBe('');
        expect(count.value).toBe('3'); // default new-chapter count
        expect(screen.getByTestId('append-dialog').textContent).toContain('This story has 2 chapters.');

        // Enter guidance notes and pick 2 new chapters (2 existing + 2 = 4).
        fireEvent.change(notes, { target: { value: 'the arc turns dark' } });
        fireEvent.change(count, { target: { value: '2' } });
        await act(async () => {
            fireEvent.click(screen.getByTestId('append-button'));
        });

        // The append POST hits the SAME storyId with the append envelope +
        // the top-right dropdown's clientId (default 'local/basalt' in tests).
        await waitFor(() => {
            const postCall = fetchMock.mock.calls.find(([, init]: any[]) => init?.method === 'POST');
            expect(postCall).toBeDefined();
            expect(postCall[0]).toBe(`${BASE_URL}/append-story-1`);
            expect(JSON.parse(postCall![1].body)).toEqual({
                append: { chapterCount: 2, notes: 'the arc turns dark' },
                clientId: 'local/basalt'
            });
        });

        // Success: the dialog closes and resets to fresh defaults.
        await waitFor(() => {
            expect(screen.queryByTestId('append-dialog')).toBeNull();
        });

        // chapterRequested was bumped to the new total (2 existing + 2) so the
        // main poll loop restarts against the enlarged target while the new
        // plotline chapters stream in.
        await waitFor(() => {
            expect(screen.getByText('Generating 2/4 chapters…')).toBeDefined();
        });
    });

    it('keeps the append dialog open with the server message when the append request is rejected', async () => {
        const fetchMock = globalThis.fetch as any;
        const story = seedAppendStory(fetchMock, (url: string, init: any) =>
            Promise.resolve(mockResponse(400, { error: "Story 'append-story-1' not found" }))
        );

        render(
            <StoryGeneratorApp
                configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }}
                initialStore={{ records: [story], selected: story }}
            />
        );

        // Open the dialog from the [->] action.
        fireEvent.click(screen.getByTestId('extend-plotpoints-button'));
        await waitFor(() => {
            expect(screen.getByTestId('append-dialog')).toBeDefined();
        });

        fireEvent.change(screen.getByTestId('append-count-input'), { target: { value: '3' } });
        await act(async () => {
            fireEvent.click(screen.getByTestId('append-button'));
        });

        // The 400's exact server message is surfaced inline; the dialog stays
        // open so the user can correct and retry.
        await waitFor(() => {
            expect(screen.getByTestId('append-error').textContent).toBe("Story 'append-story-1' not found");
        });
        expect(screen.getByTestId('append-dialog')).toBeDefined();
        // Inputs survive the failed submit for correction.
        expect((screen.getByTestId('append-count-input') as HTMLInputElement).value).toBe('3');
    });

    it('hides the append action when the selected story has no chapters yet', async () => {
        const fetchMock = globalThis.fetch as any;
        fetchMock.mockImplementation((url: string, init?: any) => {
            if (!init || init.method === 'GET') {
                if (url === BASE_URL || url === `${BASE_URL}/`) {
                    return Promise.resolve(mockResponse(200, { stories: [] }));
                }
                // Story dir exists but has no chapters yet.
                return Promise.resolve(mockResponse(200, { chapters: [], meta: null }));
            }
            return Promise.resolve(mockResponse(200, {}));
        });

        const story = {
            id: 1,
            storyId: 'empty-story-1',
            storyline: 'Pending story',
            title: 'Pending story',
            chapterRequested: 3,
            chapterCompleted: 0,
            createdDate: '2026-08-01T12:00:00.000Z',
            status: 'generating' as const,
            data: { chapters: [], meta: null },
            isProcessing: false,
            error: '',
            isRemote: true
        };

        render(
            <StoryGeneratorApp
                configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }}
                initialStore={{ records: [story], selected: story }}
            />
        );

        // Chapter list is visible but chapter-less — nothing to append to, so
        // the [->] action (and the entire action bar) is hidden.
        await waitFor(() => {
            expect(screen.getByTestId('chapters-list')).toBeDefined();
        });
        expect(screen.queryByTestId('extend-plotpoints-button')).toBeNull();
        expect(screen.queryByTestId('content-action-bar')).toBeNull();
    });

    // ── Story stats bar ───────────────────────────────────────────────────
    // A row of summary chips sits between the processing banner and the
    // chapter list: total chapters, total words of the currently-viewed
    // revisions, and the estimated token cost (~4 tokens per 3 words).
    it('shows the story stats (chapters / words / estimated tokens) before the chapter listing', async () => {
        const fetchMock = globalThis.fetch as any;
        fetchMock.mockImplementation((url: string, init?: any) => {
            if (!init || init.method === 'GET') {
                if (url === BASE_URL || url === `${BASE_URL}/`) {
                    return Promise.resolve(mockResponse(200, { stories: [] }));
                }
                return Promise.resolve(mockResponse(200, { chapters: [], meta: null }));
            }
            return Promise.resolve(mockResponse(200, {}));
        });

        // Two expanded chapters: 1200 + 1800 = 3000 words →
        // 3000 * 4 / 3 = 4000 estimated tokens (exact — no rounding drift).
        const chapters = [
            {
                chapterNumber: '1', chapterIndex: 0, title: 'Ch1', plotpoints: ['plot1'],
                expanded: true, canReExpand: true,
                revisions: [{ content: '## Ch1\n\nbody', wordCount: 1200, generationTimeMs: 1000 }]
            },
            {
                chapterNumber: '2', chapterIndex: 1, title: 'Ch2', plotpoints: ['plot2'],
                expanded: true, canReExpand: true,
                revisions: [{ content: '## Ch2\n\nbody', wordCount: 1800, generationTimeMs: 1000 }]
            }
        ];
        const meta = { storyline: 'Stats story', chapterCount: 2, createdAt: '2026-08-01T12:00:00Z' };
        const story = {
            id: 1,
            storyId: 'stats-story-1',
            storyline: 'Stats story',
            title: 'Stats story',
            chapterRequested: 2,
            chapterCompleted: 2,
            createdDate: '2026-08-01T12:00:00.000Z',
            status: 'completed' as const,
            data: { chapters, meta },
            isProcessing: false,
            error: '',
            isRemote: true
        };

        render(
            <StoryGeneratorApp
                configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }}
                initialStore={{ records: [story], selected: story }}
            />
        );

        await waitFor(() => {
            expect(screen.getByTestId('story-stats')).toBeDefined();
        });

        // Exact values: 2 chapters, 3,000 words, ~4,000 estimated tokens
        // (en-US thousands separators, matching the component's formatting).
        expect(screen.getByTestId('stat-chapters').textContent).toBe('Chapters2');
        expect(screen.getByTestId('stat-words').textContent).toBe('Words3,000');
        expect(screen.getByTestId('stat-tokens').textContent).toBe('Tokens (est.)~4,000');

        // The stats bar sits BEFORE the chapter listing (document order).
        const content = screen.getByTestId('content-story');
        const statsEl = screen.getByTestId('story-stats');
        const listEl = screen.getByTestId('chapters-list');
        expect(content.contains(statsEl)).toBe(true);
        expect(content.contains(listEl)).toBe(true);
        expect(statsEl.compareDocumentPosition(listEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    // ── Generation model provenance ─────────────────────────────────────
    it('shows the plotpoint model only with plotpoints and switches the model in each revision option', async () => {
        const chapters = [
            {
                chapterNumber: '1',
                chapterIndex: 0,
                title: 'Ch1',
                plotpoints: ['plot one', 'plot two'],
                expanded: true,
                canReExpand: true,
                model: 'local/basalt',
                revisions: [
                    { content: '## Ch1\n\nfirst revision', wordCount: 5, generationTimeMs: 1000, model: 'sail/glm5' },
                    { content: '## Ch1\n\nsecond revision', wordCount: 7, generationTimeMs: 2000, model: 'vultr/glm-5.3' }
                ]
            }
        ];
        const meta = { storyline: 'Model story', chapterCount: 1, createdAt: '2026-08-01T12:00:00Z' };
        const story = {
            id: 1,
            storyId: 'model-story-1',
            storyline: 'Model story',
            title: 'Model story',
            chapterRequested: 1,
            chapterCompleted: 1,
            createdDate: '2026-08-01T12:00:00.000Z',
            status: 'completed' as const,
            data: { chapters, meta },
            isProcessing: false,
            error: '',
            isRemote: true
        };
        const fetchMock = globalThis.fetch as any;
        fetchMock.mockImplementation((url: string, init?: any) => {
            if (!init || init.method === 'GET') {
                if (url === BASE_URL || url === `${BASE_URL}/`) {
                    return Promise.resolve(mockResponse(200, { stories: [] }));
                }
                return Promise.resolve(mockResponse(200, { chapters, meta }));
            }
            return Promise.resolve(mockResponse(200, {}));
        });

        render(
            <StoryGeneratorApp
                configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }}
                initialStore={{ records: [story], selected: story }}
            />
        );

        await waitFor(() => {
            expect(screen.getByTestId('chapter-0-revisions-select')).toBeDefined();
        });

        // Plotpoint generation and expansion are independent provenance values.
        // The model stays hidden while its plotpoints are collapsed.
        expect(screen.queryByTestId('chapter-0-plotpoints-model')).toBeNull();
        expect(screen.queryByTestId('chapter-0-plotpoints-body')).toBeNull();
        fireEvent.click(screen.getByTestId('chapter-0-plotpoints-toggle'));
        expect(screen.getByTestId('chapter-0-plotpoints-toggle').getAttribute('aria-expanded')).toBe('true');
        const plotpointModel = screen.getByTestId('chapter-0-plotpoints-model');
        expect(plotpointModel.textContent).toBe('Plotpoint model: local/basalt');
        expect(screen.getByTestId('chapter-0-plotpoints').contains(plotpointModel)).toBe(true);
        expect(screen.getByTestId('chapter-0-plotpoints-body').querySelector('ul')?.textContent).toBe('plot oneplot two');
        fireEvent.click(screen.getByTestId('chapter-0-plotpoints-toggle'));
        expect(screen.queryByTestId('chapter-0-plotpoints-model')).toBeNull();
        expect(screen.queryByTestId('chapter-0-plotpoints-body')).toBeNull();

        const select = screen.getByTestId('chapter-0-revisions-select') as HTMLSelectElement;
        expect(select.value).toBe('1');
        expect(Array.from(select.options).map((option) => option.textContent)).toEqual([
            '5|1.0s|sail/glm5',
            '7|2.0s|vultr/glm-5.3'
        ]);
        expect(select.options[Number(select.value)].textContent).toBe('7|2.0s|vultr/glm-5.3');
        expect(screen.queryByText(/Expansion model:/)).toBeNull();

        fireEvent.change(select, { target: { value: '0' } });
        expect(select.value).toBe('0');
        expect(select.options[Number(select.value)].textContent).toBe('5|1.0s|sail/glm5');
    });

    it('renders legacy chapters and revisions without model labels or undefined text', async () => {
        const chapters = [
            {
                chapterNumber: '1',
                chapterIndex: 0,
                title: 'Legacy Ch1',
                plotpoints: ['legacy plot'],
                expanded: true,
                canReExpand: true,
                revisions: [{ content: '## Legacy Ch1\n\nlegacy body', wordCount: 5, generationTimeMs: 1000 }]
            }
        ];
        const meta = { storyline: 'Legacy story', chapterCount: 1, createdAt: '2026-08-01T12:00:00Z' };
        const story = {
            id: 1,
            storyId: 'legacy-model-story-1',
            storyline: 'Legacy story',
            title: 'Legacy story',
            chapterRequested: 1,
            chapterCompleted: 1,
            createdDate: '2026-08-01T12:00:00.000Z',
            status: 'completed' as const,
            data: { chapters, meta },
            isProcessing: false,
            error: '',
            isRemote: true
        };
        const fetchMock = globalThis.fetch as any;
        fetchMock.mockImplementation((url: string, init?: any) => {
            if (!init || init.method === 'GET') {
                if (url === BASE_URL || url === `${BASE_URL}/`) {
                    return Promise.resolve(mockResponse(200, { stories: [] }));
                }
                return Promise.resolve(mockResponse(200, { chapters, meta }));
            }
            return Promise.resolve(mockResponse(200, {}));
        });

        render(
            <StoryGeneratorApp
                configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }}
                initialStore={{ records: [story], selected: story }}
            />
        );

        await waitFor(() => {
            expect(screen.getByTestId('chapter-0-revisions-select')).toBeDefined();
        });
        expect(screen.queryByTestId('chapter-0-plotpoints-model')).toBeNull();
        expect(screen.queryByText(/Expansion model:/)).toBeNull();
        const select = screen.getByTestId('chapter-0-revisions-select') as HTMLSelectElement;
        expect(select.options[0].textContent).toBe('5|1.0s');
        expect(screen.getByTestId('chapter-0-content').textContent).not.toContain('undefined');
    });

    it('omits plotpoint provenance wrappers when plotpoints are empty', async () => {
        const chapters = [
            {
                chapterNumber: '1',
                chapterIndex: 0,
                title: 'Failed Ch1',
                plotpoints: [],
                expanded: false,
                canReExpand: true,
                model: 'local/basalt'
            },
            {
                chapterNumber: '2',
                chapterIndex: 1,
                title: 'Legacy Empty Ch2',
                plotpoints: [],
                expanded: false,
                canReExpand: true
            }
        ];
        const meta = {
            storyline: 'Empty plot story',
            chapterCount: 2,
            createdAt: '2026-08-01T12:00:00Z',
            status: 'failed'
        };
        const story = {
            id: 1,
            storyId: 'empty-plot-model-story-1',
            storyline: 'Empty plot story',
            title: 'Empty plot story',
            chapterRequested: 2,
            chapterCompleted: 0,
            createdDate: '2026-08-01T12:00:00.000Z',
            status: 'failed' as const,
            data: { chapters, meta },
            isProcessing: false,
            error: '',
            isRemote: true
        };
        const fetchMock = globalThis.fetch as any;
        fetchMock.mockImplementation((url: string, init?: any) => {
            if (!init || init.method === 'GET') {
                if (url === BASE_URL || url === `${BASE_URL}/`) {
                    return Promise.resolve(mockResponse(200, { stories: [] }));
                }
                return Promise.resolve(mockResponse(200, { chapters, meta }));
            }
            return Promise.resolve(mockResponse(200, {}));
        });

        render(
            <StoryGeneratorApp
                configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }}
                initialStore={{ records: [story], selected: story }}
            />
        );

        // The latest chapter opens automatically; open the failed chapter too.
        await waitFor(() => {
            expect(screen.getByTestId('chapter-1-content')).toBeDefined();
        });
        fireEvent.click(screen.getByTestId('chapter-0-toggle'));

        await waitFor(() => {
            expect(screen.getByTestId('chapter-0-content')).toBeDefined();
        });
        // Neither model-only nor legacy empty chapters render plotpoint UI.
        expect(screen.queryByTestId('chapter-0-plotpoints')).toBeNull();
        expect(screen.queryByTestId('chapter-0-plotpoints-model')).toBeNull();
        expect(screen.queryByTestId('chapter-0-plotpoints-toggle')).toBeNull();
        expect(screen.queryByTestId('chapter-0-plotpoints-body')).toBeNull();
        expect(screen.queryByTestId('chapter-1-plotpoints')).toBeNull();
        expect(screen.queryByTestId('chapter-1-plotpoints-model')).toBeNull();
        expect(screen.getByTestId('chapter-0-content').textContent).not.toContain('undefined');
        expect(screen.getByTestId('chapter-1-content').textContent).not.toContain('undefined');
    });

    // ── Terminate job (the ■ action inside the processing banner) ─────────
    // While the story is processing, the banner carries a Terminate button.
    // Clicking it PATCHes { abortJob: true } to the story URL and retires the
    // local processing flags — the banner disappears immediately while the
    // server-side flow stops at its next checkpoint boundary.
    it('terminates the running job from the banner: PATCHes abortJob and clears the processing banner', async () => {
        const fetchMock = globalThis.fetch as any;
        fetchMock.mockImplementation((url: string, init?: any) => {
            if (init?.method === 'PATCH') {
                return Promise.resolve(
                    mockResponse(200, {
                        storyId: String(url.split('/').pop() ?? ''),
                        abortJob: true,
                        aborted: 1,
                        message: 'Abort requested — 1 active job(s) will stop at their next checkpoint'
                    })
                );
            }
            if (!init || init.method === 'GET') {
                if (url === BASE_URL || url === `${BASE_URL}/`) {
                    return Promise.resolve(mockResponse(200, { stories: [] }));
                }
                // 2 of 5 chapters expanded → the poll loop keeps running while
                // isProcessing stays true (target not reached).
                return Promise.resolve(
                    mockResponse(200, {
                        chapters: [
                            { chapterNumber: '1', chapterIndex: 0, title: 'Ch1', plotpoints: ['plot1'], expanded: true, canReExpand: true, revisions: [{ content: '## Ch1', wordCount: 10, generationTimeMs: 1000 }] },
                            { chapterNumber: '2', chapterIndex: 1, title: 'Ch2', plotpoints: ['plot2'], expanded: true, canReExpand: true, revisions: [{ content: '## Ch2', wordCount: 20, generationTimeMs: 1000 }] }
                        ],
                        meta: { storyline: 'Busy story', chapterCount: 5, createdAt: '2026-08-01T12:00:00Z', status: 'generating' }
                    })
                );
            }
            return Promise.resolve(mockResponse(200, {}));
        });

        // isProcessing: true — this session started a job that is running.
        const story = {
            id: 1,
            storyId: 'busy-story-1',
            storyline: 'Busy story',
            title: 'Busy story',
            chapterRequested: 5,
            chapterCompleted: 2,
            createdDate: '2026-08-01T12:00:00.000Z',
            status: 'generating' as const,
            data: {
                chapters: [
                    { chapterNumber: '1', chapterIndex: 0, title: 'Ch1', plotpoints: ['plot1'], expanded: true, canReExpand: true, revisions: [{ content: '## Ch1', wordCount: 10, generationTimeMs: 1000 }] },
                    { chapterNumber: '2', chapterIndex: 1, title: 'Ch2', plotpoints: ['plot2'], expanded: true, canReExpand: true, revisions: [{ content: '## Ch2', wordCount: 20, generationTimeMs: 1000 }] }
                ],
                meta: { storyline: 'Busy story', chapterCount: 5, createdAt: '2026-08-01T12:00:00Z', status: 'generating' }
            },
            isProcessing: true,
            error: '',
            isRemote: true
        };

        render(
            <StoryGeneratorApp
                configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }}
                initialStore={{ records: [story], selected: story }}
            />
        );

        // The processing banner with the Terminate control is visible.
        await waitFor(() => {
            expect(screen.getByTestId('terminate-job-button')).toBeDefined();
        });
        expect(screen.getByTestId('progress-banner').textContent).toContain('Generating 2/5 chapters…');

        await act(async () => {
            fireEvent.click(screen.getByTestId('terminate-job-button'));
        });

        // The PATCH carries the abort envelope (no clientId — no LLM work).
        await waitFor(() => {
            const patchCall = fetchMock.mock.calls.find(([, init]: any[]) => init?.method === 'PATCH');
            expect(patchCall).toBeDefined();
            expect(patchCall![0]).toBe(`${BASE_URL}/busy-story-1`);
            expect(JSON.parse(patchCall![1].body)).toEqual({ abortJob: true });
        });

        // Success: the local processing flags retire → the banner (and its
        // Terminate control) disappears immediately. The generated chapters
        // stay listed.
        await waitFor(() => {
            expect(screen.queryByTestId('progress-banner')).toBeNull();
        });
        expect(screen.queryByTestId('terminate-job-button')).toBeNull();
        expect(screen.getByTestId('chapters-list').textContent).toContain('Chapter 1');
    });

    // ── Resume-generation action (the ▶ button) ───────────────────────────
    // Appears in the bottom action bar when the story's plotline sits below
    // its chapter target — the signature of an interrupted generation (server
    // restart, exhausted retries). Clicking POSTs { resume: { chapterCount } }
    // to the same storyId; the server keeps the complete chapter prefix and
    // regenerates the tail (generation-resume-story.ts).
    const seedResumeStory = (fetchMock: any, options?: {
        chapters?: any[];
        meta?: any;
        chapterRequested?: number;
        resumeFetchImpl?: (url: string, init: any) => any;
    }) => {
        // Default: an interrupted story — 2 of 5 chapters generated, frozen
        // at status 'generating' (the server's background job died).
        const chapters = options?.chapters ?? [
            { chapterNumber: '1', chapterIndex: 0, title: 'Ch1', plotpoints: ['plot1'], expanded: false, canReExpand: false },
            { chapterNumber: '2', chapterIndex: 1, title: 'Ch2', plotpoints: ['plot2'], expanded: false, canReExpand: false }
        ];
        const meta = options?.meta ?? {
            storyline: 'Interrupted story',
            chapterCount: 5,
            createdAt: '2026-08-01T12:00:00Z',
            status: 'generating'
        };
        const chapterRequested = options?.chapterRequested ?? 5;
        fetchMock.mockImplementation((url: string, init?: any) => {
            if (init?.method === 'POST' && options?.resumeFetchImpl) {
                return options.resumeFetchImpl(url, init);
            }
            if (!init || init.method === 'GET') {
                if (url === BASE_URL || url === `${BASE_URL}/`) {
                    return Promise.resolve(mockResponse(200, { stories: [] }));
                }
                return Promise.resolve(mockResponse(200, { chapters, meta }));
            }
            // Default POST: resume accepted — 3 chapters to regenerate.
            return Promise.resolve(mockResponse(200, { storyId: String(url.split('/').pop() ?? ''), resumed: 3, chapterCount: 5 }));
        });
        return {
            id: 1,
            storyId: 'resume-story-1',
            storyline: 'Interrupted story',
            title: 'Interrupted story',
            chapterRequested,
            chapterCompleted: 0,
            createdDate: '2026-08-01T12:00:00.000Z',
            status: 'generating' as const,
            data: { chapters, meta },
            isProcessing: false,
            error: '',
            isRemote: true
        };
    };

    it('shows the resume action for an interrupted story and POSTs the resume envelope on click', async () => {
        const fetchMock = globalThis.fetch as any;
        const story = seedResumeStory(fetchMock);

        render(
            <StoryGeneratorApp
                configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }}
                initialStore={{ records: [story], selected: story }}
            />
        );

        // 2 of 5 chapters present → resume generation is offered.
        await waitFor(() => {
            expect(screen.getByTestId('resume-generation-button')).toBeDefined();
        });
        expect(screen.getByTestId('resume-generation-button').getAttribute('title')).toBe(
            'Resume plotline generation (2/5 chapters)'
        );
        // Collapse-all + append stay available alongside it (chapters exist).
        expect(screen.getByTestId('collapse-all-button')).toBeDefined();
        expect(screen.getByTestId('extend-plotpoints-button')).toBeDefined();

        fireEvent.click(screen.getByTestId('resume-generation-button'));

        // POST hits the SAME storyId with the resume envelope: the target is
        // the larger of chapterRequested (5) and meta.chapterCount (5), plus
        // the top-right dropdown's clientId (default 'local/basalt' in tests).
        await waitFor(() => {
            const postCall = fetchMock.mock.calls.find(([, init]: any[]) => init?.method === 'POST');
            expect(postCall).toBeDefined();
            expect(postCall[0]).toBe(`${BASE_URL}/resume-story-1`);
            expect(JSON.parse(postCall![1].body)).toEqual({
                resume: { chapterCount: 5 },
                clientId: 'local/basalt'
            });
        });

        // Success: the processing banner comes back on with the server's target.
        await waitFor(() => {
            expect(screen.getByText('Generating 2/5 chapters…')).toBeDefined();
        });
    });

    it('hides the resume action when the plotline already reached its target', async () => {
        const fetchMock = globalThis.fetch as any;
        const story = seedResumeStory(fetchMock, {
            chapters: [
                { chapterNumber: '1', chapterIndex: 0, title: 'Ch1', plotpoints: ['plot1'], expanded: false, canReExpand: true },
                { chapterNumber: '2', chapterIndex: 1, title: 'Ch2', plotpoints: ['plot2'], expanded: false, canReExpand: true }
            ],
            meta: { storyline: 'Done story', chapterCount: 2, createdAt: '2026-08-01T12:00:00Z', status: 'completed' },
            chapterRequested: 2
        });

        render(
            <StoryGeneratorApp
                configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }}
                initialStore={{ records: [story], selected: story }}
            />
        );

        // The bar still shows (collapse-all + append), but nothing needs resuming.
        await waitFor(() => {
            expect(screen.getByTestId('collapse-all-button')).toBeDefined();
        });
        expect(screen.getByTestId('extend-plotpoints-button')).toBeDefined();
        expect(screen.queryByTestId('resume-generation-button')).toBeNull();
    });

    it('shows ONLY the resume action when generation died before its first chapter', async () => {
        const fetchMock = globalThis.fetch as any;
        const story = seedResumeStory(fetchMock, {
            chapters: [],
            meta: { storyline: 'Zero progress', chapterCount: 3, createdAt: '2026-08-01T12:00:00Z', status: 'generating' },
            chapterRequested: 3
        });

        render(
            <StoryGeneratorApp
                configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }}
                initialStore={{ records: [story], selected: story }}
            />
        );

        // Zero chapters: collapse-all + append are chapter-gated (hidden), but
        // resume MUST be reachable — this is the total-restart case. meta
        // arrives with the first poll, so the button appears on data.
        await waitFor(() => {
            expect(screen.getByTestId('resume-generation-button')).toBeDefined();
        });
        expect(screen.getByTestId('content-action-bar')).toBeDefined();
        expect(screen.queryByTestId('collapse-all-button')).toBeNull();
        expect(screen.queryByTestId('extend-plotpoints-button')).toBeNull();
    });

    it('shows the resume action for a failed story and surfaces server 400s in the error banner', async () => {
        const fetchMock = globalThis.fetch as any;
        const story = seedResumeStory(fetchMock, {
            chapters: [
                { chapterNumber: '1', chapterIndex: 0, title: 'Ch1', plotpoints: ['plot1'], expanded: false, canReExpand: false },
                { chapterNumber: '2', chapterIndex: 1, title: 'Ch2', plotpoints: ['plot2'], expanded: false, canReExpand: false }
            ],
            meta: { storyline: 'Failed story', chapterCount: 2, createdAt: '2026-08-01T12:00:00Z', status: 'failed' },
            chapterRequested: 2,
            resumeFetchImpl: () =>
                Promise.resolve(mockResponse(400, { error: "Story 'resume-story-1' plotline generation is already complete (2/2 chapters)" }))
        });

        render(
            <StoryGeneratorApp
                configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }}
                initialStore={{ records: [story], selected: story }}
            />
        );

        // meta.status 'failed' offers resume even though 2/2 chapter slots
        // exist (the failed tail fails the server's completeness check).
        await waitFor(() => {
            expect(screen.getByTestId('resume-generation-button')).toBeDefined();
        });

        await act(async () => {
            fireEvent.click(screen.getByTestId('resume-generation-button'));
        });

        // The 400's exact server message lands in the content-error banner.
        await waitFor(() => {
            expect(screen.getByTestId('content-error').textContent).toBe(
                "Error: Story 'resume-story-1' plotline generation is already complete (2/2 chapters)"
            );
        });
    });

    // ── Collapse-all regression (user-reported: "collapse all button is broken") ──
    // Two layers must both hold for the button to work in a REAL browser:
    //
    //   1. BEHAVIOR — clicking collapse-all empties the expandedChapters set
    //      (features/content.tsx handleCollapseAll), which flows through the
    //      controlled <Collapsible open={...}> and unmounts every
    //      chapter-*-body. Also verifies the click marks the story
    //      "interacted" (userInteractedRef) so auto-expand doesn't re-open
    //      the latest chapter right after, and persists [] to the per-story
    //      localStorage key so a reload keeps everything collapsed.
    //
    //   2. POINTER EVENTS — the ActionBar frame (features/content.tsx) sets
    //      pointerEvents:'none' so its full-width strip lets chapter content
    //      receive clicks through the empty region; every Button inside must
    //      restore pointerEvents:'auto' (the old ActionButton frame had it —
    //      git dc50a4a SectionStoryContent). jsdom does NOT enforce
    //      pointer-events, so a dropped prop means all 270 tests stay green
    //      while the button is DEAD in real browsers. Asserting the inline
    //      style is the only way this suite can guard that class of loss.
    it('collapse-all empties every chapter body, blocks auto-expand, and its buttons stay pointer-enabled', async () => {
        const fetchMock = globalThis.fetch as any;
        const story = seedResumeStory(fetchMock, {
            chapters: [
                { chapterNumber: '1', chapterIndex: 0, title: 'Ch1', plotpoints: ['plot1'], expanded: false, canReExpand: false },
                { chapterNumber: '2', chapterIndex: 1, title: 'Ch2', plotpoints: ['plot2'], expanded: false, canReExpand: false },
                { chapterNumber: '3', chapterIndex: 2, title: 'Ch3', plotpoints: ['plot3'], expanded: false, canReExpand: false }
            ],
            meta: { storyline: 'Collapse story', chapterCount: 3, createdAt: '2026-08-01T12:00:00Z', status: 'completed' },
            chapterRequested: 3
        });

        render(
            <StoryGeneratorApp
                configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }}
                initialStore={{ records: [story], selected: story }}
            />
        );

        // Auto-expand opens the latest chapter (chapter 2) while polling
        // streams data — wait for it so collapse-all has something to clear.
        await waitFor(() => {
            expect(screen.getByTestId('chapter-2-body')).toBeDefined();
        });

        // POINTER-EVENTS GUARD: the bar is click-through (frame none), so
        // every action Button must carry pointerEvents:'auto' inline. This is
        // the exact prop the modular Button rework dropped (old ActionButton
        // frame had it) — the collapse-all/resume/extend dead-button bug.
        expect(screen.getByTestId('collapse-all-button').style.pointerEvents).toBe('auto');
        expect(screen.getByTestId('extend-plotpoints-button').style.pointerEvents).toBe('auto');

        await act(async () => {
            fireEvent.click(screen.getByTestId('collapse-all-button'));
        });

        // Every chapter body unmounts — the whole point of the action.
        await waitFor(() => {
            expect(screen.queryByTestId('chapter-0-body')).toBeNull();
            expect(screen.queryByTestId('chapter-1-body')).toBeNull();
            expect(screen.queryByTestId('chapter-2-body')).toBeNull();
        });
        // Headers stay rendered (collapsed, not deleted) — assert the exact
        // aria state, not just presence.
        expect(screen.getByTestId('chapter-0-toggle').getAttribute('aria-expanded')).toBe('false');
        expect(screen.getByTestId('chapter-1-toggle').getAttribute('aria-expanded')).toBe('false');
        expect(screen.getByTestId('chapter-2-toggle').getAttribute('aria-expanded')).toBe('false');

        // Auto-expand must NOT re-open the latest chapter after the user
        // collapsed all — the interaction marks the story "interacted"
        // (userInteractedRef) and the effect stays disabled for this story.
        await act(async () => {
            await new Promise((r) => setTimeout(r, 3 * POLL_INTERVAL_MS));
        });
        expect(screen.queryByTestId('chapter-2-body')).toBeNull();

        // The collapsed state persists to the per-story localStorage key so
        // a reload keeps everything collapsed (store.tsx setExpandedChapters).
        await waitFor(() => {
            expect(localStorage.getItem('storyGenerator:expanded:resume-story-1')).toBe('[]');
        });

        // Re-opening one chapter afterwards still works (controlled mode
        // round-trips through handleChapterToggle)…
        await act(async () => {
            fireEvent.click(screen.getByTestId('chapter-1-toggle'));
        });
        await waitFor(() => {
            expect(screen.getByTestId('chapter-1-body')).toBeDefined();
        });
        // …and collapse-all clears it again — the set math is repeatable.
        await act(async () => {
            fireEvent.click(screen.getByTestId('collapse-all-button'));
        });
        await waitFor(() => {
            expect(screen.queryByTestId('chapter-1-body')).toBeNull();
        });
    });

    // ── Copy action (LEFT side of the action bar) ──────────────────────────
    // The ICON-ONLY Copy control copies the ENTIRE story's plotpoints to the
    // clipboard, structured as:
    //
    //   [Story title]
    //
    //   Chapter 1:
    //   - plotpoint
    //   ...
    //
    // Layers asserted:
    //   1. STRUCTURE — navigator.clipboard.writeText receives the exact
    //      bracket-title header + "Chapter N:" dash-list blocks
    //      (features/clipboard.ts collectStoryPlotpoints): plotpoints ONLY,
    //      no chapter titles ('Ch1'/'Ch2') and no revision prose.
    //   2. ICON-ONLY — the button renders no wording (glyph only), like the
    //      collapse/resume/extend icon buttons.
    //   3. FEEDBACK — the tooltip swaps to "Copied!" and the glyph/border
    //      flash accent for ~1.6s, then revert (useDelayHook timer).
    //   4. POINTER EVENTS — same guard as collapse-all: the ActionBar frame
    //      is pointerEvents:'none', so the button must carry the inline
    //      pointerEvents:'auto' (jsdom never enforces pointer-events; the
    //      Button frame's BASE supplies it).
    //   5. LAYOUT — the button sits inside the ActionBarLead left slot whose
    //      Emotion rule carries margin-right:auto (the split layout).
    it('copies every chapter plotpoint (and only the plotpoints) to the clipboard from the left Copy button', async () => {
        const writeText = vi.fn(() => Promise.resolve());
        // jsdom has no navigator.clipboard — install the stub and restore it
        // (it was absent) so no other test inherits it.
        (navigator as any).clipboard = { writeText };

        const fetchMock = globalThis.fetch as any;
        const story = seedResumeStory(fetchMock, {
            chapters: [
                {
                    chapterNumber: '1', chapterIndex: 0, title: 'Ch1',
                    plotpoints: ['The crew wakes from cryo', 'Station drifts off course'],
                    expanded: false, canReExpand: false
                },
                {
                    chapterNumber: '2', chapterIndex: 1, title: 'Ch2',
                    plotpoints: ['Mutiny in the lower decks'],
                    expanded: false, canReExpand: false
                }
            ],
            meta: { storyline: 'Copy story', chapterCount: 2, createdAt: '2026-08-01T12:00:00Z', status: 'completed' },
            chapterRequested: 2
        });

        render(
            <StoryGeneratorApp
                configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }}
                initialStore={{ records: [story], selected: story }}
            />
        );

        await waitFor(() => {
            expect(screen.getByTestId('copy-plotpoints-button')).toBeDefined();
        });

        // POINTER-EVENTS GUARD (same class of loss as the collapse-all bug):
        // the ActionBar frame is click-through, the button must not be.
        expect(screen.getByTestId('copy-plotpoints-button').style.pointerEvents).toBe('auto');

        // LAYOUT: the button's wrapper is the ActionBarLead left slot — its
        // Emotion rule must carry margin-right:auto so the Copy control hugs
        // the left edge while the right-side group stays flex-end.
        const leadSlot = screen.getByTestId('copy-plotpoints-button').parentElement;
        expect(leadSlot).toBeTruthy();
        expect(readEmotionRule(leadSlot!)).toContain('margin-right:auto');

        // ICON-ONLY contract: no wording inside the button (the copy glyph is
        // an SVG), plus the default tooltip title.
        expect(screen.getByTestId('copy-plotpoints-button').textContent).toBe('');
        expect(screen.getByTestId('copy-plotpoints-button').getAttribute('title')).toBe(
            "Copy every chapter's plot points to the clipboard"
        );

        await act(async () => {
            fireEvent.click(screen.getByTestId('copy-plotpoints-button'));
        });

        // STRUCTURE: writeText got the "[Story title]" header (title resolves
        // like the header bar: storyName || title — 'Interrupted story' in
        // this seed) + per-chapter "Chapter N:" dash lists, blank-line
        // separated. No chapter titles, no revision prose.
        await waitFor(() => {
            expect(writeText.mock.calls).toEqual([
                [
                    '[Interrupted story]\n\nChapter 1:\n- The crew wakes from cryo\n- Station drifts off course\n\nChapter 2:\n- Mutiny in the lower decks'
                ]
            ]);
        });

        // FEEDBACK: the tooltip swaps to "Copied!" and the outline frame
        // flashes accent (glyph color #7c8cff from styles/theme.ts; happy-dom
        // preserves the hex form)…
        await waitFor(() => {
            const copiedButton = screen.getByTestId('copy-plotpoints-button');
            expect(copiedButton.getAttribute('title')).toBe('Copied!');
            expect(copiedButton.style.color).toBe('#7c8cff');
            expect(copiedButton.style.borderColor).toBe('#7c8cff');
        });

        // …reverts to the default title + frame after the ~1.6s flash delay
        // (real timers): the accent override is gone — the glyph color is the
        // outline frame's theme.text (#f0f3ff) again.
        await act(async () => {
            await new Promise((r) => setTimeout(r, 1800));
        });
        const revertedButton = screen.getByTestId('copy-plotpoints-button');
        expect(revertedButton.getAttribute('title')).toBe("Copy every chapter's plot points to the clipboard");
        expect(revertedButton.style.color).toBe('#f0f3ff');
        expect(revertedButton.style.borderColor).toBe('');
    });

    it('hides the Copy button when no chapter carries plotpoints', async () => {
        const fetchMock = globalThis.fetch as any;
        const story = seedResumeStory(fetchMock, {
            chapters: [
                { chapterNumber: '1', chapterIndex: 0, title: 'Ch1', plotpoints: [], expanded: false, canReExpand: false }
            ],
            meta: { storyline: 'No plotpoints', chapterCount: 1, createdAt: '2026-08-01T12:00:00Z', status: 'completed' },
            chapterRequested: 1
        });

        render(
            <StoryGeneratorApp
                configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }}
                initialStore={{ records: [story], selected: story }}
            />
        );

        // The bar still shows (collapse-all gate is chapters, not plotpoints),
        // but with zero plotpoints anywhere there is nothing to copy.
        await waitFor(() => {
            expect(screen.getByTestId('collapse-all-button')).toBeDefined();
        });
        expect(screen.queryByTestId('copy-plotpoints-button')).toBeNull();
    });


    // Per-revision delete flow. The trash button sits next to the rewrite [+]
    // in the chapter sticky bar and only renders for expanded chapters. It
    // removes ONLY the revision selected in the chapter's revision dropdown —
    // the chapter reverts to plotlines-only solely when its LAST revision is
    // deleted. The click never deletes directly — a confirmation dialog opens
    // first. seedDeleteStory's mock `deleted` flag flips the GET chapter-2
    // payload to `chapter2After` once the confirm PATCH lands, emulating the
    // server's synchronous revision deletion.
    const seedDeleteStory = (fetchMock: any, chapter2Revisions: Array<{ content: string; wordCount: number; generationTimeMs: number }>, chapter2After: any) => {
        let deleted = false;
        const chapter1 = {
            chapterNumber: '1',
            chapterIndex: 0,
            title: 'Ch1',
            plotpoints: ['plot1'],
            expanded: true,
            canReExpand: true,
            revisions: [{ content: '## Ch1\n\nbody', wordCount: 5, generationTimeMs: 1000 }]
        };
        const chapter2Expanded = {
            chapterNumber: '2',
            chapterIndex: 1,
            title: 'Ch2',
            plotpoints: ['plot2'],
            expanded: true,
            canReExpand: true,
            revisions: chapter2Revisions
        };
        const meta = { storyline: 'Seed story', chapterCount: 2, createdAt: '2026-08-01T12:00:00Z' };
        fetchMock.mockImplementation((url: string, init?: any) => {
            if (init?.method === 'PATCH') {
                deleted = true;
                const patchBody = JSON.parse(init.body);
                return Promise.resolve(
                    mockResponse(200, {
                        storyId: 'delete-story-1',
                        deleteChapterIndex: 1,
                        deleteChapterRevisionIndex: patchBody.deleteChapterRevisionIndex,
                        chapterNumber: '2',
                        title: 'Ch2',
                        revisionsRemaining: chapter2After.expanded ? chapter2After.revisions.length : 0,
                        message: 'Chapter 1 revision deleted'
                    })
                );
            }
            if (!init || init.method === 'GET') {
                if (url === BASE_URL || url === `${BASE_URL}/`) {
                    return Promise.resolve(mockResponse(200, { stories: [] }));
                }
                return Promise.resolve(
                    mockResponse(200, {
                        chapters: deleted ? [chapter1, chapter2After] : [chapter1, chapter2Expanded],
                        meta
                    })
                );
            }
            return Promise.resolve(mockResponse(200, {}));
        });

        return {
            id: 1,
            storyId: 'delete-story-1',
            storyline: 'Seed story',
            title: 'Seed story',
            chapterRequested: 2,
            chapterCompleted: 2,
            createdDate: '2026-08-01T12:00:00.000Z',
            status: 'completed' as const,
            data: { chapters: [chapter1, chapter2Expanded], meta },
            isProcessing: false,
            error: '',
            isRemote: true
        };
    };

    it('deletes only the selected revision after confirmation, keeping the chapter expanded', async () => {
        const fetchMock = globalThis.fetch as any;
        // Chapter 2 has two revisions; deleting the selected (oldest) one
        // leaves the latest — the chapter stays expanded.
        const story = seedDeleteStory(
            fetchMock,
            [
                { content: '## Ch2 rev1\n\nbody', wordCount: 5, generationTimeMs: 1000 },
                { content: '## Ch2 rev2\n\nbody', wordCount: 6, generationTimeMs: 900 }
            ],
            {
                chapterNumber: '2',
                chapterIndex: 1,
                title: 'Ch2',
                plotpoints: ['plot2'],
                expanded: true,
                canReExpand: true,
                revisions: [{ content: '## Ch2 rev2\n\nbody', wordCount: 6, generationTimeMs: 900 }]
            }
        );

        render(
            <StoryGeneratorApp
                configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }}
                initialStore={{ records: [story], selected: story }}
            />
        );

        // Auto-expand opens the latest chapter (index 1), so its sticky bar —
        // and the trash button next to rewrite — is visible.
        await waitFor(() => {
            expect(screen.getByTestId('chapter-1-delete')).toBeDefined();
        });

        // Select the OLDEST revision in the dropdown — the delete button must
        // target the selection, not the latest.
        const revisionSelect = screen.getByTestId('chapter-1-revisions-select') as HTMLSelectElement;
        expect(revisionSelect.value).toBe('1'); // latest is the default
        fireEvent.change(revisionSelect, { target: { value: '0' } });
        expect(revisionSelect.value).toBe('0');

        // Clicking the trash button only opens the confirmation dialog — no
        // PATCH is sent yet (accidental click protection).
        fireEvent.click(screen.getByTestId('chapter-1-delete'));
        await waitFor(() => {
            expect(screen.getByTestId('delete-dialog')).toBeDefined();
        });
        const deleteDialog = screen.getByTestId('delete-dialog');
        expect(screen.getByTestId('delete-dialog-title').textContent).toBe('Delete Chapter 2 — Revision 1 of 2');
        expect(deleteDialog.textContent).toContain(
            "This removes revision 1 of 2 from Chapter 2. The chapter's other revisions are kept. This cannot be undone."
        );
        expect(fetchMock.mock.calls.some(([, init]: any[]) => init?.method === 'PATCH')).toBe(false);

        // Confirm — the single PATCH targets the selected revision (index 0).
        await act(async () => {
            fireEvent.click(screen.getByTestId('delete-confirm'));
        });
        const patchCall = fetchMock.mock.calls.find(([, init]: any[]) => init?.method === 'PATCH');
        expect(patchCall).toBeDefined();
        expect(patchCall[0]).toBe(`${BASE_URL}/delete-story-1`);
        expect(JSON.parse(patchCall![1].body)).toEqual({ deleteChapterIndex: 1, deleteChapterRevisionIndex: 0 });

        // The dialog closes; the chapter stays expanded with the surviving
        // revision (one option left), and the trash button remains for it.
        await waitFor(() => {
            expect(screen.queryByTestId('delete-dialog')).toBeNull();
        });
        await waitFor(() => {
            const select = screen.getByTestId('chapter-1-revisions-select') as HTMLSelectElement;
            expect(select.options.length).toBe(1);
            expect(select.options[0].textContent).toBe('6|0.9s');
            expect(select.value).toBe('0');
        });
        expect(screen.queryByTestId('chapter-1-pending')).toBeNull();
        expect(screen.getByTestId('chapter-1-delete')).toBeDefined();
    });

    it('returns the chapter to plotlines only (expandable again) when its last revision is deleted', async () => {
        const fetchMock = globalThis.fetch as any;
        // Chapter 2 has exactly one revision — deleting it empties revisions[]
        // and the chapter drops back to the plotpoints-only pending state.
        const story = seedDeleteStory(
            fetchMock,
            [{ content: '## Ch2\n\nbody', wordCount: 5, generationTimeMs: 1000 }],
            {
                chapterNumber: '2',
                chapterIndex: 1,
                title: 'Ch2',
                plotpoints: ['plot2'],
                expanded: false,
                canReExpand: true
            }
        );

        render(
            <StoryGeneratorApp
                configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }}
                initialStore={{ records: [story], selected: story }}
            />
        );

        await waitFor(() => {
            expect(screen.getByTestId('chapter-1-delete')).toBeDefined();
        });

        fireEvent.click(screen.getByTestId('chapter-1-delete'));
        await waitFor(() => {
            expect(screen.getByTestId('delete-dialog')).toBeDefined();
        });
        const deleteDialog = screen.getByTestId('delete-dialog');
        expect(screen.getByTestId('delete-dialog-title').textContent).toBe('Delete Chapter 2 — Revision 1 of 1');
        expect(deleteDialog.textContent).toContain(
            "This removes the chapter's only revision — the chapter returns to plotlines only and can be expanded again. This cannot be undone."
        );

        await act(async () => {
            fireEvent.click(screen.getByTestId('delete-confirm'));
        });
        const patchCall = fetchMock.mock.calls.find(([, init]: any[]) => init?.method === 'PATCH');
        expect(patchCall).toBeDefined();
        expect(JSON.parse(patchCall![1].body)).toEqual({ deleteChapterIndex: 1, deleteChapterRevisionIndex: 0 });

        // The dialog closes and the chapter renders its plotlines-only state —
        // the expand action (RefreshIcon) remains available for re-expansion.
        await waitFor(() => {
            expect(screen.queryByTestId('delete-dialog')).toBeNull();
        });
        await waitFor(() => {
            expect(screen.getByTestId('chapter-1-pending').textContent).toBe(
                'This chapter has not been expanded yet.'
            );
        });
        expect(screen.queryByTestId('chapter-1-delete')).toBeNull(); // nothing left to delete
        expect(screen.getByTestId('chapter-1-reexpand')).toBeDefined(); // allow expansion
        // The plotlines survive the deletion. The toggle mounted while the
        // chapter was expanded (defaultOpen=false at mount), so it still
        // reads "Show" — useState only seeds the initial value.
        expect(screen.getByTestId('chapter-1-plotpoints-toggle').textContent).toBe('Show Plot Points(1)');
    });

    // ── Remove-entire-chapter flow ─────────────────────────────────────────
    // The "Delete Chapter" pill lives INSIDE the plotpoints area and is only
    // revealed while the plotpoints are SHOWN (the Hide/Show toggle is the
    // reveal mechanism). Confirming PATCHes { removeChapterIndex } — the
    // whole chapter (plotpoints + every revision) disappears and the story
    // shrinks; cancel sends nothing.
    const seedRemoveStory = (fetchMock: any) => {
        let removed = false;
        const chapter1 = {
            chapterNumber: '1',
            chapterIndex: 0,
            title: 'Ch1',
            plotpoints: ['plot1'],
            expanded: true,
            canReExpand: true,
            revisions: [{ content: '## Ch1\n\nbody', wordCount: 5, generationTimeMs: 1000 }]
        };
        const chapter2 = {
            chapterNumber: '2',
            chapterIndex: 1,
            title: 'Ch2',
            plotpoints: ['plot2'],
            expanded: true,
            canReExpand: true,
            revisions: [{ content: '## Ch2\n\nbody', wordCount: 5, generationTimeMs: 900 }]
        };
        const meta = { storyline: 'Seed story', chapterCount: 2, createdAt: '2026-08-01T12:00:00Z' };
        fetchMock.mockImplementation((url: string, init?: any) => {
            if (init?.method === 'PATCH') {
                removed = true;
                return Promise.resolve(
                    mockResponse(200, {
                        storyId: 'remove-story-1',
                        removeChapterIndex: 1,
                        title: 'Ch2',
                        chaptersRemaining: 1,
                        message: 'Chapter 1 removed — 1 chapter(s) remain'
                    })
                );
            }
            if (!init || init.method === 'GET') {
                if (url === BASE_URL || url === `${BASE_URL}/`) {
                    return Promise.resolve(mockResponse(200, { stories: [] }));
                }
                return Promise.resolve(
                    mockResponse(200, {
                        chapters: removed ? [chapter1] : [chapter1, chapter2],
                        meta: removed ? { ...meta, chapterCount: 1 } : meta
                    })
                );
            }
            return Promise.resolve(mockResponse(200, {}));
        });

        return {
            id: 1,
            storyId: 'remove-story-1',
            storyline: 'Seed story',
            title: 'Seed story',
            chapterRequested: 2,
            chapterCompleted: 2,
            createdDate: '2026-08-01T12:00:00.000Z',
            status: 'completed' as const,
            data: { chapters: [chapter1, chapter2], meta },
            isProcessing: false,
            error: '',
            isRemote: true
        };
    };

    it('reveals the delete-chapter control with shown plotpoints and removes the chapter after confirmation', async () => {
        const fetchMock = globalThis.fetch as any;
        const story = seedRemoveStory(fetchMock);

        render(
            <StoryGeneratorApp
                configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }}
                initialStore={{ records: [story], selected: story }}
            />
        );

        // Chapter 2 auto-expands (latest chapter), so its plotpoints start
        // collapsed — the delete-chapter control must be HIDDEN while the
        // plotpoints are hidden.
        await waitFor(() => {
            expect(screen.getByTestId('chapter-1-plotpoints-toggle')).toBeDefined();
        });
        expect(screen.queryByTestId('chapter-1-plotpoints-delete-chapter')).toBeNull();

        // Showing the plotpoints reveals the delete-chapter control.
        fireEvent.click(screen.getByTestId('chapter-1-plotpoints-toggle'));
        await waitFor(() => {
            expect(screen.getByTestId('chapter-1-plotpoints-delete-chapter')).toBeDefined();
        });

        // Clicking it only opens the confirmation dialog — no PATCH yet
        // (accidental click protection, same as the delete-revision flow).
        fireEvent.click(screen.getByTestId('chapter-1-plotpoints-delete-chapter'));
        await waitFor(() => {
            expect(screen.getByTestId('remove-chapter-dialog')).toBeDefined();
        });
        expect(screen.getByTestId('remove-chapter-dialog-title').textContent).toBe('Remove Chapter 2: Ch2');
        expect(screen.getByTestId('remove-chapter-dialog').textContent).toContain(
            'This permanently removes the chapter — its plotpoints and every revision of its expanded content.'
        );
        expect(fetchMock.mock.calls.some(([, init]: any[]) => init?.method === 'PATCH')).toBe(false);

        // Cancel aborts without a request.
        await act(async () => {
            fireEvent.click(screen.getByTestId('remove-chapter-cancel'));
        });
        expect(screen.queryByTestId('remove-chapter-dialog')).toBeNull();
        expect(fetchMock.mock.calls.some(([, init]: any[]) => init?.method === 'PATCH')).toBe(false);

        // Reopen and confirm — the single PATCH removes the whole chapter.
        fireEvent.click(screen.getByTestId('chapter-1-plotpoints-delete-chapter'));
        await waitFor(() => {
            expect(screen.getByTestId('remove-chapter-dialog')).toBeDefined();
        });
        await act(async () => {
            fireEvent.click(screen.getByTestId('remove-chapter-confirm'));
        });
        const patchCall = fetchMock.mock.calls.find(([, init]: any[]) => init?.method === 'PATCH');
        expect(patchCall).toBeDefined();
        expect(patchCall![0]).toBe(`${BASE_URL}/remove-story-1`);
        expect(JSON.parse(patchCall![1].body)).toEqual({ removeChapterIndex: 1 });

        // The refreshed GET collapses the list to the single surviving
        // chapter (renumbered to Chapter 1); no resume button appears — the
        // entry's chapterRequested was pulled down with the story size.
        await waitFor(() => {
            expect(screen.queryByTestId('chapter-1')).toBeNull();
        });
        expect(screen.getByTestId('chapter-0').textContent).toContain('Chapter 1: Ch1');
        expect(screen.queryByTestId('resume-generation-button')).toBeNull();
        expect(screen.queryByTestId('remove-chapter-dialog')).toBeNull();
    });

    // ── Local cache (localStorage) behavior ────────────────────────────────
    // Cache-first contract:
    //   1. Page load renders from the cache INSTANTLY (server check happens
    //      after, in the background).
    //   2. Server sync updates the cache (metadata refresh, new stories) and
    //      RETAINS cache-only stories (missing from the server) in the sidebar.
    //   3. Deleting a cache-only story skips the DELETE call and purges the
    //      local cache completely; deleting a server-known story still sends
    //      the DELETE request.
    //   4. Story data fetched while a story is open is written into the cache.
    //
    // Seed helper: writes one PersistableStoryEntry into the records cache the
    // way scheduleSaveRecordsToStorage would (see src/context/store.tsx).
    const seedRecordsCache = (entries: unknown[]) => {
        localStorage.setItem('storyGenerator:records', JSON.stringify(entries));
    };

    it('hydrates the sidebar and content from the cache instantly, then checks the server', async () => {
        // One cached story with a fully-expanded chapter. The server knows
        // NOTHING about it (list is empty, per-story GET 404s) — the cache is
        // the only source of truth here.
        seedRecordsCache([
            {
                id: 42,
                storyId: 'cache-story-1',
                storyName: 'Cached Tale',
                title: 'Cached Tale',
                storyline: 'A cached storyline',
                chapterRequested: 1,
                chapterCompleted: 1,
                createdDate: '2026-08-10T09:00:00.000Z',
                status: 'completed',
                data: {
                    chapters: [
                        {
                            chapterNumber: '1',
                            chapterIndex: 0,
                            title: 'Cached Chapter',
                            plotpoints: ['cached plot'],
                            expanded: true,
                            canReExpand: true,
                            revisions: [{ content: '## Cached Chapter\n\nCached body text', wordCount: 3, generationTimeMs: 500 }]
                        }
                    ],
                    meta: { storyline: 'A cached storyline', chapterCount: 1, createdAt: '2026-08-10T09:00:00Z' }
                },
                isRemote: false
            }
        ]);

        const fetchMock = globalThis.fetch as any;
        fetchMock.mockImplementation((url: string, init?: any) => {
            if (!init || init.method === 'GET') {
                // Collection endpoint → empty; per-story GET → 404 (absent).
                if (url === BASE_URL || url === `${BASE_URL}/`) {
                    return Promise.resolve(mockResponse(200, { stories: [] }));
                }
                return Promise.resolve(mockResponse(404, { error: 'Story not found' }));
            }
            return Promise.resolve(mockResponse(200, {}));
        });

        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        // INSTANT (synchronous post-render): the cached story and its chapter
        // content are already visible — no server round-trip happened yet.
        expect(screen.getByTestId('story-tab-cache-story-1').textContent).toContain('Cached Tale');
        expect(screen.getByTestId('chapter-0-content').textContent).toContain('Cached body text');
        expect(screen.queryByTestId('sidebar-empty')).toBeNull();

        // The server check follows the cache render: the collection endpoint
        // is requested in the background.
        await waitFor(() => {
            expect(
                fetchMock.mock.calls.some(
                    ([url, init]: any[]) => (url === BASE_URL || url === `${BASE_URL}/`) && (!init || init.method === 'GET')
                )
            ).toBe(true);
        });
    });

    it('keeps cache-only stories in the sidebar after the server list sync and polls them quietly', async () => {
        seedRecordsCache([
            {
                id: 7,
                storyId: 'local-only-1',
                storyName: 'Local Tale',
                title: 'Local Tale',
                storyline: 'cached storyline',
                chapterRequested: 1,
                chapterCompleted: 1,
                createdDate: '2026-08-09T09:00:00.000Z',
                status: 'completed',
                data: {
                    chapters: [
                        {
                            chapterNumber: '1',
                            chapterIndex: 0,
                            title: 'Cached Chapter',
                            plotpoints: ['cached plot'],
                            expanded: true,
                            canReExpand: true,
                            revisions: [{ content: '## Cached Chapter\n\nCached body text', wordCount: 3, generationTimeMs: 500 }]
                        }
                    ],
                    meta: { storyline: 'cached storyline', chapterCount: 1, createdAt: '2026-08-09T09:00:00Z' }
                },
                isRemote: false
            }
        ]);

        (globalThis.fetch as any).mockImplementation((url: string, init?: any) => {
            if (!init || init.method === 'GET') {
                if (url === BASE_URL || url === `${BASE_URL}/`) {
                    // The server list does NOT contain local-only-1.
                    return Promise.resolve(
                        mockResponse(200, {
                            stories: [
                                { storyId: 'server-1', storyName: 'Server Tale', chapterRequested: 2, chapterCompleted: 2, createdDate: '2026-08-11T09:00:00Z', status: 'completed' }
                            ]
                        })
                    );
                }
                if (url === `${BASE_URL}/local-only-1`) {
                    // Cache-only story: absent on the server.
                    return Promise.resolve(mockResponse(404, { error: 'Story not found' }));
                }
                return Promise.resolve(mockResponse(200, { chapters: [], meta: null }));
            }
            return Promise.resolve(mockResponse(200, {}));
        });

        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        // Both the cache-only story and the server-known story are listed.
        await waitFor(() => {
            expect(screen.getByTestId('story-tab-local-only-1')).toBeDefined();
            expect(screen.getByTestId('story-tab-server-1')).toBeDefined();
        });
        expect(screen.getByTestId('story-tab-server-1').textContent).toContain('Server Tale');

        // The cached story stays selected (hydration picked it) and its cached
        // chapter content remains visible.
        expect(screen.getByTestId('story-tab-local-only-1').getAttribute('aria-pressed')).toBe('true');
        expect(screen.getByTestId('chapter-0-content').textContent).toContain('Cached body text');

        // Quiet polling: the cache-only story shows NO processing badge while
        // its (permanently 404-ing) server check repeats in the background.
        await waitFor(() => {
            expect(screen.getByTestId('story-tab-local-only-1').querySelector('svg[data-icon="hourglass"]')).toBeNull();
        });
    });

    it('deleting a cache-only story purges it completely from the cache without calling the server', async () => {
        seedRecordsCache([
            {
                id: 7,
                storyId: 'local-only-1',
                storyName: 'Local Tale',
                title: 'Local Tale',
                storyline: 'cached storyline',
                chapterRequested: 1,
                chapterCompleted: 1,
                createdDate: '2026-08-09T09:00:00.000Z',
                status: 'completed',
                data: { chapters: [], meta: null },
                isRemote: false
            }
        ]);
        // Per-story expanded-chapters cache must be purged alongside the record.
        localStorage.setItem('storyGenerator:expanded:local-only-1', JSON.stringify([0]));

        const fetchMock = globalThis.fetch as any;
        fetchMock.mockImplementation((url: string, init?: any) => {
            if (!init || init.method === 'GET') {
                if (url === BASE_URL || url === `${BASE_URL}/`) {
                    return Promise.resolve(
                        mockResponse(200, {
                            stories: [
                                { storyId: 'server-1', storyName: 'Server Tale', chapterRequested: 2, chapterCompleted: 2, createdDate: '2026-08-11T09:00:00Z', status: 'completed' }
                            ]
                        })
                    );
                }
                return Promise.resolve(mockResponse(404, { error: 'Story not found' }));
            }
            return Promise.resolve(mockResponse(200, {}));
        });

        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        // Wait for the server sync so local-only-1 is confirmed cache-only.
        await waitFor(() => {
            expect(screen.getByTestId('story-tab-local-only-1')).toBeDefined();
            expect(screen.getByTestId('story-tab-server-1')).toBeDefined();
        });

        await act(async () => {
            fireEvent.click(screen.getByTestId('story-delete-local-only-1'));
        });

        // The tile is gone, the server-known story stays, and NO DELETE
        // request was issued (a cache-only story has no server counterpart).
        await waitFor(() => {
            expect(screen.queryByTestId('story-tab-local-only-1')).toBeNull();
        });
        expect(screen.getByTestId('story-tab-server-1')).toBeDefined();
        expect(fetchMock.mock.calls.filter(([, init]: any[]) => init?.method === 'DELETE')).toEqual([]);

        // The records cache no longer contains the story, the surviving story
        // is still cached, and the per-story expanded key is removed.
        await waitFor(() => {
            const raw = readRecordsCacheRaw();
            expect(raw).not.toContain('local-only-1');
            expect(raw).toContain('server-1');
        });
        expect(localStorage.getItem('storyGenerator:expanded:local-only-1')).toBeNull();
    });

    it('deleting a cached story the server already lost (DELETE 404) still purges the cache', async () => {
        // Regression: the story is cached in localStorage but ALREADY GONE from
        // the server, and the client's missingFromServer flag is stale-false
        // (the story was deleted on the server after the last successful list
        // sync). Before the fix the DELETE answered 404 → deleteStory threw →
        // handleDelete only logged → the record survived in the store AND in
        // localStorage → the story resurrected after a page reload.
        seedRecordsCache([
            {
                id: 9,
                storyId: 'gone-server-1',
                storyName: 'Ghost Tale',
                title: 'Ghost Tale',
                storyline: 'cached storyline',
                chapterRequested: 1,
                chapterCompleted: 1,
                createdDate: '2026-08-09T09:00:00.000Z',
                status: 'completed',
                data: { chapters: [], meta: null },
                isRemote: false
            }
        ]);

        const fetchMock = globalThis.fetch as any;
        fetchMock.mockImplementation((url: string, init?: any) => {
            if (!init || init.method === 'GET') {
                if (url === BASE_URL || url === `${BASE_URL}/`) {
                    // The list STILL contains the story (the deletion happened
                    // server-side after this sync) → missingFromServer stays
                    // false and the delete path takes the server-DELETE branch.
                    return Promise.resolve(
                        mockResponse(200, {
                            stories: [
                                { storyId: 'gone-server-1', storyName: 'Ghost Tale', chapterRequested: 1, chapterCompleted: 1, createdDate: '2026-08-09T09:00:00Z', status: 'completed' }
                            ]
                        })
                    );
                }
                return Promise.resolve(mockResponse(200, { chapters: [], meta: null }));
            }
            if (init?.method === 'DELETE') {
                // The story directory is already gone server-side.
                return Promise.resolve(mockResponse(404, { error: "Story 'gone-server-1' not found" }));
            }
            return Promise.resolve(mockResponse(200, {}));
        });

        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        await waitFor(() => {
            expect(screen.getByTestId('story-tab-gone-server-1')).toBeDefined();
        });

        await act(async () => {
            fireEvent.click(screen.getByTestId('story-delete-gone-server-1'));
        });

        // The DELETE was attempted exactly once (the flag was stale-false)…
        await waitFor(() => {
            const deleteCalls = fetchMock.mock.calls.filter(([, init]: any[]) => init?.method === 'DELETE');
            expect(deleteCalls.length).toBe(1);
            expect(deleteCalls[0][0]).toBe(`${BASE_URL}/gone-server-1`);
        });

        // …and despite the 404 the tile is removed from the sidebar and the
        // records cache no longer contains the story (no resurrection after
        // a reload).
        await waitFor(() => {
            expect(screen.queryByTestId('story-tab-gone-server-1')).toBeNull();
        });
        await waitFor(() => {
            const raw = readRecordsCacheRaw();
            expect(raw).not.toContain('gone-server-1');
        });
    });

    it('deleting a server-known story still sends the DELETE request', async () => {
        const fetchMock = globalThis.fetch as any;
        fetchMock.mockImplementation((url: string, init?: any) => {
            if (!init || init.method === 'GET') {
                if (url === BASE_URL || url === `${BASE_URL}/`) {
                    return Promise.resolve(
                        mockResponse(200, {
                            stories: [
                                { storyId: 'server-1', storyName: 'Server Tale', chapterRequested: 2, chapterCompleted: 2, createdDate: '2026-08-11T09:00:00Z', status: 'completed' }
                            ]
                        })
                    );
                }
                return Promise.resolve(mockResponse(200, { chapters: [], meta: null }));
            }
            if (init?.method === 'DELETE') {
                return Promise.resolve(mockResponse(200, { success: true, storyId: 'server-1' }));
            }
            return Promise.resolve(mockResponse(200, {}));
        });

        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        await waitFor(() => {
            expect(screen.getByTestId('story-tab-server-1')).toBeDefined();
        });

        await act(async () => {
            fireEvent.click(screen.getByTestId('story-delete-server-1'));
        });

        // Exactly one DELETE, targeting the story's own URL.
        await waitFor(() => {
            const deleteCalls = fetchMock.mock.calls.filter(([, init]: any[]) => init?.method === 'DELETE');
            expect(deleteCalls.length).toBe(1);
            expect(deleteCalls[0][0]).toBe(`${BASE_URL}/server-1`);
        });

        // The tile is removed from the sidebar (and the cache via auto-persist).
        await waitFor(() => {
            expect(screen.queryByTestId('story-tab-server-1')).toBeNull();
        });
    });

    it('writes story data fetched while a story is open into the records cache', async () => {
        const fetchMock = globalThis.fetch as any;
        fetchMock.mockImplementation((url: string, init?: any) => {
            if (!init || init.method === 'GET') {
                if (url === BASE_URL || url === `${BASE_URL}/`) {
                    return Promise.resolve(
                        mockResponse(200, {
                            stories: [
                                { storyId: 'cache-data-1', chapterRequested: 1, chapterCompleted: 0, createdDate: '2026-08-11T09:00:00Z', status: 'generating' }
                            ]
                        })
                    );
                }
                return Promise.resolve(
                    mockResponse(200, {
                        chapters: [
                            {
                                chapterNumber: '1',
                                chapterIndex: 0,
                                title: 'Fetched Chapter',
                                plotpoints: ['plot'],
                                expanded: true,
                                canReExpand: true,
                                revisions: [{ content: '## Fetched Chapter\n\nfetched body', wordCount: 2, generationTimeMs: 800 }]
                            }
                        ],
                        meta: { storyline: 'remote storyline', chapterCount: 1, createdAt: '2026-08-11T09:00:00Z' }
                    })
                );
            }
            return Promise.resolve(mockResponse(200, {}));
        });

        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        // The opened story renders the fetched chapter…
        await waitFor(() => {
            expect(screen.getByTestId('chapter-0-content').textContent).toContain('fetched body');
        });

        // …and the fetched data lands in the localStorage records cache (so the
        // next page load shows it instantly, before any server check).
        await waitFor(() => {
            const raw = readRecordsCacheRaw();
            expect(raw).toContain('"storyId":"cache-data-1"');
            expect(raw).toContain('Fetched Chapter');
            expect(raw).toContain('fetched body');
        });
    });

    it('closes the delete confirmation dialog without deleting on cancel', async () => {
        const fetchMock = globalThis.fetch as any;
        const story = seedDeleteStory(
            fetchMock,
            [
                { content: '## Ch2 rev1\n\nbody', wordCount: 5, generationTimeMs: 1000 },
                { content: '## Ch2 rev2\n\nbody', wordCount: 6, generationTimeMs: 900 }
            ],
            {
                chapterNumber: '2',
                chapterIndex: 1,
                title: 'Ch2',
                plotpoints: ['plot2'],
                expanded: true,
                canReExpand: true,
                revisions: [{ content: '## Ch2 rev2\n\nbody', wordCount: 6, generationTimeMs: 900 }]
            }
        );

        render(
            <StoryGeneratorApp
                configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }}
                initialStore={{ records: [story], selected: story }}
            />
        );

        await waitFor(() => {
            expect(screen.getByTestId('chapter-1-delete')).toBeDefined();
        });

        fireEvent.click(screen.getByTestId('chapter-1-delete'));
        await waitFor(() => {
            expect(screen.getByTestId('delete-dialog')).toBeDefined();
        });

        fireEvent.click(screen.getByTestId('delete-cancel'));

        await waitFor(() => {
            expect(screen.queryByTestId('delete-dialog')).toBeNull();
        });
        // No PATCH was issued — both revisions survive and the trash button
        // remains for a future attempt.
        expect(fetchMock.mock.calls.some(([, init]: any[]) => init?.method === 'PATCH')).toBe(false);
        expect(screen.getByTestId('chapter-1-delete')).toBeDefined();
        expect((screen.getByTestId('chapter-1-revisions-select') as HTMLSelectElement).options.length).toBe(2);
    });

    // ── Sidebar search (real-time filtering) ────────────────────────────
    // Contract: the sidebar renders a text input (data-testid "sidebar-search")
    // that filters the story tiles as the user types. Matching is
    // case-insensitive substring against the tile's title; the filter never
    // mutates the records (order, selection, cache are untouched), so
    // clearing the query restores the exact previous list.
    it('filters the sidebar story tiles in real time as the user types', async () => {
        const fetchMock = globalThis.fetch as any;
        const dayMs = 86_400_000;
        fetchMock.mockImplementation((url: string, init?: any) => {
            if (!init || init.method === 'GET') {
                if (url === BASE_URL || url === `${BASE_URL}/`) {
                    return Promise.resolve(
                        mockResponse(200, {
                            stories: [
                                { storyId: 'alpha-story', storyName: 'Space Opera', chapterRequested: 2, chapterCompleted: 0, createdDate: new Date(Date.now() - dayMs).toISOString(), status: 'generating' },
                                { storyId: 'beta-story', storyName: 'Deep Forest', chapterRequested: 2, chapterCompleted: 0, createdDate: new Date(Date.now() - 2 * dayMs).toISOString(), status: 'generating' },
                                { storyId: 'gamma-story', storyName: 'Ocean Deep', chapterRequested: 2, chapterCompleted: 0, createdDate: new Date(Date.now() - 3 * dayMs).toISOString(), status: 'generating' }
                            ]
                        })
                    );
                }
                return Promise.resolve(mockResponse(200, { chapters: [], meta: null }));
            }
            return Promise.resolve(mockResponse(200, {}));
        });

        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        // All three tiles are listed once the sync lands.
        await waitFor(() => {
            expect(readSidebarOrder()).toEqual(['story-tab-alpha-story', 'story-tab-beta-story', 'story-tab-gamma-story']);
        });

        // The search input exists and starts empty.
        const search = screen.getByTestId('sidebar-search') as HTMLInputElement;
        expect(search.value).toBe('');

        // Case-insensitive partial match: "deep" keeps Deep Forest AND Ocean
        // Deep (substring anywhere in the title) and hides Space Opera.
        fireEvent.change(search, { target: { value: 'DEEP' } });
        expect(readSidebarOrder()).toEqual(['story-tab-beta-story', 'story-tab-gamma-story']);

        // Narrow to one: "space".
        fireEvent.change(search, { target: { value: 'space' } });
        expect(readSidebarOrder()).toEqual(['story-tab-alpha-story']);

        // No match: zero tiles + the search-empty message (distinct from the
        // sidebar-empty state — records still exist).
        fireEvent.change(search, { target: { value: 'volcano' } });
        expect(readSidebarOrder()).toEqual([]);
        expect(screen.getByTestId('sidebar-search-empty')).toBeDefined();
        // The "No stories yet" message must NOT show — stories exist, they are
        // just filtered out.
        expect(screen.queryByTestId('sidebar-empty')).toBeNull();

        // Clearing the query restores the exact full list with its
        // lastActionedAt/createdDate ordering intact.
        fireEvent.change(search, { target: { value: '' } });
        expect(readSidebarOrder()).toEqual(['story-tab-alpha-story', 'story-tab-beta-story', 'story-tab-gamma-story']);
    });

    it('search keeps the selection working and leaves the records cache unfiltered', async () => {
        // The filter is presentation-only: selecting a filtered-in tile works,
        // and the persisted records cache still contains EVERY story (the
        // search never prunes `records`).
        const fetchMock = globalThis.fetch as any;
        const dayMs = 86_400_000;
        fetchMock.mockImplementation((url: string, init?: any) => {
            if (!init || init.method === 'GET') {
                if (url === BASE_URL || url === `${BASE_URL}/`) {
                    return Promise.resolve(
                        mockResponse(200, {
                            stories: [
                                { storyId: 'sel-a', storyName: 'Alpha Tale', chapterRequested: 1, chapterCompleted: 0, createdDate: new Date(Date.now() - dayMs).toISOString(), status: 'generating' },
                                { storyId: 'sel-b', storyName: 'Beta Tale', chapterRequested: 1, chapterCompleted: 0, createdDate: new Date(Date.now() - 2 * dayMs).toISOString(), status: 'generating' }
                            ]
                        })
                    );
                }
                return Promise.resolve(mockResponse(200, { chapters: [], meta: null }));
            }
            return Promise.resolve(mockResponse(200, {}));
        });

        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        await waitFor(() => {
            expect(readSidebarOrder()).toEqual(['story-tab-sel-a', 'story-tab-sel-b']);
        });

        // Filter down to Beta Tale only, then select it.
        const search = screen.getByTestId('sidebar-search') as HTMLInputElement;
        fireEvent.change(search, { target: { value: 'beta' } });
        expect(readSidebarOrder()).toEqual(['story-tab-sel-b']);
        fireEvent.click(screen.getByTestId('story-tab-sel-b'));
        await waitFor(() => {
            expect(screen.getByTestId('story-tab-sel-b').getAttribute('aria-pressed')).toBe('true');
        });

        // The records cache (auto-persisted) contains BOTH stories — the
        // filter never reached the store.
        await waitFor(() => {
            const raw = readRecordsCacheRaw();
            expect(raw).toContain('"storyId":"sel-a"');
            expect(raw).toContain('"storyId":"sel-b"');
        });
    });

    // ── Static memory (localStorage) timestamp-delta refresh ─────────────
    // Contract: a story viewed once is cached in the browser's static memory.
    // On later loads the cached payload renders instantly; the cached record
    // carries the plotpoint.json mtime it was fetched at (lastUpdatedAt), and
    // the server's list reports the CURRENT mtime (lastUpdatedDate). When
    // they differ (another session rewrote the story), the dashboard
    // re-fetches and replaces the cached content; when they agree, the
    // cached copy is served without a per-story GET.
    it('re-fetches a cached story when the server timestamp moved past the cached fetch', async () => {
        // Seed the static memory the way a previous session left it: the story
        // was viewed at T1 (lastUpdatedAt) with an OLD chapter title.
        const staleStory = {
            id: 21,
            storyId: 'stale-story-1',
            storyName: 'Stale Tale',
            title: 'Stale Tale',
            storyline: 'a storyline',
            chapterRequested: 1,
            chapterCompleted: 1,
            createdDate: '2026-08-10T09:00:00.000Z',
            lastUpdatedAt: '2026-08-10T10:00:00.000Z',
            status: 'completed' as const,
            data: {
                chapters: [
                    {
                        chapterNumber: '1',
                        chapterIndex: 0,
                        title: 'Old Chapter Title',
                        plotpoints: ['old plot'],
                        expanded: true,
                        canReExpand: true,
                        revisions: [{ content: '## Old Chapter Title\n\nold cached body', wordCount: 3, generationTimeMs: 500 }]
                    }
                ],
                meta: { storyline: 'a storyline', chapterCount: 1, createdAt: '2026-08-10T09:00:00Z', lastUpdatedAt: '2026-08-10T10:00:00.000Z' }
            },
            isRemote: false
        };
        seedRecordsCache([staleStory]);

        const fetchMock = globalThis.fetch as any;
        fetchMock.mockImplementation((url: string, init?: any) => {
            if (!init || init.method === 'GET') {
                if (url === BASE_URL || url === `${BASE_URL}/`) {
                    // The server rewrote plotpoint.json at T2 — AFTER the
                    // cached fetch at T1. The cache is provably stale.
                    return Promise.resolve(
                        mockResponse(200, {
                            stories: [
                                { storyId: 'stale-story-1', storyName: 'Stale Tale', chapterRequested: 1, chapterCompleted: 1, createdDate: '2026-08-10T09:00:00.000Z', lastUpdatedDate: '2026-08-10T11:00:00.000Z', status: 'completed' }
                            ]
                        })
                    );
                }
                // The fresh per-story GET answers the REWRITTEN content.
                return Promise.resolve(
                    mockResponse(200, {
                        chapters: [
                            {
                                chapterNumber: '1',
                                chapterIndex: 0,
                                title: 'New Chapter Title',
                                plotpoints: ['new plot'],
                                expanded: true,
                                canReExpand: true,
                                revisions: [{ content: '## New Chapter Title\n\nfresh server body', wordCount: 3, generationTimeMs: 600 }]
                            }
                        ],
                        meta: { storyline: 'a storyline', chapterCount: 1, createdAt: '2026-08-10T09:00:00Z', lastUpdatedAt: '2026-08-10T11:00:00.000Z' }
                    })
                );
            }
            return Promise.resolve(mockResponse(200, {}));
        });

        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        // Cache-first: the OLD content renders instantly, before any refresh.
        expect(screen.getByTestId('chapter-0-content').textContent).toContain('old cached body');

        // The static memory sees the timestamp delta → one-shot re-fetch →
        // the fresh server content replaces the stale cache.
        await waitFor(() => {
            expect(screen.getByTestId('chapter-0-content').textContent).toContain('fresh server body');
        });

        // The refreshed payload (with its T2 timestamp) lands back in the
        // records cache — the next reload serves the fresh copy instantly.
        await waitFor(() => {
            const raw = readRecordsCacheRaw();
            expect(raw).toContain('fresh server body');
            expect(raw).toContain('"lastUpdatedAt":"2026-08-10T11:00:00.000Z"');
            expect(raw).toContain('"dataStale":false');
        });
    });

    it('serves the cached copy without a per-story GET when the timestamps agree', async () => {
        // The mirrored case of the refresh test: the cached fetch timestamp
        // MATCHES the server's current mtime — the cached payload is provably
        // fresh, so no re-fetch happens (static memory is the whole point).
        const freshStory = {
            id: 22,
            storyId: 'fresh-story-1',
            storyName: 'Fresh Tale',
            title: 'Fresh Tale',
            storyline: 'a storyline',
            chapterRequested: 1,
            chapterCompleted: 1,
            createdDate: '2026-08-12T09:00:00.000Z',
            lastUpdatedAt: '2026-08-12T10:00:00.000Z',
            status: 'completed' as const,
            data: {
                chapters: [
                    {
                        chapterNumber: '1',
                        chapterIndex: 0,
                        title: 'Cached Chapter',
                        plotpoints: ['cached plot'],
                        expanded: true,
                        canReExpand: true,
                        revisions: [{ content: '## Cached Chapter\n\ncached body still fresh', wordCount: 4, generationTimeMs: 500 }]
                    }
                ],
                meta: { storyline: 'a storyline', chapterCount: 1, createdAt: '2026-08-12T09:00:00Z', lastUpdatedAt: '2026-08-12T10:00:00.000Z' }
            },
            isRemote: false
        };
        seedRecordsCache([freshStory]);

        const fetchMock = globalThis.fetch as any;
        fetchMock.mockImplementation((url: string, init?: any) => {
            if (!init || init.method === 'GET') {
                if (url === BASE_URL || url === `${BASE_URL}/`) {
                    // Timestamps AGREE with the cached record — nothing changed
                    // server-side since the cached fetch.
                    return Promise.resolve(
                        mockResponse(200, {
                            stories: [
                                { storyId: 'fresh-story-1', storyName: 'Fresh Tale', chapterRequested: 1, chapterCompleted: 1, createdDate: '2026-08-12T09:00:00.000Z', lastUpdatedDate: '2026-08-12T10:00:00.000Z', status: 'completed' }
                            ]
                        })
                    );
                }
                // Any per-story GET on this story would signal a broken
                // staleness check — return obviously-wrong content so the
                // content assertion below fails loudly if it happens.
                return Promise.resolve(
                    mockResponse(200, {
                        chapters: [],
                        meta: null
                    })
                );
            }
            return Promise.resolve(mockResponse(200, {}));
        });

        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        // The cached content renders and STAYS — the cache is fresh.
        expect(screen.getByTestId('chapter-0-content').textContent).toContain('cached body still fresh');
        await waitFor(() => {
            expect(screen.getByTestId('story-tab-fresh-story-1')).toBeDefined();
        });
        // Give any would-be refresh a beat to fire, then assert it never did.
        await act(async () => {
            await new Promise((r) => setTimeout(r, 50));
        });
        expect(screen.getByTestId('chapter-0-content').textContent).toContain('cached body still fresh');
        const storyGets = fetchMock.mock.calls.filter(
            ([url, init]: any[]) => url === `${BASE_URL}/fresh-story-1` && (!init || init.method === 'GET')
        );
        expect(storyGets).toEqual([]);
    });

    // Caching-bug contract: a FINISHED story that was cached earlier must be
    // re-checked against the server EVERY time its tile is clicked — even
    // when it is not generating and its cached payload is not flagged
    // dataStale. The click forces a one-shot per-story GET; when the server
    // content differs, the cached copy is replaced (recached), and the
    // refreshed payload lands back in localStorage.
    it('re-checks the server and recaches a cached finished story when its tile is clicked', async () => {
        // Seed the cache the way a previous session left it: the story
        // finished, was viewed at T1, and the timestamps AGREE with the
        // server — so no staleness flag exists and the cached copy would be
        // served as-is without the click-time re-check.
        const cachedStory = {
            id: 23,
            storyId: 'click-story-1',
            storyName: 'Click Tale',
            title: 'Click Tale',
            storyline: 'a storyline',
            chapterRequested: 1,
            chapterCompleted: 1,
            createdDate: '2026-08-12T09:00:00.000Z',
            lastUpdatedAt: '2026-08-12T10:00:00.000Z',
            status: 'completed' as const,
            data: {
                chapters: [
                    {
                        chapterNumber: '1',
                        chapterIndex: 0,
                        title: 'Cached Chapter',
                        plotpoints: ['cached plot'],
                        expanded: true,
                        canReExpand: true,
                        revisions: [{ content: '## Cached Chapter\n\nclick cached body', wordCount: 3, generationTimeMs: 500 }]
                    }
                ],
                meta: { storyline: 'a storyline', chapterCount: 1, createdAt: '2026-08-12T09:00:00Z', lastUpdatedAt: '2026-08-12T10:00:00.000Z' }
            },
            isRemote: false
        };
        seedRecordsCache([cachedStory]);

        const fetchMock = globalThis.fetch as any;
        // The per-story GET answers the REWRITTEN content (T2) — the server
        // moved on after the cached fetch, but the list timestamps below still
        // AGREE with the cache, so ONLY the click can trigger the re-check.
        fetchMock.mockImplementation((url: string, init?: any) => {
            if (!init || init.method === 'GET') {
                if (url === BASE_URL || url === `${BASE_URL}/`) {
                    return Promise.resolve(
                        mockResponse(200, {
                            stories: [
                                { storyId: 'click-story-1', storyName: 'Click Tale', chapterRequested: 1, chapterCompleted: 1, createdDate: '2026-08-12T09:00:00.000Z', lastUpdatedDate: '2026-08-12T10:00:00.000Z', status: 'completed' }
                            ]
                        })
                    );
                }
                return Promise.resolve(
                    mockResponse(200, {
                        chapters: [
                            {
                                chapterNumber: '1',
                                chapterIndex: 0,
                                title: 'Clicked Chapter Title',
                                plotpoints: ['fresh plot'],
                                expanded: true,
                                canReExpand: true,
                                revisions: [{ content: '## Clicked Chapter Title\n\nfresh clicked body', wordCount: 3, generationTimeMs: 600 }]
                            }
                        ],
                        meta: { storyline: 'a storyline', chapterCount: 1, createdAt: '2026-08-12T09:00:00Z', lastUpdatedAt: '2026-08-12T11:00:00.000Z' }
                    })
                );
            }
            return Promise.resolve(mockResponse(200, {}));
        });

        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        // Cache-first: the OLD content renders instantly, before any click.
        expect(screen.getByTestId('chapter-0-content').textContent).toContain('click cached body');

        // Boot-time selection (no click) must NOT fire a per-story GET.
        await waitFor(() => {
            expect(screen.getByTestId('story-tab-click-story-1')).toBeDefined();
        });
        await act(async () => {
            await new Promise((r) => setTimeout(r, 50));
        });
        const bootGets = fetchMock.mock.calls.filter(
            ([url, init]: any[]) => url === `${BASE_URL}/click-story-1` && (!init || init.method === 'GET')
        );
        expect(bootGets).toEqual([]);

        // Click the tile → the forced one-shot re-check replaces the cached
        // content with the server's.
        fireEvent.click(screen.getByTestId('story-tab-click-story-1'));
        await waitFor(() => {
            expect(screen.getByTestId('chapter-0-content').textContent).toContain('fresh clicked body');
        });
        const afterClickGets = fetchMock.mock.calls.filter(
            ([url, init]: any[]) => url === `${BASE_URL}/click-story-1` && (!init || init.method === 'GET')
        );
        expect(afterClickGets.length).toBe(1);

        // The refreshed payload (with its T2 timestamp) lands back in the
        // records cache — the next reload serves the fresh copy instantly.
        await waitFor(() => {
            const raw = readRecordsCacheRaw();
            expect(raw).toContain('fresh clicked body');
            expect(raw).toContain('"lastUpdatedAt":"2026-08-12T11:00:00.000Z"');
            expect(raw).toContain('"dataStale":false');
        });
    });

    // ── Offline regression: server unreachable → cached stories still show ──
    // The reported bug: with the server down, the stories list came up EMPTY
    // and no cached story could be opened. Two legs are pinned here:
    //   1. Boot with the server REJECTING every request (server unreachable —
    //      every fetch rejects, fetchStoryList throws): the localStorage
    //      records cache must hydrate the sidebar AND the selected story's
    //      cached chapter content must render, with the load warning shown.
    //   2. The sidebar's periodic auto-refresh (30s) must NOT clear the
    //      cached records when its fetch fails — its catch is silent and the
    //      cached list stays the displayed truth.
    it('renders the cached story list and content when the server is unreachable at boot and keeps them after failed refreshes', async () => {
        // Seed the cache the way a previous (online) session left it: two
        // stories, both with full chapter content (they were viewed).
        seedRecordsCache([
            {
                id: 41,
                storyId: 'offline-a',
                storyName: 'Offline Tale A',
                title: 'Offline Tale A',
                storyline: 'storyline a',
                chapterRequested: 1,
                chapterCompleted: 1,
                createdDate: '2026-08-12T09:00:00.000Z',
                status: 'completed',
                data: {
                    chapters: [
                        {
                            chapterNumber: '1',
                            chapterIndex: 0,
                            title: 'Offline Chapter',
                            plotpoints: ['offline plot'],
                            expanded: true,
                            canReExpand: true,
                            revisions: [{ content: '## Offline Chapter\n\noffline body A', wordCount: 3, generationTimeMs: 500 }]
                        }
                    ],
                    meta: { storyline: 'storyline a', chapterCount: 1, createdAt: '2026-08-12T09:00:00Z' }
                },
                isRemote: false
            },
            {
                id: 42,
                storyId: 'offline-b',
                storyName: 'Offline Tale B',
                title: 'Offline Tale B',
                storyline: 'storyline b',
                chapterRequested: 2,
                chapterCompleted: 1,
                createdDate: '2026-08-11T09:00:00.000Z',
                status: 'generating',
                data: {
                    chapters: [
                        {
                            chapterNumber: '1',
                            chapterIndex: 0,
                            title: 'B Chapter',
                            plotpoints: ['b plot'],
                            expanded: true,
                            canReExpand: true,
                            revisions: [{ content: '## B Chapter\n\noffline body B', wordCount: 3, generationTimeMs: 500 }]
                        }
                    ],
                    meta: { storyline: 'storyline b', chapterCount: 2, createdAt: '2026-08-11T09:00:00Z' }
                },
                isRemote: false
            }
        ]);

        const fetchMock = globalThis.fetch as any;
        // SERVER UNREACHABLE: every fetch REJECTS (network failure — the
        // mixed-content / connection-refused shape, NOT an HTTP error status;
        // a 500 would take the same path through fetchStoryList's throw).
        fetchMock.mockImplementation(() => Promise.reject(new TypeError('Failed to fetch')));

        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        // INSTANT (cache-first): both cached stories are listed and the
        // selected story's cached chapter content renders — no server needed.
        expect(screen.getByTestId('story-tab-offline-a')).toBeDefined();
        expect(screen.getByTestId('story-tab-offline-b')).toBeDefined();
        expect(screen.getByTestId('chapter-0-content').textContent).toContain('offline body A');
        // The unreachable-server warning is surfaced (bootstrap catch).
        await waitFor(() => {
            expect(screen.getByTestId('load-warning').textContent).toContain('Failed to fetch');
        });

        // The selection persisted from the previous session (lastStoryId
        // fallback) — the cached story is viewable without any server.
        expect(screen.getByTestId('story-tab-offline-a').getAttribute('aria-pressed')).toBe('true');

        // Click the OTHER cached story — its cached content renders too
        // (selection catch-up GET fails silently; the cached copy stands).
        fireEvent.click(screen.getByTestId('story-tab-offline-b'));
        await waitFor(() => {
            expect(screen.getByTestId('chapter-0-content').textContent).toContain('offline body B');
        });

        // The sidebar's auto-refresh (30s idle cadence) fires while offline —
        // its failure must be silent and leave BOTH cached stories in place.
        vi.useFakeTimers({ shouldAdvanceTime: true });
        await act(async () => {
            vi.advanceTimersByTime(31_000);
        });
        // Multiple refresh attempts were made and all rejected…
        const listCalls = fetchMock.mock.calls.filter(([url]: any[]) => url === BASE_URL || url === `${BASE_URL}/`);
        expect(listCalls.length).toBeGreaterThan(0);
        // …and the cached list + selection SURVIVED them.
        expect(screen.getByTestId('story-tab-offline-a')).toBeDefined();
        expect(screen.getByTestId('story-tab-offline-b')).toBeDefined();
        expect(screen.getByTestId('chapter-0-content').textContent).toContain('offline body B');
        // Drain any fake-indexeddb transaction events still parked on the
        // FAKE clock before switching back to real timers: useRealTimers
        // DISCARDS pending fake-immediates, which strands an in-flight
        // mirror transaction as a "zombie" that stalls the whole write
        // queue for the NEXT tests (see the transaction watchdog notes in
        // src/context/storyCache.ts) — observed as the mirror-restore test
        // seeding a put that its own watchdog then aborted. Advancing the
        // fake clock a little more first lets those events complete.
        await act(async () => {
            vi.advanceTimersByTime(500);
        });
        vi.useRealTimers();

        // The cache itself was not damaged by the offline session: the
        // records key still holds both stories with their content.
        const raw = readRecordsCacheRaw();
        expect(raw).toContain('"storyId":"offline-a"');
        expect(raw).toContain('"storyId":"offline-b"');
        expect(raw).toContain('offline body A');
        expect(raw).toContain('offline body B');
    });

    // The immediate-cache leg of the offline contract: a story whose data is
    // fetched from the server must be in localStorage the moment it lands in
    // the store — SYNCHRONOUSLY, not on an idle callback that a quick tab
    // close / reload could drop. Regression for the reported bug where the
    // viewed story never reached the cache and later offline boots came up
    // with an empty list.
    it('writes fetched story data into the records cache synchronously (no idle deferral)', async () => {
        const fetchMock = globalThis.fetch as any;
        fetchMock.mockImplementation((url: string, init?: any) => {
            if (!init || init.method === 'GET') {
                if (url === BASE_URL || url === `${BASE_URL}/`) {
                    return Promise.resolve(
                        mockResponse(200, {
                            stories: [
                                { storyId: 'sync-cache-1', chapterRequested: 1, chapterCompleted: 0, createdDate: '2026-08-13T09:00:00Z', status: 'generating' }
                            ]
                        })
                    );
                }
                return Promise.resolve(
                    mockResponse(200, {
                        chapters: [
                            {
                                chapterNumber: '1',
                                chapterIndex: 0,
                                title: 'Sync Chapter',
                                plotpoints: ['plot'],
                                expanded: true,
                                canReExpand: true,
                                revisions: [{ content: '## Sync Chapter\n\nsync cached body', wordCount: 3, generationTimeMs: 700 }]
                            }
                        ],
                        meta: { storyline: 'sync storyline', chapterCount: 1, createdAt: '2026-08-13T09:00:00Z' }
                    })
                );
            }
            return Promise.resolve(mockResponse(200, {}));
        });

        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        // The story data lands in the store via the selection catch-up GET…
        await waitFor(() => {
            expect(screen.getByTestId('chapter-0-content').textContent).toContain('sync cached body');
        });

        // …and is ALREADY in localStorage at that moment (synchronous write —
        // no waitFor-on-idle needed; the assertion runs on the next tick).
        const raw = readRecordsCacheRaw();
        expect(raw).toContain('"storyId":"sync-cache-1"');
        expect(raw).toContain('sync cached body');
    });

    // ── Offline RELOAD regression: the tile said "Cached locally" while the
    // app was open, but after disconnecting the network and reloading, the
    // same tile showed the cloud-off "Not saved locally" icon instead.
    //
    // Root cause reproduced here: the browser-storage quota ladder shed the
    // story's OWN localStorage key to metadata-only (data: null — rung 2 in
    // saveStoryAtRung) while the in-memory store kept the chapters, so the
    // disk icon showed all through the online session, and at the next boot
    // the hydrated entry booted WITHOUT data. The un-shed IndexedDB mirror
    // STILL held the chapters — upgradeRecordsFromIdbMirror restores them —
    // but the boot pass throwing the restored payload away is exactly the
    // regression: BootstrapLayer's upgrade setStore used to bail out via
    // `prev.records.length > 0 → return prev`, and records are ALWAYS already
    // hydrated by the time that async pass resolves, so the upgrade never
    // applied and the offline reload degraded the tile to metadata-only.
    it('restores shed cached chapters from the IndexedDB mirror on an offline reload', async () => {
        // The shed localStorage state a quota-ladder session leaves behind:
        // the story is listed with its metadata but its chapter payload was
        // shed to data: null. (The online session still SHOWED the disk icon
        // — the in-memory store carried the data.)
        const shedEntry = {
            id: 77,
            storyId: 'mirror-shed-1',
            storyName: 'Mirror Shed Tale',
            title: 'Mirror Shed Tale',
            storyline: 'shed storyline',
            chapterRequested: 1,
            chapterCompleted: 1,
            createdDate: '2026-08-12T09:00:00.000Z',
            lastUpdatedAt: '2026-08-12T09:00:00.000Z',
            status: 'completed',
            data: null,
            isRemote: false
        };
        localStorage.setItem('storyGenerator:story:mirror-shed-1', JSON.stringify(shedEntry));
        // The un-shed mirror copy every saveRecordsToStorage also writes.
        await storyCacheSet([
            {
                ...shedEntry,
                data: {
                    chapters: [
                        {
                            chapterNumber: '1',
                            chapterIndex: 0,
                            title: 'Shed Chapter',
                            plotpoints: ['shed plot'],
                            expanded: true,
                            canReExpand: true,
                            revisions: [
                                { content: '## Shed Chapter\n\nmirror-restored body', wordCount: 3, generationTimeMs: 500 }
                            ]
                        }
                    ],
                    meta: {
                        storyline: 'shed storyline',
                        chapterCount: 1,
                        createdAt: '2026-08-12T09:00:00.000Z',
                        lastUpdatedAt: '2026-08-12T09:00:00.000Z'
                    }
                }
            } as any
        ]);

        // OFFLINE: every fetch rejects (network disconnected before reload).
        (globalThis.fetch as any).mockImplementation(() => Promise.reject(new TypeError('Failed to fetch')));

        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        // The story still lists (the metadata-only cache entry survives — the
        // known bug: it lists but as "not saved locally").
        expect(screen.getByTestId('story-tab-mirror-shed-1')).toBeDefined();

        // AFTER the IndexedDB mirror upgrade pass, the story must show the
        // disk "Cached locally" icon AND the restored chapter content.
        await waitFor(() => {
            expect(screen.getByTestId('story-cached-mirror-shed-1').getAttribute('title')).toBe('Cached locally');
        });
        await waitFor(() => {
            expect(screen.getByTestId('chapter-0-content').textContent).toContain('mirror-restored body');
        });

        // The informational cache chip explains the restore.
        await waitFor(() => {
            expect(screen.getByTestId('cache-warning').textContent).toContain('Restored cached chapters');
        });

        // The synchronous localStorage tier self-heals from the restored
        // store records (the records-persist effect re-writes the per-story
        // key with the restored data), so a SUBSEQUENT reload stays rich.
        await waitFor(() => {
            expect(localStorage.getItem('storyGenerator:story:mirror-shed-1')).toContain('mirror-restored body');
        });
    });

    // ── T2: the NEW-STORY mobile pipeline end to end. localStorage holds
    // story A (full) + story B metadata-only — B is the NEW story whose
    // localStorage writes failed at EVERY rung (a quota-full mobile origin
    // full of old cached stories) while the durable mirror caught BOTH full
    // payloads. The server list still returns both stories; per-story GETs
    // are offline. B must boot to the disk "Cached locally" icon via the
    // mirror upgrade pass, render its restored content when selected, and —
    // the mirror-poisoning regression — the boot re-put (which saves the
    // hydrated data:null records before the upgrade lands) must NOT
    // overwrite the mirror's only full copy of B (richer-wins in
    // storyCacheSet).
    it('restores a new quota-shed story from the mirror at boot and never downgrades the mirror copy', async () => {
        const richData = (body: string) => ({
            chapters: [
                {
                    chapterNumber: '1',
                    chapterIndex: 0,
                    title: 'Rich Chapter',
                    plotpoints: ['rich plot'],
                    expanded: true,
                    canReExpand: true,
                    revisions: [{ content: `## Rich Chapter\n\n${body}`, wordCount: 3, generationTimeMs: 500 }]
                }
            ],
            meta: { storyline: 'rich storyline', chapterCount: 1, createdAt: '2026-08-15T09:00:00.000Z' }
        });
        const baseEntry = (id: number, storyId: string, title: string) => ({
            id,
            storyId,
            storyName: title,
            title,
            storyline: `${title} storyline`,
            chapterRequested: 1,
            chapterCompleted: 1,
            createdDate: '2026-08-15T09:00:00.000Z',
            lastUpdatedAt: '2026-08-15T09:00:00.000Z',
            status: 'completed',
            data: null,
            isRemote: false
        });
        // localStorage: A full + B metadata-only. Mirror: BOTH full — the
        // exact durable-tier state a quota-full session leaves behind.
        const aFull = { ...baseEntry(80, 'mirror-e2e-a', 'Mirror Tale A'), data: richData('mirror e2e body A') };
        const bShed = baseEntry(81, 'mirror-e2e-b', 'Mirror Tale B');
        const bFull = { ...bShed, data: richData('mirror e2e body B') };
        localStorage.setItem('storyGenerator:story:mirror-e2e-a', JSON.stringify(aFull));
        localStorage.setItem('storyGenerator:story:mirror-e2e-b', JSON.stringify(bShed));
        await storyCacheSet([aFull, bFull] as any);

        // The server list answers (both stories known to it); the per-story
        // GETs are offline — the mobile mid-session network shape.
        (globalThis.fetch as any).mockImplementation((url: string, init?: any) => {
            if (!init || init.method === 'GET') {
                if (url === BASE_URL || url === `${BASE_URL}/`) {
                    return Promise.resolve(
                        mockResponse(200, {
                            stories: [
                                {
                                    storyId: 'mirror-e2e-a',
                                    storyName: 'Mirror Tale A',
                                    chapterRequested: 1,
                                    chapterCompleted: 1,
                                    createdDate: '2026-08-15T09:00:00Z',
                                    status: 'completed'
                                },
                                {
                                    storyId: 'mirror-e2e-b',
                                    storyName: 'Mirror Tale B',
                                    chapterRequested: 1,
                                    chapterCompleted: 1,
                                    createdDate: '2026-08-15T09:00:00Z',
                                    status: 'completed'
                                }
                            ]
                        })
                    );
                }
                return Promise.reject(new TypeError('Failed to fetch'));
            }
            return Promise.resolve(mockResponse(200, {}));
        });

        // Spy on the mirror's puts BEFORE the boot: the never-downgrade
        // contract is that NO data:null put for B is ever issued — the
        // pre-fix boot re-put (saving the hydrated data:null records)
        // poisoned the mirror's only rich copy right after hydration.
        const putSpy = vi.spyOn(IDBObjectStore.prototype, 'put');
        try {
            render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

            // B boots metadata-only from localStorage (the known symptom)…
            expect(screen.getByTestId('story-tab-mirror-e2e-b')).toBeDefined();
            // …and the mirror upgrade pass flips it to "Cached locally" with the
            // restored chapter payload. A stays cached throughout.
            await waitFor(() => {
                expect(screen.getByTestId('story-cached-mirror-e2e-b').getAttribute('title')).toBe('Cached locally');
            });
            expect(screen.getByTestId('story-cached-mirror-e2e-a').getAttribute('title')).toBe('Cached locally');

            // B's restored content renders when selected (the offline GET is
            // silent — the cached copy stands, see the selection catch-up note
            // in features/content.tsx).
            await act(async () => {
                fireEvent.click(screen.getByTestId('story-tab-mirror-e2e-b'));
            });
            await waitFor(() => {
                expect(screen.getByTestId('chapter-0-content').textContent).toContain('mirror e2e body B');
            });

            // The boot never wrote a metadata-only B over the mirror: no
            // data:null put for B was ever issued (the poisoning put the
            // pre-fix code issued on the first post-hydration save).
            const bPuts = putSpy.mock.calls.filter(
                (call) => call[1] === 'story:mirror-e2e-b' && (call[0] as { data?: unknown }).data === null
            );
            expect(bPuts).toEqual([]);

            // And the mirror still holds B's full payload at the end of the
            // boot cycle.
            await waitFor(async () => {
                const mirrored = await storyCacheGet();
                const b = mirrored?.find((r) => r.storyId === 'mirror-e2e-b');
                expect(b?.data).not.toBeNull();
                expect(b?.data?.chapters[0].revisions).toEqual([
                    { content: '## Rich Chapter\n\nmirror e2e body B', wordCount: 3, generationTimeMs: 500 }
                ]);
            });
        } finally {
            putSpy.mockRestore();
        }
    });

    // ── T7: MIRROR-ONLY APPEND e2e — localStorage holds ONLY story A; the
    // durable mirror holds A + B (B is the new story whose localStorage
    // writes failed at every rung — never even a metadata key). Fully
    // offline: the sidebar must list BOTH stories with the disk icon —
    // pre-fix, the upgrade pass mapped only the localStorage records and B
    // was invisible offline, every session, forever.
    it('appends mirror-only stories to the offline sidebar with their cached content', async () => {
        const richData = (body: string) => ({
            chapters: [
                {
                    chapterNumber: '1',
                    chapterIndex: 0,
                    title: 'Append Chapter',
                    plotpoints: ['append plot'],
                    expanded: true,
                    canReExpand: true,
                    revisions: [{ content: `## Append Chapter\n\n${body}`, wordCount: 3, generationTimeMs: 500 }]
                }
            ],
            meta: { storyline: 'append storyline', chapterCount: 1, createdAt: '2026-08-15T09:00:00.000Z' }
        });
        const seed = (id: number, storyId: string, title: string) => ({
            id,
            storyId,
            storyName: title,
            title,
            storyline: `${title} storyline`,
            chapterRequested: 1,
            chapterCompleted: 1,
            createdDate: '2026-08-15T09:00:00.000Z',
            lastUpdatedAt: '2026-08-15T09:00:00.000Z',
            status: 'completed',
            data: null,
            isRemote: false
        });
        const aSeed = { ...seed(82, 'mirror-append-a', 'Append Tale A'), data: richData('append body A') };
        const bSeed = { ...seed(83, 'mirror-append-b', 'Append Tale B'), data: richData('append body B') };
        localStorage.setItem('storyGenerator:story:mirror-append-a', JSON.stringify(aSeed));
        // NO localStorage key for B — its writes never landed at any rung.
        await storyCacheSet([aSeed, bSeed] as any);

        // Offline boot: every fetch rejects.
        (globalThis.fetch as any).mockImplementation(() => Promise.reject(new TypeError('Failed to fetch')));

        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        // A lists instantly from localStorage…
        expect(screen.getByTestId('story-tab-mirror-append-a')).toBeDefined();
        // …and B — previously dropped by the map-only upgrade — now APPENDS
        // from the mirror with its cached chapters (disk icon, not the
        // cloud-off "Not saved locally" variant).
        await waitFor(() => {
            expect(screen.getByTestId('story-cached-mirror-append-b').getAttribute('title')).toBe('Cached locally');
        });

        // The append fed the records-persist effect: localStorage self-heals
        // with B's record so the NEXT boot lists B even without the mirror.
        await waitFor(() => {
            expect(localStorage.getItem('storyGenerator:story:mirror-append-b')).toContain('append body B');
        });
    });

    // ── End-to-end reload contract: an online session caches a viewed story,
    // then reloads OFFLINE (network disconnected before reload). The tile must
    // keep the disk "Cached locally" icon (not the cloud-off variant) and the
    // cached chapter content must render without any server round-trip.
    it('caches a viewed story while online and still shows it cached after an offline reload', async () => {
        const fetchMock = globalThis.fetch as any;
        // ONLINE session: the list exposes the story; the per-story GET
        // returns a fully expanded chapter for the selection catch-up.
        fetchMock.mockImplementation((url: string, init?: any) => {
            if (!init || init.method === 'GET') {
                if (url === BASE_URL || url === `${BASE_URL}/`) {
                    return Promise.resolve(
                        mockResponse(200, {
                            stories: [
                                { storyId: 'reload-cache-1', storyName: 'Reload Tale', chapterRequested: 1, chapterCompleted: 1, createdDate: '2026-08-13T09:00:00Z', status: 'completed' }
                            ]
                        })
                    );
                }
                return Promise.resolve(
                    mockResponse(200, {
                        chapters: [
                            {
                                chapterNumber: '1',
                                chapterIndex: 0,
                                title: 'Reload Chapter',
                                plotpoints: ['reload plot'],
                                expanded: true,
                                canReExpand: true,
                                revisions: [{ content: '## Reload Chapter\n\nreload cached body', wordCount: 3, generationTimeMs: 400 }]
                            }
                        ],
                        meta: { storyline: 'reload storyline', chapterCount: 1, createdAt: '2026-08-13T09:00:00Z' }
                    })
                );
            }
            return Promise.resolve(mockResponse(200, {}));
        });

        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);
        await waitFor(() => {
            expect(screen.getByTestId('story-tab-reload-cache-1')).toBeDefined();
        });
        // Viewing the story caches it: icon flips to the disk variant and the
        // payload is synchronously durable in the per-story records key.
        await act(async () => {
            fireEvent.click(screen.getByTestId('story-tab-reload-cache-1'));
        });
        await waitFor(() => {
            expect(screen.getByTestId('story-cached-reload-cache-1').getAttribute('title')).toBe('Cached locally');
        });
        expect(localStorage.getItem('storyGenerator:story:reload-cache-1')).toContain('reload cached body');

        // ── RELOAD with the network disconnected ──────────────────────────
        cleanup();
        fetchMock.mockImplementation(() => Promise.reject(new TypeError('Failed to fetch')));

        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        // INSTANT (cache-first): the story lists with the disk icon and the
        // cached chapter content — identical cache state to before reload.
        expect(screen.getByTestId('story-tab-reload-cache-1')).toBeDefined();
        expect(screen.getByTestId('story-cached-reload-cache-1').getAttribute('title')).toBe('Cached locally');
        await waitFor(() => {
            expect(screen.getByTestId('chapter-0-content').textContent).toContain('reload cached body');
        });
    });

    // ── Mobile storage resilience ───────────────────────────────────────────
    // The mobile report: "still issues on mobile — it doesn't seem able to
    // cache the files". The desktop-side per-story cache fix stays in place;
    // these tests pin the MOBILE-specific legs: the iOS private-mode quota-0
    // shape (every write throws, reads work), the storage-dead WebView
    // (window.localStorage null), the silent mirror-failure escalation, the
    // boot-time write-probe classification, and the navigator.storage.persist()
    // request that mitigates Safari's 7-day ITP eviction of ALL
    // script-writable storage.

    // Deterministic module-state precondition for the mobile e2e tests below:
    // the mirror-outcome flag (didLastMirrorWriteFail, module-level in
    // store.tsx) survives across tests within this file, and a STALE "failed"
    // verdict — e.g. an earlier test's zombie mirror transaction that the
    // storyCache watchdog aborted — would make the app's FIRST persist-effect
    // snapshot read "both tiers dead" and flash the escalated chip copy in
    // tests where the mirror is healthy. A tiny empty save with the (healthy)
    // mirror settles the flag back to false before the app boots.
    const settleMirrorOutcomeFlag = async () => {
        saveRecordsToStorage([]);
        await waitFor(() => {
            expect(didLastMirrorWriteFail()).toBe(false);
        });
    };

    // One server story with one fully-expanded chapter; shared by the mobile
    // e2e tests below (list + per-story GET shapes).
    const mobileFetchMock = (storyId: string, chapterTitle: string, body: string) => {
        (globalThis.fetch as any).mockImplementation((url: string, init?: any) => {
            if (!init || init.method === 'GET') {
                if (url === BASE_URL || url === `${BASE_URL}/`) {
                    return Promise.resolve(
                        mockResponse(200, {
                            stories: [
                                {
                                    storyId,
                                    storyName: chapterTitle,
                                    chapterRequested: 1,
                                    chapterCompleted: 1,
                                    createdDate: '2026-08-14T09:00:00Z',
                                    status: 'completed'
                                }
                            ]
                        })
                    );
                }
                return Promise.resolve(
                    mockResponse(200, {
                        chapters: [
                            {
                                chapterNumber: '1',
                                chapterIndex: 0,
                                title: chapterTitle,
                                plotpoints: ['mobile plot'],
                                expanded: true,
                                canReExpand: true,
                                revisions: [
                                    { content: `## ${chapterTitle}\n\n${body}`, wordCount: 3, generationTimeMs: 500 }
                                ]
                            }
                        ],
                        meta: { storyline: 'mobile storyline', chapterCount: 1, createdAt: '2026-08-14T09:00:00Z' }
                    })
                );
            }
            return Promise.resolve(mockResponse(200, {}));
        });
    };

    it('shows the raw fetch error in the load warning when the server is unreachable at boot', async () => {
        // The deployed GitHub Pages shape, reproduced by this file's https
        // jsdom origin: with the server unreachable, every fetch rejects —
        // fetchStoryList throws — and the load warning carries the RAW
        // error message, with no diagnosis appended.
        (globalThis.fetch as any).mockImplementation(() =>
            Promise.reject(new TypeError('Failed to fetch'))
        );

        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        await waitFor(() => {
            const warning = screen.getByTestId('load-warning');
            // The raw network error is the whole warning…
            expect(warning.textContent).toContain('Failed to fetch');
            // …no diagnosis copy is appended.
            expect(warning.textContent).not.toContain('mixed content');
            expect(warning.textContent).not.toContain('?api=');
        });
    });

    // ── T9: the warning chip must be READABLE on a narrow phone. The mobile
    // report: the chip's `white-space: nowrap; text-overflow: ellipsis`
    // treatment clipped long warnings to roughly "⚠ Failed to fetch — the
    // storyboard API at http://…" — the actionable part (the cause the
    // warning names) was exactly what got cut off. The chip now WRAPS; the
    // assertion pins the styling contract at the source (emotion class
    // rules — see readEmotionRule): the warning variant must NOT carry the
    // truncating pair, while unrelated one-line surfaces (the story tile
    // title) keep theirs.
    it('renders the full long warning on narrow screens (chip wraps; unrelated truncation unchanged)', async () => {
        // One cached story (a tile + its truncating title exist)…
        seedRecordsCache([
            {
                id: 63,
                storyId: 'narrow-chip-1',
                storyName: 'Narrow Chip Tale',
                title: 'Narrow Chip Tale',
                storyline: 'narrow storyline',
                chapterRequested: 1,
                chapterCompleted: 1,
                createdDate: '2026-08-16T08:00:00.000Z',
                status: 'completed',
                data: null,
                isRemote: false
            }
        ]);
        // …and an unreachable server whose RAW fetch error is long, so the
        // load warning chip carries a message well past one line.
        const longFetchError =
            'Failed to fetch — the storyboard API at the configured base URL did not answer; the browser could not establish a connection to the origin host after exhausting all candidate network routes';
        (globalThis.fetch as any).mockImplementation(() =>
            Promise.reject(new TypeError(longFetchError))
        );

        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        const warning = await screen.findByTestId('load-warning');
        // The full long message is IN the chip text, uncut to the end.
        expect(warning.textContent).toContain('Failed to fetch');
        expect(warning.textContent).toContain('exhausting all candidate network routes');

        // The chip's own rule WRAPS: no nowrap, no ellipsis clipping (the
        // narrow-screen guarantee).
        const chipRule = readEmotionRule(warning);
        expect(chipRule).toContain('white-space:normal');
        expect(chipRule).not.toContain('white-space:nowrap');
        expect(chipRule).not.toContain('text-overflow:ellipsis');

        // Unrelated one-line surfaces keep the truncating treatment: the
        // story tile title still ellipsizes long names (the FIRST span
        // inside the tile button is StoryTitle).
        const tile = screen.getByTestId('story-tab-narrow-chip-1');
        const title = tile.querySelector('span')!;
        const titleRule = readEmotionRule(title);
        expect(titleRule).toContain('white-space:nowrap');
        expect(titleRule).toContain('text-overflow:ellipsis');
    });

    it('requests persistent storage once during bootstrap (Safari ITP eviction mitigation)', async () => {
        // navigator.storage.persist() opts a granted origin out of Safari's
        // ~7-day ITP eviction of ALL script-writable storage (localStorage AND
        // the IndexedDB mirror). Best-effort: the boot must not depend on the
        // request resolving, but it MUST be made — once per session.
        const persist = vi.fn().mockResolvedValue(true);
        Object.defineProperty(window.navigator, 'storage', {
            value: { persist },
            configurable: true
        });
        try {
            render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);
            await waitFor(() => {
                expect(persist).toHaveBeenCalledTimes(1);
            });
        } finally {
            delete (window.navigator as { storage?: unknown }).storage;
        }
    });

    it('renders story content from the in-memory store and warns per-story when every localStorage write fails (private mode)', async () => {
        // iOS Safari private mode: setItem THROWS QuotaExceededError on every
        // call while reads keep working. The fetched story must still render
        // (the in-memory store is the session's source of truth), the cache
        // chip must appear, and the per-tile title must flag the failed
        // quick-cache copy — hedged on the durable mirror, which still works
        // in this shape (fake-indexeddb answers).
        const storageProto = Object.getPrototypeOf(localStorage) as Storage;
        const setItem = vi
            .spyOn(storageProto, 'setItem')
            .mockImplementation(() => {
                throw new DOMException('QuotaExceededError', 'QuotaExceededError');
            });
        try {
            await settleMirrorOutcomeFlag();
            mobileFetchMock('private-e2e-1', 'Private Tale', 'private mode body');

            render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

            // The chapter content still renders from the in-memory store.
            await waitFor(() => {
                expect(screen.getByTestId('chapter-0-content').textContent).toContain('private mode body');
            });
            // The cache-health chip appears with the HEDGED copy (the mirror
            // accepted the durable payload)…
            await waitFor(() => {
                expect(screen.getByTestId('cache-warning').textContent).toContain(
                    'Browser cache copy failed for some stories'
                );
            });
            expect(screen.getByTestId('cache-warning').textContent).not.toContain('cannot be saved on this device');
            // …and the tile title flags this story's failed quick-cache copy.
            await waitFor(() => {
                expect(screen.getByTestId('story-cached-private-e2e-1').getAttribute('title')).toContain(
                    'Browser cache copy write failed for this story'
                );
            });
            // The durable mirror DID land the full payload (session survives
            // reload via the recovery tier).
            await waitFor(async () => {
                const mirrored = await storyCacheGet();
                expect(mirrored?.[0]?.storyId).toBe('private-e2e-1');
            });
        } finally {
            setItem.mockRestore();
        }
    });

    it('escalates the cache warning when both the quick cache and the durable mirror are dead', async () => {
        // Storage-disabled WebView / evicted private mode: localStorage
        // writes throw AND the IndexedDB mirror is unavailable. NOTHING
        // durable accepted the payload, so the hedged "durable local app
        // storage may still be available" copy would overpromise — the chip
        // must escalate to the stronger condition instead.
        const storageProto = Object.getPrototypeOf(localStorage) as Storage;
        const setItem = vi
            .spyOn(storageProto, 'setItem')
            .mockImplementation(() => {
                throw new DOMException('QuotaExceededError', 'QuotaExceededError');
            });
        // Mirror tier dead: no IndexedDB in this session.
        vi.stubGlobal('indexedDB', undefined);
        try {
            mobileFetchMock('both-dead-e2e-1', 'Both Tiers Tale', 'both tiers dead body');

            render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

            // Content still renders (in-memory store keeps the session alive).
            await waitFor(() => {
                expect(screen.getByTestId('chapter-0-content').textContent).toContain('both tiers dead body');
            });
            // The chip presents the STRONGER condition — not the hedged line.
            await waitFor(() => {
                expect(screen.getByTestId('cache-warning').textContent).toContain('cannot be saved on this device');
            });
            expect(screen.getByTestId('cache-warning').textContent).not.toContain('may still be available');
            // The per-tile title also stops hedging on durable storage.
            await waitFor(() => {
                expect(screen.getByTestId('story-cached-both-dead-e2e-1').getAttribute('title')).toContain(
                    'no durable local storage is available'
                );
            });
        } finally {
            vi.unstubAllGlobals();
            setItem.mockRestore();
        }
    });

    it('renders with a degraded-storage warning and no crash when window.localStorage is null (storage-dead WebView)', async () => {
        // Some Android WebViews ship a NULL window.localStorage (storage
        // disabled entirely). Every storage access throws TypeError on null,
        // so the app must degrade gracefully: dashboard renders, server data
        // still works, and the cache-health chip explains the degraded state.
        const descriptor = Object.getOwnPropertyDescriptor(window, 'localStorage')!;
        Object.defineProperty(window, 'localStorage', { value: null, configurable: true });
        try {
            await settleMirrorOutcomeFlag();
            mobileFetchMock('webview-1', 'WebView Tale', 'webview body');

            render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

            // No crash: the dashboard renders and the server-sourced story
            // list + content still work (fetch is storage-independent).
            await waitFor(() => {
                expect(screen.getByTestId('story-tab-webview-1')).toBeDefined();
            });
            await waitFor(() => {
                expect(screen.getByTestId('chapter-0-content').textContent).toContain('webview body');
            });
            // The cache-write failure is observed (every save fails on the
            // null storage) → the degraded warning appears.
            await waitFor(() => {
                expect(screen.getByTestId('cache-warning').textContent).toContain('Browser cache copy failed');
            });
        } finally {
            Object.defineProperty(window, 'localStorage', descriptor);
        }
    });

    // T5a — QUOTA-FULL boot probe: the tiny write-probe throws
    // QuotaExceededError (the origin's budget is exhausted — the reported
    // mobile shape: ~5MB of old cached stories, storage itself enabled).
    // The chip must name "storage is full" and the durable mirror tier;
    // the OLD classification showed the private/incognito copy, which
    // misnamed the cause and masked the real remedy (the mirror keeps
    // every cached story available).
    it('names a full origin when the boot write-probe throws QuotaExceededError (storage full, not private mode)', async () => {
        // (Settle the mirror-outcome flag FIRST: the empty-set save below
        // purges per-story keys, so it must run before the cache is seeded.)
        await settleMirrorOutcomeFlag();
        seedRecordsCache([
            {
                id: 60,
                storyId: 'probe-story-1',
                storyName: 'Probe Tale',
                title: 'Probe Tale',
                storyline: 'probe storyline',
                chapterRequested: 1,
                chapterCompleted: 1,
                createdDate: '2026-08-14T08:00:00.000Z',
                status: 'completed',
                data: {
                    chapters: [
                        {
                            chapterNumber: '1',
                            chapterIndex: 0,
                            title: 'Probe Chapter',
                            plotpoints: ['probe plot'],
                            expanded: true,
                            canReExpand: true,
                            revisions: [{ content: '## Probe Chapter\n\nprobe body', wordCount: 2, generationTimeMs: 100 }]
                        }
                    ],
                    meta: { storyline: 'probe storyline', chapterCount: 1, createdAt: '2026-08-14T08:00:00Z' }
                },
                isRemote: false
            }
        ]);
        const storageProto = Object.getPrototypeOf(localStorage) as Storage;
        const setItem = vi
            .spyOn(storageProto, 'setItem')
            .mockImplementation(() => {
                throw new DOMException('QuotaExceededError', 'QuotaExceededError');
            });
        try {
            // Offline boot: the cached records hydrate instantly (reads
            // still work), the write-probe throws QuotaExceededError → the
            // storage-FULL classification fires.
            (globalThis.fetch as any).mockImplementation(() =>
                Promise.reject(new TypeError('Failed to fetch'))
            );

            render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

            expect(screen.getByTestId('story-tab-probe-story-1')).toBeDefined();
            await waitFor(() => {
                expect(screen.getByTestId('cache-warning').textContent).toContain(
                    'Browser storage is full'
                );
            });
            // The mirror-tier reassurance is part of the copy (cached
            // stories remain available offline).
            expect(screen.getByTestId('cache-warning').textContent).toContain('remain available');
            // The OLD misdiagnosis must NOT appear.
            expect(screen.getByTestId('cache-warning').textContent).not.toContain('private/incognito mode');
            expect(screen.getByTestId('cache-warning').textContent).not.toContain('will only last for this visit');
        } finally {
            setItem.mockRestore();
        }
    });

    // T5b — SECURITY-ERROR boot probe: the write-probe throws SecurityError
    // (private/incognito mode / storage disabled). The private/disabled copy
    // must survive the quota/full split untouched.
    it('keeps the private/incognito copy when the boot write-probe throws SecurityError', async () => {
        await settleMirrorOutcomeFlag();
        seedRecordsCache([
            {
                id: 62,
                storyId: 'probe-story-2',
                storyName: 'Probe Tale Two',
                title: 'Probe Tale Two',
                storyline: 'probe storyline',
                chapterRequested: 1,
                chapterCompleted: 1,
                createdDate: '2026-08-14T08:00:00.000Z',
                status: 'completed',
                data: {
                    chapters: [
                        {
                            chapterNumber: '1',
                            chapterIndex: 0,
                            title: 'Probe Chapter',
                            plotpoints: ['probe plot'],
                            expanded: true,
                            canReExpand: true,
                            revisions: [{ content: '## Probe Chapter\n\nprobe body two', wordCount: 2, generationTimeMs: 100 }]
                        }
                    ],
                    meta: { storyline: 'probe storyline', chapterCount: 1, createdAt: '2026-08-14T08:00:00Z' }
                },
                isRemote: false
            }
        ]);
        const storageProto = Object.getPrototypeOf(localStorage) as Storage;
        const setItem = vi
            .spyOn(storageProto, 'setItem')
            .mockImplementation(() => {
                throw new DOMException('SecurityError', 'SecurityError');
            });
        try {
            (globalThis.fetch as any).mockImplementation(() =>
                Promise.reject(new TypeError('Failed to fetch'))
            );

            render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

            expect(screen.getByTestId('story-tab-probe-story-2')).toBeDefined();
            await waitFor(() => {
                expect(screen.getByTestId('cache-warning').textContent).toContain(
                    'will only last for this visit'
                );
            });
            expect(screen.getByTestId('cache-warning').textContent).toContain('private/incognito mode');
            // The quota-full copy must NOT appear for the SecurityError shape.
            expect(screen.getByTestId('cache-warning').textContent).not.toContain('Browser storage is full');
        } finally {
            setItem.mockRestore();
        }
    });

    it('shows no storage warning on a healthy-storage boot (boot probe clean)', async () => {
        // The negative leg of the boot classification: records exist AND the
        // write-probe succeeds → no storage-unavailable flag, no chip — fresh
        // installs / healthy sessions must never see a degraded-storage copy.
        seedRecordsCache([
            {
                id: 61,
                storyId: 'healthy-probe-1',
                storyName: 'Healthy Probe Tale',
                title: 'Healthy Probe Tale',
                storyline: 'healthy storyline',
                chapterRequested: 1,
                chapterCompleted: 1,
                createdDate: '2026-08-14T08:00:00.000Z',
                status: 'completed',
                data: {
                    chapters: [
                        {
                            chapterNumber: '1',
                            chapterIndex: 0,
                            title: 'Healthy Chapter',
                            plotpoints: ['healthy plot'],
                            expanded: true,
                            canReExpand: true,
                            revisions: [{ content: '## Healthy Chapter\n\nhealthy body', wordCount: 2, generationTimeMs: 100 }]
                        }
                    ],
                    meta: { storyline: 'healthy storyline', chapterCount: 1, createdAt: '2026-08-14T08:00:00Z' }
                },
                isRemote: false
            }
        ]);

        render(<StoryGeneratorApp configOverrides={{ baseUrl: BASE_URL, pollIntervalMs: POLL_INTERVAL_MS }} />);

        expect(screen.getByTestId('story-tab-healthy-probe-1')).toBeDefined();
        // Give any would-be warning a beat to (wrongly) appear.
        await act(async () => {
            await new Promise((r) => setTimeout(r, 50));
        });
        expect(screen.queryByTestId('cache-warning')).toBeNull();
    });
});
