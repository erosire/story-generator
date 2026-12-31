// ---------------------------------------------------------------------------
// PATCH handler — updates story metadata, re-expands a chapter, rewrites
// a chapter with user-provided context, deletes a chapter's expanded
// content, or removes a chapter entirely.
//
// The handler accepts:
//   - storyName (string): update story metadata in plotpoint.json
//   - expandChapterIndex (number): trigger chapter re-expansion (chain)
//   - rewriteChapter (number) + rewriteContext (string): rewrite a single
//     chapter using the full story summary context + user instructions
//   - deleteChapterIndex (number) + deleteChapterRevisionIndex (number,
//     optional): remove a single revision from a chapter's revisions[].
//     Absent deleteChapterRevisionIndex → the LATEST revision is removed.
//     When the deleted revision was the chapter's last, the chapter returns
//     to plotlines-only (markdown removed, context preserved) so it can be
//     expanded again.
//   - removeChapterIndex (number): remove the chapter ENTIRELY — its
//     plotpoint.json entry, its chapter-XXX.json/.md files (including every
//     revision), and renumbers the chapters after it to fill the gap.
//   - abortJob (true): TERMINATE every active background job for this story
//     (create/fork/append/resume/expand/rewrite) — the dashboard Terminate
//     button. Marks the story aborted in the job registry; the marked
//     background flow(s) throw at their next checkpoint boundary and retire
//     through .finally(releaseStoryJob). Registry-only: no LLM work, no file
//     I/O, mutually exclusive with every chapter operation above (the abort
//     branch returns before those are evaluated).
//
// Only one of expandChapterIndex, rewriteChapterIndex, deleteChapterIndex, or
// removeChapterIndex may be provided per request.
// When both expandChapterIndex and storyName are provided, metadata is updated
// first, then re-expansion starts in the background.
// ---------------------------------------------------------------------------

import fs from 'node:fs';
import path from 'node:path';
import { asHandlerMethod } from '@underload/service';
import {
    ensureClients,
    MIN_WORDS_PER_CHAPTER,
    parseClientId,
    TARGET_WORD_COUNT_PROMPT
} from './generation-config';
import {
    buildExpandRequest,
    buildExpansionContext,
    buildStoryChapterTitleReplacements,
    countChapterWords,
    createStoryClient,
    decrementPlotpointChapterCompleted,
    expandChapter,
    isChapterRevisionFinalized,
    readChapterPayload,
    readPlotpointData,
    remapExpansionOperations,
    resolveStoryClientModel,
    resolveStoryboardDir,
    touchStoryLastUpdated,
    writeChapterFiles,
    writeChapterPayload
} from './story-utils';
import { isStoryAborted, releaseStoryJob, requestStoryAbort, trackStoryJob } from './generation-job-registry';
import {
    isTitleTooLong,
    MAX_TITLE_LENGTH,
    replaceChapterTitleMap,
    safeChapterTitle,
    safeStoryName,
    sanitizeChapterMarkdown,
    sanitizeChapterTitleFields
} from '../../../titleValidation';

// Sanitize a chapter payload's title and the exact legacy title occurrences in
// its reusable request/context. The caller supplies the stored chapter number
// so non-sequential legacy chapters get the correct Chapter N fallback.
const sanitizePayloadTitleAndContext = (
    payload: Record<string, any>,
    chapterNumber: string | number,
    replacements: ReadonlyMap<string, string>
): { previousTitle: unknown; safeTitle: string } => {
    const previousTitle = payload.title;
    const safeTitle = safeChapterTitle(previousTitle, chapterNumber) as string;
    payload.title = safeTitle;
    if (payload.context && typeof payload.context === 'object') {
        payload.context.request = replaceChapterTitleMap(payload.context.request, replacements);
        if (Array.isArray(payload.context.appending)) {
            payload.context.appending = payload.context.appending.map((entry: unknown) =>
                replaceChapterTitleMap(entry, replacements)
            );
        }
    }
    // Also cover legacy nested result/expansion/history title fields while
    // preserving all non-title content.
    sanitizeChapterTitleFields(payload, chapterNumber);
    return { previousTitle, safeTitle };
};

