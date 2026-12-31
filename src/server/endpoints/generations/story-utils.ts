// ---------------------------------------------------------------------------
// Story Generation Utilities — shared helpers for chapter expansion.
//
// Extracted from generation-create-new-story.ts so both create-new-story
// and update-chapter (PATCH) can reuse the core expansion logic.
// ---------------------------------------------------------------------------

import fs from 'node:fs';
import path from 'node:path';
import { KIMIK2_INSTRUCTIONS, KIMIK2_OPENING } from '@runtime/data/prompts';
import { type TSchema, Type } from '@sinclair/typebox';
import { jsonComplete } from '@presource/core';
import {
    DATABASE_BASE_DIR,
    DEFAULT_CLIENT_MODEL_ID,
    EXPAND_TIMEOUT_MS,
    MAX_EXPAND_ATTEMPTS,
    OPENING_USER_MESSAGE,
    PREVIOUS_EXPANDED_CHAPTERS,
    resolveClient,
    TARGET_WORD_COUNT_PROMPT,
    useApiMethod
} from './generation-config';
import {
    buildChapterTitleReplacementMap,
    isTitleTooLong,
    MAX_TITLE_LENGTH,
    replaceChapterTitleMap,
    safeChapterTitle,
    safeStoryName,
    sanitizeChapterTitleFields
} from '../../../titleValidation';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Explicit ownership of progressive revision placeholders for one expansion.
 * Indices are recorded only when this operation appends a placeholder; copied
 * or legacy streaming entries never enter this set.
 */
export type ExpansionOperation = {
    streamingRevisionIndexes: Set<number>;
    // In-memory fingerprints let stale indices be reconciled without adding
    // implementation-only fields to the persisted revision schema.
    placeholderSnapshots?: Map<number, StoredChapterRevision>;
    // Set when an external mutation makes ownership ambiguous; finalization
    // fails safely instead of appending a duplicate partial/final pair.
    ownershipConflict?: boolean;
    // Prevents late streaming callbacks from writing after finalization/rollback.
    completed?: boolean;
};

export type ExpandChapterResult = {
    title: string;
    content: string;
    // Non-enumerable at runtime so the existing {title, content} result shape
    // remains unchanged for callers and tests.
    operation?: ExpansionOperation;
};

/** Count words using the same whitespace rules for streaming and final revisions. */
export const countChapterWords = (content: string): number => content.split(/\s+/).filter(Boolean).length;

type StoredChapterRevision = {
    content: string;
    wordCount: number;
    // Missing timing is retained for legacy finalized entries. It is distinct
    // from an explicit streaming sentinel (0) and is omitted from JSON.
    generationTimeMs?: number;
    model?: string;
};

// Legacy revisions predate timing metadata and are finalized when the field is
// absent. Only an explicit zero denotes an in-flight streaming placeholder.
export const isChapterRevisionFinalized = (revision: { generationTimeMs?: number } | null | undefined): boolean =>
    revision != null && (revision.generationTimeMs === undefined || revision.generationTimeMs > 0);

// Track every active operation, not only the latest one. Numeric ownership is
// remapped whenever a revision is spliced so concurrent operations cannot
// invalidate one another's placeholders. A single active operation is the only
// permitted fallback for legacy callers that construct a fresh result object.
const activeExpansionOperations = new Map<string, Set<ExpansionOperation>>();

const registerExpansionOperation = (chapterJsonPath: string, operation: ExpansionOperation): void => {
    let operations = activeExpansionOperations.get(chapterJsonPath);
    if (!operations) {
        operations = new Set<ExpansionOperation>();
        activeExpansionOperations.set(chapterJsonPath, operations);
    }
    operations.add(operation);
};

const unregisterExpansionOperation = (chapterJsonPath: string, operation: ExpansionOperation): void => {
    const operations = activeExpansionOperations.get(chapterJsonPath);
    if (!operations) return;
    operations.delete(operation);
    if (operations.size === 0) activeExpansionOperations.delete(chapterJsonPath);
};

const registeredOperationsForChapter = (chapterJsonPath: string): ExpansionOperation[] => [
    ...(activeExpansionOperations.get(chapterJsonPath) ?? [])
];

const activeOperationsForChapter = (chapterJsonPath: string): ExpansionOperation[] =>
    registeredOperationsForChapter(chapterJsonPath).filter((operation) => !operation.completed);

// A fresh legacy result has no operation handle. It may finalize a placeholder
// only when exactly one active operation can own that placeholder; multiple
// active operations make the fallback ambiguous and must not cross-finalize.
const unambiguousExpansionOperation = (chapterJsonPath: string): ExpansionOperation | undefined => {
    const operations = activeOperationsForChapter(chapterJsonPath);
    return operations.length === 1 ? operations[0] : undefined;
};

// Preserve registration order for fingerprint reconciliation. The explicit
// operation is appended when it was not registered (useful for legacy writers).
const orderedExpansionOperations = (chapterJsonPath: string, operation: ExpansionOperation): ExpansionOperation[] => {
    const operations = registeredOperationsForChapter(chapterJsonPath);
    if (!operations.includes(operation)) operations.push(operation);
    return operations;
};

/**
 * Remap every active operation after a revision splice. Ownership is object-
 * identity based, so this works even when concurrent operations use the same
 * model id. Deleted placeholders lose ownership; later indices shift left.
 */
export const remapExpansionOperations = (chapterJsonPath: string, removedIndex: number, removedCount = 1): void => {
    if (removedCount <= 0) return;
    const operations = activeExpansionOperations.get(chapterJsonPath);
    if (!operations) return;
    const removedEnd = removedIndex + removedCount;
    for (const operation of operations) {
        const previousIndexes = [...operation.streamingRevisionIndexes];
        operation.streamingRevisionIndexes.clear();
        for (const index of previousIndexes) {
            if (index >= removedIndex && index < removedEnd) continue;
            operation.streamingRevisionIndexes.add(index >= removedEnd ? index - removedCount : index);
        }
        const previousSnapshots = operation.placeholderSnapshots ? [...operation.placeholderSnapshots.entries()] : [];
        operation.placeholderSnapshots?.clear();
        for (const [index, snapshot] of previousSnapshots) {
            if (index >= removedIndex && index < removedEnd) continue;
            operation.placeholderSnapshots?.set(index >= removedEnd ? index - removedCount : index, snapshot);
        }
    }
};

const normalizeLegacyRevision = (entry: any): StoredChapterRevision => ({
    content: entry?.content ?? '',
    wordCount: typeof entry?.wordCount === 'number' ? entry.wordCount : 0,
    // Preserve missing timing instead of collapsing it into the streaming
    // sentinel. GET still renders the legacy display default of zero.
    ...(typeof entry?.generationTimeMs === 'number' ? { generationTimeMs: entry.generationTimeMs } : {}),
    ...(typeof entry?.model === 'string' ? { model: entry.model } : {})
});

const sameRevision = (left: StoredChapterRevision, right: StoredChapterRevision): boolean =>
    left.content === right.content &&
    left.wordCount === right.wordCount &&
    left.generationTimeMs === right.generationTimeMs &&
    left.model === right.model;

const snapshotRevision = (revision: StoredChapterRevision): StoredChapterRevision => ({
    content: revision.content,
    wordCount: revision.wordCount,
    ...(typeof revision.generationTimeMs === 'number' ? { generationTimeMs: revision.generationTimeMs } : {}),
    ...(typeof revision.model === 'string' ? { model: revision.model } : {})
});

const operationSnapshots = (operation: ExpansionOperation): Map<number, StoredChapterRevision> => {
    if (!operation.placeholderSnapshots) operation.placeholderSnapshots = new Map();
    return operation.placeholderSnapshots;
};

const claimedByAnotherOperation = (
    operations: ExpansionOperation[],
    operation: ExpansionOperation,
    index: number
): boolean => operations.some((candidate) => candidate !== operation && candidate.streamingRevisionIndexes.has(index));

const operationOwnsSnapshot = (
    candidate: ExpansionOperation,
    snapshot: StoredChapterRevision,
    revisions: StoredChapterRevision[]
): boolean => {
    for (const index of candidate.streamingRevisionIndexes) {
        const candidateSnapshot = candidate.placeholderSnapshots?.get(index);
        if (candidateSnapshot) {
            if (sameRevision(candidateSnapshot, snapshot)) return true;
            continue;
        }
        const candidateRevision = revisions[index];
        if (candidateRevision?.generationTimeMs === 0 && sameRevision(candidateRevision, snapshot)) return true;
    }
    return false;
};

