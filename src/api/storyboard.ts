// API client for the storyboard generations endpoints.
//
// Routes (see src/server/endpoints/story-generator.yml):
//
// Route 1 — Collection: GET /v1/storyboard/generations
//   returns: { stories: StoryMeta[], jobs: ActiveJob[] }
//   Each story entry includes metadata (storyId, chapterRequested,
//   chapterCompleted, createdDate, status) plus `processing` — the live
//   background-thread flag from the server's in-memory job registry
//   (blank after a server restart). `jobs` is the registry snapshot: every
//   background thread (create/fork/append/resume/expand/rewrite) currently
//   running on the server, for cross-session visibility. Storyline is
//   intentionally omitted because it is free-form user text not needed by
//   the sidebar. See generation-list-stories.ts.
//
// Route 2 — Story-specific: /v1/storyboard/generations/:storyId
//   - POST /v1/storyboard/generations/:storyId
//       body: { storyline: string, chapterCount: number, clientId?: string,
//               autoExpand?: boolean }
//       (or { forkFrom: { sourceStoryId, chapterIndex }, clientId?: string })
//       returns: { storyId: string }
//       behavior: fire-and-forget background generation. For direct creates
//       (the dashboard Generate button) the server generates the PLOTLINE ONLY:
//       it writes plotpoint.json (status 'completed') and stops — chapter
//       payloads are NOT created here. Each chapter's chapter-NNN.json payload
//       is created exclusively by its own expansion via PATCH
//       expandChapterIndex, which rebuilds the LLM context from plotpoint.json
//       + on-disk revisions at expansion time. This keeps plotline generation
//       and chapter expansion on disjoint files, so a chapter can be expanded
//       while the plotline is still generating without any shared-file race.
//       autoExpand: true (the footer's "auto expand" checkbox) makes the SAME
//       background create job chain full chapter expansion right after the
//       plotline completes — reusing the PATCH expansion chain with the same
//       clientId; false/omitted keeps plotline-only semantics exactly as before.
//       Fork mode still re-expands chapters from the fork point.
//       clientId selects the LLM client on the server (see Route 3 +
//       fetchClientOptions); it is NEVER stored with the story.
//       See generation-create-new-story.ts.
//
//   - GET /v1/storyboard/generations/:storyId
//   returns: { chapters: Chapter[], meta: StoryMeta | null }
//   Each chapter includes plotpoints and expansion status. Expanded chapters
//   include content/length/generationTimeMs; pending chapters have expanded=false.
//   chapter.model is the logical model that generated its plotpoints, and each
//   revision.model is the logical model that generated that expansion/rewrite.
//   Both are optional for legacy payloads; the JSON is passed through unchanged.
//   meta.lastUpdatedAt (plotpoint.json mtime) is the staleness key the static
//   memory compares against the cached record. 404 if the storyId dir doesn't
//   exist yet (no POST issued / generation hasn't started creating files).
//   See generation-get-story-data.ts.
//
//   - PATCH /v1/storyboard/generations/:storyId
//       body: { storyName?: string, expandChapterIndex?: number,
//               rewriteChapter?: number, rewriteContext?: string,
//               deleteChapterIndex?: number, deleteChapterRevisionIndex?: number,
//               removeChapterIndex?: number, clientId?: string }
//       returns: { storyId, storyName?, expandChapterIndex?, rewriteChapter?,
//                  deleteChapterIndex?, deleteChapterRevisionIndex?,
//                  removeChapterIndex?, chapterNumber?, title?,
//                  revisionsRemaining?, chaptersRemaining?, message }
//       behavior: Updates story metadata (e.g. storyName), triggers
//       fire-and-forget re-expansion of a single chapter (expandChapterIndex),
//       or rewrites a chapter with user-provided context (rewriteChapter +
//       rewriteContext). expandChapterIndex chains to subsequent pending
//       chapters; rewriteChapter only rewrites the targeted chapter.
//       deleteChapterIndex synchronously removes ONE revision from the chapter
//       (the one at deleteChapterRevisionIndex, else the latest); the chapter
//       returns to plotlines-only only when its last revision is deleted.
//       removeChapterIndex synchronously removes the ENTIRE chapter — its
//       plotpoint entry, every revision, and its files — and renumbers the
//       chapters after it (see removeChapter below).
//       expandChapterIndex / rewriteChapter / deleteChapterIndex /
//       removeChapterIndex are mutually exclusive. clientId selects the LLM
//       client for the triggered work (never stored); deletions do no LLM work.
//       See generation-update-chapter.ts.
//
//   - DELETE /v1/storyboard/generations/:storyId
//       returns: { success: boolean, storyId: string }
//       behavior: Permanently deletes a story and all its data.
//       See generation-delete-story.ts.
//
// Route 3 — Clients: GET /v1/storyboard/clients
//   returns: { clients: string[] }
//   The selectable LLM client ids (keys of the server's CLIENTS map).
//   fetchClientOptions() derives the URL from the generations baseUrl.
//   See generation-list-clients.ts.
//
// `pollStoryData` repeatedly hits GET /v1/storyboard/generations/:storyId until a stop condition is met:
//   - chapter count reaches the requested chapterRequested, OR
//   - the response is a 404 (treated as "not started yet", keep polling), OR
//   - a non-200/non-404 error occurs, OR
//   - the caller signals cancellation via shouldStop().
//
// The caller (StoryContent) supplies shouldStop() so unmounting or
// selecting a different story cancels the active poll loop.