export const generationUpdateChapter = asHandlerMethod(async (_, parameters, variables) => {
    const { path: pathParams, body } = parameters;

    const storyId = pathParams.storyId;

    if (!storyId) {
        return {
            status: 400,
            response: { error: 'storyId is required' }
        };
    }

    // Reject an overlong manual title before any metadata, chapter operation,
    // or abort work can mutate plotpoint.json. Non-string and empty values keep
    // their existing handling below.
    if (typeof body.storyName === 'string' && isTitleTooLong(body.storyName)) {
        return {
            status: 400,
            response: { error: `storyName must be ${MAX_TITLE_LENGTH} characters or fewer` }
        };
    }

    // Resolve the shared database root before the abort branch as well: abort
    // is a synchronous story update and needs the same plotpoint location as
    // the later chapter operations.
    const projectRoot = variables.root;
    const databaseDir = resolveStoryboardDir(projectRoot, storyId);
    const chapterDir = path.join(databaseDir, 'chapter');

    // ── Abort-job branch (the dashboard's Terminate button) ──────────────
    // body.abortJob === true requests termination of every active background
    // job for this story (create/fork/append/resume exclusive jobs and
    // tracked expand/rewrite jobs alike). This is a registry operation plus a
    // mtime-only plotpoint touch; plotpoint JSON content is not rewritten and
    // no clientId is involved (abort does no LLM work). The marked flows throw
    // at their NEXT checkpoint boundary
    // (assertStoryExists-style guards) and retire themselves through the
    // standard .finally(releaseStoryJob) — an LLM call already in flight is
    // not cut mid-stream, the abort lands at the next chapter boundary.
    // aborted: 0 → nothing was running (the job likely finished between the
    // UI's list sync and this click) — reported so the client doesn't claim
    // a termination that never happened.
    if (body.abortJob === true) {
        const aborted = requestStoryAbort(storyId, databaseDir);
        console.log(
            aborted > 0
                ? `[PATCH] Abort requested for story '${storyId}' — ${aborted} active job(s) will terminate at their next checkpoint`
                : `[PATCH] Abort requested for story '${storyId}' — no active job found`
        );
        return {
            status: 200,
            response: {
                storyId,
                abortJob: true,
                aborted,
                message:
                    aborted > 0
                        ? `Abort requested — ${aborted} active job(s) will stop at their next checkpoint`
                        : 'No active background job for this story'
            }
        };
    }

    // ── Validate the per-request LLM clientId (optional) ──────────────────
    // Same contract as generation-create-new-story.ts: explicit non-string or
    // unknown clientId values are a 400; absent clientId is legal and the
    // background re-expansion/rewrite falls back to the default client. The
    // value is never persisted in plotpoint.json — it only selects the LLM
    // client for whatever this PATCH triggers.
    // ensureClients() first (same reasoning as the create handler): CLIENTS
    // is keyed by the provider's CURRENT model ids, so validation must see
    // the fetched list. Cached promise; provider failure degrades to the
    // static 'local/basalt' default instead of throwing.
    await ensureClients();
    const clientIdCheck = parseClientId(body.clientId);
    if (clientIdCheck.error) {
        return {
            status: 400,
            response: { error: clientIdCheck.error }
        };
    }
    const clientId = clientIdCheck.clientId;

    // Verify the story exists
    if (!fs.existsSync(databaseDir)) {
        return {
            status: 404,
            response: { error: `Story '${storyId}' not found` }
        };
    }

    // Read story metadata from plotpoint.json (single source of truth)
    const plotpointJsonPath = path.join(databaseDir, 'plotpoint.json');
    if (!fs.existsSync(plotpointJsonPath)) {
        return {
            status: 404,
            response: { error: `Story '${storyId}' has no plotpoint.json metadata` }
        };
    }

    let plotpointData: Record<string, any>;
    try {
        plotpointData = JSON.parse(fs.readFileSync(plotpointJsonPath, 'utf-8'));
    } catch {
        return {
            status: 500,
            response: { error: `Story '${storyId}' has corrupted plotpoint.json` }
        };
    }

    // Retain raw legacy titles solely for exact context replacements while
    // sanitizing the in-memory plotpoint copy used by subsequent writes.
    const legacyPlotpointTitles: unknown[] = Array.isArray(plotpointData.chapters)
        ? plotpointData.chapters.map((chapter: any) => chapter?.title)
        : [];

    // Any later metadata/chapter write must not carry forward legacy overlong
    // names. Valid and empty values remain untouched; reads still do not write.
    if (plotpointData.storyName) {
        plotpointData.storyName = safeStoryName(plotpointData.storyName, storyId);
    }
    if (Array.isArray(plotpointData.chapters)) {
        plotpointData.chapters = plotpointData.chapters.map((chapter: any, index: number) => ({
            ...chapter,
            title: safeChapterTitle(chapter?.title, chapter?.number || index + 1)
        }));
    }

    // Build one story-wide, unambiguous replacement map before any chapter
    // files are renamed or rewritten. Removal fallbacks use post-removal numbers.
    const titleReplacements = buildStoryChapterTitleReplacements(
        databaseDir,
        chapterDir,
        typeof body.removeChapterIndex === 'number' ? body.removeChapterIndex : undefined
    );

    // ── Handle story metadata updates ─────────────────────────────────────
    // Accept storyName and any other writable metadata fields.
    const updatedMeta: Record<string, any> = {};
    if (body.storyName !== undefined && typeof body.storyName === 'string' && body.storyName.length > 0) {
        plotpointData.storyName = body.storyName;
        updatedMeta.storyName = body.storyName;
    }

    // Persist metadata changes to plotpoint.json
    if (Object.keys(updatedMeta).length > 0) {
        fs.writeFileSync(plotpointJsonPath, JSON.stringify(plotpointData, null, 2), 'utf-8');
        console.log(`[PATCH] Updated story '${storyId}' metadata:`, updatedMeta);
    }

    // ── Chapter operation fields ──────────────────────────────────────────
    const expandChapterIndex = typeof body.expandChapterIndex === 'number' ? body.expandChapterIndex : undefined;
    const rewriteChapterIndex = typeof body.rewriteChapter === 'number' ? body.rewriteChapter : undefined;
    const rewriteContext = typeof body.rewriteContext === 'string' ? body.rewriteContext : undefined;
    const rewriteRevisionIndex = typeof body.rewriteRevisionIndex === 'number' ? body.rewriteRevisionIndex : undefined;
    const deleteChapterIndex = typeof body.deleteChapterIndex === 'number' ? body.deleteChapterIndex : undefined;
    const deleteChapterRevisionIndex =
        typeof body.deleteChapterRevisionIndex === 'number' ? body.deleteChapterRevisionIndex : undefined;
    const removeChapterIndex = typeof body.removeChapterIndex === 'number' ? body.removeChapterIndex : undefined;

    // Mutually exclusive: expandChapterIndex / rewriteChapter / deleteChapterIndex /
    // removeChapterIndex each drive a distinct chapter operation — only one may
    // run per request.
    const exclusiveOpCount = [
        expandChapterIndex !== undefined,
        rewriteChapterIndex !== undefined,
        deleteChapterIndex !== undefined,
        removeChapterIndex !== undefined
    ].filter(Boolean).length;
    if (exclusiveOpCount > 1) {
        return {
            status: 400,
            response: {
                error: 'Only one of expandChapterIndex, rewriteChapter, deleteChapterIndex, or removeChapterIndex may be provided per request.'
            }
        };
    }

    // deleteChapterRevisionIndex only makes sense alongside deleteChapterIndex.
    if (deleteChapterRevisionIndex !== undefined && deleteChapterIndex === undefined) {
        return {
            status: 400,
            response: { error: 'deleteChapterRevisionIndex requires deleteChapterIndex' }
        };
    }

    // rewriteChapter requires rewriteContext
    if (rewriteChapterIndex !== undefined && (!rewriteContext || rewriteContext.length === 0)) {
        return {
            status: 400,
            response: { error: 'rewriteContext is required when rewriteChapter is provided' }
        };
    }

    if (
        expandChapterIndex === undefined &&
        rewriteChapterIndex === undefined &&
        deleteChapterIndex === undefined &&
        removeChapterIndex === undefined &&
        Object.keys(updatedMeta).length === 0
    ) {
        return {
            status: 400,
            response: {
                error: 'No valid update fields provided. Supported: storyName (string), expandChapterIndex (number), rewriteChapter (number) + rewriteContext (string), deleteChapterIndex (number), removeChapterIndex (number)'
            }
        };
    }

    // If only metadata was updated, return success immediately
    if (
        expandChapterIndex === undefined &&
        rewriteChapterIndex === undefined &&
        deleteChapterIndex === undefined &&
        removeChapterIndex === undefined
    ) {
        return {
            status: 200,
            response: {
                storyId,
                ...updatedMeta,
                message: 'Story metadata updated'
            }
        };
    }

    // ── Extract story metadata (needed by both re-expand and rewrite) ─────
    const storyMeta = {
        storyId: plotpointData.storyId,
        storyline: plotpointData.storyline ?? '',
        chapterCount: plotpointData.chapterCount ?? 0,
        createdAt: plotpointData.createdAt ?? ''
    };

    // ── Handle chapter revision deletion ────────────────────────────────
    // Synchronous (unlike expand/rewrite): removes ONE revision from the
    // chapter's revisions[] — the revision currently selected in the UI
    // (deleteChapterRevisionIndex), or the LATEST revision when the field is
    // absent. Only when the deleted revision was the chapter's LAST does the
    // chapter return to plotlines-only (markdown removed, chapterCompleted
    // decremented); with revisions remaining the chapter stays expanded.
    //
    // Markdown mirror handling (chapter-XXX.md exists for filesystem viewing
    // only — the API never reads it):
    //   - revisions emptied           → remove the .md entirely
    //   - the latest revision deleted → rewrite the .md with the new latest
    //   - an older revision deleted   → .md untouched (it mirrors the latest)
    //
    // The payload's context.appending + context.request are deliberately
    // preserved so PATCH expandChapterIndex can re-expand the chapter at any
    // point — deleting the only revision is what returns the chapter to a
    // plotlines-only, expandable-again state.
    //
    // Edge case: deleting while a background expansion is in flight is not
    // blocked — the progressive writer in expandChapter (story-utils.ts) would
    // repopulate revisions[] on its next flush. Same accepted trade-off as the
    // rewrite/re-expand paths, which the UI also fires blind.
    if (deleteChapterIndex !== undefined) {
        if (deleteChapterIndex < 0) {
            return {
                status: 400,
                response: { error: 'deleteChapterIndex must be a non-negative integer' }
            };
        }

        if (deleteChapterRevisionIndex !== undefined && deleteChapterRevisionIndex < 0) {
            return {
                status: 400,
                response: { error: 'deleteChapterRevisionIndex must be a non-negative integer' }
            };
        }

        const deletePayload = readChapterPayload(chapterDir, deleteChapterIndex);

        if (!deletePayload) {
            return {
                status: 404,
                response: { error: `Chapter ${deleteChapterIndex} not found for story '${storyId}'` }
            };
        }

        const deleteChapterNumber = ((deletePayload as any).chapterNumber || String(deleteChapterIndex + 1)) as string;
        const { previousTitle: deletePreviousTitle, safeTitle: deleteChapterTitle } = sanitizePayloadTitleAndContext(
            deletePayload,
            deleteChapterNumber || String(deleteChapterIndex + 1),
            titleReplacements
        );
        const existingRevisions: Array<{ content: string; wordCount?: number; generationTimeMs?: number }> =
            Array.isArray((deletePayload as any).revisions) ? (deletePayload as any).revisions : [];

        if (existingRevisions.length === 0) {
            return {
                status: 400,
                response: { error: `Chapter ${deleteChapterIndex} has no revisions to delete` }
            };
        }

        // Target: the explicitly selected revision, or the latest one when the
        // caller passes no revision index.
        const targetRevisionIndex = deleteChapterRevisionIndex ?? existingRevisions.length - 1;

        if (targetRevisionIndex >= existingRevisions.length) {
            return {
                status: 400,
                response: {
                    error: `Revision ${targetRevisionIndex} does not exist on chapter ${deleteChapterIndex} (chapter has ${existingRevisions.length} revision${existingRevisions.length === 1 ? '' : 's'})`
                }
            };
        }

        // Whether the deleted revision was the latest — decides the .md rewrite.
        // Whether the chapter was complete BEFORE the deletion — gates the
        // chapterCompleted decrement (mirrors the wasPreviouslyComplete gate in
        // writeChapterFiles). Missing timing is legacy-finalized; explicit zero
        // remains an incomplete streaming placeholder.
        const wasLatest = targetRevisionIndex === existingRevisions.length - 1;
        const wasComplete = existingRevisions.some(isChapterRevisionFinalized);

        const paddedDelete = String(deleteChapterIndex + 1).padStart(3, '0');
        const deleteJsonPath = path.join(chapterDir, `chapter-${paddedDelete}.json`);
        // Keep every in-flight operation's numeric ownership aligned with the
        // revision array before deleting an earlier entry.
        remapExpansionOperations(deleteJsonPath, targetRevisionIndex);
        existingRevisions.splice(targetRevisionIndex, 1);
        (deletePayload as any).revisions = existingRevisions;
        fs.writeFileSync(deleteJsonPath, JSON.stringify(deletePayload, null, 2), 'utf-8');

        const deleteMdPath = path.join(chapterDir, `chapter-${paddedDelete}.md`);
        if (existingRevisions.length === 0) {
            // No content left — remove the mirror entirely.
            if (fs.existsSync(deleteMdPath)) {
                fs.rmSync(deleteMdPath);
            }
        } else if (wasLatest && fs.existsSync(deleteMdPath)) {
            // The deleted revision was the mirrored one — rewrite the .md with
            // the new latest revision. Per-revision titles are not stored
            // (revisions carry content/wordCount/generationTimeMs only), so
            // the payload's title is the best heading available.
            const newLatest = existingRevisions[existingRevisions.length - 1];
            fs.writeFileSync(deleteMdPath, `## ${deleteChapterTitle}\n\n${newLatest.content}`, 'utf-8');
        } else if (fs.existsSync(deleteMdPath)) {
            // Deleting an older revision normally leaves the mirror body
            // untouched, but its heading still needs legacy-title safety.
            const markdown = fs.readFileSync(deleteMdPath, 'utf-8');
            const safeMarkdown = sanitizeChapterMarkdown(
                markdown,
                deleteChapterNumber || String(deleteChapterIndex + 1),
                deletePreviousTitle,
                deleteChapterTitle
            );
            if (safeMarkdown !== markdown) fs.writeFileSync(deleteMdPath, safeMarkdown, 'utf-8');
        }

        // Only when the revision array empties does the chapter drop out of
        // "complete" — otherwise it remains expanded and the counter stands.
        if (existingRevisions.length === 0 && wasComplete) {
            decrementPlotpointChapterCompleted(databaseDir);
        }
        // Revision deletion writes only chapter JSON when other revisions
        // remain, so explicitly advance the story's mtime in either case.
        touchStoryLastUpdated(databaseDir);

        console.log(
            `[PATCH] Deleted chapter ${deleteChapterIndex} revision ${targetRevisionIndex} for story '${storyId}' (remaining: ${existingRevisions.length})`
        );

        return {
            status: 200,
            response: {
                storyId,
                ...updatedMeta,
                deleteChapterIndex,
                deleteChapterRevisionIndex: targetRevisionIndex,
                chapterNumber: deleteChapterNumber,
                title: deleteChapterTitle,
                revisionsRemaining: existingRevisions.length,
                message:
                    existingRevisions.length === 0
                        ? `Chapter ${deleteChapterIndex} revision ${targetRevisionIndex} deleted — the chapter is plotlines only and can be expanded again`
                        : `Chapter ${deleteChapterIndex} revision ${targetRevisionIndex} deleted`
            }
        };
    }

    // ── Handle full chapter removal ──────────────────────────────────────
    // Synchronous (no LLM work). Removes the chapter ENTIRELY — the opposite
    // of deleteChapterIndex, which only strips one revision and keeps the
    // chapter (and its plotpoints/context) for re-expansion:
    //   1. plotpoint.json — the chapter entry is spliced out of chapters[],
    //      every later entry is renumbered (number = position + 1),
    //      chapterCount drops by one, and chapterCompleted drops when the
    //      removed chapter carried finalized revisions.
    //   2. chapter/ files — the removed chapter's chapter-XXX.json/.md are
    //      deleted, and every later chapter's files are renamed down one slot
    //      (chapter-003 → chapter-002, ...) with their payload metadata
    //      updated to match (chapterIndex, chapterNumber, chapterCount).
    //      Renames run in ASCENDING order: each destination slot was vacated
    //      either by the deletion (first step) or by the previous rename.
    //   3. context.appending — each shifted payload's appending[] has the
    //      removed chapter's summary entry spliced out so positions stay
    //      aligned with the new chapter indices (appending[i] ↔ chapter i,
    //      see buildAppendingFromChapters in story-utils.ts).
    //
    // Re-expansion of any surviving chapter keeps working: its payload
    // (context.appending + context.request) travels with the renamed file.
    //
    // Edge case: removing while a background expansion is in flight is not
    // blocked — same accepted trade-off as the delete/rewrite paths, which
    // the UI also fires blind. A chain expansion (reExpandChapter) stops on
    // its next assertStoryExists/missing-payload check.
    if (removeChapterIndex !== undefined) {
        if (removeChapterIndex < 0) {
            return {
                status: 400,
                response: { error: 'removeChapterIndex must be a non-negative integer' }
            };
        }

        const chapters = Array.isArray(plotpointData.chapters) ? plotpointData.chapters : [];

        if (removeChapterIndex >= chapters.length) {
            return {
                status: 404,
                response: { error: `Chapter ${removeChapterIndex} not found for story '${storyId}'` }
            };
        }

        // Capture the removed chapter's identity for the response BEFORE the splice.
        const removedChapter = chapters[removeChapterIndex];
        const removedChapterNumber = removedChapter?.number || removeChapterIndex + 1;
        const removedTitle =
            typeof removedChapter?.title === 'string' && removedChapter.title.length > 0
                ? safeChapterTitle(removedChapter.title, removedChapterNumber)
                : `Chapter ${removedChapterNumber}`;

        // Whether the removed chapter was "complete" (had finalized revisions)
        // — gates the chapterCompleted decrement, mirroring the wasComplete
        // rule of the deleteChapterIndex branch (the shared finalized predicate
        // accepts missing legacy timing or > 0; streaming entries carry 0).
        const removedPayload = readChapterPayload(chapterDir, removeChapterIndex);
        const removedRevisions: Array<{ generationTimeMs?: number }> = Array.isArray((removedPayload as any)?.revisions)
            ? (removedPayload as any).revisions
            : [];
        const wasComplete = removedRevisions.some(isChapterRevisionFinalized);

        const previousChapterCount = chapters.length;
        const newChapterCount = previousChapterCount - 1;

        // 1. Splice the chapter out of plotpoint.json and renumber the tail.
        chapters.splice(removeChapterIndex, 1);
        chapters.forEach((ch: any, i: number) => {
            const previousIndex = i < removeChapterIndex ? i : i + 1;
            ch.number = String(i + 1);
            // Recompute only from the raw legacy title so an overlong-title
            // fallback follows the new stored number after renumbering;
            // valid titles remain verbatim.
            ch.title = safeChapterTitle(legacyPlotpointTitles[previousIndex], ch.number);
        });
        plotpointData.chapters = chapters;
        plotpointData.chapterCount = newChapterCount;
        if (wasComplete) {
            plotpointData.chapterCompleted = Math.max(0, (plotpointData.chapterCompleted ?? 1) - 1);
        }
        fs.writeFileSync(plotpointJsonPath, JSON.stringify(plotpointData, null, 2), 'utf-8');

        // 2. Shift the chapter files down one slot.
        if (fs.existsSync(chapterDir)) {
            // Delete the removed chapter's payload + markdown mirror (every
            // revision dies with them — that is the point of this operation).
            const paddedRemoved = String(removeChapterIndex + 1).padStart(3, '0');
            for (const ext of ['json', 'md']) {
                const removedPath = path.join(chapterDir, `chapter-${paddedRemoved}.${ext}`);
                if (fs.existsSync(removedPath)) {
                    fs.rmSync(removedPath);
                }
            }

            // Rename every later chapter's files into the vacated slot. The
            // payloads are deliberately left raw until the second pass so all
            // legacy titles (including nested fields) are available to the
            // story-wide replacement map and markdown sanitizer.
            // Ascending order keeps each destination free: slot removeChapterIndex
            // was just deleted, and slot i-1 was vacated by the previous iteration.
            for (let oldIdx = removeChapterIndex + 1; oldIdx < previousChapterCount; oldIdx++) {
                const newIdx = oldIdx - 1;
                const paddedOld = String(oldIdx + 1).padStart(3, '0');
                const paddedNew = String(newIdx + 1).padStart(3, '0');
                for (const ext of ['json', 'md']) {
                    const oldPath = path.join(chapterDir, `chapter-${paddedOld}.${ext}`);
                    const newPath = path.join(chapterDir, `chapter-${paddedNew}.${ext}`);
                    if (fs.existsSync(oldPath)) fs.renameSync(oldPath, newPath);
                }
            }

            // Sanitize EVERY surviving payload and markdown mirror, not only
            // shifted files. Earlier chapters keep their slots but can still
            // carry legacy overlong titles; shifted chapters use their new
            // sequential numbers for deterministic Chapter N fallbacks.
            for (let newIdx = 0; newIdx < newChapterCount; newIdx++) {
                const oldIdx = newIdx < removeChapterIndex ? newIdx : newIdx + 1;
                const paddedNew = String(newIdx + 1).padStart(3, '0');
                const newChapterNumber = String(newIdx + 1);
                const newJsonPath = path.join(chapterDir, `chapter-${paddedNew}.json`);
                let payload: Record<string, any> | null = null;
                let previousPayloadTitle: unknown;

                if (fs.existsSync(newJsonPath)) {
                    try {
                        const parsedPayload = JSON.parse(fs.readFileSync(newJsonPath, 'utf-8')) as Record<string, any>;
                        payload = parsedPayload;
                        previousPayloadTitle = parsedPayload.title;
                        parsedPayload.chapterIndex = newIdx;
                        parsedPayload.chapterNumber = newChapterNumber;
                        parsedPayload.chapterCount = newChapterCount;
                        sanitizePayloadTitleAndContext(parsedPayload, newChapterNumber, titleReplacements);
                        if (
                            oldIdx > removeChapterIndex &&
                            parsedPayload.context &&
                            Array.isArray(parsedPayload.context.appending) &&
                            parsedPayload.context.appending.length > removeChapterIndex
                        ) {
                            // Only shifted payloads need the removed summary slot
                            // spliced; earlier payload context retains its legacy
                            // layout while receiving the same safe title mapping.
                            parsedPayload.context.appending.splice(removeChapterIndex, 1);
                        }
                        fs.writeFileSync(newJsonPath, JSON.stringify(parsedPayload, null, 2), 'utf-8');
                    } catch {
                        payload = null;
                        console.warn(
                            `[PATCH] Could not rewrite payload chapter-${paddedNew}.json for story '${storyId}' (corrupted?) — file retained without metadata update`
                        );
                    }
                }

                const newMdPath = path.join(chapterDir, `chapter-${paddedNew}.md`);
                if (fs.existsSync(newMdPath)) {
                    const markdown = fs.readFileSync(newMdPath, 'utf-8');
                    const safeMarkdown = sanitizeChapterMarkdown(
                        markdown,
                        newChapterNumber,
                        previousPayloadTitle,
                        legacyPlotpointTitles[oldIdx],
                        payload?.title,
                        chapters[newIdx]?.title
                    );
                    if (safeMarkdown !== markdown) fs.writeFileSync(newMdPath, safeMarkdown, 'utf-8');
                }
            }
        }

        // Keep an existing debugging mirror in sync with the spliced/renumbered
        // plotline, replacing any legacy overlong chapter title as well.
        const plotpointMdPath = path.join(databaseDir, 'plotpoint.md');
        if (fs.existsSync(plotpointMdPath)) {
            const plotpointContent = chapters
                .map((chapter: any, index: number) => {
                    const title = safeChapterTitle(chapter?.title, chapter?.number || index + 1);
                    const points = Array.isArray(chapter?.plotpoints)
                        ? chapter.plotpoints.map((point: string) => `- ${point}`).join('\n')
                        : '(missing)';
                    return `> ${chapter?.number || index + 1}: ${title}\n\n${points}`;
                })
                .join('\n\n---\n\n');
            fs.writeFileSync(plotpointMdPath, plotpointContent, 'utf-8');
        }

        console.log(
            `[PATCH] Removed chapter ${removeChapterIndex} ('${removedTitle}') for story '${storyId}' — ${newChapterCount} chapter(s) remain, later chapters renumbered`
        );

        return {
            status: 200,
            response: {
                storyId,
                ...updatedMeta,
                removeChapterIndex,
                title: removedTitle,
                chaptersRemaining: newChapterCount,
                message: `Chapter ${removeChapterIndex} removed — ${newChapterCount} chapter(s) remain`
            }
        };
    }

    // ── Handle chapter rewrite ────────────────────────────────────────────
    if (rewriteChapterIndex !== undefined) {
        if (rewriteChapterIndex < 0) {
            return {
                status: 400,
                response: { error: 'rewriteChapter must be a non-negative integer' }
            };
        }

        const chapterPayload = readChapterPayload(chapterDir, rewriteChapterIndex);

        if (!chapterPayload) {
            return {
                status: 404,
                response: { error: `Chapter ${rewriteChapterIndex} not found for story '${storyId}'` }
            };
        }

        const rewritePayloadContext = (chapterPayload as any).context;
        const rewritePlotpoints = (chapterPayload as any).plotpoints as string[];
        const rewriteChapterNumber = ((chapterPayload as any).chapterNumber || String(rewriteChapterIndex + 1)) as string;
        // Legacy payload titles and exact title occurrences in stored context
        // are sanitized before prompts, responses, or new writes.
        const { safeTitle: rewriteChapterTitle } = sanitizePayloadTitleAndContext(
            chapterPayload,
            rewriteChapterNumber || String(rewriteChapterIndex + 1),
            titleReplacements
        );
        const originalRequest = rewritePayloadContext?.request as string | undefined;

        if (!rewritePayloadContext || !Array.isArray(rewritePayloadContext.appending)) {
            return {
                status: 500,
                response: {
                    error: `Chapter ${rewriteChapterIndex} payload is missing context.appending. Cannot rewrite without the original conversation context.`
                }
            };
        }

        // Guard: check if story folder still exists — and whether the user
        // requested a job termination (PATCH abortJob), which is equally
        // terminal for this background rewrite.
        const assertStoryExists = () => {
            // Abort check FIRST — a pending termination wins over folder state.
            if (isStoryAborted(storyId)) {
                throw new Error(`Chapter rewrite aborted by user request — storyId: ${storyId}`);
            }
            if (!fs.existsSync(databaseDir)) {
                throw new Error(`Story folder deleted — aborting rewrite for storyId: ${storyId}`);
            }
        };

        // Build the context appending array. When a specific revision is selected
        // (rewriteRevisionIndex), replace the chapter's own entry in the context
        // with that revision's content so the LLM sees the version the user is
        // actively viewing — not whatever was last written to context.appending.
        let rewriteAppending = [...rewritePayloadContext.appending];
        if (typeof rewriteRevisionIndex === 'number' && rewriteRevisionIndex >= 0) {
            const revisions = (chapterPayload as any).revisions;
            if (Array.isArray(revisions) && rewriteRevisionIndex < revisions.length) {
                const selectedRevision = revisions[rewriteRevisionIndex];
                if (
                    selectedRevision &&
                    typeof selectedRevision.content === 'string' &&
                    selectedRevision.content.length > 0
                ) {
                    const revisionEntry = `## ${rewriteChapterTitle}\n\n${selectedRevision.content}`;
                    // Replace the chapter's entry at its own index in the context
                    if (rewriteChapterIndex < rewriteAppending.length) {
                        rewriteAppending[rewriteChapterIndex] = revisionEntry;
                    } else {
                        // Edge case: appending is shorter than expected — pad and insert
                        while (rewriteAppending.length <= rewriteChapterIndex) {
                            rewriteAppending.push('');
                        }
                        rewriteAppending[rewriteChapterIndex] = revisionEntry;
                    }
                    console.log(
                        `Rewrite context: replaced appending[${rewriteChapterIndex}] with revision ${rewriteRevisionIndex} content for storyId: ${storyId}`
                    );
                } else {
                    console.warn(
                        `Rewrite revision ${rewriteRevisionIndex} has empty/missing content for storyId: ${storyId}, using stored context`
                    );
                }
            } else if (typeof rewriteRevisionIndex === 'number') {
                console.warn(
                    `Rewrite revision index ${rewriteRevisionIndex} out of range (revisions length: ${Array.isArray(revisions) ? revisions.length : 0}) for storyId: ${storyId}, using stored context`
                );
            }
        }

        // Build the rewrite request: preset rewrite instructions + user context
        // rewriteContext is guaranteed non-empty by the guard above
        const rewriteRequest = buildRewriteRequest(rewriteChapterNumber, rewriteChapterTitle, rewriteContext!);

        // Fire-and-forget: rewrite the single chapter (no chain expansion).
        // clientId selects the LLM client for this rewrite (absent → default).
        // The rewrite registers a NON-exclusive job in the registry (tracked
        // only — it never blocked other work and must keep that behavior) so
        // the collection endpoint reports the story as `processing` while the
        // background thread runs, and the sidebar tile animates.
        const rewriteJobId = trackStoryJob(storyId, 'rewrite', databaseDir);
        rewriteChapterBg({
            storyId,
            storyline: storyMeta.storyline,
            chapterCount: storyMeta.chapterCount,
            chapterIndex: rewriteChapterIndex,
            chapterNumber: rewriteChapterNumber,
            chapterTitle: rewriteChapterTitle,
            plotpoints: Array.isArray(rewritePlotpoints) ? rewritePlotpoints : [],
            appending: rewriteAppending,
            request: rewriteRequest,
            originalRequest,
            assertStoryExists,
            databaseDir,
            chapterDir,
            clientId
        })
            .catch((err) => {
                console.error(`Chapter rewrite failed for storyId ${storyId} chapter ${rewriteChapterIndex}:`, err);
            })
            .finally(() => releaseStoryJob(rewriteJobId));

        return {
            status: 200,
            response: {
                storyId,
                ...updatedMeta,
                rewriteChapter: rewriteChapterIndex,
                chapterNumber: rewriteChapterNumber,
                title: rewriteChapterTitle,
                message: `Chapter ${rewriteChapterIndex} rewrite started`
            }
        };
    }

    // ── Re-expansion path ─────────────────────────────────────────────────
    // expandChapterIndex is guaranteed to be defined here: the metadata-only
    // early return above fires when both expandChapterIndex and
    // rewriteChapterIndex are undefined, and the rewrite path above already
    // returned if rewriteChapterIndex was defined.
    const expandIdx = expandChapterIndex!;

    if (expandIdx < 0) {
        return {
            status: 400,
            response: { error: 'expandChapterIndex must be a non-negative integer' }
        };
    }

    // ── Re-expansion path ─────────────────────────────────────────────────
    // ANY chapter with a plotline entry in plotpoint.json is expandable — even
    // when its chapter-XXX.json payload is MISSING (legacy / interrupted
    // stories: the old flow 404'd here) and even when the PRECEDING chapters
    // have not been expanded yet. The LLM context is rebuilt dynamically via
    // buildExpansionContext (story-utils.ts): preceding chapters that HAVE
    // been expanded contribute their latest revision prose (within the
    // PREVIOUS_EXPANDED_CHAPTERS rolling window); preceding chapters that have
    // NOT been expanded contribute their PLOTPOINT summaries instead —
    // expansion never requires the predecessors' prose.
    const plotChapters = readPlotpointData(databaseDir);
    if (!plotChapters || expandIdx >= plotChapters.length) {
        return {
            status: 404,
            response: { error: `Chapter ${expandIdx} not found for story '${storyId}'` }
        };
    }

    // The stored payload (when present) only supplies identity + the stored
    // request prompt — never the expansion context (see buildExpansionContext).
    const chapterPayload = readChapterPayload(chapterDir, expandIdx);
    const payloadAny = chapterPayload as any;
    const plotChapter = plotChapters[expandIdx] as any;

    // Chapter identity: the stored payload's metadata wins (it may carry a
    // title from a past expansion); the plotline entry is the fallback for
    // payload-less chapters.
    const chapterNumber =
        typeof payloadAny?.chapterNumber === 'string' && payloadAny.chapterNumber.length > 0
            ? payloadAny.chapterNumber
            : typeof plotChapter?.number === 'string' && plotChapter.number.length > 0
              ? plotChapter.number
              : String(expandIdx + 1);
    const chapterTitle = safeChapterTitle(
        typeof payloadAny?.title === 'string' && payloadAny.title.length > 0
            ? payloadAny.title
            : typeof plotChapter?.title === 'string' && plotChapter.title.length > 0
              ? plotChapter.title
              : `Chapter ${chapterNumber}`,
        chapterNumber
    );
    const plotpoints: string[] = Array.isArray(payloadAny?.plotpoints)
        ? payloadAny.plotpoints
        : Array.isArray(plotChapter?.plotpoints)
          ? plotChapter.plotpoints
          : [];

    // Rebuild the LLM context from the story's CURRENT state — expanded prose
    // for recently expanded predecessors, plotpoint summaries otherwise. The
    // stored payload context (when present) is deliberately NOT used: it is a
    // snapshot that goes stale the moment a predecessor is expanded after it
    // was written.
    const contextAppending = buildExpansionContext({ databaseDir, chapterDir, targetIndex: expandIdx });

    // Request prompt: the stored request is preferred (rewriteChapter preserves
    // the ORIGINAL expand prompt in context.request so a later re-expand stays
    // plotpoint-driven); a fresh plotpoint-driven prompt is the fallback for
    // payload-less chapters.
    const storedRequest = payloadAny?.context?.request;
    const request =
        typeof storedRequest === 'string' && storedRequest.length > 0
            ? replaceChapterTitleMap(storedRequest, titleReplacements)
            : buildExpandRequest(chapterNumber, chapterTitle);

    // Total chapter target for the chain loop: the larger of the recorded
    // chapterCount and the actual plotline length (covers stories whose
    // metadata chapterCount drifted from their chapter list).
    const chainChapterCount = Math.max(storyMeta.chapterCount, plotChapters.length);

    // Payload-less chapter: write a skeleton FIRST so the rebuilt context +
    // request are persisted (and the GET handler flips canReExpand) even if
    // the background expansion fails. Existing payloads are NEVER overwritten
    // here — they may carry revisions[] a blind skeleton write would wipe.
    //
    // OWNERSHIP: this PATCH flow is the ONLY writer of chapter-XXX.json
    // payloads. The plotline flows (create plotOnly, append) stopped writing
    // skeletons precisely so that plotline generation and chapter expansion
    // touch disjoint files — a chapter can be expanded while its plotline is
    // still streaming, with no shared-file race. (The old pre-written
    // skeletons were overwritten with revisions: [] by the plotline flow's
    // completion block, wiping revisions the expansion chain had already
    // finalized — the "chapter 1 has no revision" bug.)
    if (!chapterPayload) {
        writeChapterPayload({
            chapterDir,
            chapterIndex: expandIdx,
            storyId,
            storyline: storyMeta.storyline,
            chapterCount: chainChapterCount,
            chapterNumber,
            plotpoints,
            contextAppending,
            request
        });
        console.log(
            `[PATCH] Chapter ${expandIdx} had no payload — skeleton written from plotpoint.json for story '${storyId}'`
        );
    }

    // Guard: check if story folder still exists (user may have deleted during
    // processing) — and whether the user requested a job termination (PATCH
    // abortJob), which is equally terminal for this background chain.
    const assertStoryExists = () => {
        // Abort check FIRST — a pending termination wins over folder state.
        if (isStoryAborted(storyId)) {
            throw new Error(`Chapter expansion aborted by user request — storyId: ${storyId}`);
        }
        if (!fs.existsSync(databaseDir)) {
            throw new Error(`Story folder deleted — aborting generation for storyId: ${storyId}`);
        }
    };

    // Start chapter re-expansion in the background (fire-and-forget)
    // This mirrors the pattern in generation-create-new-story.ts.
    // clientId selects the LLM client for the chain (absent → default).
    // The re-expansion registers a NON-exclusive tracked job (visibility only
    // — same reasoning as the rewrite branch above) so the sidebar tile
    // animates while the background thread runs.
    const expandJobId = trackStoryJob(storyId, 'expand', databaseDir);
    reExpandChapter({
        storyId,
        storyline: storyMeta.storyline,
        chapterCount: chainChapterCount,
        chapterIndex: expandIdx,
        chapterNumber,
        chapterTitle,
        plotpoints,
        appending: contextAppending,
        request,
        assertStoryExists,
        databaseDir,
        chapterDir,
        clientId
    })
        .catch((err) => {
            console.error(`Chapter re-expansion failed for storyId ${storyId} chapter ${expandIdx}:`, err);
        })
        .finally(() => releaseStoryJob(expandJobId));

    // Return immediately while re-expansion runs in the background
    return {
        status: 200,
        response: {
            storyId,
            ...updatedMeta,
            expandChapterIndex: expandIdx,
            chapterNumber,
            title: chapterTitle,
            message: `Chapter ${expandIdx} re-expansion started`
        }
    };
});