/**
 * Reconcile ownership after any array mutation, including callers that edit
 * JSON outside the normal splice helpers. Fingerprints remap shifted entries,
 * while duplicate identical fingerprints are assigned by registration order.
 * If that assignment is not one-to-one, ownership is dropped and marked as a
 * conflict instead of consuming an arbitrary same-model placeholder.
 */
const reconcileOwnedPlaceholders = (
    revisions: StoredChapterRevision[],
    operation: ExpansionOperation,
    chapterJsonPath?: string
): void => {
    const snapshots = operation.placeholderSnapshots;
    const operations = chapterJsonPath ? orderedExpansionOperations(chapterJsonPath, operation) : [operation];
    for (const index of [...operation.streamingRevisionIndexes]) {
        const revision = revisions[index];
        const snapshot = snapshots?.get(index);
        if (!snapshot) {
            // Operations without fingerprints retain their explicit numeric
            // ownership; only a missing entry loses that ownership.
            if (revision?.generationTimeMs === 0) continue;
            operation.streamingRevisionIndexes.delete(index);
            continue;
        }

        const matchingIndices = revisions
            .map((candidate, candidateIndex) => ({ candidate, candidateIndex }))
            .filter(({ candidate }) => candidate.generationTimeMs === 0 && sameRevision(candidate, snapshot))
            .map(({ candidateIndex }) => candidateIndex);
        const currentMatches = revision?.generationTimeMs === 0 && sameRevision(revision, snapshot);
        const snapshotOperations = operations.filter(
            (candidate) => candidate === operation || operationOwnsSnapshot(candidate, snapshot, revisions)
        );
        let expectedIndex: number | undefined;
        let conflict = false;

        if (matchingIndices.length === 0) {
            // A changed streaming entry cannot be safely reassigned. A missing
            // entry simply loses ownership because an external deletion already
            // removed it.
            conflict = revision?.generationTimeMs === 0;
        } else if (matchingIndices.length === 1) {
            const matchedIndex = matchingIndices[0];
            if (claimedByAnotherOperation(operations, operation, matchedIndex)) {
                // Never steal a physical placeholder owned by another operation,
                // even if its fingerprint differs from this operation's snapshot.
                conflict = true;
            } else if (currentMatches) {
                // Two operations claiming the same fingerprint/index is
                // ambiguous even when there is only one physical candidate.
                if (snapshotOperations.length === 1) expectedIndex = matchedIndex;
                else conflict = true;
            } else if (snapshotOperations.length === 1 && snapshotOperations[0] === operation) {
                expectedIndex = matchedIndex;
            } else {
                conflict = true;
            }
        } else {
            // Duplicate fingerprints are resolvable only when every candidate
            // belongs to a distinct operation in registration order. Otherwise
            // an external shift can make two identical partials indistinguishable.
            if (snapshotOperations.length !== matchingIndices.length) {
                conflict = true;
            } else {
                const ownedIndexes = snapshotOperations.map((candidate) =>
                    [...candidate.streamingRevisionIndexes].filter((candidateIndex) => {
                        const candidateSnapshot = candidate.placeholderSnapshots?.get(candidateIndex);
                        if (candidateSnapshot) return sameRevision(candidateSnapshot, snapshot);
                        const candidateRevision = revisions[candidateIndex];
                        return candidateRevision?.generationTimeMs === 0 && sameRevision(candidateRevision, snapshot);
                    })
                );
                const flattenedIndexes = ownedIndexes.flat();
                if (
                    ownedIndexes.some((indexes) => indexes.length !== 1) ||
                    new Set(flattenedIndexes).size !== flattenedIndexes.length
                ) {
                    conflict = true;
                } else {
                    const expectedByOperation = new Map<ExpansionOperation, number>();
                    matchingIndices.forEach((matchedIndex, position) => {
                        expectedByOperation.set(snapshotOperations[position], matchedIndex);
                    });
                    // Registration order disambiguates normal concurrent writes;
                    // a swapped/stale assignment is rejected rather than guessed.
                    for (const [candidate, expected] of expectedByOperation) {
                        const ownedIndex = ownedIndexes[snapshotOperations.indexOf(candidate)][0];
                        const candidateRevision = revisions[ownedIndex];
                        if (
                            claimedByAnotherOperation(operations, candidate, expected) ||
                            (candidateRevision?.generationTimeMs === 0 &&
                                sameRevision(candidateRevision, snapshot) &&
                                ownedIndex !== expected)
                        ) {
                            conflict = true;
                        }
                    }
                    expectedIndex = expectedByOperation.get(operation);
                    if (expectedIndex === undefined || (currentMatches && expectedIndex !== index)) {
                        conflict = true;
                    }
                }
            }
        }

        if (conflict || expectedIndex === undefined) {
            if (revision?.generationTimeMs === 0 || matchingIndices.length > 1) {
                operation.ownershipConflict = true;
            }
            operation.streamingRevisionIndexes.delete(index);
            snapshots?.delete(index);
            continue;
        }
        if (expectedIndex !== index) {
            operation.streamingRevisionIndexes.delete(index);
            operation.streamingRevisionIndexes.add(expectedIndex);
            snapshots?.delete(index);
            snapshots?.set(expectedIndex, snapshot);
        }
    }
};

/**
 * Migrate every legacy revision source before a writer creates revisions[].
 * Current revisions are retained verbatim; legacy history and result data are
 * appended without inventing model ids. Exact duplicates are ignored only when
 * a current revisions array already exists, which makes repeated reads safe.
 */
export const migrateChapterRevisions = (payload: Record<string, any>): StoredChapterRevision[] => {
    const hasCurrentRevisions = Array.isArray(payload.revisions) && payload.revisions.length > 0;
    const revisions: StoredChapterRevision[] = hasCurrentRevisions ? [...payload.revisions] : [];
    const append = (revision: StoredChapterRevision) => {
        if (!hasCurrentRevisions || !revisions.some((existing) => sameRevision(existing, revision))) {
            revisions.push(revision);
        }
    };

    if (Array.isArray(payload.history)) {
        for (const entry of payload.history) append(normalizeLegacyRevision(entry));
    }
    const legacyResult =
        payload.result && typeof payload.result.content === 'string' && payload.result.content.length > 0
            ? payload.result
            : payload.expansion;
    if (legacyResult && typeof legacyResult.content === 'string' && legacyResult.content.length > 0) {
        append({
            content: legacyResult.content,
            wordCount: typeof payload.expansion?.wordCount === 'number' ? payload.expansion.wordCount : 0,
            ...(typeof payload.generationTimeMs === 'number' ? { generationTimeMs: payload.generationTimeMs } : {}),
            ...(typeof payload.result?.model === 'string'
                ? { model: payload.result.model }
                : typeof payload.expansion?.model === 'string'
                  ? { model: payload.expansion.model }
                  : {})
        });
    }
    return revisions;
};

// Once legacy entries have been migrated into revisions[], remove the old
// fields so a later progressive/final write cannot migrate them twice.
const discardLegacyChapterFields = (payload: Record<string, any>): void => {
    delete payload.history;
    delete payload.result;
    delete payload.expansion;
    delete payload.generationTimeMs;
};

// ---------------------------------------------------------------------------
// Structured Output Dispatch
// ---------------------------------------------------------------------------

/**
 * Call the LLM client's structured output method, dispatching between
 * `.structure()` (tool-calling) and `.format()` (native structured output)
 * based on the `useApiMethod` config setting.
 *
 * Both methods share the identical `SimpleClientStructuredOutputConfiguration<T>`
 * signature, so this helper is fully type-safe.
 */