import type { StoryData } from '../context';

// Story metadata returned by GET /v1/storyboard/generations/.
// Matches the server's StoryListEntry schema in story-generator.yml.
// Each entry corresponds to a directory under the service's temporary/database/storyboard/
// and includes summary information derived from plotpoint.json by generation-list-stories.
// Note: storyline is intentionally omitted from the list response — it is
// free-form user text that can be arbitrarily long and is not needed by the
// sidebar which only renders storyName/storyId (as title) and chapterRequested (as badge).
export type StoryMeta = {
    storyId: string;
    storyName?: string;
    chapterRequested: number;
    chapterCompleted: number;
    createdDate: string;
    // Staleness key for the browser's static memory (localStorage records
    // cache): the mtime of plotpoint.json as an ISO string, emitted by
    // generation-list-stories.ts via fs.statSync. Every write to
    // plotpoint.json bumps it, so a cached record whose lastUpdatedDate
    // differs from the server's value must be re-fetched. '' when the server
    // cannot stat the file (treated as "unknown"). Optional: a server
    // predating this field omits it, which the cache treats as "unknown".
    lastUpdatedDate?: string;
    status: 'generating' | 'completed' | 'failed';
    // LIVE background-thread flag from the server's in-memory job registry
    // (generation-job-registry.ts). True while any background job (create,
    // fork, append, resume, expand, rewrite) runs for this storyId in the
    // server process; dies with a server restart (blank slate). The sidebar
    // animates the tile from this flag — it also covers jobs started by
    // OTHER sessions/devices. Optional: a server predating the registry
    // omits the field, which the client treats as false.
    processing?: boolean;
};

// One active background job as reported by the collection endpoint's `jobs`
// array — the server-side, in-memory view of every background thread
// (story generation, append, resume, chapter expansion, rewrite) currently
// running. Process-local: a server restart clears the list. The client uses
// this for observability; the per-story `processing` flag above drives the
// sidebar animation.
export type ActiveJob = {
    jobId: string;
    storyId: string;
    kind: 'create' | 'fork' | 'append' | 'resume' | 'expand' | 'rewrite';
    startedAt: string; // ISO 8601
};

// Result of a single GET poll attempt. `status` distinguishes terminal 200
// (story complete-ish) from transient 404 (still booting up) from hard errors.
export type PollResult =
    | { status: 'data'; data: StoryData }
    | { status: 'not-found' }
    | { status: 'error'; error: string };

