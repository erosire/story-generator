// Tests for the IndexedDB durable mirror tier (src/context/storyCache.ts).
//
// The mirror exists because localStorage alone does not survive mobile
// reality: iOS Safari private mode wipes it on tab close (setItem throws),
// Safari ITP evicts 7-day-unused keys, and the ~5MB quota sheds content.
// saveRecordsToStorage mirrors every story into IndexedDB PER STORY (one key
// per storyId â€” see storyCacheSet), and loadRecordsFromIdbMirror recovers it
// when localStorage boots empty.
//
// PER-STORY KEYING CONTRACT: each story lives under its own 'story:<storyId>'
// key, so one story's background job (generation/expansion poll ticks) can
// never rewrite or shed another story's mirror entry. storyCacheSet receives
// the COMPLETE records array (the caller â€” saveRecordsToStorage â€” always
// passes the full store records) and syncs the key set to it: unchanged
// stories are skipped, stories absent from the array are deleted.
//
// These tests run against fake-indexeddb (installed via vitest.config.ts
// setupFiles â†’ src/test/setup.ts), so the REAL module code paths execute â€”
// no mocks of the cache module itself.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    storyCacheGet,
    storyCacheSet,
    storyCacheClear,
    storyCacheFingerprint,
    storyCacheResetForTests,
    requestPersistentStorage,
    classifyStorageTiers,
    type PersistableStoryEntryShape
} from './storyCache';

// Minimal valid persisted-record factory â€” same shape the store persists.
const makeRecord = (overrides: Partial<PersistableStoryEntryShape>): PersistableStoryEntryShape => ({
    id: 1,
    storyId: 'story-a',
    title: 'Story A',
    storyline: '',
    chapterRequested: 1,
    chapterCompleted: 0,
    createdDate: '2026-08-01T00:00:00.000Z',
    status: 'generating',
    data: null,
    isRemote: true,
    ...overrides
});

// Chapter payload with one expanded chapter (used to verify the structured
// clone preserves nested revision content).
const chapterData = (content: string, models?: { chapter?: string; revision?: string }) => ({
    chapters: [
        {
            chapterNumber: '1',
            chapterIndex: 0,
            title: 'Idb Chapter',
            plotpoints: ['plot'],
            expanded: true,
            canReExpand: true,
            // Optional model metadata is omitted for legacy fixtures.
            ...(models?.chapter ? { model: models.chapter } : {}),
            revisions: [
                {
                    content,
                    wordCount: 2,
                    generationTimeMs: 100,
                    ...(models?.revision ? { model: models.revision } : {})
                }
            ]
        }
    ],
    meta: { storyline: 's', chapterCount: 1, createdAt: '2026-08-01T00:00:00.000Z' }
});