export const callStructured = <T extends TSchema>(
    client: ReturnType<typeof createStoryClient>,
    config: { request: string; response: T; onUpdate?: (update: string) => Promise<void> }
) => {
    if (useApiMethod === 'format') {
        return client.format(config);
    }
    return client.structure(config);
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Resolve the storyboard directory for a given storyId.
 * @param root - The shared temporary/database root injected by the service.
 */
export const resolveStoryboardDir = (root: string, storyId: string): string => {
    return path.join(root, DATABASE_BASE_DIR, storyId);
};

/**
 * Create an LLM client pre-configured for story generation.
 *
 * @param clientId - Optional per-request client id (from the request payload,
 *   validated by parseClientId in the handlers). Resolved via resolveClient()
 *   against generation-config CLIENTS; absent/unknown ids fall back to the
 *   default client so the selection is always per-request and never persisted.
 *
 * Clones the selected shared simpleClient to avoid shared mutable state
 * between concurrent generations.
 * The clone is then primed with system instructions and opening conversation messages.
 */
export const createStoryClient = (clientId?: string) => {
    const client = resolveClient(clientId).clone();

    client.system(KIMIK2_INSTRUCTIONS);
    client.user(OPENING_USER_MESSAGE);
    client.assistant(KIMIK2_OPENING);

    return client;
};

/**
 * Return the logical model id carried by the actual story client.
 *
 * SimpleClient.model() is the source of truth because clone() preserves the
 * selected model. The clientId fallback keeps lightweight test doubles (which
 * may omit model()) faithful to the request contract; the final fallback is
 * the same static default used by generation-config.ts.
 */
export const resolveStoryClientModel = (client: ReturnType<typeof createStoryClient>, clientId?: string): string => {
    const model = typeof client?.model === 'function' ? client.model() : undefined;
    if (typeof model === 'string' && model.length > 0) return model;
    // Some lightweight mocks clone without forwarding model(). Ask the
    // resolver for the default client in that case, while avoiding a second
    // resolution for explicit ids (whose validated id is already the logical
    // model id).
    if (!clientId) {
        const resolvedClient = resolveClient(clientId);
        const resolvedModel = typeof resolvedClient?.model === 'function' ? resolvedClient.model() : undefined;
        if (typeof resolvedModel === 'string' && resolvedModel.length > 0) return resolvedModel;
    }
    return clientId || DEFAULT_CLIENT_MODEL_ID;
};

/**
 * The first user message seeded into the conversation history.
 * Re-exported here for convenience so consumers don't need to import from generation-config directly.
 */
export { OPENING_USER_MESSAGE } from './generation-config';

// Shared mtime-only activity touch used by the job registry and synchronous
// PATCH mutations. Kept in a lightweight module so the registry does not pull
// in the LLM client/config graph merely to update a timestamp.
export { touchStoryLastUpdated } from './story-timestamp';

/**
 * Build the appending[] context from plotpoint chapter data.
 * Each entry is a plotpoint summary string for one chapter.
 */
export const buildAppendingFromChapters = (
    chapters: Array<{ number?: string; title: string; plotpoints: string[] }>
): string[] => {
    const appending: string[] = [];
    for (const [index, { number, title, plotpoints }] of chapters.entries()) {
        if (!Array.isArray(plotpoints) || plotpoints.length === 0) {
            continue;
        }
        // Context summaries are newly persisted strings, so use the same
        // stored-number fallback as plotpoint.json rather than embedding a
        // legacy overlong title.
        const chapterNumber = String(number || index + 1);
        const safeTitle = safeChapterTitle(title, chapterNumber);
        const entry = [`> ${chapterNumber}: ${safeTitle}`, '\n\n', plotpoints.map((plot) => `- ${plot}`).join('\n')].join('\n\n');
        appending.push(entry);
    }
    return appending;
};

/**
 * Roll back the progressive streaming state a FAILED chapter expansion left
 * behind (see expandChapter below). During streaming, expandChapter writes
 * partial content progressively: a `generationTimeMs === 0` streaming entry
 * is appended to chapter-XXX.json, and chapter-XXX.md is overwritten on every
 * attempt (line ~442). When the retry budget is exhausted without quality,
 * expandChapter now THROWS instead of keeping best-effort content — so this
 * rollback runs first, otherwise the chapter would stay "expanded" with a
 * truncated/broken revision and poison the context of any later expansion.
 *
 * Cleanup contract (mirrors deleteChapter in generation-update-chapter.ts):
 *   - Migrate legacy history/result fields, then remove ONLY streaming indices
 *     explicitly owned by this failed operation. Copied/pre-existing streaming
 *     and finalized revisions remain untouched.
 *   - .md mirror: rewrite from the latest surviving finalized revision, or
 *     remove the file entirely when none remain (chapter returns to
 *     plotlines-only and is expandable again).
 *
 * Best-effort by design: a rollback failure must not mask the real expansion
 * error that follows, so every problem is warned and swallowed.
 */
const rollbackFailedChapterExpansion = (
    chapterDir: string,
    chapterIndex: number,
    operation: ExpansionOperation
): void => {
    const paddedNumber = String(chapterIndex + 1).padStart(3, '0');
    const chapterFilePath = path.join(chapterDir, `chapter-${paddedNumber}.md`);
    const chapterJsonPath = path.join(chapterDir, `chapter-${paddedNumber}.json`);
    operation.completed = true;
    try {
        if (!fs.existsSync(chapterJsonPath)) return;
        const chapterJson: Record<string, any> = JSON.parse(fs.readFileSync(chapterJsonPath, 'utf-8'));
        // Capture the story-wide map before legacy result/history fields are
        // migrated away. It includes plotpoint-only titles as well as nested
        // payload titles and skips ambiguous duplicate strings.
        const titleReplacements = buildStoryChapterTitleReplacements(path.dirname(chapterDir), chapterDir);
        // Migrate legacy fields before removing only this operation's own
        // placeholders. Copied streaming entries are not in the operation set
        // and therefore survive both same-model and different-model failures.
        const revisions = migrateChapterRevisions(chapterJson);
        discardLegacyChapterFields(chapterJson);
        reconcileOwnedPlaceholders(revisions, operation, chapterJsonPath);
        // Reconciliation above used the original registration order. Remove this
        // operation from remapping now so its stale indexes remain inspectable,
        // while every other active operation shifts with the splice.
        unregisterExpansionOperation(chapterJsonPath, operation);
        const operationIndexes = [...operation.streamingRevisionIndexes].sort((a, b) => b - a);
        for (const index of operationIndexes) {
            if (revisions[index]?.generationTimeMs === 0) {
                remapExpansionOperations(chapterJsonPath, index);
                revisions.splice(index, 1);
            }
        }
        // Sanitize the legacy title and any exact title occurrences in the
        // stored context before the rollback JSON is written. The stored
        // chapterNumber is authoritative for non-sequential legacy chapters.
        const storedChapterNumber = chapterJson.chapterNumber || chapterIndex + 1;
        const safeTitle = safeChapterTitle(chapterJson.title, storedChapterNumber);
        if (chapterJson.context && typeof chapterJson.context === 'object') {
            chapterJson.context.request = replaceChapterTitleMap(
                chapterJson.context.request,
                titleReplacements
            );
            if (Array.isArray(chapterJson.context.appending)) {
                chapterJson.context.appending = chapterJson.context.appending.map((entry: unknown) =>
                    replaceChapterTitleMap(entry, titleReplacements)
                );
            }
        }
        sanitizeChapterTitleFields(chapterJson, storedChapterNumber);
        chapterJson.title = safeTitle;
        chapterJson.revisions = revisions;
        fs.writeFileSync(chapterJsonPath, JSON.stringify(chapterJson, null, 2), 'utf-8');

        // Restore the markdown from the latest surviving finalized revision;
        // copied streaming partials must not become the restored mirror.
        const latest = [...revisions].reverse().find(
            (revision) =>
                // Legacy finalized entries may have no timing; explicit
                // zero streaming placeholders never restore the mirror.
                isChapterRevisionFinalized(revision) && revision.content.length > 0
        );
        if (latest) {
            const restoreTitle =
                typeof chapterJson.title === 'string' && chapterJson.title.length > 0
                    ? chapterJson.title
                    : `Chapter ${storedChapterNumber}`;
            fs.writeFileSync(chapterFilePath, `## ${restoreTitle}\n\n${latest.content}`, 'utf-8');
        } else if (fs.existsSync(chapterFilePath)) {
            fs.rmSync(chapterFilePath);
        }
    } catch (err) {
        console.warn(`[rollback] Failed to roll back chapter ${chapterIndex + 1} streaming state: ${err}`);
    } finally {
        unregisterExpansionOperation(chapterJsonPath, operation);
    }
};

/**
 * Expand a single chapter using the LLM client.
 *
 * @param opts.client       - The LLM client (will be cloned internally to avoid mutation)
 * @param opts.appending    - The current rolling context array
 * @param opts.chapterDir   - Path to the chapter/ directory
 * @param opts.assertStoryExists - Guard function that throws if the story folder was deleted
 * @param opts.chapterNumber - The chapter number string (e.g. "1")
 * @param opts.chapterIndex  - Zero-based index of the chapter
 * @param opts.request      - The expansion request prompt
 * @param opts.minWords     - Optional minimum word count; retries until met,
 *                            then THROWS on failure (empty or sub-minimum
 *                            content after the retry budget) so callers
 *                            terminate instead of proceeding on broken content
 * @returns The expanded title and content
 */
const expandChapterInternal = async (opts: {
    client: ReturnType<typeof createStoryClient>;
    appending: string[];
    chapterDir: string;
    assertStoryExists: () => void;
    chapterNumber: string;
    chapterIndex: number;
    request: string;
    minWords?: number;
    // Resolved logical model id for every progressive/final revision. Callers
    // pass the model from their operation client so plotline and expansion
    // selections remain independent.
    model?: string;
    // Optional explicit ownership state for callers that coordinate finalization.
    operation?: ExpansionOperation;
}): Promise<ExpandChapterResult> => {
    const { client, appending, chapterDir, assertStoryExists, chapterNumber, chapterIndex, request, minWords } = opts;
    const model = opts.model ?? resolveStoryClientModel(client);
    const operation: ExpansionOperation = opts.operation ?? { streamingRevisionIndexes: new Set<number>() };
    operation.completed = false;
    operation.ownershipConflict = false;

    let title: string = `Chapter ${chapterNumber}`;
    let content: string = '';
    let wordCount = 0;
    let attempts = 0;
    // Track call failures so title validation retries even when a caller does
    // not set minWords. Retain only the title error for the terminal throw;
    // existing empty/sub-minimum error messages remain unchanged.
    let attemptError: Error | null = null;
    let titleValidationError: Error | null = null;

    // Write chapter to chapter/chapter-XXX.md with zero-padded index
    const paddedNumber = String(chapterIndex + 1).padStart(3, '0');
    const chapterFilePath = path.join(chapterDir, `chapter-${paddedNumber}.md`);
    const chapterJsonPath = path.join(chapterDir, `chapter-${paddedNumber}.json`);

    // Progressive write buffer — during LLM streaming, onUpdate receives
    // partially-complete JSON. We use jsonComplete to parse it and write
    // to disk at most once per 10 seconds to avoid I/O race conditions.
    //
    // Both .md AND .json are written progressively — the UI reads .json
    // (via GET /{storyId}) and polls every 3s. Without updating .json,
    // the UI never sees content until writeChapterFiles() runs at the end.
    const PROGRESSIVE_BUFFER_MS = 3_000;
    let chapterProgressiveLastWrite = 0;
    let chapterProgressiveError: Error | null = null;

    /**
     * Create an activity-based stall detector for chapter expansion.
     *
     * Unlike a simple absolute timeout, this detector resets its timer every
     * time the onUpdate callback writes new content. The timeout only fires
     * when the LLM stream stops producing output for EXPAND_TIMEOUT_MS.
     *
     * Two-phase protection:
     *   1. If NO writes have occurred yet (LLM hasn't started streaming),
     *      fires after EXPAND_TIMEOUT_MS as a startup/initial-response timeout.
     *   2. If writes HAVE occurred but then stall, fires after
     *      EXPAND_TIMEOUT_MS of no new output (stall timeout).
     *
     * This means active generation (word count increasing) keeps resetting
     * the timer and will NOT trigger a timeout.
     */
    const createExpandStallDetector = (
        label: string,
        startTimeMs: number
    ): { promise: Promise<never>; cancel: () => void } => {
        let intervalId: ReturnType<typeof setInterval>;
        const promise = new Promise<never>((_, reject) => {
            intervalId = setInterval(() => {
                if (chapterProgressiveLastWrite > 0) {
                    // Phase 2: Writes have started — check for stall
                    const stallMs = Date.now() - chapterProgressiveLastWrite;
                    if (stallMs >= EXPAND_TIMEOUT_MS) {
                        clearInterval(intervalId);
                        reject(
                            new Error(
                                `${label} stalled — no new output for ${Math.round(stallMs / 1000)}s ` +
                                    `(limit: ${Math.round(EXPAND_TIMEOUT_MS / 1000)}s). Terminating and retrying...`
                            )
                        );
                    }
                } else {
                    // Phase 1: No writes yet — check startup timeout
                    const elapsedMs = Date.now() - startTimeMs;
                    if (elapsedMs >= EXPAND_TIMEOUT_MS) {
                        clearInterval(intervalId);
                        reject(
                            new Error(
                                `${label} timed out after ${Math.round(elapsedMs / 1000)}s with no output ` +
                                    `(limit: ${Math.round(EXPAND_TIMEOUT_MS / 1000)}s). Terminating and retrying...`
                            )
                        );
                    }
                }
            }, 10_000); // check every 10 seconds
        });
        return { promise, cancel: () => clearInterval(intervalId) };
    };

    do {
        attemptError = null;
        titleValidationError = null;
        assertStoryExists();
        attempts++;

        // Tell the model how short the previous attempt was instead of
        // reissuing the identical prompt on every retry.
        const attemptRequest =
            wordCount > 0 && minWords && wordCount < minWords
                ? `${request}\n\nPrevious attempt produced ${wordCount} words. The chapter must be at least ${minWords} words; aim for ${TARGET_WORD_COUNT_PROMPT} words.`
                : request;

        // Clone client so we can add context messages without affecting the original
        const contextClient = client.clone();

        // Append the appending[] context as an assistant message
        // (represents the story context seen so far)
        contextClient.assistant(appending.join('\n'));

        // Reset progressive error flag and stall tracking before each attempt
        chapterProgressiveError = null;
        chapterProgressiveLastWrite = 0;

        // Create activity-based stall detector — resets every time onUpdate writes
        const expandStartMs = Date.now();
        const stall = createExpandStallDetector(
            `expandChapter(chapter ${chapterNumber}, attempt ${attempts})`,
            expandStartMs
        );

        try {
            // Race the LLM call against the stall detector. The stall detector
            // only rejects when no progressive writes occur for EXPAND_TIMEOUT_MS,
            // so active generation (word count increasing) keeps resetting the timer.
            ({
                response: { title, content }
            } = await Promise.race([
                callStructured(contextClient, {
                    request: attemptRequest,
                    response: Type.Object({
                        title: Type.String({
                            maxLength: MAX_TITLE_LENGTH,
                            description: 'the title of the expanded chapter'
                        }),
                        content: Type.String({ description: 'the content of the expanded chapter' })
                    }),
                    onUpdate: async (rawContent: string) => {
                        if (operation.completed || operation.ownershipConflict) return;
                        const now = Date.now();
                        if (now - chapterProgressiveLastWrite < PROGRESSIVE_BUFFER_MS) return;
                        const parsed = jsonComplete(rawContent);
                        if (!parsed) {
                            // jsonComplete failed — if content looks like JSON the model
                            // is producing invalid tool_call arguments. Record the error
                            // so we can throw immediately after format() returns.
                            if (rawContent.length > 0) {
                                const trimmed = rawContent.trimStart();
                                if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
                                    chapterProgressiveError = new Error(
                                        `Invalid JSON in chapter expansion streaming (length: ${trimmed.length}): ${trimmed.slice(0, 120)}…`
                                    );
                                }
                            }
                            return;
                        }
                        chapterProgressiveLastWrite = now;

                        const progressiveTitle = safeChapterTitle(
                            typeof parsed.title === 'string' ? parsed.title : `Chapter ${chapterNumber}`,
                            chapterNumber
                        );
                        const progressiveContent = typeof parsed.content === 'string' ? parsed.content : '';
                        if (progressiveContent.length > 0) {
                            assertStoryExists();
                            fs.mkdirSync(chapterDir, { recursive: true });

                            // Write .md for filesystem viewing
                            fs.writeFileSync(
                                chapterFilePath,
                                `## ${progressiveTitle}\n\n${progressiveContent}`,
                                'utf-8'
                            );

                            // Write .json — the UI reads this via GET /{storyId}
                            // Polls every 3s, so this is what makes content appear.
                            // Content is written directly to revisions[] (no result object).
                            try {
                                let chapterJson: Record<string, any> = {};
                                if (fs.existsSync(chapterJsonPath)) {
                                    chapterJson = JSON.parse(fs.readFileSync(chapterJsonPath, 'utf-8'));
                                }
                                // Migrate legacy history/result before creating the
                                // revisions array, otherwise they would be hidden by
                                // the new empty array on the final write.
                                chapterJson.revisions = migrateChapterRevisions(chapterJson);
                                discardLegacyChapterFields(chapterJson);
                                // Progressive JSON can inherit a legacy skeleton
                                // title; sanitize it alongside the markdown heading.
                                chapterJson.title = safeChapterTitle(chapterJson.title, chapterNumber);
                                const progressiveWordCount = countChapterWords(progressiveContent);
                                // Only an index explicitly owned by this operation can
                                // be updated. Copied streaming entries, including
                                // same-model ones, always remain untouched.
                                reconcileOwnedPlaceholders(chapterJson.revisions, operation, chapterJsonPath);
                                const operationIndexes = [...operation.streamingRevisionIndexes].sort((a, b) => b - a);
                                const streamingIndex = operationIndexes.find(
                                    (index) => chapterJson.revisions[index]?.generationTimeMs === 0
                                );
                                if (streamingIndex !== undefined) {
                                    const revision = chapterJson.revisions[streamingIndex];
                                    revision.content = progressiveContent;
                                    revision.wordCount = progressiveWordCount;
                                    if (model) revision.model = model;
                                    operationSnapshots(operation).set(streamingIndex, snapshotRevision(revision));
                                } else {
                                    const index = chapterJson.revisions.length;
                                    const revision: StoredChapterRevision = {
                                        content: progressiveContent,
                                        wordCount: progressiveWordCount,
                                        generationTimeMs: 0,
                                        ...(model ? { model } : {})
                                    };
                                    chapterJson.revisions.push(revision);
                                    operation.streamingRevisionIndexes.add(index);
                                    operationSnapshots(operation).set(index, snapshotRevision(revision));
                                }
                                fs.writeFileSync(chapterJsonPath, JSON.stringify(chapterJson, null, 2), 'utf-8');
                            } catch (err) {
                                console.warn(`[progressive] Failed to update chapter JSON: ${err}`);
                            }

                            console.log(
                                `Chapter ${chapterNumber} (progressive, ${countChapterWords(progressiveContent)} words) written to ${chapterFilePath}`
                            );
                        }
                    }
                }),
                stall.promise
            ]));

            // Enforce the title constraint inside the retry try/catch even when
            // a mocked client bypasses TypeBox validation.
            if (isTitleTooLong(title)) {
                titleValidationError = new Error(
                    `Chapter ${chapterNumber} title must be ${MAX_TITLE_LENGTH} characters or fewer`
                );
                throw titleValidationError;
            }

            stall.cancel();

            // Immediately after format() returns, check whether the
            // progressive write buffer detected invalid JSON during streaming.
            // Only throw if format() did NOT return valid content — this
            // prevents stale intermediate streaming errors from discarding
            // a successful final parse (the root cause of false retries).
            if (chapterProgressiveError) {
                if (typeof content !== 'string' || content.length === 0) {
                    throw chapterProgressiveError;
                }
                // format() returned valid content — clear the stale error
                chapterProgressiveError = null;
            }
        } catch (err) {
            stall.cancel();
            attemptError = err instanceof Error ? err : new Error(String(err));
            const reason = attemptError.message;
            const normalizedReason = reason.toLowerCase();
            // Production TypeBox validation can reject before the explicit
            // response check runs; preserve the same title-specific terminal
            // error for that path as for format() mocks.
            if (
                !titleValidationError &&
                reason.includes(String(MAX_TITLE_LENGTH)) &&
                (normalizedReason.includes('title') || normalizedReason.includes('maxlength') || normalizedReason.includes('length'))
            ) {
                titleValidationError = new Error(
                    `Chapter ${chapterNumber} title must be ${MAX_TITLE_LENGTH} characters or fewer`
                );
            }
            const isStallTimeout = err instanceof Error && err.message.includes('timed out');
            if (isStallTimeout) {
                console.error(
                    `[TIMEOUT] expandChapter stalled for chapter ${chapterNumber} (attempt ${attempts}): ${err}. Terminating and retrying...`
                );
            } else {
                console.error(
                    `[ERROR] expandChapter failed for chapter ${chapterNumber} (attempt ${attempts}): ${err}. Retrying...`
                );
            }
            // Reset so the do-while retries
            content = '';
            title = `Chapter ${chapterNumber}`;
            wordCount = 0;
        }

        // Guard: ensure content is a valid string before operating on it
        if (typeof content !== 'string' || content.length === 0) {
            if (content !== '') {
                console.warn(
                    `expandChapter returned invalid content (type: ${typeof content}, length: ${content?.length}). Retrying...`
                );
            }
            content = '';
            wordCount = 0;
        } else {
            wordCount = countChapterWords(content);
        }

        if (typeof title !== 'string' || title.length === 0) {
            title = `Chapter ${chapterNumber}`;
        }

        console.log(`Expanded complete: ${wordCount} words (attempt ${attempts})`);

        // Save current attempt to file immediately (will be overwritten on next retry)
        assertStoryExists();
        fs.mkdirSync(chapterDir, { recursive: true });
        fs.writeFileSync(chapterFilePath, `## ${title}\n\n${content}`, 'utf-8');
        console.log(`Written to ${chapterFilePath} (attempt ${attempts})`);

        if (minWords && wordCount < minWords) {
            // Retry budget: 1 initial attempt + up to MAX_EXPAND_ATTEMPTS
            // retries (attempts counts CALLS, so call N+1 only happens while
            // attempts <= MAX_EXPAND_ATTEMPTS). Without this cap the loop
            // below retried INFINITELY whenever the model kept returning
            // sub-minimum content or kept erroring — see MAX_EXPAND_ATTEMPTS
            // in generation-config.ts.
            if (attempts > MAX_EXPAND_ATTEMPTS) {
                // Retry budget exhausted with sub-minimum content — the
                // post-loop quality gate below will throw, terminating the
                // job (chain/create/fork/rewrite) instead of proceeding to
                // the next chapter on broken context.
                console.warn(
                    `Word count ${wordCount} is below minimum ${minWords} after ${attempts} attempts ` +
                        `(retry budget MAX_EXPAND_ATTEMPTS=${MAX_EXPAND_ATTEMPTS} exhausted). Failing expansion.`
                );
            } else {
                console.log(`Word count ${wordCount} is below minimum ${minWords}. Retrying...`);
            }
        }
    } while (
        (attemptError !== null || Boolean(minWords && wordCount < minWords)) &&
        attempts <= MAX_EXPAND_ATTEMPTS
    );

    // Budget exhausted without usable output — TERMINATE the job instead of
    // proceeding. Throwing routes the failure through the callers' existing
    // error paths — create/append/resume mark the story failed in place,
    // PATCH re-expand/rewrite log and release the tracked job, and
    // reExpandChapter's chain loop stops (a throw propagates out of the
    // while). This replaces the old "keeping best-effort content" policy:
    // a short/broken chapter written as finalized would feed its content
    // into the NEXT chapter's context, producing a chain of broken chapters.
    //
    // Two terminal outcomes (both roll back the progressive streaming state
    // first, via the expandChapter wrapper's rollbackFailedChapterExpansion
    // call, so the failed chapter returns to a clean, expandable state):
    //   1. Empty content — every attempt errored/timed out (the catch block
    //      resets content='').
    //   2. Non-empty but sub-minimum content (below minWords) — quality gate
    //      failure after the retry budget.
    // A persistent overlong title retains its specific validation error so the
    // background caller can distinguish it from an empty-content failure.
    if (titleValidationError) {
        throw titleValidationError;
    }
    if (typeof content !== 'string' || content.length === 0) {
        throw new Error(
            `Chapter ${chapterNumber} expansion failed after ${attempts} attempt(s) ` +
                `(retry budget MAX_EXPAND_ATTEMPTS=${MAX_EXPAND_ATTEMPTS} exhausted)`
        );
    }
    // Quality gate: sub-minimum (but non-empty) content is now a FAILURE, not
    // a best-effort keep. Same terminal treatment as the empty-content case.
    if (minWords && wordCount < minWords) {
        throw new Error(
            `Chapter ${chapterNumber} expansion produced only ${wordCount} words (minimum: ${minWords}) ` +
                `after ${attempts} attempt(s) (retry budget MAX_EXPAND_ATTEMPTS=${MAX_EXPAND_ATTEMPTS} exhausted)`
        );
    }

    // Return expanded content so the caller can update appending[]. Attach the
    // operation non-enumerably so finalization can distinguish this operation's
    // placeholder without changing the public result shape.
    const expandedResult: ExpandChapterResult = { title, content };
    Object.defineProperty(expandedResult, 'operation', { value: operation, enumerable: false });
    return expandedResult;
};

