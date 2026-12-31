// ---------------------------------------------------------------------------
// Fork handler — creates a new story by copying plotlines and pre-fork
// chapters from an existing source story, then re-expands from the fork
// chapter onwards.
//
// Fork semantics:
//   - Chapters 0..chapterIndex-1 are copied with legacy overlong titles
//     sanitized in both .json and .md; all other content is preserved.
//   - Chapters chapterIndex..end are re-expanded using the source story's
//     stored context (chapter-XXX.json holds the LLM context for each).
//   - The new story gets its own storyId, plotpoint.json, and chapter folder.
//   - Re-expansion runs sequentially in the background (fire-and-forget).
// ---------------------------------------------------------------------------

import fs from 'node:fs';
import path from 'node:path';
import { MIN_WORDS_PER_CHAPTER, PREVIOUS_EXPANDED_CHAPTERS, STORY_REQUEST_MESSAGE, DATABASE_BASE_DIR } from './generation-config';
import {
    countChapterWords,
    createStoryClient,
    expandChapter,
    isChapterRevisionFinalized,
    buildExpandRequest,
    readChapterPayload,
    readPlotpointData,
    migrateChapterRevisions,
    resolveStoryClientModel,
    writeChapterPayload,
    writeChapterFiles
} from './story-utils';
// Abort signal from the job registry — a user-requested Terminate (PATCH
// abortJob) must stop this background flow at its next checkpoint boundary.
import { isStoryAborted } from './generation-job-registry';
import {
    buildChapterTitleReplacementMap,
    isTitleTooLong,
    replaceChapterTitleMap,
    safeChapterTitle,
    safeStoryName,
    sanitizeChapterMarkdown,
    sanitizeChapterTitleFields
} from '../../../titleValidation';

export type ForkStoryOptions = {
    newStoryId: string;
    sourceStoryId: string;
    chapterIndex: number;
    root: string;
    // Optional per-request LLM client id (validated by parseClientId in the
    // create-new-story handler before forkStory is invoked). Re-expansion of
    // the forked chapters uses this client; absent id → default client.
    clientId?: string;
};

/**
 * Fork a story: copy everything up to the fork chapter, then re-expand
 * from the fork chapter onwards. Runs in the background (fire-and-forget).
 */