// Create a new story via POST. Server returns the storyId immediately and
// kicks off background generation. Throws on network failure or non-200 response.
//
// When `forkFrom` is provided, the server forks an existing story instead of
// creating from scratch. It copies plotlines and pre-fork chapters from the
// source story, then re-expands from chapterIndex onwards.
//
// `clientId` (optional) is the id of the LLM client the deployment should use
// for this generation — chosen from the top-right dropdown (options fetched
// via fetchClientOptions). The server validates it against its CLIENTS map
// (400 on unknown ids) and never stores it; absent clientId → default client.
//
// `autoExpand` (optional, default false) is the footer input's "auto expand"
// checkbox (src/features/input.tsx). When true the server's direct-create
// flow CHAINS full chapter expansion onto the same background job once the
// plotline completes — reusing the PATCH expandChapterIndex machinery
// (reExpandChapter, generation-update-chapter.ts) with the SAME per-request
// clientId, so plotline + every chapter come from the model the user had
// selected at submit time (unaffected by later dropdown changes). The flag
// is serialized ONLY when true: an absent/false field keeps the exact
// legacy wire shape, so disabled requests are byte-identical to the
// pre-feature POST (see generation-create-new-story.ts autoExpand branch).
export async function createNewStory(
    baseUrl: string,
    storyId: string,
    body: { storyline: string; chapterCount: number },
    forkFrom?: { sourceStoryId: string; chapterIndex: number },
    clientId?: string,
    autoExpand?: boolean
): Promise<{ storyId: string }> {
    const url = `${baseUrl}/${encodeURIComponent(storyId)}`;
    // clientId is only serialized when provided — the server treats an absent
    // value as "use the default client", so callers without a selection keep
    // the old wire shape.
    const clientField = clientId !== undefined && clientId.length > 0 ? { clientId } : {};
    // autoExpand is only serialized when EXPLICITLY true — false/undefined
    // must not introduce a new key (the exact-body POST assertions in
    // src/api/storyboard.test.ts + src/App.test.tsx pin the legacy shape).
    const autoExpandField = autoExpand === true ? { autoExpand: true } : {};
    const payload = forkFrom
        ? { forkFrom, ...clientField }
        : { ...body, ...clientField, ...autoExpandField };
    const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    });

    if (!response.ok) {
        // Server returns 400 with { error } for invalid bodies (see
        // generation-create-new-story.ts:1003, :1010). Surface the message.
        let message = `Failed to create story (HTTP ${response.status})`;
        try {
            const data = await response.json();
            if (data?.error) message = data.error;
        } catch {
            // ignore JSON parse error — keep the default message
        }
        throw new Error(message);
    }

    return (await response.json()) as { storyId: string };
}

// Append plotlines for N new chapters to an EXISTING story (the dashboard's
// "[->]" append dialog). Unlike createNewStory this POSTs the SAME storyId the
// story already has, with an `append` envelope instead of a storyline body:
// { append: { chapterCount, notes? }, clientId? }. The server validates the
// existing story synchronously (400 with { error }: unknown story, no
// plotpoint.json, no storyline, no plotpoints, bad chapterCount/notes) and
// then generates LLM plotlines in the background; the new chapters land in
// plotpoint.json AFTER the current chapter list (10 existing + 3 appended =
// 13) and appear here via the caller's existing GET polling. No chapter
// payloads are written — each new chapter's payload is created by its own
// PATCH expandChapterIndex expansion.
//
// `notes` (optional) is free-form author guidance for the new plotlines; pass
// undefined (or empty/whitespace) to omit the field entirely — the server
// 400s on an explicit empty string.
//
// `clientId` (optional) selects the LLM client for the plotline call — the
// same per-request-only selection as every other endpoint (never stored).
//
// Throws on network failure or non-200 response (400 surfaces the server's
// exact validation message).
export async function appendStoryPlotpoints(
    baseUrl: string,
    storyId: string,
    body: { chapterCount: number; notes?: string },
    clientId?: string
): Promise<{ storyId: string; appended: number }> {
    const url = `${baseUrl}/${encodeURIComponent(storyId)}`;
    // clientId is only serialized when provided (same convention as
    // createNewStory/updateChapter below).
    const clientField = clientId !== undefined && clientId.length > 0 ? { clientId } : {};
    // notes is serialized only when non-empty after trim — a blank dialog
    // textarea must keep the legacy wire shape { append: { chapterCount } }.
    const trimmedNotes = body.notes?.trim();
    const payload =
        trimmedNotes !== undefined && trimmedNotes.length > 0
            ? { append: { chapterCount: body.chapterCount, notes: trimmedNotes }, ...clientField }
            : { append: { chapterCount: body.chapterCount }, ...clientField };
    const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    });

    if (!response.ok) {
        // Server returns 400 with { error } for invalid bodies (same handler —
        // generation-create-new-story.ts append branch). Surface the message.
        let message = `Failed to append chapters (HTTP ${response.status})`;
        try {
            const data = await response.json();
            if (data?.error) message = data.error;
        } catch {
            // ignore JSON parse error — keep the default message
        }
        throw new Error(message);
    }

    return (await response.json()) as { storyId: string; appended: number };
}