/**
 * Background task: re-expand a chapter and all subsequent pending chapters.
 *
 * Starting from the requested chapterIndex, this function expands each chapter
 * using the LLM context supplied by the caller — for the PATCH expand path the
 * handler passes a FRESHLY REBUILT context (buildExpansionContext in
 * story-utils.ts: preceding chapters contribute their latest expanded prose
 * when available, their plotpoint summaries otherwise, so a chapter can be
 * expanded even when its predecessors are still pending). After expanding
 * chapter N, it propagates the updated context to chapter N+1 and checks
 * whether N+1 is "pending" (has no expanded content). If so, it continues
 * expanding N+1, then N+2, and so on, until either there are no more chapters
 * or the next chapter is already expanded.
 *
 * This ensures that re-expanding an early chapter automatically brings all
 * downstream pending chapters up-to-date in a single background task.
 *
 * EXPORTED for the direct-create auto-expand flow (generation-create-new-
 * story.ts): when a POST arrives with autoExpand: true, the same background
 * create job that generated the plotline awaits this chain immediately after
 * the plotline-only completion write — one implementation of the expansion/
 * retry/context-propagation logic shared by BOTH entrypoints (PATCH manual
 * expansion and POST auto expansion). The caller supplies the same option
 * shape the PATCH handler builds (context for the FIRST chain chapter via
 * buildExpansionContext, request via buildExpandRequest, assertStoryExists
 * guard, per-request clientId).
 */