describe('storyCache (IndexedDB durable mirror, per-story keys)', () => {
    beforeEach(async () => {
        await storyCacheResetForTests();
    });

    it('writes and reads back per-story records (structured clone round-trip)', async () => {
        const records = [
            makeRecord({
                storyId: 'idb-1',
                data: chapterData('## Idb Chapter\n\nidb body', {
                    chapter: 'local/basalt',
                    revision: 'sail/glm5'
                })
            })
        ];

        const written = await storyCacheSet(records);
        expect(written).toBe(true);

        const read = await storyCacheGet();
        // Exact deep equality: the structured clone preserves the full shape,
        // including the nested chapter revision content.
        expect(read).toEqual(records);
    });

    it('resolves null when nothing was ever written', async () => {
        const read = await storyCacheGet();
        expect(read).toBeNull();
    });

    it('stores each story under its OWN key â€” independent entries coexist', async () => {
        // The per-story contract: saving story B must not touch story A.
        await storyCacheSet([makeRecord({ storyId: 'story-a' })]);
        await storyCacheSet([makeRecord({ storyId: 'story-a' }), makeRecord({ storyId: 'story-b' })]);

        const read = await storyCacheGet();
        expect(read).not.toBeNull();
        // Returned ordered by storage key (lexicographic by storyId).
        expect(read!.map((r) => r.storyId)).toEqual(['story-a', 'story-b']);
    });

    it('updating one story leaves the other story mirror entry untouched', async () => {
        const first = makeRecord({ storyId: 'story-a', title: 'Original A' });
        await storyCacheSet([first, makeRecord({ storyId: 'story-b', title: 'B' })]);

        // Story A's job finishes â€” only A's payload changes.
        await storyCacheSet([makeRecord({ storyId: 'story-a', title: 'Updated A' }), makeRecord({ storyId: 'story-b', title: 'B' })]);

        const read = await storyCacheGet();
        expect(read!.find((r) => r.storyId === 'story-a')!.title).toBe('Updated A');
        // Story B's entry survived A's update byte-for-byte (deep equal).
        expect(read!.find((r) => r.storyId === 'story-b')).toEqual(makeRecord({ storyId: 'story-b', title: 'B' }));
    });

    it('deleting a story from the records set removes its mirror key (full-set sync)', async () => {
        await storyCacheSet([makeRecord({ storyId: 'story-a' }), makeRecord({ storyId: 'story-gone' })]);

        // The next save no longer contains story-gone (it was deleted) â€”
        // its key must be purged so it cannot resurrect.
        await storyCacheSet([makeRecord({ storyId: 'story-a' })]);

        const read = await storyCacheGet();
        expect(read!.map((r) => r.storyId)).toEqual(['story-a']);
    });

    it('replaces a story mirror entry when its payload changes (change detection)', async () => {
        await storyCacheSet([makeRecord({ storyId: 'story-a', title: 'Before' })]);
        await storyCacheSet([makeRecord({ storyId: 'story-a', title: 'After' })]);

        const read = await storyCacheGet();
        expect(read).toEqual([makeRecord({ storyId: 'story-a', title: 'After' })]);
    });

    it('read falls back to the legacy single-blob key when no per-story keys exist', async () => {
        // A cache persisted before the per-story layout: one 'records' blob.
        // fake-indexeddb gives us a raw handle to seed it.
        const indexedDbFactory = (globalThis as { indexedDB: IDBFactory }).indexedDB;
        const legacyBlob = [makeRecord({ storyId: 'legacy-1' })];
        await new Promise<void>((resolve, reject) => {
            const open = indexedDbFactory.open('storyGenerator', 1);
            open.onupgradeneeded = () => {
                if (!open.result.objectStoreNames.contains('kv')) {
                    open.result.createObjectStore('kv');
                }
            };
            open.onsuccess = () => {
                const db = open.result;
                const tx = db.transaction('kv', 'readwrite');
                tx.objectStore('kv').put(legacyBlob, 'records');
                tx.oncomplete = () => {
                    db.close();
                    resolve();
                };
                tx.onerror = () => reject(tx.error);
            };
            open.onerror = () => reject(open.error);
        });

        const read = await storyCacheGet();
        expect(read).toEqual(legacyBlob);
    });

    it('sync deletes the superseded legacy blob after per-story keys exist', async () => {
        // Seed the legacy blob, then run one per-story sync.
        const indexedDbFactory = (globalThis as { indexedDB: IDBFactory }).indexedDB;
        await new Promise<void>((resolve, reject) => {
            const open = indexedDbFactory.open('storyGenerator', 1);
            open.onupgradeneeded = () => {
                if (!open.result.objectStoreNames.contains('kv')) {
                    open.result.createObjectStore('kv');
                }
            };
            open.onsuccess = () => {
                const db = open.result;
                const tx = db.transaction('kv', 'readwrite');
                tx.objectStore('kv').put([makeRecord({ storyId: 'old-blob-story' })], 'records');
                tx.oncomplete = () => {
                    db.close();
                    resolve();
                };
                tx.onerror = () => reject(tx.error);
            };
            open.onerror = () => reject(open.error);
        });

        await storyCacheSet([makeRecord({ storyId: 'story-a' })]);

        // The read only sees the per-story key â€” the legacy blob (and its
        // stale story) is gone.
        const read = await storyCacheGet();
        expect(read!.map((r) => r.storyId)).toEqual(['story-a']);
    });

    it('clear removes every per-story key', async () => {
        await storyCacheSet([makeRecord({ storyId: 'clear-me' }), makeRecord({ storyId: 'clear-me-too' })]);
        const cleared = await storyCacheClear();
        expect(cleared).toBe(true);

        const read = await storyCacheGet();
        expect(read).toBeNull();
    });

    it('reset-for-tests empties the store between tests', async () => {
        await storyCacheSet([makeRecord({ storyId: 'leaky' })]);
        await storyCacheResetForTests();
        const read = await storyCacheGet();
        expect(read).toBeNull();
    });

    it('reset-for-tests clears the change-detection cache (identical payload re-puts)', async () => {
        const records = [makeRecord({ storyId: 'sig-1' })];
        await storyCacheSet(records);
        await storyCacheResetForTests();
        // Same payload after the reset â€” must be written again (the mirror
        // was wiped; a stale signature must not skip the put).
        await storyCacheSet(records);
        const read = await storyCacheGet();
        expect(read).toEqual(records);
    });

    // â”€â”€ browser safety: the bundle must not touch the Node `process` global
    // Vite does NOT polyfill `process` in browser builds. The trace helper
    // (traceLog â†’ STORY_CACHE_TRACE check) read process.env UNGUARDED, so the
    // store's save effect (saveRecordsToStorage â†’ storyCacheSet â†’ traceLog)
    // threw `ReferenceError: process is not defined` and crashed
    // <StoryStoreProvider> on page load. This test simulates the browser by
    // hiding the global while the save path runs.
    it('works when `process` is undefined (browser bundle has no Node globals)', async () => {
        // Narrow interface so `process` is deletable under TS strict rules.
        interface ProcessHost {
            process?: NodeJS.Process;
        }
        const host = globalThis as unknown as ProcessHost;
        // Snapshot FIRST: the original property on globalThis is Node's lazy
        // getter — the snapshot is what gets re-installed in the finally.
        const savedProcess = host.process;
        delete host.process;
        // NOT awaited inside the sans-process window: traceLog runs
        // synchronously at the storyCacheSet call site (before the write
        // queue is entered), so a regression re-introduces an immediate
        // ReferenceError here. The finally restores `process` either way —
        // the vitest runner itself needs it back.
        let savedPromise: Promise<boolean>;
        try {
            savedPromise = storyCacheSet([makeRecord({ storyId: 'browser-1' })]);
        } finally {
            // Re-install as a plain value descriptor — sufficient for every
            // subsequent `typeof process`/reference in the test environment
            // (the lazy-getter semantics are irrelevant outside Node's boot).
            Object.defineProperty(host, 'process', {
                value: savedProcess,
                writable: true,
                configurable: true
            });
        }
        expect(await savedPromise).toBe(true);
        // The write must have landed through the normal (non-trace) path.
        const read = await storyCacheGet();
        expect(read).toEqual([makeRecord({ storyId: 'browser-1' })]);
    });
});