// Resume PLOTLINE generation for a story whose generation stopped early —
// e.g. the server restarted mid-create (the fire-and-forget background job
// died, plotpoint.json frozen at status 'generating' with partial chapters)
// or a chapter exhausted its retry budget (status 'failed'). POSTs the SAME
// storyId with a `resume` envelope: { resume: { chapterCount? }, clientId? }.
// The server keeps the complete prefix of existing chapters and regenerates
// the rest UP TO the target — unlike append it never extends past
// chapterCount unless the caller passes a larger resume.chapterCount (the
// interrupted-append case, where the client still remembers the intended
// total). Skeleton chapter payloads are written for chapters missing one so
// every chapter is expandable afterwards. 400s surface the exact validation
// message (unknown story, already complete, another job in progress).
//
// `body.chapterCount` (optional) is the TOTAL chapter target; pass
// max(selected.chapterRequested, meta.chapterCount) — the server defaults to
// meta.chapterCount when omitted.
//
// Returns { storyId, resumed, chapterCount } — `resumed` is how many chapters
// will be regenerated, `chapterCount` the final target (align the entry's
// chapterRequested to it). Throws on network failure or non-200 response.
export async function resumeStoryPlotpoints(
    baseUrl: string,
    storyId: string,
    body: { chapterCount?: number },
    clientId?: string
): Promise<{ storyId: string; resumed: number; chapterCount: number }> {
    const url = `${baseUrl}/${encodeURIComponent(storyId)}`;
    // clientId / chapterCount are only serialized when provided (same
    // convention as createNewStory/appendStoryPlotpoints above).
    const clientField = clientId !== undefined && clientId.length > 0 ? { clientId } : {};
    const countField = typeof body.chapterCount === 'number' && body.chapterCount > 0 ? { chapterCount: body.chapterCount } : {};
    const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resume: { ...countField }, ...clientField })
    });

    if (!response.ok) {
        // Server returns 400 with { error } for invalid bodies (same handler —
        // generation-create-new-story.ts resume branch). Surface the message.
        let message = `Failed to resume story (HTTP ${response.status})`;
        try {
            const data = await response.json();
            if (data?.error) message = data.error;
        } catch {
            // ignore JSON parse error — keep the default message
        }
        throw new Error(message);
    }

    return (await response.json()) as { storyId: string; resumed: number; chapterCount: number };
}

// Terminate every active background job for a story via PATCH { abortJob: true }.
// The dashboard's Terminate button (StoryContent) calls this while the
// story is processing: the server marks the story aborted in its in-memory
// job registry (generation-job-registry.ts requestStoryAbort) and every
// active background flow (create/fork/append/resume/expand/rewrite) stops at
// its next checkpoint boundary — an LLM call already streaming is not cut
// mid-stream. All generated content is kept; an interrupted plotline stays
// resumable via resumeStoryPlotpoints.
//
// Returns { storyId, aborted, message } — `aborted` is how many active jobs
// the server targeted; 0 means nothing was running (the job likely finished
// between the UI's list sync and the click; the caller should still retire
// its local processing flags). No clientId is sent: abort does no LLM work.
// Throws on network failure or non-200 response.
export type AbortStoryJobResponse = {
    storyId: string;
    abortJob: boolean;
    aborted: number;
    message: string;
};

export async function abortStoryJob(
    baseUrl: string,
    storyId: string
): Promise<AbortStoryJobResponse> {
    const url = `${baseUrl}/${encodeURIComponent(storyId)}`;
    const response = await fetch(url, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ abortJob: true })
    });

    if (!response.ok) {
        let message = `Failed to abort story job (HTTP ${response.status})`;
        try {
            const data = await response.json();
            if (data?.error) message = data.error;
        } catch {
            // ignore
        }
        throw new Error(message);
    }

    return (await response.json()) as AbortStoryJobResponse;
}

// Fetch the current story data once via GET. Maps HTTP status to PollResult.
// 404 → 'not-found' (transient; story dir not created yet). 200 → 'data'.
// Anything else → 'error' with the server's error message if present.
export async function fetchStoryData(
    baseUrl: string,
    storyId: string
): Promise<PollResult> {
    const url = `${baseUrl}/${encodeURIComponent(storyId)}`;
    const response = await fetch(url, { method: 'GET' });

    if (response.status === 404) {
        // Background generation hasn't created the dir yet — expected right
        // after POST, since generateStory runs fire-and-forget (see
        // generation-create-new-story.ts:1041).
        return { status: 'not-found' };
    }

    if (!response.ok) {
        let message = `Failed to fetch story data (HTTP ${response.status})`;
        try {
            const data = await response.json();
            if (data?.error) message = data.error;
        } catch {
            // ignore
        }
        return { status: 'error', error: message };
    }

    // 200 — server always returns { chapters, meta } (may both be empty
    // for a freshly created dir; see generation-get-story-data.test.ts:222-241).
    // StoryData includes the optional chapter/revision model fields. Return the
    // parsed payload directly rather than reconstructing chapters field-by-field,
    // so plotpoint and per-revision generation models survive fetch and polling.
    const data = (await response.json()) as StoryData;
    return { status: 'data', data };
}