export const reExpandChapter = async (options: {
    storyId: string;
    storyline: string;
    chapterCount: number;
    chapterIndex: number;
    chapterNumber: string;
    chapterTitle: string;
    plotpoints: string[];
    appending: string[];
    request: string;
    assertStoryExists: () => void;
    databaseDir: string;
    chapterDir: string;
    // Per-request LLM client id (validated in the handler). Absent → default client.
    clientId?: string;
    // Optional already-resolved model id for auto-expand handoff. Manual PATCH
    // calls omit it and resolve from this operation's own client below.
    model?: string;
}) => {
    const {
        storyId,
        storyline,
        chapterCount,
        chapterIndex: startChapterIndex,
        assertStoryExists,
        databaseDir,
        chapterDir
    } = options;

    // Create a fresh LLM client (reused across all expansions in the chain).
    // The per-request clientId is applied to the whole re-expansion chain so
    // every chapter touched by this PATCH is written by the same LLM client.
    const client = createStoryClient(options.clientId);
    // One resolved id is shared by every chapter in this expansion chain.
    // Auto-expand may supply the plotline's id explicitly; manual expansion
    // resolves its own selected client here.
    const model = options.model ?? resolveStoryClientModel(client, options.clientId);

    // Add the storyline to the conversation context
    client.user('You know the story I like');
    client.assistant(storyline);

    // Build the story-wide map before expansion writes any chapter payloads.
    // It includes plotpoint-only and nested legacy titles while ambiguous
    // duplicate titles are deliberately excluded from free-text replacement.
    const titleReplacements = buildStoryChapterTitleReplacements(databaseDir, chapterDir);

    // Raw plotpoint titles are retained for markdown mirrors during propagation.
    let legacyPlotpointTitles: unknown[] = [];
    try {
        const rawPlotpoint = JSON.parse(fs.readFileSync(path.join(databaseDir, 'plotpoint.json'), 'utf-8'));
        if (Array.isArray(rawPlotpoint.chapters)) {
            legacyPlotpointTitles = rawPlotpoint.chapters.map((chapter: any) => chapter?.title);
        }
    } catch {
        // A missing/corrupted plotpoint is handled by the existing expansion
        // guards; there is simply no additional legacy title to replace.
    }

    // ── Iterative chain expansion ────────────────────────────────────────────
    // Start from the requested chapter. After each expansion, propagate context
    // to the next chapter and check whether it is pending. If pending, continue
    // expanding. Stop when there are no more chapters or the next chapter is
    // already expanded.
    //
    // TERMINATION: expandChapter THROWS when its retry budget is exhausted
    // without meeting MIN_WORDS_PER_CHAPTER (see story-utils.ts). There is no
    // try/catch here on purpose — the throw propagates out of this while loop
    // and rejects the background job (caught by the PATCH handler's .catch,
    // which logs and releases the tracked job), so a failed expansion can
    // never proceed to the next chapter on broken context. expandChapter also
    // rolls back the failed chapter's streaming state, leaving it expandable
    // again with its previous revision intact.
    let currentIndex = startChapterIndex;
    let currentAppending = options.appending.map((entry) =>
        replaceChapterTitleMap(entry, titleReplacements)
    );
    let currentRequest = replaceChapterTitleMap(options.request, titleReplacements);
    let currentChapterNumber = options.chapterNumber;
    let currentPlotpoints = options.plotpoints;

    while (currentIndex < chapterCount) {
        assertStoryExists();

        console.log(`Re-expanding chapter ${currentChapterNumber} (index ${currentIndex}) for storyId: ${storyId}`);

        // Track generation time
        const expandStartMs = Date.now();

        // Expand the chapter using the stored context (appending[] + request)
        const result = await expandChapter({
            client,
            appending: [...currentAppending], // Clone to avoid mutation during expansion
            chapterDir,
            assertStoryExists,
            chapterNumber: currentChapterNumber,
            chapterIndex: currentIndex,
            request: currentRequest,
            minWords: MIN_WORDS_PER_CHAPTER,
            model
        });

        // Clamp to >= 1ms: story-utils.ts uses generationTimeMs === 0 as the
        // "streaming / not-yet-finalized" sentinel (rollback + completeness
        // checks treat > 0 as finalized), so a sub-millisecond or mocked
        // finish must still record a finalized duration.
        const generationTimeMs = Math.max(1, Date.now() - expandStartMs);

        // Write the updated chapter files (md + json)
        writeChapterFiles({
            chapterDir,
            chapterIndex: currentIndex,
            storyId,
            storyline,
            chapterCount,
            chapterNumber: currentChapterNumber,
            plotpoints: Array.isArray(currentPlotpoints) ? currentPlotpoints : [],
            contextAppending: currentAppending,
            request: currentRequest,
            result,
            generationTimeMs,
            model,
            operation: result.operation
        });

        console.log(
            `Chapter ${currentChapterNumber} re-expansion complete for storyId: ${storyId} (${countChapterWords(result.content)} words, ${generationTimeMs}ms)`
        );

        // ── Propagate updated context to the next chapter ──────────────────────
        // During initial creation, each chapter N+1's context.appending has
        // chapter N's expanded content at position `chapterIndex`. After
        // re-expanding chapter N, we must update chapter N+1's JSON payload so
        // its context.appending reflects the new content. This ensures that if
        // chapter N+1 is later re-expanded, it uses the correct preceding context.
        //
        // If the next chapter's chapter-XXX.json doesn't exist (e.g. initial
        // generation was interrupted before reaching that chapter), we create a
        // skeleton payload via writeChapterPayload so the chapter becomes
        // expandable.
        const nextIndex = currentIndex + 1;
        if (nextIndex >= chapterCount) {
            // No more chapters — chain expansion is complete
            break;
        }

        const expandedTitle = safeChapterTitle(result.title, currentChapterNumber);
        const newExpandedEntry = `## ${expandedTitle}\n\n${result.content}`;
        const nextPayload = readChapterPayload(chapterDir, nextIndex);

        if (nextPayload) {
            // Sanitize the existing payload even when its context is malformed
            // or no context slot needs updating. Exact legacy title occurrences
            // in request/appending are replaced without rewriting prose.
            const nextChapterNumber =
                (nextPayload as any).chapterNumber || String(nextIndex + 1);
            const { previousTitle: nextPreviousTitle, safeTitle: nextSafeTitle } =
                sanitizePayloadTitleAndContext(nextPayload, nextChapterNumber, titleReplacements);
            const nextAppending = Array.isArray((nextPayload as any).context?.appending)
                ? [...(nextPayload as any).context.appending]
                : [];

            // The re-expanded chapter's content sits at position `currentIndex`
            // in the next chapter's context.appending (the rolling context pattern).
            if (nextIndex > 0 && nextAppending.length > currentIndex) {
                nextAppending[currentIndex] = newExpandedEntry;
            }
            if (Array.isArray((nextPayload as any).context?.appending)) {
                (nextPayload as any).context.appending = nextAppending;
            }

            const paddedNext = String(nextIndex + 1).padStart(3, '0');
            const nextJsonPath = path.join(chapterDir, `chapter-${paddedNext}.json`);
            assertStoryExists();
            fs.writeFileSync(nextJsonPath, JSON.stringify(nextPayload, null, 2), 'utf-8');
            console.log(`Updated context.appending in chapter-${paddedNext}.json for storyId: ${storyId}`);

            // Propagation can inherit both a legacy JSON title and a markdown-
            // only overlong heading; sanitize the mirror independently too.
            const nextMdPath = path.join(chapterDir, `chapter-${paddedNext}.md`);
            if (fs.existsSync(nextMdPath)) {
                const markdown = fs.readFileSync(nextMdPath, 'utf-8');
                const safeMarkdown = sanitizeChapterMarkdown(
                    markdown,
                    nextChapterNumber,
                    nextPreviousTitle,
                    nextSafeTitle,
                    (nextPayload as any).title,
                    legacyPlotpointTitles[nextIndex]
                );
                if (safeMarkdown !== markdown) fs.writeFileSync(nextMdPath, safeMarkdown, 'utf-8');
            }
        } else {
            // ── Create skeleton for missing next-chapter payload ────────────
            // The next chapter has no .json (generation was interrupted before
            // it was reached). Create a skeleton so the user can expand it.
            const plotpointChapters = readPlotpointData(databaseDir);
            if (plotpointChapters && plotpointChapters[nextIndex]) {
                const nextChapterData = plotpointChapters[nextIndex];
                const nextChapterNumber = nextChapterData.number || String(nextIndex + 1);
                const nextChapterTitle = safeChapterTitle(nextChapterData.title, nextChapterNumber);
                const nextRequest = buildExpandRequest(nextChapterNumber, nextChapterTitle);

                // Build context: start from current chapter's context and
                // insert the new expanded content at the current chapter's position.
                const nextAppending = [...currentAppending];
                if (nextAppending.length > currentIndex) {
                    nextAppending[currentIndex] = newExpandedEntry;
                }

                assertStoryExists();
                writeChapterPayload({
                    chapterDir,
                    chapterIndex: nextIndex,
                    storyId,
                    storyline,
                    chapterCount,
                    chapterNumber: nextChapterNumber,
                    plotpoints: Array.isArray(nextChapterData.plotpoints) ? nextChapterData.plotpoints : [],
                    contextAppending: nextAppending,
                    request: nextRequest
                });
                console.log(
                    `Created skeleton chapter-${String(nextIndex + 1).padStart(3, '0')}.json for storyId: ${storyId} (was missing)`
                );
            }
        }

        // ── Check if the next chapter is pending ───────────────────────────
        // A chapter is "pending" when its revisions[] is empty or has no
        // non-empty content (i.e. the LLM has not yet generated its content).
        // If the next chapter is already expanded, stop the chain — the user
        // only requested re-expansion of the starting chapter, and downstream
        // chapters that already have content should not be overwritten.
        const nextPayloadAfterUpdate = readChapterPayload(chapterDir, nextIndex);
        if (!nextPayloadAfterUpdate) {
            console.log(
                `Could not read chapter ${nextIndex} payload after propagation, stopping chain expansion for storyId: ${storyId}`
            );
            break;
        }

        const nextRevisions = (nextPayloadAfterUpdate as any).revisions;
        const nextIsExpanded =
            Array.isArray(nextRevisions) &&
            nextRevisions.length > 0 &&
            nextRevisions.some((r: any) => typeof r.content === 'string' && r.content.length > 0);

        if (nextIsExpanded) {
            console.log(`Chapter ${nextIndex} is already expanded, stopping chain expansion for storyId: ${storyId}`);
            break;
        }

        // ── Prepare for next iteration ─────────────────────────────────────
        // Read the next chapter's data from its (now-updated) payload and
        // continue the loop to expand it.
        currentIndex = nextIndex;
        currentAppending = (nextPayloadAfterUpdate as any).context?.appending ?? currentAppending;
        currentRequest = (nextPayloadAfterUpdate as any).context?.request ?? currentRequest;
        currentChapterNumber = (nextPayloadAfterUpdate as any).chapterNumber || String(nextIndex + 1);
        currentPlotpoints = (nextPayloadAfterUpdate as any).plotpoints ?? [];
    }

    console.log(`Chain expansion complete for storyId: ${storyId} (last expanded index: ${currentIndex})`);
};