// â”€â”€ storyCacheFingerprint (the cheap change detector) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// The fingerprint is what lets both cache tiers skip unchanged stories
// without serializing multi-MB chapter payloads. It must be EXACTLY as
// sensitive as "the persisted payload changed": equal state â‡’ equal
// fingerprint; any persisted-field change â‡’ different fingerprint.
describe('storyCacheFingerprint (cheap change detection)', () => {
    const base = (): PersistableStoryEntryShape => ({
        id: 1,
        storyId: 'fp-1',
        title: 'Story A',
        storyline: 'a storyline',
        chapterRequested: 2,
        chapterCompleted: 1,
        createdDate: '2026-08-16T00:00:00.000Z',
        lastActionedAt: '2026-08-16T09:00:00.000Z',
        lastUpdatedAt: '2026-08-16T08:00:00.000Z',
        status: 'generating',
        data: chapterData('## Ch\n\nbody'),
        isRemote: true
    });

    it('is stable for identical state (fresh object identities)', () => {
        const a = storyCacheFingerprint(base());
        const b = storyCacheFingerprint(base());
        expect(a).toBe(b);
    });

    it('changes when the updated timestamp changes', () => {
        const before = storyCacheFingerprint(base());
        const after = storyCacheFingerprint({ ...base(), lastUpdatedAt: '2026-08-16T09:30:00.000Z' });
        expect(after).not.toBe(before);
    });

    it('changes when the user-action timestamp changes', () => {
        const before = storyCacheFingerprint(base());
        const after = storyCacheFingerprint({ ...base(), lastActionedAt: '2026-08-16T10:00:00.000Z' });
        expect(after).not.toBe(before);
    });

    it('changes when the revision structure changes (expand/rewrite/delete)', () => {
        const before = storyCacheFingerprint(base());
        const withExtraRevision = base();
        withExtraRevision.data!.chapters[0].revisions = [
            ...(withExtraRevision.data!.chapters[0].revisions ?? []),
            { content: '## Ch\n\nnewer', wordCount: 2, generationTimeMs: 1 }
        ];
        expect(storyCacheFingerprint(withExtraRevision)).not.toBe(before);

        const withRevisionRemoved = base();
        withRevisionRemoved.data!.chapters[0].revisions = [];
        expect(storyCacheFingerprint(withRevisionRemoved)).not.toBe(before);
    });

    it('changes when plotpoint or revision model metadata changes without structural edits', () => {
        const before = storyCacheFingerprint(base());

        const withPlotpointModel = base();
        withPlotpointModel.data = chapterData('## Ch\n\nbody', { chapter: 'local/basalt' });
        expect(storyCacheFingerprint(withPlotpointModel)).not.toBe(before);

        const withRevisionModel = base();
        withRevisionModel.data = chapterData('## Ch\n\nbody', { revision: 'sail/glm5' });
        expect(storyCacheFingerprint(withRevisionModel)).not.toBe(before);
    });

    it('changes when a chapter is added or a chapter expansion flag flips', () => {
        const before = storyCacheFingerprint(base());
        const withExtraChapter = base();
        withExtraChapter.data!.chapters = [
            ...withExtraChapter.data!.chapters,
            {
                chapterNumber: '2',
                chapterIndex: 1,
                title: 'Ch2',
                plotpoints: [],
                expanded: false,
                canReExpand: false
            }
        ];
        expect(storyCacheFingerprint(withExtraChapter)).not.toBe(before);

        const flipped = base();
        flipped.data!.chapters[0].expanded = false;
        expect(storyCacheFingerprint(flipped)).not.toBe(before);
    });

    it('changes when data presence changes (cached payload dropped vs empty)', () => {
        const emptyChapters = storyCacheFingerprint({ ...base(), data: { chapters: [], meta: null } });
        const noData = storyCacheFingerprint({ ...base(), data: null });
        expect(noData).not.toBe(emptyChapters);
    });

    it('changes when persisted metadata changes (status, staleness, name)', () => {
        const before = storyCacheFingerprint(base());
        expect(storyCacheFingerprint({ ...base(), status: 'completed' })).not.toBe(before);
        expect(storyCacheFingerprint({ ...base(), dataStale: true })).not.toBe(before);
        expect(storyCacheFingerprint({ ...base(), title: 'Renamed' })).not.toBe(before);
        expect(storyCacheFingerprint({ ...base(), storyName: 'Renamed' })).not.toBe(before);
        expect(storyCacheFingerprint({ ...base(), missingFromServer: true })).not.toBe(before);
        expect(storyCacheFingerprint({ ...base(), chapterCompleted: 2 })).not.toBe(before);
    });
});