// Fetch the list of all stories via GET /v1/storyboard/generations.
//
// The server returns { stories: StoryMeta[], jobs: ActiveJob[] } where each
// story entry contains story metadata (storyId, chapterRequested,
// chapterCompleted, createdDate, lastUpdatedDate, status, processing) from
// plotpoint.json (see generation-list-stories.ts). Stories are sorted by
// createdDate descending (newest first) on the server side. `jobs` is the
// server's in-memory background-thread registry snapshot (empty after a
// restart). Storyline is intentionally omitted from the list response.
//
// The list never includes chapter content — callers issue a second
// GET with a specific storyId for that.
//
// Throws on network failure or non-200 so the caller can surface a load error.
export async function fetchStoryList(baseUrl: string): Promise<{ stories: StoryMeta[]; jobs: ActiveJob[] }> {
    const url = `${baseUrl}`;
    const response = await fetch(url, { method: 'GET' });

    if (!response.ok) {
        let message = `Failed to list stories (HTTP ${response.status})`;
        try {
            const data = await response.json();
            if (data?.error) message = data.error;
        } catch {
            // ignore
        }
        throw new Error(message);
    }

    // The server always returns { stories: StoryMeta[], jobs: ActiveJob[] }
    // (may both be empty when no story directories exist / no jobs run — see
    // generation-list-stories.ts). Defensive defaults keep a stale deployment
    // without the jobs field working: jobs → [].
    const data = (await response.json()) as { stories?: StoryMeta[]; jobs?: ActiveJob[] };
    return {
        stories: Array.isArray(data.stories) ? data.stories : [],
        jobs: Array.isArray(data.jobs) ? data.jobs : []
    };
}

// Poll the GET endpoint in a loop until a termination condition is met.
//
// Termination:
//   - When `expectedChapterCount` is a positive number: terminate once
//     `data.chapters.length >= expectedChapterCount` (target known — fresh POST).
//   - When `expectedChapterCount` is 0/omitted (remote story, count unknown):
//     terminate after the data has been stable across `stablePolls` consecutive
//     polls (i.e. chapter count and expanded count both unchanged). The server writes
//     plotpoint.md first then adds chapter-NNN.md files one at a time
//     (generation-create-new-story.ts:115 then :705), so stability implies the
//     background generation has finished for an already-existing story too.
//   - PollResult is 'error' (hard failure — we give up), OR
//   - shouldStop() returns true (caller cancelled: unmount, selection changed).
//
// `onData` is invoked on every successful fetch so the UI progressively reveals
// plotpoint.md (written almost immediately) and chapter files as they appear.
//
// `pollIntervalMs` is the wait between successive GET polls.
//
// Returns a 'data' result with the final fetched StoryData, or an 'error'/'stopped'
// terminal result so the caller can update isProcessing accordingly.
export type PollFinalResult =
    | { status: 'data'; data: StoryData }
    | { status: 'error'; error: string }
    | { status: 'stopped' };

// Number of consecutive stable polls required to declare a remote story "done"
// when we don't have an expected chapter count. 2 means: poll N, poll N+1 with
// identical data → done. Tuned so the user sees the final state confirmed by a
// second poll rather than guessing from a single unchanged round.
const REMOTE_STABLE_POLLS = 2;

