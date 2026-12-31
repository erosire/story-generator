// ---------------------------------------------------------------------------
// Append handler — extends an EXISTING story with N new plotline chapters.
//
// Triggered by the dashboard's "[->]" append dialog (StoryContent),
// which POSTs { append: { chapterCount, notes? } } to the SAME storyId as
// the story being extended (see generation-create-new-story.ts handler —
// the append branch runs before the plain create branch).
//
// Append semantics:
//   - The story must already exist with a plotpoint.json, a stored storyline,
//     and at least one chapter WITH plotpoints (there is nothing to continue
//     from otherwise). Validation runs synchronously in the handler so the
//     client surfaces the exact 400 reason.
//   - The LLM is primed exactly like forkStory (generation-fork-story.ts:176-180):
//     system/opening from createStoryClient, then user(STORY_REQUEST_MESSAGE) +
//     assistant(storyline). The appending[] context holds the in-order
//     plotpoint summaries of every existing chapter; for the most recent
//     chapters that have been expanded, their latest expanded prose replaces
//     the summary so the model continues from actual text (same pattern as
//     the fork's priming pass, generation-fork-story.ts:199-215).
//   - It is asked for plotlines of exactly chapterCount NEW chapters,
//     numbered existingCount+1 .. existingCount+chapterCount.
//   - On success the results are APPENDED to plotpoint.json after the current
//     chapter list (10 existing + 3 appended = 13 chapters), chapter numbers
//     are renumbered sequentially, chapterCount becomes the new total, and
//     plotpoint.md gains the new entries. The original stories fields
//     (storyline/chapterCompleted/status/createdAt) are untouched; legacy
//     overlong storyName values use the safe storyId fallback.
//   - No chapter-XXX.json payload is written here. Payloads are owned by
//     each chapter's own expansion (PATCH expandChapterIndex,
//     generation-update-chapter.ts), which writes its skeleton at expansion
//     time with the context rebuilt from plotpoint.json + on-disk revisions
//     (buildExpansionContext, story-utils.ts). Pre-writing skeletons here
//     raced chapter expansions of the SAME indices (append rewrites
//     plotpoint.json, making the new chapters expandable while the append
//     job still runs) — a blind writeChapterPayload would wipe any revision
//     an expansion had already finalized. Plotlines and chapter payloads now
//     touch disjoint files.
//   - On LLM validation failure NOTHING is written — the story state is left
//     untouched and the error is logged by the fire-and-forget caller.
// ---------------------------------------------------------------------------

import fs from 'node:fs';
import path from 'node:path';
import { Type } from '@sinclair/typebox';
import {
    DATABASE_BASE_DIR,
    MIN_PLOTPOINTS_PER_CHAPTER,
    PREVIOUS_EXPANDED_CHAPTERS,
    STORY_REQUEST_MESSAGE
} from './generation-config';
import {
    buildAppendingFromChapters,
    callStructured,
    createStoryClient,
    readChapterPayload,
    resolveStoryClientModel
} from './story-utils';
// Abort signal from the job registry — a user-requested Terminate (PATCH
// abortJob) must stop this background flow at its next checkpoint boundary.
import { isStoryAborted } from './generation-job-registry';
import { isTitleTooLong, MAX_TITLE_LENGTH, safeChapterTitle, safeStoryName } from '../../../titleValidation';

export type AppendStoryChaptersOptions = {
    storyId: string;
    // How many NEW chapters to append (added on top of the existing count).
    chapterCount: number;
    // Optional free-form author notes from the append dialog — injected into
    // the plotline request so the model steers the new plotlines.
    notes?: string;
    root: string;
    // Optional per-request LLM client id (validated by parseClientId in the
    // create-new-story handler before appendStoryChapters is invoked).
    clientId?: string;
};

/**
 * Synchronously validate that a story can be appended to. Throws an Error
 * whose message is user-facing (surfaced as the handler's 400 body).
 * Returns the resolved database dir + parsed plotpoint.json meta on success.
 */