// ── requestPersistentStorage (Safari ITP eviction mitigation) ─────────────
// Safari's Intelligent Tracking Prevention can evict ALL script-writable
// storage for an origin after ~7 days without interaction — the IndexedDB
// mirror included (it is NOT exempt; see the corrected header comment in
// storyCache.ts). The only mitigation is asking the browser to mark the
// origin's storage persistent. These tests pin the helper's contract: it
// resolves the persist() verdict when the StorageManager API exists and
// NEVER throws (undefined API, rejecting persist(), hardened sandboxes) —
// a best-effort request must not be able to take the boot path down.
describe('requestPersistentStorage (best-effort persist() request)', () => {
    // jsdom ships NO StorageManager — install one per test, remove after.
    const installNavigatorStorage = (storage: unknown) => {
        Object.defineProperty(window.navigator, 'storage', {
            value: storage,
            configurable: true
        });
    };
    const removeNavigatorStorage = () => {
        try {
            delete (window.navigator as { storage?: unknown }).storage;
        } catch {
            // Absent already — nothing to clean.
        }
    };
    afterEach(() => {
        removeNavigatorStorage();
    });

    it('resolves true when the browser grants the persist() request', async () => {
        const persist = vi.fn().mockResolvedValue(true);
        installNavigatorStorage({ persist });
        await expect(requestPersistentStorage()).resolves.toBe(true);
        expect(persist).toHaveBeenCalledTimes(1);
    });

    it('resolves false (with a quota diagnostic) when persist() is declined', async () => {
        const persist = vi.fn().mockResolvedValue(false);
        const estimate = vi.fn().mockResolvedValue({ usage: 12, quota: 345 });
        installNavigatorStorage({ persist, estimate });
        await expect(requestPersistentStorage()).resolves.toBe(false);
        expect(persist).toHaveBeenCalledTimes(1);
        // Diagnostics only: the decline is accompanied by the origin's
        // usage/quota context (never surfaced to state, never thrown).
        expect(estimate).toHaveBeenCalledTimes(1);
    });

    it('resolves false without throwing when navigator.storage is undefined (old Safari / jsdom)', async () => {
        removeNavigatorStorage();
        await expect(requestPersistentStorage()).resolves.toBe(false);
    });

    it('resolves false without throwing when navigator itself is undefined (SSR shape)', async () => {
        vi.stubGlobal('navigator', undefined);
        try {
            await expect(requestPersistentStorage()).resolves.toBe(false);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('resolves false without throwing when persist() rejects', async () => {
        installNavigatorStorage({ persist: vi.fn().mockRejectedValue(new Error('denied')) });
        await expect(requestPersistentStorage()).resolves.toBe(false);
    });
});

// ── classifyStorageTiers (boot-time storage-health probe) ──────────────────
// BootstrapLayer probes both tiers at boot to classify the device:
// storage-writable / localStorage-QUOTA-FULL (origin budget exhausted —
// storage still enabled, the durable mirror still works) / localStorage-dead
// (private mode, storage-disabled WebView — the mirror is then the only
// durable tier) / everything-dead. The localStorage leg is a REAL
// write-probe: a readable cache does not prove writability (iOS private mode
// keeps reads working while every setItem throws QuotaExceededError), and
// the probe exception NAME splits the two unwritable shapes apart —
// QuotaExceededError means "full" (the accurate mobile cause), anything
// else (SecurityError, null storage) means "unavailable".
describe('classifyStorageTiers (write-probe classification)', () => {
    afterEach(() => {
        localStorage.clear();
    });

    it('classifies healthy storage as writable with the mirror available', () => {
        // jsdom + fake-indexeddb: both tiers answer.
        expect(classifyStorageTiers()).toEqual({
            localStorageWritable: true,
            localStorageQuotaFull: false,
            indexedDbAvailable: true
        });
    });

    it('classifies a quota-exhausted origin as FULL (not private mode)', () => {
        // The reported mobile shape: the origin's ~5MB budget is exhausted
        // by old cached stories, so even the tiny probe write throws
        // QuotaExceededError. Storage is ENABLED — the private/incognito
        // classification would misname the cause, and the durable mirror
        // (orders-of-magnitude larger quota) still accepts payloads.
        const storageProto = Object.getPrototypeOf(localStorage) as Storage;
        const setItem = vi
            .spyOn(storageProto, 'setItem')
            .mockImplementation(() => {
                throw new DOMException('QuotaExceededError', 'QuotaExceededError');
            });
        try {
            // Reads still work in the quota-full shape — the WRITE probe is
            // the load-bearing signal, not a read.
            expect(localStorage.getItem).toBeInstanceOf(Function);
            expect(classifyStorageTiers()).toEqual({
                localStorageWritable: false,
                localStorageQuotaFull: true,
                indexedDbAvailable: true
            });
        } finally {
            setItem.mockRestore();
        }
    });

    it('classifies a SecurityError-throwing storage as unavailable (private/disabled shape)', () => {
        // Private/incognito mode and storage-disabled WebViews throw
        // SecurityError (or null out window.localStorage) — NOT
        // QuotaExceededError — so the probe must keep the distinct
        // "unavailable" classification for them.
        const storageProto = Object.getPrototypeOf(localStorage) as Storage;
        const setItem = vi
            .spyOn(storageProto, 'setItem')
            .mockImplementation(() => {
                throw new DOMException('SecurityError', 'SecurityError');
            });
        try {
            expect(classifyStorageTiers()).toEqual({
                localStorageWritable: false,
                localStorageQuotaFull: false,
                indexedDbAvailable: true
            });
        } finally {
            setItem.mockRestore();
        }
    });

    it('survives window.localStorage being null (storage-dead WebView)', () => {
        const descriptor = Object.getOwnPropertyDescriptor(window, 'localStorage')!;
        Object.defineProperty(window, 'localStorage', { value: null, configurable: true });
        try {
            expect(classifyStorageTiers()).toEqual({
                localStorageWritable: false,
                localStorageQuotaFull: false,
                indexedDbAvailable: true
            });
        } finally {
            Object.defineProperty(window, 'localStorage', descriptor);
        }
    });

    it('reports the mirror tier unavailable when IndexedDB is missing', () => {
        vi.stubGlobal('indexedDB', undefined);
        try {
            expect(classifyStorageTiers()).toEqual({
                localStorageWritable: true,
                localStorageQuotaFull: false,
                indexedDbAvailable: false
            });
        } finally {
            vi.unstubAllGlobals();
        }
    });
});
