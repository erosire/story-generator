/**
 * @vitest-environment node
 * story-utils imports generation-config, which constructs the real LLM
 * simpleClient at module load (the former @runtime/secret/private OpenAI SDK
 * client) — that client throws in jsdom environments.
 *
 * Tests for expandChapter's RETRY BUDGET (the infinite-retry bug fix) and
 * its TERMINATION + ROLLBACK contract (the chain-of-broken-chapters fix).
 *
 * expandChapter (src/server/endpoints/generations/story-utils.ts) is the
 * shared server-side workhorse behind EVERY chapter expansion variation:
 * create/append/resume chains, fork re-expansion, PATCH expandChapterIndex
 * (re-expand), and PATCH rewriteChapter. Its do/while loop previously
 * retried INFINITELY while the content stayed below minWords (or every
 * attempt errored) — burning tokens forever. The fix caps it at
 * MAX_EXPAND_ATTEMPTS (generation-config.ts): 1 initial attempt + up to
 * 10 retries = at most 11 LLM calls per chapter.
 *
 * Termination contract: when the budget is exhausted WITHOUT meeting the
 * quality gate (minWords), expandChapter THROWS instead of keeping
 * best-effort content. A kept short chapter would be finalized by the
 * caller and feed its content into the NEXT chapter's context, producing
 * a chain of broken chapters. Before throwing, expandChapter rolls back
 * the progressive streaming state (rollbackFailedChapterExpansion):
 * operation-owned `generationTimeMs === 0` placeholders are stripped from
 * chapter-XXX.json, while copied/pre-existing streaming and finalized revisions
 * are kept. chapter-XXX.md is restored from the latest surviving finalized
 * revision — or removed entirely when none remain.
 *
 * The generation-config module is mocked (same pattern as
 * generation-update-chapter.test.ts) so no real LLM client is built.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('./generation-config', () => ({
    useApiMethod: 'format',
    OPENING_USER_MESSAGE: 'Hey ENI',
    STORY_REQUEST_MESSAGE: 'You know the story I like',
    MAX_PLOT_ATTEMPTS: 3,
    // Mirror the production value — the retry budget under test.
    MAX_EXPAND_ATTEMPTS: 10,
    MAX_STALL_RETRIES: 10,
    PLOTPOINT_STALL_TIMEOUT_MS: 5 * 60 * 1000,
    EXPAND_TIMEOUT_MS: 10 * 60 * 1000,
    MIN_WORDS_PER_CHAPTER: 3000,
    TARGET_WORD_COUNT_PROMPT: '4,000 words',
    MIN_PLOTPOINTS_PER_CHAPTER: 10,
    REFUSAL_PATTERNS: ['I cannot fulfill'],
    DATABASE_BASE_DIR: 'storyboard',
    DEFAULT_CLIENT_MODEL_ID: 'local/mock-default',
    CLIENT: {},
    CLIENTS: {},
    parseClientId: () => ({}),
    resolveClient: () => ({})
}));

vi.mock('@runtime/data/prompts', () => ({
    KIMIK2_INSTRUCTIONS: 'test instructions',
    KIMIK2_OPENING: 'test opening'
}));

import {
    buildAppendingFromChapters,
    buildStoryChapterTitleReplacements,
    countChapterWords,
    decrementPlotpointChapterCompleted,
    expandChapter,
    incrementPlotpointChapterCompleted,
    remapExpansionOperations,
    resolveStoryClientModel,
    writeChapterFiles,
    writeChapterPayload
} from './story-utils';
import { DEFAULT_CLIENT_MODEL_ID, MAX_EXPAND_ATTEMPTS } from './generation-config';

// Isolated temp dir per test — expandChapter writes chapter-XXX.md per attempt.
let tempRoot: string;

const newChapterDir = (): string => {
    const dir = path.join(tempRoot, `chapter-test-${Math.random().toString(36).slice(2)}`, 'chapter');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
};

// Mock LLM client: `format` resolves (or rejects) per the per-test behavior.
// expandChapter clones the client and calls .assistant() on the clone — the
// clone must carry the same format mock.
const createClient = (formatImpl: (config: any) => Promise<any>) => {
    const format = vi.fn(formatImpl);
    const client: any = {
        assistant: vi.fn(),
        clone: vi.fn().mockImplementation(() => ({ assistant: vi.fn(), format }))
    };
    return { client, format };
};

const baseOpts = (chapterDir: string, minWords: number) => ({
    appending: ['> 1: Chapter One', '\n\n', '- plot one'],
    chapterDir,
    assertStoryExists: () => {},
    chapterNumber: '1',
    chapterIndex: 0,
    request: '> Expand the chapter "1: Chapter One"',
    minWords
});

// Drives the abort checkpoint after a progressive placeholder has been written.
const runAbortedExpansion = async (chapterDir: string) => {
    const operation = { streamingRevisionIndexes: new Set<number>(), completed: false, ownershipConflict: false };
    let abort = false;
    const { client } = createClient(async (config: any) => {
        await config.onUpdate?.(JSON.stringify({ title: 'Partial', content: 'partial' }));
        abort = true;
        return { response: { title: 'Short', content: 'x' } };
    });
    await expect(
        expandChapter({
            ...baseOpts(chapterDir, 2),
            assertStoryExists: () => {
                if (abort) throw new Error('abort');
            },
            client,
            model: 'local/probe',
            operation
        })
    ).rejects.toThrow('abort');
    return operation;
};

// Seeds a skeleton chapter-XXX.json (as writeChapterPayload does at plotline
// time) so rollbackFailedChapterExpansion has a payload to clean up.
const seedChapterJson = (chapterDir: string, revisions: any[], title = 'The Beginning'): void => {
    fs.writeFileSync(
        path.join(chapterDir, 'chapter-001.json'),
        JSON.stringify({
            storyId: 'test',
            chapterNumber: '1',
            chapterIndex: 0,
            title,
            plotpoints: ['Opening scene'],
            context: { appending: ['> 1: The Beginning\n\n- Opening scene'], request: '> Expand the chapter "1: The Beginning"' },
            config: { systemInstructions: 'test', openingMessage: 'test' },
            revisions
        }),
        'utf-8'
    );
};

const readChapterJson = (chapterDir: string): any =>
    JSON.parse(fs.readFileSync(path.join(chapterDir, 'chapter-001.json'), 'utf-8'));

describe('countChapterWords', () => {
    it('uses whitespace consistently across spaces, newlines, and tabs', () => {
        expect(countChapterWords('one two\n\nthree\tfour ')).toBe(4);
        expect(countChapterWords('')).toBe(0);
    });
});

describe('buildAppendingFromChapters', () => {
    it('uses sequential fallback numbers for legacy missing headers', () => {
        expect(
            buildAppendingFromChapters([
                { title: 'Valid', plotpoints: ['plot'] },
                { number: '', title: 'x'.repeat(256), plotpoints: ['next'] }
            ])
        ).toEqual([
            `> 1: Valid${'\n'.repeat(6)}- plot`,
            `> 2: Chapter 2${'\n'.repeat(6)}- next`
        ]);
    });
});

describe('expandChapter retry budget (MAX_EXPAND_ATTEMPTS)', () => {
    beforeEach(() => {
        vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'story-utils-expand-test-'));
    });

    afterEach(() => {
        vi.restoreAllMocks();
        fs.rmSync(tempRoot, { recursive: true, force: true });
    });

    it('stops after 1 initial attempt + MAX_EXPAND_ATTEMPTS retries when content stays below minWords, then THROWS (no best-effort keep)', async () => {
        // Every attempt returns 50 words (below the 100-word minimum) — the
        // pre-fix loop would retry forever. The budget must stop it, and the
        // quality-gate failure must TERMINATE (throw) rather than keep the
        // short chapter — a kept short chapter would poison the next
        // chapter's context in every chaining caller.
        const shortContent = 'word '.repeat(50);
        const { client, format } = createClient(() =>
            Promise.resolve({ response: { title: 'Short Chapter', content: shortContent } })
        );
        const chapterDir = newChapterDir();
        seedChapterJson(chapterDir, []);

        await expect(expandChapter({ ...baseOpts(chapterDir, 100), client })).rejects.toThrow(
            'Chapter 1 expansion produced only 50 words (minimum: 100) after 11 attempt(s) ' +
                '(retry budget MAX_EXPAND_ATTEMPTS=10 exhausted)'
        );

        // 1 initial + 10 retries = exactly 11 calls, then the loop stops.
        expect(MAX_EXPAND_ATTEMPTS).toBe(10);
        expect(format).toHaveBeenCalledTimes(11);
        expect(format.mock.calls[1][0].request).toContain('Previous attempt produced 50 words');
        expect(format.mock.calls[1][0].request).toContain('at least 100 words');

        // ROLLBACK: the chapter returns to plotlines-only. The per-attempt
        // .md write persisted the short content, so rollback must REMOVE it.
        expect(fs.existsSync(path.join(chapterDir, 'chapter-001.md'))).toBe(false);
        // The skeleton revisions[] stays empty — no finalized revision exists.
        expect(readChapterJson(chapterDir).revisions).toEqual([]);
    });

    it('preserves copied streaming revisions during rollback', async () => {
        const previousRevision = {
            content: 'Previous good revision content.',
            wordCount: 4,
            generationTimeMs: 4321,
            model: 'local/previous'
        };
        const copiedStreamingRevision = {
            content: 'copied partial output',
            wordCount: 3,
            generationTimeMs: 0,
            model: 'local/copied'
        };
        const shortContent = 'word '.repeat(50);
        const { client, format } = createClient(() =>
            Promise.resolve({ response: { title: 'Short Chapter', content: shortContent } })
        );
        const chapterDir = newChapterDir();
        seedChapterJson(chapterDir, [previousRevision, copiedStreamingRevision]);

        await expect(
            expandChapter({ ...baseOpts(chapterDir, 100), client, model: 'local/new' })
        ).rejects.toThrow(
            'Chapter 1 expansion produced only 50 words (minimum: 100) after 11 attempt(s) ' +
                '(retry budget MAX_EXPAND_ATTEMPTS=10 exhausted)'
        );
        expect(format).toHaveBeenCalledTimes(11);

        // No progressive placeholder was created by this operation, so both
        // pre-existing revisions and their models survive unchanged.
        expect(readChapterJson(chapterDir).revisions).toEqual([previousRevision, copiedStreamingRevision]);
        const written = fs.readFileSync(path.join(chapterDir, 'chapter-001.md'), 'utf-8');
        expect(written).toBe(`## The Beginning\n\nPrevious good revision content.`);
    });

    it('removes only the failed operation progressive placeholder', async () => {
        const previousRevision = {
            content: 'previous finalized',
            wordCount: 2,
            generationTimeMs: 5,
            model: 'local/previous'
        };
        const copiedStreamingRevision = {
            content: 'copied streaming',
            wordCount: 2,
            generationTimeMs: 0,
            model: 'local/copied'
        };
        const { client, format } = createClient(async (config: any) => {
            await config.onUpdate?.(JSON.stringify({ title: 'Failed Partial', content: 'failed partial' }));
            return { response: { title: 'Short Chapter', content: 'word '.repeat(50) } };
        });
        const chapterDir = newChapterDir();
        seedChapterJson(chapterDir, [previousRevision, copiedStreamingRevision]);

        await expect(
            expandChapter({ ...baseOpts(chapterDir, 100), client, model: 'local/new' })
        ).rejects.toThrow(
            'Chapter 1 expansion produced only 50 words (minimum: 100) after 11 attempt(s) ' +
                '(retry budget MAX_EXPAND_ATTEMPTS=10 exhausted)'
        );
        expect(format).toHaveBeenCalledTimes(11);
        expect(readChapterJson(chapterDir).revisions).toEqual([previousRevision, copiedStreamingRevision]);
    });

    it('stops after the budget when every attempt rejects, and throws instead of returning empty content', async () => {
        const { client, format } = createClient(() => Promise.reject(new Error('LLM exploded')));
        const chapterDir = newChapterDir();
        seedChapterJson(chapterDir, []);

        await expect(expandChapter({ ...baseOpts(chapterDir, 100), client })).rejects.toThrow(
            'Chapter 1 expansion failed after 11 attempt(s) (retry budget MAX_EXPAND_ATTEMPTS=10 exhausted)'
        );

        // Exactly 11 calls — the pre-fix loop never terminated on this path.
        expect(format).toHaveBeenCalledTimes(11);
    });

    it('calls the LLM exactly once when the first attempt meets minWords (no budget consumed)', async () => {
        const longContent = 'word '.repeat(150);
        const { client, format } = createClient(() =>
            Promise.resolve({ response: { title: 'Long Chapter', content: longContent } })
        );
        const chapterDir = newChapterDir();

        const result = await expandChapter({ ...baseOpts(chapterDir, 100), client });

        expect(format).toHaveBeenCalledTimes(1);
        expect(result).toEqual({ title: 'Long Chapter', content: longContent });
    });

    it('accepts a 255-character expansion title on the first call', async () => {
        const title = 'T'.repeat(255);
        const content = 'word '.repeat(150);
        const { client, format } = createClient(() =>
            Promise.resolve({ response: { title, content } })
        );
        const chapterDir = newChapterDir();

        const result = await expandChapter({ ...baseOpts(chapterDir, 100), client });

        expect(format).toHaveBeenCalledTimes(1);
        expect(result).toEqual({ title, content });
    });

    it('retries an overlong expansion title and accepts the next valid response', async () => {
        const content = 'word '.repeat(150);
        let calls = 0;
        const { client, format } = createClient(() => {
            calls++;
            return Promise.resolve({
                response: {
                    title: calls === 1 ? 'x'.repeat(256) : 'Recovered Chapter',
                    content
                }
            });
        });
        const chapterDir = newChapterDir();

        const result = await expandChapter({ ...baseOpts(chapterDir, 100), client });

        expect(format).toHaveBeenCalledTimes(2);
        expect(result).toEqual({ title: 'Recovered Chapter', content });
        expect(fs.readFileSync(path.join(chapterDir, 'chapter-001.md'), 'utf-8')).toBe(
            `## Recovered Chapter\n\n${content}`
        );
    });

    it('exhausts the retry budget for persistent overlong titles and rolls back', async () => {
        const { client, format } = createClient(() =>
            Promise.resolve({ response: { title: 'x'.repeat(256), content: 'word '.repeat(150) } })
        );
        const chapterDir = newChapterDir();
        seedChapterJson(chapterDir, []);

        await expect(expandChapter({ ...baseOpts(chapterDir, 100), client })).rejects.toThrow(
            'Chapter 1 title must be 255 characters or fewer'
        );

        expect(format).toHaveBeenCalledTimes(MAX_EXPAND_ATTEMPTS + 1);
        expect(fs.existsSync(path.join(chapterDir, 'chapter-001.md'))).toBe(false);
        expect(readChapterJson(chapterDir).revisions).toEqual([]);
    });

    it('records the operation model on progressive revisions and preserves it during finalization', async () => {
        const previousRevision = {
            content: 'previous',
            wordCount: 1,
            generationTimeMs: 10,
            model: 'local/original'
        };
        const { client } = createClient(async (config: any) => {
            const content = 'progressive body';
            await config.onUpdate?.(JSON.stringify({ title: 'Progressive Chapter', content }));
            return { response: { title: 'Progressive Chapter', content } };
        });
        const chapterDir = newChapterDir();
        seedChapterJson(chapterDir, [previousRevision]);

        const result = await expandChapter({
            ...baseOpts(chapterDir, 1),
            client,
            model: 'local/expander'
        });

        expect(readChapterJson(chapterDir).revisions).toEqual([
            previousRevision,
            { content: 'progressive body', wordCount: 2, generationTimeMs: 0, model: 'local/expander' }
        ]);

        writeChapterFiles({
            chapterDir,
            chapterIndex: 0,
            storyId: 'test',
            storyline: 'storyline',
            chapterCount: 1,
            chapterNumber: '1',
            plotpoints: ['plot'],
            contextAppending: ['context'],
            request: 'request',
            result: { title: 'Final Chapter', content: 'final body' },
            generationTimeMs: 123,
            model: 'local/expander'
        });

        expect(result).toEqual({ title: 'Progressive Chapter', content: 'progressive body' });
        expect(readChapterJson(chapterDir).revisions).toEqual([
            previousRevision,
            { content: 'final body', wordCount: 2, generationTimeMs: 123, model: 'local/expander' }
        ]);
    });

    it('keeps copied streaming revisions when finalizing a different-model operation', async () => {
        const copiedStreamingRevision = {
            content: 'copied partial',
            wordCount: 2,
            generationTimeMs: 0,
            model: 'local/copied'
        };
        const { client } = createClient(async (config: any) => {
            const content = 'new partial';
            await config.onUpdate?.(JSON.stringify({ title: 'New Chapter', content }));
            return { response: { title: 'New Chapter', content } };
        });
        const chapterDir = newChapterDir();
        seedChapterJson(chapterDir, [copiedStreamingRevision]);

        const result = await expandChapter({ ...baseOpts(chapterDir, 1), client, model: 'local/new' });
        expect(readChapterJson(chapterDir).revisions).toEqual([
            copiedStreamingRevision,
            { content: 'new partial', wordCount: 2, generationTimeMs: 0, model: 'local/new' }
        ]);

        writeChapterFiles({
            chapterDir,
            chapterIndex: 0,
            storyId: 'test',
            storyline: 'storyline',
            chapterCount: 1,
            chapterNumber: '1',
            plotpoints: ['plot'],
            contextAppending: ['context'],
            request: 'request',
            result,
            generationTimeMs: 50,
            model: 'local/new'
        });
        expect(readChapterJson(chapterDir).revisions).toEqual([
            copiedStreamingRevision,
            { content: 'new partial', wordCount: 2, generationTimeMs: 50, model: 'local/new' }
        ]);
    });

    it.each([
        { copiedModel: 'local/copied', operationModel: 'local/new' },
        { copiedModel: 'local/new', operationModel: 'local/new' }
    ])(
        'appends without replacing copied streaming revision $copiedModel when operation uses $operationModel',
        async ({ copiedModel, operationModel }) => {
            const copiedStreamingRevision = {
                content: 'copied partial',
                wordCount: 2,
                generationTimeMs: 0,
                model: copiedModel
            };
            const { client } = createClient(async () => ({
                response: { title: 'Final Chapter', content: 'final body' }
            }));
            const chapterDir = newChapterDir();
            seedChapterJson(chapterDir, [copiedStreamingRevision]);

            const result = await expandChapter({ ...baseOpts(chapterDir, 1), client, model: operationModel });
            expect(result).toEqual({ title: 'Final Chapter', content: 'final body' });
            // Use a fresh result object, as legacy callers may do; operation
            // ownership still comes from the chapter's active expansion state.
            writeChapterFiles({
                chapterDir,
                chapterIndex: 0,
                storyId: 'test',
                storyline: 'storyline',
                chapterCount: 1,
                chapterNumber: '1',
                plotpoints: ['plot'],
                contextAppending: ['context'],
                request: 'request',
                result: { title: 'Final Chapter', content: 'final body' },
                generationTimeMs: 10,
                model: operationModel
            });

            expect(readChapterJson(chapterDir).revisions).toEqual([
                copiedStreamingRevision,
                { content: 'final body', wordCount: 2, generationTimeMs: 10, model: operationModel }
            ]);
        }
    );

    it.each([
        { modelA: 'local/A', modelB: 'local/B', partialAContent: 'A partial', partialBContent: 'B partial' },
        { modelA: 'local/same', modelB: 'local/same', partialAContent: 'A partial', partialBContent: 'B partial' },
        { modelA: 'local/same', modelB: 'local/same', partialAContent: 'same partial', partialBContent: 'same partial' }
    ])(
        'remaps concurrent ownership after rollback ($modelA / $modelB)',
        async ({ modelA, modelB, partialAContent, partialBContent }) => {
            const chapterDir = newChapterDir();
            seedChapterJson(chapterDir, []);
            let resolveB!: (value: any) => void;
            const bResponse = new Promise<any>((resolve) => {
                resolveB = resolve;
            });
            const { client: clientA, format: formatA } = createClient(async (config: any) => {
                await config.onUpdate?.(JSON.stringify({ title: 'A', content: partialAContent }));
                throw new Error('A failed');
            });
            const { client: clientB } = createClient(async (config: any) => {
                await config.onUpdate?.(JSON.stringify({ title: 'B', content: partialBContent }));
                return bResponse;
            });

            const operationA = expandChapter({ ...baseOpts(chapterDir, 1), client: clientA, model: modelA });
            const operationAFailure = operationA.catch((error) => error);
            const operationB = expandChapter({ ...baseOpts(chapterDir, 1), client: clientB, model: modelB });
            await vi.waitFor(
                () => {
                    expect(readChapterJson(chapterDir).revisions).toHaveLength(2);
                },
                { timeout: 2000, interval: 1 }
            );

            const failure = await operationAFailure;
            expect(failure).toBeInstanceOf(Error);
            expect(formatA).toHaveBeenCalledTimes(11);
            const partialB = { content: partialBContent, wordCount: 2, generationTimeMs: 0, model: modelB };
            expect(readChapterJson(chapterDir).revisions).toEqual([partialB]);

            resolveB({ response: { title: 'B Final', content: 'B final' } });
            const resultB = await operationB;
            expect([...resultB.operation!.streamingRevisionIndexes]).toEqual([0]);
            writeChapterFiles({
                chapterDir,
                chapterIndex: 0,
                storyId: 'test',
                storyline: 'storyline',
                chapterCount: 1,
                chapterNumber: '1',
                plotpoints: ['plot'],
                contextAppending: ['context'],
                request: 'request',
                result: resultB,
                generationTimeMs: 10,
                model: modelB,
                operation: resultB.operation
            });
            expect(readChapterJson(chapterDir).revisions).toEqual([
                { content: 'B final', wordCount: 2, generationTimeMs: 10, model: modelB }
            ]);
        }
    );

    it('reconciles a stale owned index by fingerprint without duplicating partial and final revisions', () => {
        const chapterDir = newChapterDir();
        const copiedRevision = { content: 'A partial', wordCount: 2, generationTimeMs: 0, model: 'local/A' };
        const ownedRevision = { content: 'B partial', wordCount: 2, generationTimeMs: 0, model: 'local/B' };
        seedChapterJson(chapterDir, [copiedRevision, ownedRevision]);
        const chapterPath = path.join(chapterDir, 'chapter-001.json');
        const shiftedPayload = JSON.parse(fs.readFileSync(chapterPath, 'utf-8'));
        // Simulate an external earlier-entry deletion without calling the
        // normal remap helper; fingerprint reconciliation must recover B.
        shiftedPayload.revisions.shift();
        fs.writeFileSync(chapterPath, JSON.stringify(shiftedPayload), 'utf-8');
        const operation = {
            streamingRevisionIndexes: new Set([1]),
            placeholderSnapshots: new Map([[1, ownedRevision]])
        };

        writeChapterFiles({
            chapterDir,
            chapterIndex: 0,
            storyId: 'test',
            storyline: 'storyline',
            chapterCount: 1,
            chapterNumber: '1',
            plotpoints: ['plot'],
            contextAppending: ['context'],
            request: 'request',
            result: { title: 'B Final', content: 'B final' },
            generationTimeMs: 10,
            model: 'local/B',
            operation
        });

        expect(readChapterJson(chapterDir).revisions).toEqual([
            { content: 'B final', wordCount: 2, generationTimeMs: 10, model: 'local/B' }
        ]);
    });

    it('fails closed when a legacy fallback write has multiple active operations', async () => {
        const chapterDir = newChapterDir();
        seedChapterJson(chapterDir, []);
        let resolveA!: (value: any) => void;
        let resolveB!: (value: any) => void;
        const responseA = new Promise<any>((resolve) => {
            resolveA = resolve;
        });
        const responseB = new Promise<any>((resolve) => {
            resolveB = resolve;
        });
        const { client: clientA } = createClient(async (config: any) => {
            await config.onUpdate?.(JSON.stringify({ title: 'A', content: 'A partial' }));
            return responseA;
        });
        const { client: clientB } = createClient(async (config: any) => {
            await config.onUpdate?.(JSON.stringify({ title: 'B', content: 'B partial' }));
            return responseB;
        });
        const operationA = { streamingRevisionIndexes: new Set<number>(), completed: false, ownershipConflict: false };
        const operationB = { streamingRevisionIndexes: new Set<number>(), completed: false, ownershipConflict: false };
        const pendingA = expandChapter({
            ...baseOpts(chapterDir, 1),
            client: clientA,
            model: 'local/A',
            operation: operationA
        });
        const pendingB = expandChapter({
            ...baseOpts(chapterDir, 1),
            client: clientB,
            model: 'local/B',
            operation: operationB
        });
        const partialA = { content: 'A partial', wordCount: 2, generationTimeMs: 0, model: 'local/A' };
        const partialB = { content: 'B partial', wordCount: 2, generationTimeMs: 0, model: 'local/B' };
        await vi.waitFor(() => expect(readChapterJson(chapterDir).revisions).toEqual([partialA, partialB]), {
            timeout: 2000,
            interval: 1
        });

        writeChapterFiles({
            chapterDir,
            chapterIndex: 0,
            storyId: 'test',
            storyline: 'storyline',
            chapterCount: 1,
            chapterNumber: '1',
            plotpoints: ['plot'],
            contextAppending: ['context'],
            request: 'request',
            result: { title: 'A Final', content: 'A final' },
            generationTimeMs: 10,
            model: 'local/A'
        });

        expect(readChapterJson(chapterDir).revisions).toEqual([partialA, partialB]);
        expect(operationA.ownershipConflict).toBe(true);
        expect(operationB.ownershipConflict).toBe(true);
        resolveA({ response: { title: 'A Final', content: 'A final' } });
        resolveB({ response: { title: 'B Final', content: 'B final' } });
        const [resultA, resultB] = await Promise.all([pendingA, pendingB]);
        expect(resultA).toEqual({ title: 'A Final', content: 'A final' });
        expect(resultB).toEqual({ title: 'B Final', content: 'B final' });
        expect([...operationA.streamingRevisionIndexes]).toEqual([0]);
        expect([...operationB.streamingRevisionIndexes]).toEqual([1]);
        expect(readChapterJson(chapterDir).revisions).toEqual([partialA, partialB]);
    });

    it('unregisters and rolls back an operation when an abort assertion throws', async () => {
        const chapterDir = newChapterDir();
        seedChapterJson(chapterDir, []);
        const operation = await runAbortedExpansion(chapterDir);
        const chapterPath = path.join(chapterDir, 'chapter-001.json');

        expect(operation.completed).toBe(true);
        expect(readChapterJson(chapterDir).revisions).toEqual([]);
        const indexesBeforeRemap = [...operation.streamingRevisionIndexes];
        remapExpansionOperations(chapterPath, 0);
        expect([...operation.streamingRevisionIndexes]).toEqual(indexesBeforeRemap);
        expect(indexesBeforeRemap).toEqual([0]);
    });

    it('does not consume an aborted operation partial in a later fallback write', async () => {
        const chapterDir = newChapterDir();
        seedChapterJson(chapterDir, []);
        const operation = await runAbortedExpansion(chapterDir);
        const beforeFallback = readChapterJson(chapterDir).revisions;
        expect(beforeFallback).toEqual([]);

        writeChapterFiles({
            chapterDir,
            chapterIndex: 0,
            storyId: 'test',
            storyline: 'storyline',
            chapterCount: 1,
            chapterNumber: '1',
            plotpoints: ['plot'],
            contextAppending: ['context'],
            request: 'request',
            result: { title: 'After abort', content: 'after abort final' },
            generationTimeMs: 10,
            model: 'local/probe'
        });

        expect(readChapterJson(chapterDir).revisions).toEqual([
            { content: 'after abort final', wordCount: 3, generationTimeMs: 10, model: 'local/probe' }
        ]);
        expect(operation.completed).toBe(true);
        expect([...operation.streamingRevisionIndexes]).toEqual([0]);
    });

    it('fails closed for duplicate identical same-model placeholder fingerprints', () => {
        const chapterDir = newChapterDir();
        const previous = { content: 'previous', wordCount: 1, generationTimeMs: 5, model: 'local/previous' };
        const identicalPartial = {
            content: 'same partial',
            wordCount: 2,
            generationTimeMs: 0,
            model: 'local/same'
        };
        seedChapterJson(chapterDir, [previous, identicalPartial, identicalPartial]);
        const chapterPath = path.join(chapterDir, 'chapter-001.json');
        const shiftedPayload = JSON.parse(fs.readFileSync(chapterPath, 'utf-8'));
        shiftedPayload.revisions.shift();
        fs.writeFileSync(chapterPath, JSON.stringify(shiftedPayload), 'utf-8');
        const operation = {
            streamingRevisionIndexes: new Set([1]),
            placeholderSnapshots: new Map([[1, identicalPartial]]),
            completed: false,
            ownershipConflict: false
        };

        writeChapterFiles({
            chapterDir,
            chapterIndex: 0,
            storyId: 'test',
            storyline: 'storyline',
            chapterCount: 1,
            chapterNumber: '1',
            plotpoints: ['plot'],
            contextAppending: ['context'],
            request: 'request',
            result: { title: 'A Final', content: 'A final' },
            generationTimeMs: 10,
            model: 'local/same',
            operation
        });

        expect(readChapterJson(chapterDir).revisions).toEqual([identicalPartial, identicalPartial]);
        expect([...operation.streamingRevisionIndexes]).toEqual([]);
        expect(operation.ownershipConflict).toBe(true);
        expect(operation.completed).toBe(true);
    });

    it('migrates legacy history and result through progressive writes and finalization', async () => {
        const legacyHistory = {
            content: 'legacy body',
            wordCount: 2,
            generationTimeMs: 5,
            model: 'local/legacy'
        };
        const legacyResult = {
            content: 'legacy result',
            wordCount: 7,
            generationTimeMs: 9,
            model: 'local/result'
        };
        const chapterDir = newChapterDir();
        fs.writeFileSync(
            path.join(chapterDir, 'chapter-001.json'),
            JSON.stringify({
                storyId: 'test',
                chapterNumber: '1',
                chapterIndex: 0,
                title: 'Legacy',
                history: [legacyHistory],
                result: { content: 'legacy result', model: 'local/result' },
                expansion: { wordCount: 7 },
                generationTimeMs: 9
            }),
            'utf-8'
        );
        const { client } = createClient(async (config: any) => {
            const content = 'progressive body';
            await config.onUpdate?.(JSON.stringify({ title: 'New Chapter', content }));
            return { response: { title: 'New Chapter', content: 'final body' } };
        });

        const result = await expandChapter({ ...baseOpts(chapterDir, 1), client, model: 'local/new' });
        expect(readChapterJson(chapterDir).revisions).toEqual([
            legacyHistory,
            legacyResult,
            { content: 'progressive body', wordCount: 2, generationTimeMs: 0, model: 'local/new' }
        ]);

        writeChapterFiles({
            chapterDir,
            chapterIndex: 0,
            storyId: 'test',
            storyline: 'storyline',
            chapterCount: 1,
            chapterNumber: '1',
            plotpoints: ['plot'],
            contextAppending: ['context'],
            request: 'request',
            result,
            generationTimeMs: 50,
            model: 'local/new'
        });
        expect(readChapterJson(chapterDir).revisions).toEqual([
            legacyHistory,
            legacyResult,
            { content: 'final body', wordCount: 2, generationTimeMs: 50, model: 'local/new' }
        ]);
    });

    it('preserves and migrates legacy fields in a fork skeleton', () => {
        const chapterDir = newChapterDir();
        const legacyHistory = {
            content: 'legacy body',
            wordCount: 2,
            generationTimeMs: 5,
            model: 'local/legacy'
        };
        fs.writeFileSync(
            path.join(chapterDir, 'chapter-001.json'),
            JSON.stringify({
                storyId: 'test',
                chapterNumber: '1',
                chapterIndex: 0,
                title: 'Legacy',
                revisions: [],
                history: [legacyHistory],
                result: { content: 'legacy result' },
                expansion: { wordCount: 4, model: 'local/expansion' },
                generationTimeMs: 8
            }),
            'utf-8'
        );

        writeChapterPayload({
            chapterDir,
            chapterIndex: 0,
            storyId: 'test',
            storyline: 'storyline',
            chapterCount: 1,
            chapterNumber: '1',
            plotpoints: ['plot'],
            contextAppending: ['context'],
            request: 'request',
            preserveRevisions: true
        });

        const skeleton = readChapterJson(chapterDir);
        expect(skeleton.revisions).toEqual([
            legacyHistory,
            { content: 'legacy result', wordCount: 4, generationTimeMs: 8, model: 'local/expansion' }
        ]);
        expect(skeleton).not.toHaveProperty('history');
        expect(skeleton).not.toHaveProperty('result');
        expect(skeleton).not.toHaveProperty('expansion');
    });

    it('preserves model ids when migrating legacy history revisions', () => {
        const chapterDir = newChapterDir();
        fs.writeFileSync(
            path.join(chapterDir, 'chapter-001.json'),
            JSON.stringify({
                storyId: 'test',
                chapterNumber: '1',
                chapterIndex: 0,
                title: 'Legacy',
                history: [
                    { content: 'legacy partial', wordCount: 2, generationTimeMs: 0, model: 'local/legacy' }
                ],
                result: { content: 'legacy result', model: 'local/result' },
                expansion: { wordCount: 7 },
                generationTimeMs: 9
            }),
            'utf-8'
        );

        writeChapterFiles({
            chapterDir,
            chapterIndex: 0,
            storyId: 'test',
            storyline: 'storyline',
            chapterCount: 1,
            chapterNumber: '1',
            plotpoints: ['plot'],
            contextAppending: ['context'],
            request: 'request',
            result: { title: 'New Chapter', content: 'new body' },
            generationTimeMs: 50,
            model: 'local/new'
        });

        expect(readChapterJson(chapterDir).revisions).toEqual([
            { content: 'legacy partial', wordCount: 2, generationTimeMs: 0, model: 'local/legacy' },
            { content: 'legacy result', wordCount: 7, generationTimeMs: 9, model: 'local/result' },
            { content: 'new body', wordCount: 2, generationTimeMs: 50, model: 'local/new' }
        ]);
    });

    it('does not increment completion again after a timestamp-less legacy finalized result', () => {
        const chapterDir = newChapterDir();
        const databaseDir = path.dirname(chapterDir);
        const plotpointPath = path.join(databaseDir, 'plotpoint.json');
        fs.writeFileSync(plotpointPath, JSON.stringify({ chapterCompleted: 1 }), 'utf-8');
        seedChapterJson(chapterDir, []);
        const chapterPath = path.join(chapterDir, 'chapter-001.json');
        const legacyPayload = JSON.parse(fs.readFileSync(chapterPath, 'utf-8'));
        legacyPayload.result = { content: 'legacy finalized body', model: 'local/legacy' };
        fs.writeFileSync(chapterPath, JSON.stringify(legacyPayload), 'utf-8');

        writeChapterFiles({
            chapterDir,
            chapterIndex: 0,
            storyId: 'test',
            storyline: 'storyline',
            chapterCount: 1,
            chapterNumber: '1',
            plotpoints: ['plot'],
            contextAppending: ['context'],
            request: 'request',
            result: { title: 'New', content: 'new body' },
            generationTimeMs: 10,
            model: 'local/new'
        });

        expect(JSON.parse(fs.readFileSync(plotpointPath, 'utf-8')).chapterCompleted).toBe(1);
        expect(readChapterJson(chapterDir).revisions).toEqual([
            { content: 'legacy finalized body', wordCount: 0, model: 'local/legacy' },
            { content: 'new body', wordCount: 2, generationTimeMs: 10, model: 'local/new' }
        ]);
    });

    it('restores markdown from timestamp-less legacy result and history on rollback', async () => {
        const legacyHistory = {
            content: 'legacy history body',
            wordCount: 2,
            model: 'local/legacy-history'
        };
        const chapterDir = newChapterDir();
        fs.writeFileSync(
            path.join(chapterDir, 'chapter-001.json'),
            JSON.stringify({
                storyId: 'test',
                chapterNumber: '1',
                chapterIndex: 0,
                title: 'Legacy title',
                history: [legacyHistory],
                result: { content: 'legacy finalized body', model: 'local/legacy' }
            }),
            'utf-8'
        );
        const markdownPath = path.join(chapterDir, 'chapter-001.md');
        fs.writeFileSync(markdownPath, '## Failed attempt\n\nfailed partial', 'utf-8');
        const { client } = createClient(() => Promise.reject(new Error('failed')));

        await expect(
            expandChapter({ ...baseOpts(chapterDir, 1), client, model: 'local/new' })
        ).rejects.toThrow('Chapter 1 expansion failed');

        expect(readChapterJson(chapterDir).revisions).toEqual([
            legacyHistory,
            { content: 'legacy finalized body', wordCount: 0, model: 'local/legacy' }
        ]);
        expect(fs.readFileSync(markdownPath, 'utf-8')).toBe('## Legacy title\n\nlegacy finalized body');
    });

    it('sanitizes rollback JSON and markdown titles with the stored chapter number', async () => {
        const chapterDir = newChapterDir();
        const overlongTitle = 'x'.repeat(256);
        seedChapterJson(
            chapterDir,
            [{ content: 'previous body', wordCount: 2, generationTimeMs: 10 }],
            overlongTitle
        );
        const chapterJsonPath = path.join(chapterDir, 'chapter-001.json');
        const payload = JSON.parse(fs.readFileSync(chapterJsonPath, 'utf-8'));
        payload.chapterNumber = '17';
        fs.writeFileSync(chapterJsonPath, JSON.stringify(payload, null, 2), 'utf-8');
        const { client } = createClient(() => Promise.reject(new Error('failed')));

        await expect(expandChapter({ ...baseOpts(chapterDir, 1), client })).rejects.toThrow(
            'Chapter 1 expansion failed'
        );

        const rolledBack = readChapterJson(chapterDir);
        expect(rolledBack.title).toBe('Chapter 17');
        expect(JSON.stringify(rolledBack)).not.toContain(overlongTitle);
        expect(fs.readFileSync(path.join(chapterDir, 'chapter-001.md'), 'utf-8')).toBe(
            '## Chapter 17\n\nprevious body'
        );
    });

    it('replaces plotpoint-only overlong titles in rollback context', async () => {
        const chapterDir = newChapterDir();
        const databaseDir = path.dirname(chapterDir);
        const overlongTitle = 'p'.repeat(256);
        fs.writeFileSync(
            path.join(databaseDir, 'plotpoint.json'),
            JSON.stringify({
                storyId: 'test',
                chapters: [{ number: '17', title: overlongTitle, plotpoints: ['plot'] }]
            }),
            'utf-8'
        );
        seedChapterJson(
            chapterDir,
            [{ content: 'previous body', wordCount: 2, generationTimeMs: 10 }],
            'Valid payload'
        );
        const chapterJsonPath = path.join(chapterDir, 'chapter-001.json');
        const payload = JSON.parse(fs.readFileSync(chapterJsonPath, 'utf-8'));
        payload.chapterNumber = '17';
        payload.context = {
            request: `request ${overlongTitle}`,
            appending: [`> 17: ${overlongTitle}`, 'ordinary prose']
        };
        fs.writeFileSync(chapterJsonPath, JSON.stringify(payload, null, 2), 'utf-8');
        const { client } = createClient(() => Promise.reject(new Error('failed')));

        await expect(
            expandChapter({ ...baseOpts(chapterDir, 1), chapterNumber: '17', client })
        ).rejects.toThrow('Chapter 17 expansion failed');

        const rolledBack = readChapterJson(chapterDir);
        expect(rolledBack.title).toBe('Valid payload');
        expect(rolledBack.context).toEqual({
            request: 'request Chapter 17',
            appending: ['> 17: Chapter 17', 'ordinary prose']
        });
        expect(fs.readFileSync(path.join(chapterDir, 'chapter-001.md'), 'utf-8')).toBe(
            '## Valid payload\n\nprevious body'
        );
    });

    it('sanitizes an overlong progressive title in chapter markdown', async () => {
        const chapterDir = newChapterDir();
        let progressiveMarkdown = '';
        const { client } = createClient(async (config: any) => {
            await config.onUpdate?.(
                JSON.stringify({ title: 'x'.repeat(256), content: 'progressive body' })
            );
            progressiveMarkdown = fs.readFileSync(path.join(chapterDir, 'chapter-001.md'), 'utf-8');
            return { response: { title: 'Final Chapter', content: 'final body' } };
        });

        const result = await expandChapter({ ...baseOpts(chapterDir, 1), client });

        expect(progressiveMarkdown).toBe('## Chapter 1\n\nprogressive body');
        expect(result).toEqual({ title: 'Final Chapter', content: 'final body' });
    });

    it('sanitizes an overlong title in the defensive final chapter writer', () => {
        const chapterDir = newChapterDir();
        seedChapterJson(chapterDir, []);

        writeChapterFiles({
            chapterDir,
            chapterIndex: 0,
            storyId: 'test',
            storyline: 'storyline',
            chapterCount: 1,
            chapterNumber: '1',
            plotpoints: ['plot'],
            contextAppending: ['context'],
            request: 'request',
            result: { title: 'x'.repeat(256), content: 'final body' },
            generationTimeMs: 10
        });

        expect(readChapterJson(chapterDir).title).toBe('Chapter 1');
        expect(fs.readFileSync(path.join(chapterDir, 'chapter-001.md'), 'utf-8')).toBe(
            '## Chapter 1\n\nfinal body'
        );
    });

    it('sanitizes legacy storyName on increment and decrement counter writes', () => {
        const chapterDir = newChapterDir();
        const databaseDir = path.dirname(chapterDir);
        const plotpointPath = path.join(databaseDir, 'plotpoint.json');
        const overlongStoryName = 's'.repeat(256);
        const overlongChapterTitle = 'c'.repeat(256);
        const base = {
            storyId: 'abcdefgh-rest',
            storyName: overlongStoryName,
            storyline: 'storyline',
            chapterCompleted: 1,
            chapters: [
                { number: '17', title: 'Valid', plotpoints: ['plot'] },
                { number: '2', title: overlongChapterTitle, plotpoints: ['next'] }
            ]
        };
        const safeChapters = [
            { number: '17', title: 'Valid', plotpoints: ['plot'] },
            { number: '2', title: 'Chapter 2', plotpoints: ['next'] }
        ];
        fs.writeFileSync(plotpointPath, JSON.stringify(base, null, 2), 'utf-8');

        incrementPlotpointChapterCompleted(databaseDir);
        expect(JSON.parse(fs.readFileSync(plotpointPath, 'utf-8'))).toEqual({
            ...base,
            storyName: 'abcdefgh',
            chapterCompleted: 2,
            chapters: safeChapters
        });

        fs.writeFileSync(plotpointPath, JSON.stringify({ ...base, chapterCompleted: 2 }, null, 2), 'utf-8');
        decrementPlotpointChapterCompleted(databaseDir);
        expect(JSON.parse(fs.readFileSync(plotpointPath, 'utf-8'))).toEqual({
            ...base,
            storyName: 'abcdefgh',
            chapterCompleted: 1,
            chapters: safeChapters
        });

        const normal = { ...base, storyName: 'Normal story', chapterCompleted: 1 };
        fs.writeFileSync(plotpointPath, JSON.stringify(normal, null, 2), 'utf-8');
        incrementPlotpointChapterCompleted(databaseDir);
        expect(JSON.parse(fs.readFileSync(plotpointPath, 'utf-8')).storyName).toBe('Normal story');
        fs.writeFileSync(plotpointPath, JSON.stringify({ ...normal, chapterCompleted: 2 }, null, 2), 'utf-8');
        decrementPlotpointChapterCompleted(databaseDir);
        expect(JSON.parse(fs.readFileSync(plotpointPath, 'utf-8')).storyName).toBe('Normal story');
    });
});

describe('buildStoryChapterTitleReplacements', () => {
    beforeEach(() => {
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'story-utils-title-map-test-'));
    });

    afterEach(() => {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    });

    it('registers payload and plotpoint titles with independent chapter numbers', () => {
        const chapterDir = newChapterDir();
        const databaseDir = path.dirname(chapterDir);
        const payloadTitle = 'p'.repeat(256);
        const plotpointTitle = 'q'.repeat(256);
        fs.writeFileSync(
            path.join(databaseDir, 'plotpoint.json'),
            JSON.stringify({ chapters: [{ number: '1', title: plotpointTitle, plotpoints: [] }] }),
            'utf-8'
        );
        fs.writeFileSync(
            path.join(chapterDir, 'chapter-001.json'),
            JSON.stringify({ chapterNumber: '17', title: payloadTitle }),
            'utf-8'
        );

        const replacements = buildStoryChapterTitleReplacements(databaseDir, chapterDir);
        expect(Object.fromEntries(replacements)).toEqual({
            [payloadTitle]: 'Chapter 17',
            [plotpointTitle]: 'Chapter 1'
        });
    });

    it('falls back to the stored plotpoint number when payload chapterNumber is missing', () => {
        const chapterDir = newChapterDir();
        const databaseDir = path.dirname(chapterDir);
        const payloadTitle = 'p'.repeat(256);
        const plotpointTitle = 'q'.repeat(256);
        fs.writeFileSync(
            path.join(databaseDir, 'plotpoint.json'),
            JSON.stringify({ chapters: [{ number: '17', title: plotpointTitle, plotpoints: [] }] }),
            'utf-8'
        );
        fs.writeFileSync(
            path.join(chapterDir, 'chapter-001.json'),
            JSON.stringify({ title: payloadTitle }),
            'utf-8'
        );

        const replacements = buildStoryChapterTitleReplacements(databaseDir, chapterDir);
        expect(Object.fromEntries(replacements)).toEqual({
            [payloadTitle]: 'Chapter 17',
            [plotpointTitle]: 'Chapter 17'
        });
    });
});

describe('resolveStoryClientModel', () => {
    it('uses the created client model and retains request/default fallbacks for mocks', () => {
        const client = { model: vi.fn(() => 'local/resolved') } as any;
        expect(resolveStoryClientModel(client, 'local/request')).toBe('local/resolved');
        expect(resolveStoryClientModel({} as any, 'local/request')).toBe('local/request');
        expect(DEFAULT_CLIENT_MODEL_ID).toBe('local/mock-default');
        expect(resolveStoryClientModel({} as any)).toBe(DEFAULT_CLIENT_MODEL_ID);
    });
});