export const forkStory = async (options: ForkStoryOptions) => {
    const { newStoryId, sourceStoryId, chapterIndex, root: projectRoot, clientId } = options;

    const sourceDir = path.join(projectRoot, DATABASE_BASE_DIR, sourceStoryId);
    const newDir = path.join(projectRoot, DATABASE_BASE_DIR, newStoryId);

    // ── Validate source story exists ──────────────────────────────────────
    if (!fs.existsSync(sourceDir)) {
        throw new Error(`Source story '${sourceStoryId}' not found`);
    }

    const sourcePlotpointPath = path.join(sourceDir, 'plotpoint.json');
    if (!fs.existsSync(sourcePlotpointPath)) {
        throw new Error(`Source story '${sourceStoryId}' has no plotpoint.json`);
    }

    // ── Read source metadata ──────────────────────────────────────────────
    const sourceMeta = JSON.parse(fs.readFileSync(sourcePlotpointPath, 'utf-8'));
    const { storyline, chapterCount, chapters: sourcePlotpointChapters } = sourceMeta;
    // Preserve a valid source storyName; otherwise derive from storyline. An
    // overlong legacy name falls back to the new storyId's first eight chars.
    const sourceStoryName = sourceMeta.storyName
        || storyline.split('\n')[0].trim().slice(0, 120)
        || storyline.slice(0, 120);
    const storyName = safeStoryName(sourceStoryName, newStoryId);

    if (!Array.isArray(sourcePlotpointChapters) || sourcePlotpointChapters.length === 0) {
        throw new Error(`Source story '${sourceStoryId}' has no chapters in plotpoint.json`);
    }

    const sourceChapterDir = path.join(sourceDir, 'chapter');

    // Forking remains available for legacy stories, but copied plotline titles
    // must never carry an overlong malformed value into the new story.
    const plotpointChapters = sourcePlotpointChapters.map((chapter: any, index: number) => ({
        ...chapter,
        title: safeChapterTitle(chapter?.title, chapter?.number || index + 1)
    }));

    // Register every raw plotpoint/payload title before copying anything. The
    // map includes nested legacy result/expansion/history titles and suppresses
    // duplicate strings whose chapters would need different fallbacks.
    const payloadIndexes = new Set<number>();
    for (let index = 0; index < sourcePlotpointChapters.length; index++) payloadIndexes.add(index);
    if (fs.existsSync(sourceChapterDir)) {
        for (const file of fs.readdirSync(sourceChapterDir)) {
            const match = /^chapter-(\d+)\.json$/.exec(file);
            if (match) payloadIndexes.add(Number(match[1]) - 1);
        }
    }
    const titleReplacements = buildChapterTitleReplacementMap(
        [...payloadIndexes]
            .sort((left, right) => left - right)
            .map((index) => {
                const payload = readChapterPayload(sourceChapterDir, index);
                const chapter = sourcePlotpointChapters[index];
                return {
                    payload,
                    chapterNumber: (payload as any)?.chapterNumber || chapter?.number || index + 1,
                    plotpointChapterNumber: chapter?.number || index + 1,
                    plotpointTitle: chapter?.title
                };
            })
    );

    // Copied payloads can carry the same legacy title in their reusable
    // request/context. Apply only unambiguous story-wide replacements, leaving
    // arbitrary prose and revision content untouched.
    const sanitizeCopiedPayload = (data: any, index: number): void => {
        const storedChapterNumber = data.chapterNumber || sourcePlotpointChapters[index]?.number || index + 1;
        data.title = safeChapterTitle(data.title, storedChapterNumber);
        if (data.context && typeof data.context === 'object') {
            data.context.request = replaceChapterTitleMap(data.context.request, titleReplacements);
            if (Array.isArray(data.context.appending)) {
                data.context.appending = data.context.appending.map((entry: unknown) =>
                    replaceChapterTitleMap(entry, titleReplacements)
                );
            }
        }
        sanitizeChapterTitleFields(data, storedChapterNumber);
    };

    if (chapterIndex < 0 || chapterIndex >= plotpointChapters.length) {
        throw new Error(
            `chapterIndex ${chapterIndex} is out of range for source story '${sourceStoryId}' (${plotpointChapters.length} chapters)`
        );
    }

    // ── Create new story directory structure ───────────────────────────────
    const newChapterDir = path.join(newDir, 'chapter');
    fs.mkdirSync(newChapterDir, { recursive: true });

    const createdAt = new Date().toISOString();

    // ── Copy chapters before the fork point ────────────────────────────────
    // Chapters 0..chapterIndex-1 are copied with safe titles (both .json/.md).

    // Count how many of the copied chapters are already expanded (have finalized
    // revisions). This sets the initial chapterCompleted so the list endpoint
    // doesn't need to scan chapter files.
    let copiedCompletedCount = 0;
    // Fork preserves revisions in every copied payload, including chapters at
    // and after the fork point. Count copied completions up front with the
    // shared finalized predicate: missing timing is legacy-finalized and zero
    // remains pending. Post-fork expansion increments only chapters that were
    // pending before their new fork expansion.
    for (let i = 0; i < plotpointChapters.length; i++) {
        const padded = String(i + 1).padStart(3, '0');
        const srcJson = path.join(sourceChapterDir, `chapter-${padded}.json`);
        if (fs.existsSync(srcJson)) {
            try {
                const data = JSON.parse(fs.readFileSync(srcJson, 'utf-8'));
                const revisions = migrateChapterRevisions(data);
                // Copied finalized revisions (including timestamp-less legacy
                // entries) count once. Explicit zero placeholders remain pending;
                // post-fork expansion will increment a previously pending chapter.
                if (revisions.length > 0 && revisions.some(isChapterRevisionFinalized)) {
                    copiedCompletedCount++;
                }
            } catch {
                // Corrupted JSON — skip
            }
        }
    }

    // Write plotpoint.json for the new story (new storyId, same metadata)
    const newPlotpointData = {
        storyId: newStoryId,
        storyName,
        storyline,
        chapterCount,
        chapterCompleted: copiedCompletedCount,
        chapters: plotpointChapters,
        createdAt
    };
    fs.writeFileSync(path.join(newDir, 'plotpoint.json'), JSON.stringify(newPlotpointData, null, 2), 'utf-8');
    console.log(`[FORK] plotpoint.json written for new story '${newStoryId}'`);

    // Write plotpoint.md for filesystem viewing
    const plotpointContent = plotpointChapters
        .map((ch: any) => {
            const points = Array.isArray(ch.plotpoints)
                ? ch.plotpoints.map((p: string) => `- ${p}`).join('\n')
                : '(missing)';
            return `> ${ch.number}: ${ch.title}\n\n${points}`;
        })
        .join('\n\n---\n\n');
    fs.writeFileSync(path.join(newDir, 'plotpoint.md'), plotpointContent, 'utf-8');

    for (let i = 0; i < chapterIndex; i++) {
        const padded = String(i + 1).padStart(3, '0');
        let copiedPayload: any = null;
        let sourcePayloadTitle: unknown;

        // Copy .json
        const srcJson = path.join(sourceChapterDir, `chapter-${padded}.json`);
        if (fs.existsSync(srcJson)) {
            const data = JSON.parse(fs.readFileSync(srcJson, 'utf-8'));
            copiedPayload = data;
            sourcePayloadTitle = data.title;
            // Copied payloads retain their revisions/context but receive the
            // same legacy-title safeguard as the plotpoint chapter list.
            sanitizeCopiedPayload(data, i);
            data.storyId = newStoryId;
            fs.writeFileSync(path.join(newChapterDir, `chapter-${padded}.json`), JSON.stringify(data, null, 2), 'utf-8');
        }

        // Copy .md verbatim for valid titles. Stored overlong titles retain the
        // latest-revision restore behavior; a markdown-only overlong heading is
        // sanitized independently while preserving its body.
        const srcMd = path.join(sourceChapterDir, `chapter-${padded}.md`);
        if (fs.existsSync(srcMd)) {
            const destinationMd = path.join(newChapterDir, `chapter-${padded}.md`);
            const plotpointTitle = sourcePlotpointChapters[i]?.title;
            const storedChapterNumber =
                copiedPayload?.chapterNumber || sourcePlotpointChapters[i]?.number || i + 1;
            const storedTitleOverlong = isTitleTooLong(plotpointTitle) || isTitleTooLong(sourcePayloadTitle);
            const revisions = copiedPayload ? migrateChapterRevisions(copiedPayload) : [];
            const latest = [...revisions].reverse().find((revision) => revision.content.length > 0);

            if (storedTitleOverlong && latest) {
                const rawTitle = isTitleTooLong(sourcePayloadTitle) ? sourcePayloadTitle : plotpointTitle;
                const safeTitle = safeChapterTitle(rawTitle, storedChapterNumber);
                fs.writeFileSync(destinationMd, `## ${safeTitle}\n\n${latest.content}`, 'utf-8');
            } else {
                const markdown = fs.readFileSync(srcMd, 'utf-8');
                const safeMarkdown = sanitizeChapterMarkdown(
                    markdown,
                    storedChapterNumber,
                    plotpointTitle,
                    sourcePayloadTitle
                );
                if (safeMarkdown === markdown) {
                    fs.copyFileSync(srcMd, destinationMd);
                } else {
                    fs.writeFileSync(destinationMd, safeMarkdown, 'utf-8');
                }
            }
        }

        console.log(`[FORK] Copied chapter ${i} to new story '${newStoryId}'`);
    }

    // ── Copy chapter payloads for fork+ chapters (for re-expansion context) ─
    // We copy the .json files so the re-expansion has the stored context,
    // but we'll overwrite them with fresh results during expansion.
    for (let i = chapterIndex; i < plotpointChapters.length; i++) {
        const padded = String(i + 1).padStart(3, '0');
        const srcJson = path.join(sourceChapterDir, `chapter-${padded}.json`);

        if (fs.existsSync(srcJson)) {
            const data = JSON.parse(fs.readFileSync(srcJson, 'utf-8'));
            // Update storyId in the payload but keep the rest (context, etc.)
            // Copied payloads retain their revisions/context but receive the
            // same legacy-title safeguard as the plotpoint chapter list.
            sanitizeCopiedPayload(data, i);
            data.storyId = newStoryId;
            fs.writeFileSync(path.join(newChapterDir, `chapter-${padded}.json`), JSON.stringify(data, null, 2), 'utf-8');
        }
    }

    // ── Sequentially re-expand chapters from chapterIndex onwards ───────────
    // Uses the per-request clientId when the caller supplied one, otherwise
    // falls back to the default client inside resolveClient.
    const client = createStoryClient(clientId);
    const model = resolveStoryClientModel(client, clientId);

    // Prime the conversation with the story context
    client.user(STORY_REQUEST_MESSAGE);
    client.assistant(storyline);

    // Build the appending[] context from plotpoint summaries
    const originalSummaries: string[] = [];
    const appending: string[] = [];

    for (const ch of plotpointChapters) {
        if (!Array.isArray(ch.plotpoints) || ch.plotpoints.length === 0) {
            continue;
        }
        const entry = [
            `> ${ch.number}: ${ch.title}`,
            '\n\n',
            ch.plotpoints.map((plot: string) => `- ${plot}`).join('\n')
        ].join('\n\n');
        appending.push(entry);
        originalSummaries.push(entry);
    }

    // If we have chapters before the fork point, replace their summaries
    // with expanded content from the source story's .json files.
    // Content lives exclusively in revisions[] — read the latest revision.
    for (let i = 0; i < chapterIndex; i++) {
        const padded = String(i + 1).padStart(3, '0');
        const srcJson = path.join(sourceChapterDir, `chapter-${padded}.json`);

        if (fs.existsSync(srcJson)) {
            const data = JSON.parse(fs.readFileSync(srcJson, 'utf-8'));
            const revisions = data?.revisions;
            if (Array.isArray(revisions) && revisions.length > 0) {
                // Use the latest revision (last entry) as the expanded content
                const latestRev = revisions[revisions.length - 1];
                if (latestRev && typeof latestRev.content === 'string' && latestRev.content.length > 0) {
                    const storedChapterNumber = data.chapterNumber || sourcePlotpointChapters[i]?.number || i + 1;
                    const chapterTitle = safeChapterTitle(
                        data.title ?? `Chapter ${storedChapterNumber}`,
                        storedChapterNumber
                    );
                    appending[i] = `## ${chapterTitle}\n\n${latestRev.content}`;
                }
            }
        }
    }

    // Now expand each chapter from chapterIndex onwards
    for (let i = chapterIndex; i < plotpointChapters.length; i++) {
        const ch = plotpointChapters[i];
        const { number, title, plotpoints } = ch;

        console.log(`[FORK] Expanding chapter ${number}: ${title} (${i + 1}/${plotpointChapters.length}) for story '${newStoryId}'`);

        const request = buildExpandRequest(number, title);

        // Snapshot context before expansion
        const contextSnapshot = [...appending];

        // Write skeleton payload before LLM call (same pattern as create-new-story)
        writeChapterPayload({
            chapterDir: newChapterDir,
            chapterIndex: i,
            storyId: newStoryId,
            storyline,
            chapterCount,
            chapterNumber: number,
            plotpoints: Array.isArray(plotpoints) ? plotpoints : [],
            contextAppending: contextSnapshot,
            request,
            // The source payload was copied above; retain its revisions and
            // model metadata while refreshing this fork chapter's context.
            preserveRevisions: true
        });

        const expandStartMs = Date.now();

        // Guard mirrors the other background flows: the forked dir can be
        // deleted mid-expansion (user deletes from the list) AND a
        // user-requested job termination (PATCH abortJob) is equally terminal
        // — both throw to unwind the fire-and-forget promise.
        const assertStoryExists = () => {
            // Abort check FIRST — a pending termination wins over folder state.
            if (isStoryAborted(newStoryId)) {
                throw new Error(`Story fork aborted by user request — storyId: ${newStoryId}`);
            }
            if (!fs.existsSync(newDir)) {
                throw new Error(`Forked story folder deleted — aborting generation for storyId: ${newStoryId}`);
            }
        };

        const result = await expandChapter({
            client,
            appending,
            chapterDir: newChapterDir,
            assertStoryExists,
            chapterNumber: number,
            chapterIndex: i,
            request,
            minWords: MIN_WORDS_PER_CHAPTER,
            model
        });

        // Clamp to >= 1ms so a fast/mocked fork expansion is never persisted
        // with the generationTimeMs === 0 streaming sentinel (story-utils.ts:116).
        const generationTimeMs = Math.max(1, Date.now() - expandStartMs);

        writeChapterFiles({
            chapterDir: newChapterDir,
            chapterIndex: i,
            storyId: newStoryId,
            storyline,
            chapterCount,
            chapterNumber: number,
            plotpoints: Array.isArray(plotpoints) ? plotpoints : [],
            contextAppending: contextSnapshot,
            request,
            result,
            generationTimeMs,
            model,
            operation: result.operation
        });

        // Restore older expanded chapters back to plotpoint summaries.
        // We keep at most PREVIOUS_EXPANDED_CHAPTERS expanded chapters
        // immediately before the current index.
        const restoreFrom = i - PREVIOUS_EXPANDED_CHAPTERS - 1;
        if (restoreFrom >= 0) {
            appending[restoreFrom] = originalSummaries[restoreFrom];
        }

        // Replace current chapter's entry with expanded content for next chapter's context
        appending[i] = `## ${result.title}\n\n${result.content}`;

        console.log(`[FORK] Chapter ${number} expanded (${countChapterWords(result.content)} words, ${generationTimeMs}ms)`);
    }

    console.log(`[FORK] Story generation complete for forked story '${newStoryId}' (source: '${sourceStoryId}', fork from chapter ${chapterIndex})`);
};