/**
 * Own the operation registry for the entire expansion lifetime. The inner
 * function handles retries; this wrapper also catches exceptional exits from
 * story/abort assertions and filesystem setup that occur outside its retry
 * catch. A successful return intentionally stays registered until the caller
 * finalizes the result with writeChapterFiles.
 */
export const expandChapter = async (
    opts: Parameters<typeof expandChapterInternal>[0]
): Promise<ExpandChapterResult> => {
    const operation: ExpansionOperation = opts.operation ?? { streamingRevisionIndexes: new Set<number>() };
    const paddedNumber = String(opts.chapterIndex + 1).padStart(3, '0');
    const chapterJsonPath = path.join(opts.chapterDir, `chapter-${paddedNumber}.json`);
    registerExpansionOperation(chapterJsonPath, operation);
    try {
        return await expandChapterInternal({ ...opts, operation });
    } catch (error) {
        // Every exceptional exit rolls back owned partials and unregisters the
        // operation, including assertions between retry attempts.
        rollbackFailedChapterExpansion(opts.chapterDir, opts.chapterIndex, operation);
        throw error;
    }
};

/**
 * Build the expansion request prompt for a chapter.
 */
export const buildExpandRequest = (chapterNumber: string, chapterTitle: string): string => {
    const safeTitle = safeChapterTitle(chapterTitle, chapterNumber);
    return [
        '> As the world best-selling novel author, you must do the followings:',
        `- The chapter must be minimum of ${TARGET_WORD_COUNT_PROMPT} words!`,
        `- Expand the chapter "${chapterNumber}: ${safeTitle}", using the plotpoints provided for the chapter.`,
        '- You must follow each of the plotpoint provided closely, expanding on it and filling in the blank between each of the plotpoints.',
        '- Make sure every actions in the expanded chapter are written in highly graphical explicit details!',
        '- Describe everything in a slow-paced vivid imagery. Expand on every single detail without skipping or glossing over.',
        '- Do not output a wall of text! Must use short and long paragraphs, putting emphasis on dialogues and descriptions',
        '- Must be written in active tone of voice.',
        '- Always show the story, do not tell it! Every action is described in full sensory-rich details, including sounds, sights, tastes.',
        `- The chapter must be at least ${TARGET_WORD_COUNT_PROMPT} words!`,
        '- The chapter must starts from the first plotpoint provided',
        '- The chapter must NOT contains plotpoints from different chapters',
        '- Do not include events that had not happened yet in the chapter',
        '- The chapter must ends with the last plotpoint provided'
    ].join('\n');
};