export async function pollStoryData(params: {
    baseUrl: string;
    storyId: string;
    // Target chapter count for fresh-POST stories. Pass 0 (or omit) for a remote
    // story whose target count is unknown — termination then uses poll-stability.
    expectedChapterCount?: number;
    pollIntervalMs: number;
    shouldStop: () => boolean;
    onData: (data: StoryData) => void;
}): Promise<PollFinalResult> {
    const { baseUrl, storyId, pollIntervalMs, shouldStop, onData } = params;
    const expectedChapterCount = params.expectedChapterCount ?? 0;
    const hasTarget = expectedChapterCount > 0;

    let last: StoryData = { chapters: [], meta: null };

    // Stable-poll tracking for the no-target (remote) mode. We count how many
    // consecutive polls returned data identical to the previous one. Reset to 0
    // whenever the data changes (so a chapter appearing between polls re-arms
    // the counter and we wait for another stable round before declaring done).
    let stableCount = 0;
    let lastSignature = '';

    // Signature of a StoryData used for equality comparison in remote stable mode.
    // We track the total number of chapters and the number of expanded chapters
    // (plot outline generation adds chapters, chapter expansion flips expanded flags,
    // so both dimensions capture meaningful state changes). Model metadata is
    // included as well: a model-only refresh must not be mistaken for an already
    // stable response while the newly recorded provenance is still arriving.
    const signatureOf = (data: StoryData) =>
        `${data.chapters.length}|${data.chapters.filter((c) => c.expanded).length}|${JSON.stringify(
            data.chapters.map((chapter) => [
                chapter.model ?? null,
                (chapter.revisions ?? []).map((revision) => revision.model ?? null)
            ])
        )}`;

    // Loop until completion, hard error, or external cancellation.
    while (true) {
        // Check cancellation before each network round-trip so unmounting during
        // the wait between polls doesn't trigger an extra fetch + setState.
        if (shouldStop()) return { status: 'stopped' };

        const result = await fetchStoryData(baseUrl, storyId);

        // Re-check cancellation AFTER the round-trip: an in-flight fetch that
        // resolves after unmount/selection-change must not fire onData (its
        // setStore would churn state — and in tests, mirror a cache write —
        // after teardown).
        if (shouldStop()) return { status: 'stopped' };

        if (result.status === 'error') {
            return { status: 'error', error: result.error };
        }

        if (result.status === 'data') {
            last = result.data;
            onData(result.data);

            if (hasTarget) {
                // Completion check: once the server has written all requested chapters
                // AND all of them have been expanded (each carries non-empty
                // revision content), we stop polling. Checking only chapter count is not enough because
                // plotpoint.json is written with all chapter entries before any
                // chapter expansion starts — see generation-create-new-story.ts.
                //
                // NOTE (poll semantics by create mode — see
                // generation-create-new-story.ts): a DEFAULT direct create
                // (Generate button, autoExpand omitted/false) is plotline-only —
                // the API never expands chapters for it, so this loop keeps
                // polling (doubles as a live refresh) until every chapter is
                // expanded through its own PATCH flow, or the loop is cancelled
                // via shouldStop() (story switch / unmount). An OPT-IN direct
                // create (autoExpand: true, the footer's "auto expand" checkbox)
                // chains full chapter expansion onto the SAME background job
                // after the plotline completes — for those stories the normal
                // allExpanded condition above is what terminates the loop: the
                // final poll observes every chapter expanded once the server's
                // chain finishes (the chain never leaves a pending chapter on
                // success). In BOTH modes individual manual expansions stop it
                // early: the per-chapter re-expand poller (StoryContent) clears
                // isProcessing when the expanded chapter completes.
                const allExpanded =
                    result.data.chapters.length >= expectedChapterCount &&
                    result.data.chapters.every((ch) => ch.expanded);
                if (allExpanded) {
                    return { status: 'data', data: result.data };
                }
            } else {
                // No target — use stability. Compare signature to the previous poll;
                // match increments the counter, mismatch resets it (and stores the
                // new signature as the comparison baseline).
                const sig = signatureOf(result.data);
                if (sig === lastSignature) {
                    stableCount++;
                } else {
                    stableCount = 1;
                    lastSignature = sig;
                }
                if (stableCount >= REMOTE_STABLE_POLLS) {
                    return { status: 'data', data: result.data };
                }
            }
        }
        // 'not-found' means the dir doesn't exist yet — keep polling. This also
        // applies to a remote storyId that the user selected before the server's
        // background generation created its dir (eg. race between list + create).

        // Wait before the next round. Cancellation check after the wait guards
        // against posting setState on an unmounted component.
        await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }
}

// Small helper to wait without exporting setTimeout directly. Used by tests
// that want to assert the polling loop's timing behaviour.
export function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