export const validateAppendableStory = (projectRoot: string, storyId: string): {
    databaseDir: string;
    meta: Record<string, any>;
} => {
    const databaseDir = path.join(projectRoot, DATABASE_BASE_DIR, storyId);
    if (!fs.existsSync(databaseDir)) {
        throw new Error(`Story '${storyId}' not found`);
    }
    const plotpointPath = path.join(databaseDir, 'plotpoint.json');
    if (!fs.existsSync(plotpointPath)) {
        throw new Error(`Story '${storyId}' has no plotpoint.json`);
    }
    let meta: Record<string, any>;
    try {
        meta = JSON.parse(fs.readFileSync(plotpointPath, 'utf-8'));
    } catch {
        throw new Error(`Story '${storyId}' has a corrupted plotpoint.json`);
    }
    // The LLM is primed with the stored storyline — without one there is no
    // story to continue.
    if (!meta?.storyline || typeof meta.storyline !== 'string' || meta.storyline.length === 0) {
        throw new Error(`Story '${storyId}' has no storyline to continue from`);
    }
    if (!Array.isArray(meta.chapters) || meta.chapters.length === 0) {
        throw new Error(`Story '${storyId}' has no chapters to append to`);
    }
    // Every existing chapter needs plotpoints — the appending[] context and
    // the all-chapter summary snapshots are built from them, and one empty
    // chapter would leave the LLM with a broken outline to continue from.
    for (const ch of meta.chapters) {
        if (!Array.isArray(ch?.plotpoints) || ch.plotpoints.length === 0) {
            throw new Error(`Story '${storyId}' has a chapter without plotpoints`);
        }
    }
    return { databaseDir, meta };
};

/**
 * Append plotlines for chapterCount new chapters to an existing story.
 * Runs in the background (fire-and-forget) — the handler returns 200 as soon
 * as validation passes; the dashboard's GET polling picks the new chapters up
 * as soon as plotpoint.json is rewritten.
 */