/**
 * Read the chapter payload JSON for a given chapter index.
 * Returns null if the file doesn't exist or is corrupted.
 */
export const readChapterPayload = (chapterDir: string, chapterIndex: number): Record<string, unknown> | null => {
    const paddedNumber = String(chapterIndex + 1).padStart(3, '0');
    const chapterJsonPath = path.join(chapterDir, `chapter-${paddedNumber}.json`);

    if (!fs.existsSync(chapterJsonPath)) {
        return null;
    }

    try {
        const raw = fs.readFileSync(chapterJsonPath, 'utf-8');
        return JSON.parse(raw) as Record<string, unknown>;
    } catch {
        return null;
    }
};

// Build an unambiguous title replacement map from every current plotpoint and
// chapter payload. During chapter removal, surviving chapters use post-removal
// numbers, while the removed chapter remains registered with its stored numbers
// so earlier payload contexts can sanitize references to the removed title.
export const buildStoryChapterTitleReplacements = (
    databaseDir: string,
    chapterDir: string,
    removeChapterIndex?: number
): ReadonlyMap<string, string> => {
    let plotpointChapters: any[] = [];
    try {
        const plotpoint = JSON.parse(fs.readFileSync(path.join(databaseDir, 'plotpoint.json'), 'utf-8'));
        if (Array.isArray(plotpoint.chapters)) plotpointChapters = plotpoint.chapters;
    } catch {
        // Payload-only legacy stories can still be sanitized from chapter files.
    }

    const payloadIndexes = new Set<number>();
    for (let index = 0; index < plotpointChapters.length; index++) payloadIndexes.add(index);
    if (fs.existsSync(chapterDir)) {
        for (const file of fs.readdirSync(chapterDir)) {
            const match = /^chapter-(\d+)\.json$/.exec(file);
            if (match) payloadIndexes.add(Number(match[1]) - 1);
        }
    }

    const sources = [...payloadIndexes]
        .sort((left, right) => left - right)
        .map((index) => {
            const payload = readChapterPayload(chapterDir, index);
            const chapter = plotpointChapters[index];
            const storedPayloadChapterNumber = (payload as any)?.chapterNumber || chapter?.number || index + 1;
            const storedPlotpointChapterNumber = chapter?.number || index + 1;
            const isRemoved = removeChapterIndex !== undefined && index === removeChapterIndex;
            const usePostRemovalNumber = removeChapterIndex !== undefined && !isRemoved;
            const postRemovalChapterNumber =
                removeChapterIndex !== undefined && index >= removeChapterIndex ? index : index + 1;
            return {
                payload,
                chapterNumber: usePostRemovalNumber ? postRemovalChapterNumber : storedPayloadChapterNumber,
                plotpointChapterNumber: usePostRemovalNumber
                    ? postRemovalChapterNumber
                    : storedPlotpointChapterNumber,
                plotpointTitle: chapter?.title
            };
        });
    return buildChapterTitleReplacementMap(sources);
};