// Delete a story via DELETE. Server removes the entire story folder and returns
// { success: true, storyId }. Throws on network failure or non-200 response.
//
// The thrown Error carries the HTTP status in a `status` property so callers
// can distinguish "story already gone" (404 — the story was deleted on the
// server by another session or wiped server-side after the client's last list
// sync) from other failures (network down / 5xx — the server may still hold
// the story). The store's deleteStory (src/context/store.tsx) uses this to
// treat a 404 as an idempotent success and still purge the local cache —
// without it, the cached record survives the failed DELETE and resurrects
// after a page reload.
export async function deleteStory(
    baseUrl: string,
    storyId: string
): Promise<{ success: boolean; storyId: string }> {
    const url = `${baseUrl}/${encodeURIComponent(storyId)}`;
    const response = await fetch(url, { method: 'DELETE' });

    if (!response.ok) {
        let message = `Failed to delete story (HTTP ${response.status})`;
        try {
            const data = await response.json();
            if (data?.error) message = data.error;
        } catch {
            // ignore
        }
        // Attach `status` (404 = already gone) for the caller's error triage.
        const err = new Error(message) as Error & { status: number };
        err.status = response.status;
        throw err;
    }

    return (await response.json()) as { success: boolean; storyId: string };
}

// Re-expand a chapter via PATCH. Server starts background re-expansion and
// returns immediately with chapter info. The UI should poll GET to detect
// when re-expansion completes (generationTimeMs in the chapter payload changes).
// Throws on network failure or non-200 response.
//
// `clientId` (optional) selects the LLM client for the re-expansion chain —
// the server validates and applies it per-request, never persists it.
export type UpdateChapterResponse = {
    storyId: string;
    expandChapterIndex: number;
    chapterNumber: string;
    title: string;
    message: string;
};

export async function updateChapter(
    baseUrl: string,
    storyId: string,
    chapterIndex: number,
    clientId?: string
): Promise<UpdateChapterResponse> {
    // clientId is included only when provided (see createNewStory).
    const clientField = clientId !== undefined && clientId.length > 0 ? { clientId } : {};
    const url = `${baseUrl}/${encodeURIComponent(storyId)}`;
    const response = await fetch(url, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expandChapterIndex: chapterIndex, ...clientField })
    });

    if (!response.ok) {
        let message = `Failed to update chapter (HTTP ${response.status})`;
        try {
            const data = await response.json();
            if (data?.error) message = data.error;
        } catch {
            // ignore
        }
        throw new Error(message);
    }

    return (await response.json()) as UpdateChapterResponse;
}

// Rewrite a chapter via PATCH with user-provided context. Unlike re-expansion,
// rewrite uses the full story summary context + user's rewriteContext as the
// expansion prompt. Only rewrites the single targeted chapter (no chain).
// Throws on network failure or non-200 response.
//
// `clientId` (optional) selects the LLM client for the rewrite (never stored).
export type RewriteChapterResponse = {
    storyId: string;
    rewriteChapter: number;
    chapterNumber: string;
    title: string;
    message: string;
};

export async function rewriteChapter(
    baseUrl: string,
    storyId: string,
    chapterIndex: number,
    rewriteContext: string,
    rewriteRevisionIndex?: number,
    clientId?: string
): Promise<RewriteChapterResponse> {
    const url = `${baseUrl}/${encodeURIComponent(storyId)}`;
    const body: Record<string, unknown> = { rewriteChapter: chapterIndex, rewriteContext };
    if (rewriteRevisionIndex !== undefined) {
        body.rewriteRevisionIndex = rewriteRevisionIndex;
    }
    // clientId is included only when provided (see createNewStory).
    if (clientId !== undefined && clientId.length > 0) {
        body.clientId = clientId;
    }
    const response = await fetch(url, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });

    if (!response.ok) {
        let message = `Failed to rewrite chapter (HTTP ${response.status})`;
        try {
            const data = await response.json();
            if (data?.error) message = data.error;
        } catch {
            // ignore
        }
        throw new Error(message);
    }

    return (await response.json()) as RewriteChapterResponse;
}

// Delete ONE revision of a chapter's expanded content via PATCH. Synchronous
// server-side (unlike expand/rewrite).
//
// `revisionIndex` selects which revisions[] entry is removed (the dropdown
// selection in the UI); pass undefined to target the LATEST revision. The
// remaining revisions keep the chapter expanded — only when the deleted
// revision was the chapter's last does it return to plotlines-only (GET
// reports expanded: false) so it can be expanded again via updateChapter.
// The stored LLM context is kept either way. No LLM work happens, so no
// clientId is sent. Throws on network failure or non-200 response (400
// validation / 404 unknown chapter surface the server's exact message).
export type DeleteChapterResponse = {
    storyId: string;
    deleteChapterIndex: number;
    deleteChapterRevisionIndex: number;
    chapterNumber: string;
    title: string;
    revisionsRemaining: number;
    message: string;
};