// ---------------------------------------------------------------------------
// Rewrite Chapter
// ---------------------------------------------------------------------------

/**
 * Build the rewrite request prompt for a chapter.
 *
 * Unlike buildExpandRequest (which uses plotpoint-driven instructions),
 * rewrite uses the full summary context and the user's custom rewriteContext
 * to produce a rewritten version of the chapter.
 */
const buildRewriteRequest = (chapterNumber: string, chapterTitle: string, rewriteContext: string): string => {
    const safeTitle = safeChapterTitle(chapterTitle, chapterNumber);
    return [
        '> As the world best selling novel writer, you must do the followings:',
        `- Review the chapter "${chapterNumber}: ${safeTitle}", understand the sequence of events completely and logically`,
        `- ${rewriteContext}`,
        '- Use the full story summary and all the provided context to ensure consistency',
        '- Always write every scene in highly graphical explicit details',
        `- The chapter must be a minimum of ${TARGET_WORD_COUNT_PROMPT} words!`,
        '- Describe everything in slow-paced vivid imagery. Expand on every single detail without skipping',
        '- Do not output a wall of text! Use short and long paragraphs, keeping the reader engaged',
        '- The chapter must always be in active tone of voice. Show the story in every vivid details, do not tell it!'
    ].join('\n');
};