// Keep incidental counter/read writes from persisting legacy overlong chapter
// titles and storyName values. The directory name is the fallback storyId when
// older plotpoint files omit their own storyId field.
const sanitizeStoredPlotpoint = (data: any, storyId: string): void => {
    if (data?.storyName) data.storyName = safeStoryName(data.storyName, data.storyId || storyId);
    if (!Array.isArray(data?.chapters)) return;
    data.chapters = data.chapters.map((chapter: any, index: number) => ({
        ...chapter,
        title: safeChapterTitle(chapter?.title, chapter?.number || index + 1)
    }));
};

/**
 * Increment the chapterCompleted counter in plotpoint.json.
 * Called when a chapter transitions from incomplete (no finalized revisions)
 * to complete (at least one finalized revision).
 */
export const incrementPlotpointChapterCompleted = (databaseDir: string): void => {
    const plotpointJsonPath = path.join(databaseDir, 'plotpoint.json');
    try {
        const data = JSON.parse(fs.readFileSync(plotpointJsonPath, 'utf-8'));
        sanitizeStoredPlotpoint(data, path.basename(databaseDir));
        data.chapterCompleted = (data.chapterCompleted ?? 0) + 1;
        fs.writeFileSync(plotpointJsonPath, JSON.stringify(data, null, 2), 'utf-8');
    } catch {
        // If plotpoint.json is missing or corrupted, skip silently
    }
};

/**
 * Decrement the chapterCompleted counter in plotpoint.json (floor at 0).
 * The inverse of incrementPlotpointChapterCompleted — called by the PATCH
 * deleteChapterIndex branch (generation-update-chapter.ts) when a chapter's
 * finalized content is removed, so the list endpoint's completion badge
 * (generation-list-stories.ts) drops back to the true expanded count.
 */
export const decrementPlotpointChapterCompleted = (databaseDir: string): void => {
    const plotpointJsonPath = path.join(databaseDir, 'plotpoint.json');
    try {
        const data = JSON.parse(fs.readFileSync(plotpointJsonPath, 'utf-8'));
        sanitizeStoredPlotpoint(data, path.basename(databaseDir));
        data.chapterCompleted = Math.max(0, (data.chapterCompleted ?? 0) - 1);
        fs.writeFileSync(plotpointJsonPath, JSON.stringify(data, null, 2), 'utf-8');
    } catch {
        // If plotpoint.json is missing or corrupted, skip silently
    }
};

/**
 * Read the plotpoint.json for a story.
 * Returns null if the file doesn't exist or is corrupted.
 */