export async function deleteChapter(
    baseUrl: string,
    storyId: string,
    chapterIndex: number,
    revisionIndex?: number
): Promise<DeleteChapterResponse> {
    const url = `${baseUrl}/${encodeURIComponent(storyId)}`;
    // revisionIndex is only serialized when provided — the server falls back
    // to the latest revision when the field is absent.
    const body =
        revisionIndex !== undefined
            ? { deleteChapterIndex: chapterIndex, deleteChapterRevisionIndex: revisionIndex }
            : { deleteChapterIndex: chapterIndex };
    const response = await fetch(url, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });

    if (!response.ok) {
        let message = `Failed to delete chapter (HTTP ${response.status})`;
        try {
            const data = await response.json();
            if (data?.error) message = data.error;
        } catch {
            // ignore
        }
        throw new Error(message);
    }

    return (await response.json()) as DeleteChapterResponse;
}

// Remove an ENTIRE chapter via PATCH — the destructive counterpart of
// deleteChapter above. Where deleteChapter strips ONE revision and keeps the
// chapter (plotpoints + LLM context) expandable, removeChapter deletes the
// chapter outright: its plotpoint.json entry, every revision, and its
// chapter-XXX.json/.md files. The server renumbers every later chapter to
// fill the gap (files renamed, payload identity + context.appending updated),
// so the story shrinks by one with no gap in the numbering. Synchronous
// server-side (no LLM work, so no clientId). Throws on network failure or
// non-200 response (400 validation / 404 unknown chapter surface the
// server's exact message).
export type RemoveChapterResponse = {
    storyId: string;
    removeChapterIndex: number;
    title: string;
    chaptersRemaining: number;
    message: string;
};

export async function removeChapter(
    baseUrl: string,
    storyId: string,
    chapterIndex: number
): Promise<RemoveChapterResponse> {
    const url = `${baseUrl}/${encodeURIComponent(storyId)}`;
    const response = await fetch(url, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ removeChapterIndex: chapterIndex })
    });

    if (!response.ok) {
        let message = `Failed to remove chapter (HTTP ${response.status})`;
        try {
            const data = await response.json();
            if (data?.error) message = data.error;
        } catch {
            // ignore
        }
        throw new Error(message);
    }

    return (await response.json()) as RemoveChapterResponse;
}

// Update story metadata via PATCH. Accepts any writable field (storyName, etc.)
// and returns the updated metadata. Throws on network failure or non-200 response.
export async function updateStoryMeta(
    baseUrl: string,
    storyId: string,
    body: Record<string, unknown>
): Promise<Record<string, unknown>> {
    const url = `${baseUrl}/${encodeURIComponent(storyId)}`;
    const response = await fetch(url, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });

    if (!response.ok) {
        let message = `Failed to update story (HTTP ${response.status})`;
        try {
            const data = await response.json();
            if (data?.error) message = data.error;
        } catch {
            // ignore
        }
        throw new Error(message);
    }

    return (await response.json()) as Record<string, unknown>;
}

// ── Clients endpoint ────────────────────────────────────────────────────────
// Fetch the selectable LLM client ids from GET /v1/storyboard/clients
// (see generation-list-clients.ts + story-generator.yml).
//
// The clients route is a sibling of the generations route: the store's
// baseUrl always points at .../v1/storyboard/generations, so we remap the
// trailing "generations" segment to "clients". If the base URL doesn't match
// that shape (custom deployment with a different layout) the remap is a
// no-op and the request will 404 — callers are expected to catch and fall
// back to just offering the persisted/default client id.
//
// Returns the server's client id list (may be empty). Throws on network
// failure or non-200 so the caller can surface/fall back deliberately.
export async function fetchClientOptions(baseUrl: string): Promise<string[]> {
    // Derive the clients URL from the generations base URL.
    const clientsUrl = baseUrl.replace(/\/generations\/?$/, '/clients');
    const response = await fetch(clientsUrl, { method: 'GET' });

    if (!response.ok) {
        let message = `Failed to fetch client options (HTTP ${response.status})`;
        try {
            const data = await response.json();
            if (data?.error) message = data.error;
        } catch {
            // ignore
        }
        throw new Error(message);
    }

    const data = (await response.json()) as { clients?: unknown };
    // Defensive: the server always sends { clients: string[] }, but a stale
    // deployment without the /v1/storyboard/clients route answers 404 above;
    // a 200 with a malformed body degrades to [] so the dropdown still renders
    // the persisted clientId as its only option.
    return Array.isArray(data.clients) ? (data.clients as string[]) : [];
}
