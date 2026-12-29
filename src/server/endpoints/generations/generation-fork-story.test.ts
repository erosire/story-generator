/**
 * @vitest-environment node
 * Fork provenance tests use a mocked logical client whose model id is
 * deliberately different from every model stored in the source story.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./generation-config', () => {
    const makeClient = (model: string): any => {
        const client: any = {
            model: vi.fn(() => model),
            system: vi.fn(),
            user: vi.fn(),
            assistant: vi.fn(),
            messages: [],
            format: vi.fn(async (config: any) => {
                const request = typeof config?.request === 'string' ? config.request : '';
                if (!request.includes('Expand the chapter')) {
                    throw new Error(`Unexpected non-expansion request: ${request}`);
                }
                return {
                    response: {
                        title: 'Fork Expanded Chapter',
                        content: 'fork expansion body'
                    }
                };
            }),
            structure: vi.fn()
        };
        client.clone = vi.fn(() => makeClient(model));
        return client;
    };

    const forkClient = makeClient('local/fork');
    return {
        useApiMethod: 'format',
        OPENING_USER_MESSAGE: 'opening',
        STORY_REQUEST_MESSAGE: 'story request',
        MAX_EXPAND_ATTEMPTS: 0,
        MAX_STALL_RETRIES: 1,
        PLOTPOINT_STALL_TIMEOUT_MS: 1000,
        PREVIOUS_EXPANDED_CHAPTERS: 1,
        EXPAND_TIMEOUT_MS: 1000,
        MIN_WORDS_PER_CHAPTER: 1,
        TARGET_WORD_COUNT_PROMPT: '1 word',
        MIN_PLOTPOINTS_PER_CHAPTER: 1,
        REFUSAL_PATTERNS: [],
        DATABASE_BASE_DIR: 'storyboard',
        DEFAULT_CLIENT_MODEL_ID: 'local/basalt',
        CLIENT: forkClient,
        CLIENTS: { 'local/fork': forkClient },
        ensureClients: vi.fn(async () => undefined),
        parseClientId: (raw: unknown) =>
            typeof raw === 'string' && raw.length > 0 ? { clientId: raw } : {},
        resolveClient: vi.fn(() => forkClient)
    };
});

vi.mock('@runtime/data/prompts', () => ({
    KIMIK2_INSTRUCTIONS: 'instructions',
    KIMIK2_OPENING: 'opening'
}));

import { DATABASE_BASE_DIR } from './generation-config';
import { forkStory } from './generation-fork-story';

const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'story-fork-model-test-'));
const sourceStoryId = 'source';
const forkStoryId = 'fork';
const sourceDir = path.join(projectRoot, DATABASE_BASE_DIR, sourceStoryId);
const forkDir = path.join(projectRoot, DATABASE_BASE_DIR, forkStoryId);

const sourceChapters = [
    { number: '1', title: 'One', plotpoints: ['plot one'], model: 'local/plotline-A' },
    { number: '2', title: 'Two', plotpoints: ['plot two'], model: 'local/plotline-B' }
];
const sourceRevisions = [
    { content: 'copied revision one', wordCount: 3, generationTimeMs: 10, model: 'local/revision-A' },
    { content: 'copied revision two', wordCount: 3, generationTimeMs: 20, model: 'local/revision-B' }
];
const forkSourceRevision = {
    content: 'source fork revision',
    wordCount: 3,
    generationTimeMs: 30,
    model: 'local/revision-C'
};

const writeSourceFixtures = () => {
    const sourceChapterDir = path.join(sourceDir, 'chapter');
    fs.mkdirSync(sourceChapterDir, { recursive: true });
    fs.writeFileSync(
        path.join(sourceDir, 'plotpoint.json'),
        JSON.stringify({
            storyId: sourceStoryId,
            storyName: 'Source story',
            storyline: 'Source storyline',
            chapterCount: 2,
            chapters: sourceChapters,
            createdAt: '2026-01-01T00:00:00.000Z'
        }),
        'utf-8'
    );
    const payload = (chapterIndex: number, revisions: any[]) => ({
        storyId: sourceStoryId,
        storyline: 'Source storyline',
        chapterCount: 2,
        chapterNumber: String(chapterIndex + 1),
        chapterIndex,
        title: sourceChapters[chapterIndex].title,
        plotpoints: sourceChapters[chapterIndex].plotpoints,
        context: { appending: ['source context'], request: '> Expand the chapter' },
        config: { systemInstructions: 'test', openingMessage: 'test' },
        revisions
    });
    fs.writeFileSync(
        path.join(sourceChapterDir, 'chapter-001.json'),
        JSON.stringify(payload(0, sourceRevisions)),
        'utf-8'
    );
    fs.writeFileSync(
        path.join(sourceChapterDir, 'chapter-002.json'),
        JSON.stringify(payload(1, [forkSourceRevision])),
        'utf-8'
    );
};

describe('forkStory model provenance', () => {
    beforeEach(() => {
        fs.mkdirSync(projectRoot, { recursive: true });
        vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
        writeSourceFixtures();
    });

    afterEach(() => {
        fs.rmSync(projectRoot, { recursive: true, force: true });
        vi.restoreAllMocks();
    });

    it('copies source model ids and records the fork model on new revisions', async () => {
        await forkStory({
            newStoryId: forkStoryId,
            sourceStoryId,
            chapterIndex: 1,
            root: projectRoot,
            clientId: 'local/fork'
        });

        const forkPlotpoint = JSON.parse(fs.readFileSync(path.join(forkDir, 'plotpoint.json'), 'utf-8'));
        expect(forkPlotpoint.chapters).toEqual(sourceChapters);
        expect(forkPlotpoint.chapterCompleted).toBe(2);

        const copiedChapter = JSON.parse(
            fs.readFileSync(path.join(forkDir, 'chapter', 'chapter-001.json'), 'utf-8')
        );
        expect(copiedChapter.revisions).toEqual(sourceRevisions);

        const expandedChapter = JSON.parse(
            fs.readFileSync(path.join(forkDir, 'chapter', 'chapter-002.json'), 'utf-8')
        );
        expect(expandedChapter.revisions).toEqual([
            forkSourceRevision,
            {
                content: 'fork expansion body',
                wordCount: 3,
                generationTimeMs: expect.any(Number),
                model: 'local/fork'
            }
        ]);

        const sourceChapter = JSON.parse(
            fs.readFileSync(path.join(sourceDir, 'chapter', 'chapter-002.json'), 'utf-8')
        );
        expect(sourceChapter.revisions).toEqual([forkSourceRevision]);
    });

    it('counts timestamp-less legacy finalized revisions without double-counting fork expansion', async () => {
        const sourceChapterDir = path.join(sourceDir, 'chapter');
        const firstChapterPath = path.join(sourceChapterDir, 'chapter-001.json');
        const firstPayload = JSON.parse(fs.readFileSync(firstChapterPath, 'utf-8'));
        firstPayload.revisions = [
            { content: 'legacy copied body', wordCount: 2, model: 'local/legacy-copied' }
        ];
        fs.writeFileSync(firstChapterPath, JSON.stringify(firstPayload), 'utf-8');
        const secondChapterPath = path.join(sourceChapterDir, 'chapter-002.json');
        const secondPayload = JSON.parse(fs.readFileSync(secondChapterPath, 'utf-8'));
        secondPayload.revisions = [];
        secondPayload.result = { content: 'legacy fork body', model: 'local/legacy-fork' };
        fs.writeFileSync(secondChapterPath, JSON.stringify(secondPayload), 'utf-8');
        // Make the fork duration deterministic: start and finish both read 1000ms.
        vi.spyOn(Date, 'now').mockReturnValue(1000);

        await forkStory({
            newStoryId: forkStoryId,
            sourceStoryId,
            chapterIndex: 1,
            root: projectRoot,
            clientId: 'local/fork'
        });

        const forkPlotpoint = JSON.parse(fs.readFileSync(path.join(forkDir, 'plotpoint.json'), 'utf-8'));
        expect(forkPlotpoint.chapterCompleted).toBe(2);
        const copiedChapter = JSON.parse(
            fs.readFileSync(path.join(forkDir, 'chapter', 'chapter-001.json'), 'utf-8')
        );
        expect(copiedChapter.revisions).toEqual([
            { content: 'legacy copied body', wordCount: 2, model: 'local/legacy-copied' }
        ]);
        const expandedChapter = JSON.parse(
            fs.readFileSync(path.join(forkDir, 'chapter', 'chapter-002.json'), 'utf-8')
        );
        expect(expandedChapter.revisions).toEqual([
            { content: 'legacy fork body', wordCount: 0, model: 'local/legacy-fork' },
            {
                content: 'fork expansion body',
                wordCount: 3,
                generationTimeMs: 1,
                model: 'local/fork'
            }
        ]);
    });

    it('counts a pending post-fork chapter once when copied history is retained', async () => {
        const sourceChapterPath = path.join(sourceDir, 'chapter', 'chapter-002.json');
        const pendingPayload = JSON.parse(fs.readFileSync(sourceChapterPath, 'utf-8'));
        pendingPayload.revisions = [];
        fs.writeFileSync(sourceChapterPath, JSON.stringify(pendingPayload), 'utf-8');

        await forkStory({
            newStoryId: forkStoryId,
            sourceStoryId,
            chapterIndex: 1,
            root: projectRoot,
            clientId: 'local/fork'
        });

        const forkPlotpoint = JSON.parse(fs.readFileSync(path.join(forkDir, 'plotpoint.json'), 'utf-8'));
        expect(forkPlotpoint.chapterCompleted).toBe(2);
        const expandedChapter = JSON.parse(
            fs.readFileSync(path.join(forkDir, 'chapter', 'chapter-002.json'), 'utf-8')
        );
        expect(expandedChapter.revisions).toEqual([
            {
                content: 'fork expansion body',
                wordCount: 3,
                generationTimeMs: expect.any(Number),
                model: 'local/fork'
            }
        ]);
    });
});