export const readPlotpointData = (
    databaseDir: string
): { number: string; title: string; plotpoints: string[]; model?: string }[] | null => {
    const plotpointJsonPath = path.join(databaseDir, 'plotpoint.json');

    if (!fs.existsSync(plotpointJsonPath)) {
        return null;
    }

    try {
        const raw = fs.readFileSync(plotpointJsonPath, 'utf-8');
        const data = JSON.parse(raw);
        if (Array.isArray(data.chapters)) {
            // Expansion prompts and PATCH responses must not reuse a legacy
            // overlong title; the parsed copy is sanitized, never the file.
            sanitizeStoredPlotpoint(data, path.basename(databaseDir));
            return data.chapters;
        }
        return null;
    } catch {
        return null;
    }
};

/**
 * Build the expansion context (appending[]) for expanding the chapter at
 * `targetIndex` DYNAMICALLY from the story's current on-disk state.
 *
 * This is what makes "expand ANY chapter" work — including when the PRECEDING
 * chapters have not been expanded yet (generation-update-chapter.ts PATCH
 * expandChapterIndex). Per chapter i, the context entry is resolved as:
 *
 *   - i < targetIndex AND i within the rolling window
 *     (targetIndex - PREVIOUS_EXPANDED_CHAPTERS .. targetIndex - 1):
 *     the chapter's latest expanded revision prose when it HAS been expanded
 *     (`## title\n\ncontent`, read from chapter-XXX.json revisions[]), so the
 *     LLM continues from what actually happened; when it has NOT been
 *     expanded (no payload, empty/corrupted revisions[]) the chapter's
 *     PLOTPOINT SUMMARY is used instead — expansion of a chapter never
 *     requires its predecessors to be expanded first.
 *   - everything else (older chapters, the target chapter itself, and all
 *     following chapters): the plotpoint summary — the same entry shape
 *     buildAppendingFromChapters / the plotline-only skeletons use.
 *
 * Index alignment: one entry per plotpoint.json chapter slot (appending[i] ↔
 * chapter i), unlike buildAppendingFromChapters which SKIPS plotpoint-less
 * chapters and can misalign. A chapter without plotpoints contributes its
 * header line only, keeping every later entry at its chapter's position (the
 * removeChapter branch in generation-update-chapter.ts splices appending by
 * chapter index and relies on this alignment).
 *
 * Chapters missing from plotpoint.json (corrupted/absent file) yield [] —
 * callers fall back to whatever stored context they have.
 */
export const buildExpansionContext = (opts: {
    databaseDir: string;
    chapterDir: string;
    targetIndex: number;
}): string[] => {
    const { databaseDir, chapterDir, targetIndex } = opts;
    const chapters = readPlotpointData(databaseDir);
    if (!chapters) {
        return [];
    }

    const appending: string[] = [];
    for (let i = 0; i < chapters.length; i++) {
        const { number, title, plotpoints } = chapters[i];
        const storedChapterNumber = number || i + 1;
        // Plotpoint summary — the fallback entry for every chapter without
        // expanded prose (and for chapters outside the rolling window).
        const header = `> ${storedChapterNumber}: ${safeChapterTitle(
            typeof title === 'string' && title.length > 0 ? title : `Chapter ${storedChapterNumber}`,
            storedChapterNumber
        )}`;
        let entry =
            Array.isArray(plotpoints) && plotpoints.length > 0
                ? [header, '\n\n', plotpoints.map((plot) => `- ${plot}`).join('\n')].join('\n\n')
                : header;

        // Preceding chapter inside the rolling window: substitute the latest
        // expanded revision prose when the chapter HAS been expanded. The
        // revisions scan is content-based (non-empty string), mirroring the
        // "expanded" rule in generation-get-story-data.ts — streaming entries
        // with empty content never qualify.
        if (i < targetIndex && i >= targetIndex - PREVIOUS_EXPANDED_CHAPTERS) {
            const payload = readChapterPayload(chapterDir, i);
            const revisions: Array<{ content?: unknown }> = Array.isArray((payload as any)?.revisions)
                ? (payload as any).revisions
                : [];
            for (let r = revisions.length - 1; r >= 0; r--) {
                const rev = revisions[r];
                if (rev && typeof rev.content === 'string' && rev.content.length > 0) {
                    const payloadTitle = (payload as any).title;
                    const payloadChapterNumber = (payload as any).chapterNumber || storedChapterNumber;
                    const chapterTitle = safeChapterTitle(
                        typeof payloadTitle === 'string' && payloadTitle.length > 0
                            ? payloadTitle
                            : `Chapter ${payloadChapterNumber}`,
                        payloadChapterNumber
                    );
                    entry = `## ${chapterTitle}\n\n${rev.content}`;
                    break;
                }
            }
        }

        appending.push(entry);
    }

    return appending;
};

/**
 * Write a skeleton chapter-XXX.json BEFORE the LLM call. This persists the
 * conversation context (appending[], request) so the chapter can be re-expanded
 * even if the LLM call fails, times out, or the process crashes during
 * expansion. writeChapterFiles() overwrites this with the full result afterwards.
 */
export const writeChapterPayload = (opts: {
    chapterDir: string;
    chapterIndex: number;
    storyId: string;
    storyline: string;
    chapterCount: number;
    chapterNumber: string;
    plotpoints: string[];
    contextAppending: string[];
    request: string;
    // Fork copies already-expanded source payloads before re-expanding them.
    // Preserve those copied revisions (including their model metadata) while
    // refreshing the skeleton context; ordinary skeleton writes stay empty.
    preserveRevisions?: boolean;
}): void => {
    const {
        chapterDir,
        chapterIndex,
        storyId,
        storyline,
        chapterCount,
        chapterNumber,
        plotpoints,
        contextAppending,
        request
    } = opts;

    const paddedNumber = String(chapterIndex + 1).padStart(3, '0');
    const chapterJsonPath = path.join(chapterDir, `chapter-${paddedNumber}.json`);

    // Fork's copied payload is the only skeleton input that already contains
    // revisions or legacy history/result data. Migrate all of them before the
    // skeleton replaces the legacy shape, retaining every stored model id.
    const preservedRevisions: StoredChapterRevision[] = [];
    if (opts.preserveRevisions) {
        const existing = readChapterPayload(chapterDir, chapterIndex);
        if (existing) preservedRevisions.push(...migrateChapterRevisions(existing));
    }

    // Skeleton payload — all context needed for re-expansion is present.
    // Content lives exclusively in revisions[] — no deprecated result object,
    // no top-level expansion or generationTimeMs (each revision carries its own).
    const payload = {
        storyId,
        storyline,
        chapterCount,
        chapterNumber,
        chapterIndex,
        title: `Chapter ${chapterNumber}`,
        plotpoints: Array.isArray(plotpoints) ? plotpoints : [],
        context: {
            appending: contextAppending,
            request
        },
        config: {
            systemInstructions: KIMIK2_INSTRUCTIONS,
            openingMessage: KIMIK2_OPENING
        },
        revisions: preservedRevisions
    };

    fs.mkdirSync(chapterDir, { recursive: true });
    fs.writeFileSync(chapterJsonPath, JSON.stringify(payload, null, 2), 'utf-8');
    console.log(`Chapter payload (skeleton) written to ${chapterJsonPath}`);
};

/**
 * Write the chapter-XXX.md and chapter-XXX.json files after expansion.
 * Overwrites any skeleton JSON written earlier by writeChapterPayload.
 *
 * Before writing, reads the existing chapter-XXX.json (if any) and appends
 * the previous result as a revision into the revisions[] array. This preserves
 * all past expansions so the UI can browse older versions via tabs. The .md
 * file always contains only the latest expanded content (for filesystem viewing).
 */
