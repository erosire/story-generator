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

    it('sanitizes overlong legacy titles while preserving the source story', async () => {
        const overlongTitle = 'x'.repeat(256);
        const overlongStoryName = 'S'.repeat(256);
        const sourcePlotpointPath = path.join(sourceDir, 'plotpoint.json');
        const sourceMeta = JSON.parse(fs.readFileSync(sourcePlotpointPath, 'utf-8'));
        sourceMeta.storyName = overlongStoryName;
        sourceMeta.chapters[0].title = overlongTitle;
        fs.writeFileSync(sourcePlotpointPath, JSON.stringify(sourceMeta, null, 2), 'utf-8');
        const sourceChapterPath = path.join(sourceDir, 'chapter', 'chapter-001.json');
        const sourcePayload = JSON.parse(fs.readFileSync(sourceChapterPath, 'utf-8'));
        sourcePayload.title = overlongTitle;
        sourcePayload.context.request = `> Expand the chapter "1: ${overlongTitle}"`;
        sourcePayload.context.appending = [`> 1: ${overlongTitle}`];
        fs.writeFileSync(sourceChapterPath, JSON.stringify(sourcePayload, null, 2), 'utf-8');
        fs.writeFileSync(
            path.join(sourceDir, 'chapter', 'chapter-001.md'),
            `## ${overlongTitle}\n\nlegacy markdown`,
            'utf-8'
        );

        await forkStory({
            newStoryId: forkStoryId,
            sourceStoryId,
            chapterIndex: 1,
            root: projectRoot,
            clientId: 'local/fork'
        });

        const forkPlotpoint = JSON.parse(fs.readFileSync(path.join(forkDir, 'plotpoint.json'), 'utf-8'));
        expect(forkPlotpoint.storyName).toBe(forkStoryId.slice(0, 8));
        expect(forkPlotpoint.chapters.map((chapter: any) => chapter.title)).toEqual(['Chapter 1', 'Two']);
        const copiedChapter = JSON.parse(
            fs.readFileSync(path.join(forkDir, 'chapter', 'chapter-001.json'), 'utf-8')
        );
        expect(copiedChapter.title).toBe('Chapter 1');
        expect(JSON.stringify(copiedChapter)).not.toContain(overlongTitle);
        expect(fs.readFileSync(path.join(forkDir, 'chapter', 'chapter-001.md'), 'utf-8')).toBe(
            '## Chapter 1\n\ncopied revision two'
        );
        const unchangedSource = JSON.parse(fs.readFileSync(sourcePlotpointPath, 'utf-8'));
        expect(unchangedSource.chapters[0].title).toBe(overlongTitle);
        expect(unchangedSource.storyName).toBe(overlongStoryName);
    });

    it('sanitizes a markdown-only overlong heading with the stored chapter number', async () => {
        const overlongHeading = 'm'.repeat(256);
        const sourcePlotpointPath = path.join(sourceDir, 'plotpoint.json');
        const sourceMeta = JSON.parse(fs.readFileSync(sourcePlotpointPath, 'utf-8'));
        sourceMeta.chapters[0].number = '17';
        fs.writeFileSync(sourcePlotpointPath, JSON.stringify(sourceMeta, null, 2), 'utf-8');
        const sourceChapterPath = path.join(sourceDir, 'chapter', 'chapter-001.json');
        const sourcePayload = JSON.parse(fs.readFileSync(sourceChapterPath, 'utf-8'));
        sourcePayload.chapterNumber = '17';
        fs.writeFileSync(sourceChapterPath, JSON.stringify(sourcePayload, null, 2), 'utf-8');
        fs.writeFileSync(
            path.join(sourceDir, 'chapter', 'chapter-001.md'),
            `## ${overlongHeading}\n\nmarkdown-only body`,
            'utf-8'
        );

        await forkStory({
            newStoryId: forkStoryId,
            sourceStoryId,
            chapterIndex: 1,
            root: projectRoot,
            clientId: 'local/fork'
        });

        expect(fs.readFileSync(path.join(forkDir, 'chapter', 'chapter-001.md'), 'utf-8')).toBe(
            '## Chapter 17\n\nmarkdown-only body'
        );
        const forkPlotpoint = JSON.parse(fs.readFileSync(path.join(forkDir, 'plotpoint.json'), 'utf-8'));
        expect(forkPlotpoint.chapters[0]).toMatchObject({ number: '17', title: 'One' });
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

    it('sanitizes nested-only titles and replaces their unambiguous copied context', async () => {
        const nestedTitle = 'nested-'.repeat(40);
        const sourceChapterPath = path.join(sourceDir, 'chapter', 'chapter-001.json');
        const sourcePayload = JSON.parse(fs.readFileSync(sourceChapterPath, 'utf-8'));
        sourcePayload.result = { title: nestedTitle, content: 'legacy result body' };
        sourcePayload.context.request = `request ${nestedTitle}`;
        sourcePayload.context.appending = [`> 1: ${nestedTitle}`];
        fs.writeFileSync(sourceChapterPath, JSON.stringify(sourcePayload, null, 2), 'utf-8');

        await forkStory({
            newStoryId: forkStoryId,
            sourceStoryId,
            chapterIndex: 1,
            root: projectRoot,
            clientId: 'local/fork'
        });

        const copiedChapter = JSON.parse(
            fs.readFileSync(path.join(forkDir, 'chapter', 'chapter-001.json'), 'utf-8')
        );
        expect(copiedChapter.result).toEqual({ title: 'Chapter 1', content: 'legacy result body' });
        expect(copiedChapter.context.request).toBe('request Chapter 1');
        expect(copiedChapter.context.appending).toEqual(['> 1: Chapter 1']);
    });

    it('keeps payload and plotpoint fallback numbers independent', async () => {
        const payloadTitle = 'p'.repeat(256);
        const plotpointTitle = 'q'.repeat(256);
        const sourcePlotpointPath = path.join(sourceDir, 'plotpoint.json');
        const sourceMeta = JSON.parse(fs.readFileSync(sourcePlotpointPath, 'utf-8'));
        sourceMeta.chapters[0].number = '1';
        sourceMeta.chapters[0].title = plotpointTitle;
        fs.writeFileSync(sourcePlotpointPath, JSON.stringify(sourceMeta, null, 2), 'utf-8');

        const sourceChapterPath = path.join(sourceDir, 'chapter', 'chapter-001.json');
        const sourcePayload = JSON.parse(fs.readFileSync(sourceChapterPath, 'utf-8'));
        sourcePayload.chapterNumber = '17';
        sourcePayload.title = payloadTitle;
        sourcePayload.context.request = `payload ${payloadTitle}; plotpoint ${plotpointTitle}`;
        sourcePayload.context.appending = [`> 17: ${payloadTitle}; > 1: ${plotpointTitle}`];
        fs.writeFileSync(sourceChapterPath, JSON.stringify(sourcePayload, null, 2), 'utf-8');

        await forkStory({
            newStoryId: forkStoryId,
            sourceStoryId,
            chapterIndex: 1,
            root: projectRoot,
            clientId: 'local/fork'
        });

        const forkPlotpoint = JSON.parse(fs.readFileSync(path.join(forkDir, 'plotpoint.json'), 'utf-8'));
        expect(forkPlotpoint.chapters[0].title).toBe('Chapter 1');
        const copiedChapter = JSON.parse(
            fs.readFileSync(path.join(forkDir, 'chapter', 'chapter-001.json'), 'utf-8')
        );
        expect(copiedChapter.title).toBe('Chapter 17');
        expect(copiedChapter.context.request).toBe('payload Chapter 17; plotpoint Chapter 1');
        expect(copiedChapter.context.appending).toEqual(['> 17: Chapter 17; > 1: Chapter 1']);
    });

    it('uses the plotpoint number for payload fallback when chapterNumber is missing', async () => {
        const payloadTitle = 'p'.repeat(256);
        const sourcePlotpointPath = path.join(sourceDir, 'plotpoint.json');
        const sourceMeta = JSON.parse(fs.readFileSync(sourcePlotpointPath, 'utf-8'));
        sourceMeta.chapters[0].number = '17';
        fs.writeFileSync(sourcePlotpointPath, JSON.stringify(sourceMeta, null, 2), 'utf-8');

        const sourceChapterPath = path.join(sourceDir, 'chapter', 'chapter-001.json');
        const sourcePayload = JSON.parse(fs.readFileSync(sourceChapterPath, 'utf-8'));
        delete sourcePayload.chapterNumber;
        sourcePayload.title = payloadTitle;
        sourcePayload.context.request = `request ${payloadTitle}`;
        sourcePayload.context.appending = [`> 17: ${payloadTitle}`];
        fs.writeFileSync(sourceChapterPath, JSON.stringify(sourcePayload, null, 2), 'utf-8');

        await forkStory({
            newStoryId: forkStoryId,
            sourceStoryId,
            chapterIndex: 1,
            root: projectRoot,
            clientId: 'local/fork'
        });

        const copiedChapter = JSON.parse(
            fs.readFileSync(path.join(forkDir, 'chapter', 'chapter-001.json'), 'utf-8')
        );
        expect(copiedChapter.title).toBe('Chapter 17');
        expect(copiedChapter.context.request).toBe('request Chapter 17');
        expect(copiedChapter.context.appending).toEqual(['> 17: Chapter 17']);
    });

    it('does not cross-corrupt duplicate overlong titles in copied context', async () => {
        const duplicateTitle = 'duplicate-'.repeat(30);
        const sourcePlotpointPath = path.join(sourceDir, 'plotpoint.json');
        const sourceMeta = JSON.parse(fs.readFileSync(sourcePlotpointPath, 'utf-8'));
        sourceMeta.chapters[0].title = duplicateTitle;
        sourceMeta.chapters[1].title = duplicateTitle;
        fs.writeFileSync(sourcePlotpointPath, JSON.stringify(sourceMeta, null, 2), 'utf-8');

        const sourceChapterDir = path.join(sourceDir, 'chapter');
        for (const chapterIndex of [0, 1]) {
            const chapterPath = path.join(sourceChapterDir, `chapter-${String(chapterIndex + 1).padStart(3, '0')}.json`);
            const payload = JSON.parse(fs.readFileSync(chapterPath, 'utf-8'));
            payload.title = duplicateTitle;
            payload.context.request = `request ${duplicateTitle}`;
            payload.context.appending = [`> ${chapterIndex + 1}: ${duplicateTitle}`];
            fs.writeFileSync(chapterPath, JSON.stringify(payload, null, 2), 'utf-8');
        }

        await forkStory({
            newStoryId: forkStoryId,
            sourceStoryId,
            chapterIndex: 1,
            root: projectRoot,
            clientId: 'local/fork'
        });

        const copiedChapter = JSON.parse(
            fs.readFileSync(path.join(forkDir, 'chapter', 'chapter-001.json'), 'utf-8')
        );
        expect(copiedChapter.title).toBe('Chapter 1');
        expect(copiedChapter.context.request).toBe(`request ${duplicateTitle}`);
        expect(copiedChapter.context.appending).toEqual([`> 1: ${duplicateTitle}`]);
    });
});