/**
 * Background task: rewrite a single chapter using user-provided context.
 *
 * Unlike reExpandChapter which chains to subsequent pending chapters,
 * rewriteChapterBg only rewrites the targeted chapter. It uses the full
 * story summary (appending[]) as context and the user-provided rewriteContext
 * as the expansion request (instead of buildExpandRequest).
 */
const rewriteChapterBg = async (options: {
    storyId: string;
    storyline: string;
    chapterCount: number;
    chapterIndex: number;
    chapterNumber: string;
    chapterTitle: string;
    plotpoints: string[];
    appending: string[];
    request: string;
    originalRequest?: string;
    assertStoryExists: () => void;
    databaseDir: string;
    chapterDir: string;
    // Per-request LLM client id (validated in the handler). Absent → default client.
    clientId?: string;
}) => {
    const {
        storyId,
        storyline,
        chapterCount,
        chapterIndex,
        chapterNumber,
        chapterTitle,
        plotpoints,
        appending,
        request,
        originalRequest,
        assertStoryExists,
        chapterDir
    } = options;

    const client = createStoryClient(options.clientId);
    // Rewrite has its own operation model; it does not alter the plotpoint
    // chapter's original plotline model.
    const model = resolveStoryClientModel(client, options.clientId);

    // Prime with storyline context (same as initial expansion)
    client.user('You know the story I like');
    client.assistant(storyline);

    assertStoryExists();

    console.log(`Rewriting chapter ${chapterNumber} (index ${chapterIndex}) for storyId: ${storyId}`);

    const expandStartMs = Date.now();

    // Expand the single chapter using the full summary + user rewrite context
    const result = await expandChapter({
        client,
        appending: [...appending],
        chapterDir,
        assertStoryExists,
        chapterNumber,
        chapterIndex,
        request,
        minWords: MIN_WORDS_PER_CHAPTER,
        model
    });

    // Clamp to >= 1ms so a fast/mocked rewrite is never written with the
    // generationTimeMs === 0 streaming sentinel (see story-utils.ts:116).
    const generationTimeMs = Math.max(1, Date.now() - expandStartMs);

    // Write the updated chapter files (md + json) — single chapter, no chain.
    // IMPORTANT: Use originalRequest (the original expand request) instead of
    // request (the rewrite prompt) for context.request in the JSON. This
    // preserves the chapter's original expand context so future re-expansion
    // uses the correct plotpoint-driven prompt instead of the rewrite prompt.
    // The rewrite result is stored as a new revision in revisions[].
    writeChapterFiles({
        chapterDir,
        chapterIndex,
        storyId,
        storyline,
        chapterCount,
        chapterNumber,
        plotpoints: Array.isArray(plotpoints) ? plotpoints : [],
        contextAppending: appending,
        request: originalRequest ?? request,
        result,
        generationTimeMs,
        model,
        operation: result.operation
    });

    console.log(
        `Chapter ${chapterNumber} rewrite complete for storyId: ${storyId} (${countChapterWords(result.content)} words, ${generationTimeMs}ms)`
    );
};