export const appendStoryChapters = async (options: AppendStoryChaptersOptions) => {
    const { storyId, chapterCount, notes, root: projectRoot, clientId } = options;

    // Synchronous guard — the handler already validated, but re-check so a
    // story deleted between handler validation and background start fails fast.
    const { databaseDir, meta } = validateAppendableStory(projectRoot, storyId);
    const storyline = meta.storyline;
    // Sanitize legacy titles in memory for context and any successful append
    // write. A generated-title failure still throws before touching disk, so
    // the original plotpoint files remain byte-identical.
    const existingChapters: Array<{ number: string; title: string; plotpoints: string[]; model?: string }> =
        meta.chapters.map((chapter: any, index: number) => ({
            ...chapter,
            title: safeChapterTitle(chapter?.title, chapter?.number || index + 1)
        }));
    const legacyTitlesSanitized = existingChapters.some(
        (chapter, index) => chapter.title !== meta.chapters[index]?.title
    );
    const existingCount = existingChapters.length;

    // Read-only path into the chapter folder — the priming pass below reads
    // existing payloads' revisions to substitute expanded prose for summaries.
    // This flow never WRITES chapter payloads (expansion owns them).
    const chapterDir = path.join(databaseDir, 'chapter');

    // The story dir can be deleted mid-LLM-call (user deletes from the list);
    // guard every post-call write with this, matching generateStory's contract.
    // A user-requested job termination (PATCH abortJob) is equally terminal:
    // the throw unwinds this background flow and retires its registry entry.
    const assertStoryExists = () => {
        // Abort check FIRST — a pending termination wins over folder state.
        if (isStoryAborted(storyId)) {
            throw new Error(`Story append aborted by user request — storyId: ${storyId}`);
        }
        if (!fs.existsSync(databaseDir)) {
            throw new Error(`Story folder deleted — aborting append for storyId: ${storyId}`);
        }
    };

    // ── Prime the LLM client ──────────────────────────────────────────────
    // createStoryClient() seeds the system instructions + opening exchange;
    // then the story request + storyline, exactly like generateStory
    // (generation-create-new-story.ts:320-321) and forkStory (:176-180).
    const client = createStoryClient(clientId);
    const model = resolveStoryClientModel(client, clientId);
    client.user(STORY_REQUEST_MESSAGE);
    client.assistant(storyline);

    // In-order plotpoint summaries of the existing chapters. validateAppendableStory
    // guarantees every chapter has plotpoints, so buildAppendingFromChapters
    // returns exactly existingCount entries with indices aligned to chapters[].
    const appending = buildAppendingFromChapters(existingChapters);

    // Mirror the fork's priming pass (generation-fork-story.ts:199-215): for
    // the most recent PREVIOUS_EXPANDED_CHAPTERS chapters that have expanded
    // prose, replace their summaries with the latest revision content so the
    // model continues from actual text, not just plotpoints.
    for (let i = Math.max(0, existingCount - PREVIOUS_EXPANDED_CHAPTERS); i < existingCount; i++) {
        const payload = readChapterPayload(chapterDir, i);
        const revisions = Array.isArray(payload?.revisions) ? (payload!.revisions as any[]) : [];
        for (let r = revisions.length - 1; r >= 0; r--) {
            const rev = revisions[r];
            if (rev && typeof rev.content === 'string' && rev.content.length > 0) {
                const storedChapterNumber = String(payload!.chapterNumber || existingChapters[i]?.number || i + 1);
                const chapterTitle = safeChapterTitle(
                    payload!.title ?? `Chapter ${storedChapterNumber}`,
                    storedChapterNumber
                );
                appending[i] = `## ${chapterTitle}\n\n${rev.content}`;
                break;
            }
        }
    }

    // ── Request the NEW plotlines ─────────────────────────────────────────
    // The prompt states exactly how many chapters to produce and that earlier
    // chapters must not be revisited — the LLM's returned `number` fields are
    // therefore ignored and chapters are renumbered here deterministically.
    const request = [
        `> The story so far contains ${existingCount} finished chapters, summarized in order above.`,
        `> Continue the story: submit me the detailed plotpoints of the NEXT ${chapterCount} new chapters. They become chapters ${existingCount + 1} to ${existingCount + chapterCount}.`,
        '> The plotpoint must includes all the important dialogues',
        `> There must be at least ${MIN_PLOTPOINTS_PER_CHAPTER} plotpoints per chapter`,
        '> Must clearly outlines how each chapter starts, and how each chapter ends',
        '> Do NOT re-summarize, revise or renumber the earlier chapters.',
        // Optional author notes from the append dialog — steer the new plotlines.
        ...(notes ? [notes] : [])
    ].join('\n');

    // Single structured call. Stall/retry plumbing deliberately stays in the
    // create path (generation-create-new-story.ts) — a failed append leaves
    // the story untouched, and the user can simply re-open the dialog.
    let result: any;
    try {
        result = await callStructured(client, {
            request,
            response: Type.Object({
                chapters: Type.Array(
                    Type.Object({
                        number: Type.String({ description: 'the chapter number' }),
                        title: Type.String({
                            maxLength: MAX_TITLE_LENGTH,
                            description: 'the title of the chapter'
                        }),
                        plotpoints: Type.Array(Type.String(), { description: 'the detailed plotpoints of the chapter' })
                    }),
                    { description: 'a list of NEW chapter plotpoints to append' }
                )
            })
        });
    } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        const normalizedReason = reason.toLowerCase();
        if (
            reason.includes(String(MAX_TITLE_LENGTH)) &&
            (normalizedReason.includes('title') || normalizedReason.includes('maxlength') || normalizedReason.includes('length'))
        ) {
            throw new Error(`append: chapter title must be ${MAX_TITLE_LENGTH} characters or fewer`);
        }
        throw err;
    }

    // callStructured resolves { response: { chapters } } (both client.format
    // and client.structure share that envelope — see the destructuring in
    // generateStory, generation-create-new-story.ts:502). Guard against a
    // malformed payload whose response lacks a chapters array.
    const responseChapters: unknown = (result as any)?.response?.chapters;
    const generatedChapters: Array<{ number: string; title: string; plotpoints: string[] }> = Array.isArray(responseChapters)
        ? responseChapters.map((ch: any) => ({
              number: String(ch?.number ?? ''),
              title: String(ch?.title ?? ''),
              plotpoints: Array.isArray(ch?.plotpoints) ? ch.plotpoints : []
          }))
        : [];

    // Mocks and non-validating clients bypass TypeBox, so enforce the schema's
    // title limit explicitly before count validation, the empty-title fallback,
    // or any write. An overlong title always has a clear validation error.
    if (generatedChapters.some((chapter) => isTitleTooLong(chapter.title))) {
        throw new Error(`append: chapter title must be ${MAX_TITLE_LENGTH} characters or fewer`);
    }

    // Terminal validation: the exact requested count AND at least one
    // plotpoint per chapter. On failure NOTHING is written — the throw is
    // caught by the fire-and-forget caller in the handler.
    if (generatedChapters.length !== chapterCount || generatedChapters.some((ch) => ch.plotpoints.length === 0)) {
        throw new Error(
            `Append failed for story '${storyId}': LLM returned ${generatedChapters.length}/${chapterCount} chapters ` +
                `with usable plotpoints`
        );
    }

    assertStoryExists();

    // ── Renumber + append ─────────────────────────────────────────────────
    // Deterministic numbering regardless of whatever `number` the LLM echoed.
    const appendedChapters = generatedChapters.map((ch, i) => ({
        number: String(existingCount + i + 1),
        title: safeChapterTitle(ch.title || `Chapter ${existingCount + i + 1}`, existingCount + i + 1),
        plotpoints: ch.plotpoints,
        // Only newly generated chapters receive this operation's model;
        // existingChapters are spread through untouched below.
        model
    }));
    const allChapters = [...existingChapters, ...appendedChapters];
    const totalChapterCount = existingCount + chapterCount;

    // Rewrite plotpoint.json — the single source of truth. Spreading `meta`
    // preserves storyline/chapterCompleted/status/validation/createdAt and
    // sanitizes any legacy storyName; only the chapter list/count change.
    const plotpointJsonPath = path.join(databaseDir, 'plotpoint.json');
    const updatedMeta = {
        ...meta,
        storyId,
        ...(meta.storyName ? { storyName: safeStoryName(meta.storyName, storyId) } : {}),
        chapters: allChapters,
        chapterCount: totalChapterCount
    };
    fs.writeFileSync(plotpointJsonPath, JSON.stringify(updatedMeta, null, 2), 'utf-8');
    console.log(`[APPEND] plotpoint.json updated for story '${storyId}' (${existingCount} + ${chapterCount} = ${totalChapterCount} chapters)`);

    // Append the new entries to plotpoint.md (filesystem viewing only — the
    // API reads plotpoint.json; generation-get-story-data.ts).
    const plotpointMdPath = path.join(databaseDir, 'plotpoint.md');
    const mdEntries = appendedChapters
        .map((ch) => `> ${ch.number}: ${ch.title}\n\n${ch.plotpoints.map((p) => `- ${p}`).join('\n')}`)
        .join('\n\n---\n\n');
    const storedMd = fs.existsSync(plotpointMdPath) ? fs.readFileSync(plotpointMdPath, 'utf-8') : '';
    // A markdown-only legacy title can exist even when plotpoint.json is valid.
    // Detect overlong `> number: title` lines and rebuild from safe chapters;
    // otherwise preserve the existing mirror byte-for-byte.
    const hasOverlongMdTitle = storedMd.split(/\r?\n/).some((line) => {
        const match = /^>\s*[^:]+:\s*(.*)$/.exec(line);
        return Boolean(match && isTitleTooLong(match[1]));
    });
    const existingMd = legacyTitlesSanitized || hasOverlongMdTitle
        ? existingChapters
              .map((ch) => `> ${ch.number}: ${ch.title}\n\n${ch.plotpoints.map((p) => `- ${p}`).join('\n')}`)
              .join('\n\n---\n\n')
        : storedMd;
    fs.writeFileSync(plotpointMdPath, existingMd ? `${existingMd}\n\n---\n\n${mdEntries}` : mdEntries, 'utf-8');

    // ── Done ──────────────────────────────────────────────────────────────
    // NO chapter-XXX.json skeleton payloads are written. Each new chapter's
    // payload is created by its own PATCH expandChapterIndex expansion
    // (generation-update-chapter.ts), which rebuilds the LLM context from
    // plotpoint.json + on-disk revisions (buildExpansionContext,
    // story-utils.ts). The pre-written skeletons this flow used to create
    // raced chapter expansions: the plotpoint.json rewrite above makes the
    // new chapters expandable immediately, and a blind writeChapterPayload
    // would wipe any revision an expansion had already finalized. Chapter
    // payloads belong exclusively to the expansion flow.
    console.log(`[APPEND] Story '${storyId}' extended with ${chapterCount} new plotline chapters (no expansion performed)`);
};