export const writeChapterFiles = (opts: {
    chapterDir: string;
    chapterIndex: number;
    storyId: string;
    storyline: string;
    chapterCount: number;
    chapterNumber: string;
    plotpoints: string[];
    contextAppending: string[];
    request: string;
    result: ExpandChapterResult;
    generationTimeMs: number;
    // Logical model id for the newly created/finalized revision. Optional only
    // for legacy callers; all generation flows pass their resolved operation
    // model explicitly.
    model?: string;
    // Explicit operation ownership for the progressive placeholder, when the
    // caller has it. Results returned by expandChapter carry the same state.
    operation?: ExpansionOperation;
}): void => {
    const {
        chapterDir,
        chapterIndex,
        storyId,
        storyline,
        chapterCount,
        chapterNumber,
        plotpoints,
        contextAppending,
        request,
        result,
        generationTimeMs,
        model,
        operation: suppliedOperation
    } = opts;

    // Defensive final-writer guard for direct/legacy callers that bypass
    // expandChapter's response validation.
    let safeTitle = safeChapterTitle(result.title, chapterNumber);

    const paddedNumber = String(chapterIndex + 1).padStart(3, '0');

    const chapterFilePath = path.join(chapterDir, `chapter-${paddedNumber}.md`);

    // Read the existing JSON payload to preserve expansion revisions.
    // Content lives exclusively in revisions[]. The deprecated result object,
    // expansion, and top-level generationTimeMs are no longer written.
    // Also supports reading legacy history[], result, expansion, and
    // generationTimeMs entries from older files for migration.
    const chapterJsonPath = path.join(chapterDir, `chapter-${paddedNumber}.json`);
    // Capture raw plotpoint and payload titles before the completion counter
    // rewrite sanitizes plotpoint.json. The final context uses the same
    // unambiguous story-wide mapping as rollback and PATCH propagation.
    const titleReplacements = buildStoryChapterTitleReplacements(path.dirname(chapterDir), chapterDir);
    const explicitOperation = suppliedOperation ?? result.operation;
    const activeOperations = activeOperationsForChapter(chapterJsonPath);
    if (!explicitOperation && activeOperations.length > 1) {
        // A fresh result cannot identify which of several concurrent operations
        // owns its placeholder. Fail closed without deleting or replacing either
        // operation's partial, and retire the ambiguous operations.
        for (const activeOperation of activeOperations) {
            activeOperation.ownershipConflict = true;
            activeOperation.completed = true;
            unregisterExpansionOperation(chapterJsonPath, activeOperation);
        }
        return;
    }
    const operation = explicitOperation ?? unambiguousExpansionOperation(chapterJsonPath);
    try {
        let revisions: StoredChapterRevision[] = [];
        let previousTitle: unknown;
        let previousChapterNumber: string | number | undefined;
        try {
            if (fs.existsSync(chapterJsonPath)) {
                const existing = JSON.parse(fs.readFileSync(chapterJsonPath, 'utf-8'));
                previousTitle = existing.title;
                previousChapterNumber = existing.chapterNumber;
                // Prefer the payload's stored number for a defensive fallback
                // when a legacy caller supplies a different chapterNumber.
                safeTitle = safeChapterTitle(result.title, existing.chapterNumber || chapterNumber);
                // Always migrate legacy history/result/expansion before using the
                // revisions array; progressive writers may already have created an
                // empty array and must not hide those legacy entries.
                revisions = migrateChapterRevisions(existing);
            }
        } catch {
            // Corrupted or unreadable — start with fresh revisions
        }

        if (operation?.completed) {
            // A completed/rolled-back operation must never consume its stale partial
            // through a later legacy write.
            unregisterExpansionOperation(chapterJsonPath, operation);
            return;
        }
        if (!explicitOperation && operation && model) {
            const operationModels = new Set<string>();
            for (const index of operation.streamingRevisionIndexes) {
                const revisionModel = operation.placeholderSnapshots?.get(index)?.model ?? revisions[index]?.model;
                if (typeof revisionModel === 'string' && revisionModel.length > 0) operationModels.add(revisionModel);
            }
            if (operationModels.size > 0 && !operationModels.has(model)) {
                // The sole active operation does not match the fresh result's model;
                // treating it as a fallback would still be a cross-finalization.
                operation.ownershipConflict = true;
            }
        }

        // Check if this chapter was previously incomplete (no finalized revisions).
        // If so, this write transitions it to "complete" and we need to increment
        // the chapterCompleted counter in plotpoint.json.
        const wasPreviouslyComplete = revisions.some(isChapterRevisionFinalized);

        // Only a placeholder explicitly owned by this operation may be finalized.
        // Copied/legacy streaming entries, even with the same model, are preserved;
        // without an owned placeholder the new finalized revision is appended.
        if (operation) reconcileOwnedPlaceholders(revisions, operation, chapterJsonPath);
        if (operation?.ownershipConflict) {
            // Fail closed: leave every partial untouched and do not append a final
            // revision for an operation whose ownership could not be established.
            operation.completed = true;
            unregisterExpansionOperation(chapterJsonPath, operation);
            return;
        }
        const operationIndexes = operation ? [...operation.streamingRevisionIndexes].sort((a, b) => b - a) : [];
        const streamingIndex = operationIndexes.find((index) => revisions[index]?.generationTimeMs === 0);
        const placeholderModel =
            streamingIndex !== undefined && typeof revisions[streamingIndex]?.model === 'string'
                ? revisions[streamingIndex].model
                : undefined;
        const revisionModel = model || placeholderModel;
        const newRevision: StoredChapterRevision = {
            content: result.content,
            wordCount: countChapterWords(result.content),
            generationTimeMs,
            ...(revisionModel ? { model: revisionModel } : {})
        };
        if (streamingIndex !== undefined) {
            // Finalize this operation's placeholder, then remove any other partial
            // placeholders from failed attempts without touching copied entries.
            revisions[streamingIndex] = newRevision;
            if (operation) operationSnapshots(operation).delete(streamingIndex);
            for (const index of operationIndexes) {
                if (index !== streamingIndex && revisions[index]?.generationTimeMs === 0) {
                    remapExpansionOperations(chapterJsonPath, index);
                    revisions.splice(index, 1);
                }
            }
        } else {
            revisions.push(newRevision);
        }
        if (operation) operation.completed = true;

        // If this chapter just became complete for the first time, increment the
        // chapterCompleted counter in plotpoint.json. This avoids the list endpoint
        // having to scan every chapter JSON file to count completions.
        if (!wasPreviouslyComplete) {
            const databaseDir = path.dirname(chapterDir);
            incrementPlotpointChapterCompleted(databaseDir);
        }

        // Replace exact legacy title occurrences in reused context while
        // preserving unrelated free-form prose and revision content. A previous
        // title keeps its unambiguous mapping only; ambiguous duplicates remain
        // untouched instead of receiving another chapter's fallback.
        const contextSafeTitle =
            typeof safeTitle === 'string' && safeTitle.length > 0
                ? safeTitle
                : `Chapter ${previousChapterNumber || chapterNumber}`;
        const contextReplacements = new Map(titleReplacements);
        if (isTitleTooLong(previousTitle) && titleReplacements.has(previousTitle)) {
            contextReplacements.set(previousTitle, contextSafeTitle);
        }
        const safeContextAppending = contextAppending.map((entry) =>
            replaceChapterTitleMap(entry, contextReplacements)
        );
        const safeRequest = replaceChapterTitleMap(request, contextReplacements);

        // Write the full payload JSON file — revisions[] is the sole source of truth.
        // No deprecated result object, no expansion, no top-level generationTimeMs.
        const chapterPayload = {
            storyId,
            storyline,
            chapterCount,
            chapterNumber,
            chapterIndex,
            title: safeTitle,
            plotpoints: Array.isArray(plotpoints) ? plotpoints : [],
            context: {
                appending: safeContextAppending,
                request: safeRequest
            },
            config: {
                systemInstructions: KIMIK2_INSTRUCTIONS,
                openingMessage: KIMIK2_OPENING
            },
            revisions
        };
        fs.writeFileSync(chapterJsonPath, JSON.stringify(chapterPayload, null, 2), 'utf-8');
        // Write the readable mirror only after the JSON finalization succeeds.
        fs.writeFileSync(chapterFilePath, `## ${safeTitle}\n\n${result.content}`, 'utf-8');
        console.log(`Chapter markdown written to ${chapterFilePath}`);
        if (operation) unregisterExpansionOperation(chapterJsonPath, operation);
        console.log(`Chapter payload written to ${chapterJsonPath} (revisions: ${revisions.length} total)`);
    } catch (error) {
        // Finalization is terminal too: clean up the registry and roll back any
        // remaining owned partial if a filesystem or reconciliation write fails.
        if (operation) rollbackFailedChapterExpansion(chapterDir, chapterIndex, operation);
        throw error;
    } finally {
        if (operation) {
            operation.completed = true;
            unregisterExpansionOperation(chapterJsonPath, operation);
        }
    }
};
