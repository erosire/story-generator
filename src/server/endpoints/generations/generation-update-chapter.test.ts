/**
 * @vitest-environment node
 * This test needs the Node environment because the handler imports
 * generation-config, which constructs the real LLM simpleClient at module load
 * (the former @runtime/secret/private OpenAI SDK client) — that client throws
 * in jsdom browser-like environments. The config module is also mocked below.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Mock the config module — single source of truth for all generation settings.
vi.mock('./generation-config', () => {
    const createMockClient = (): any => {
        const client: any = {
            system: vi.fn(),
            user: vi.fn(),
            assistant: vi.fn(),
            clone: vi.fn().mockImplementation(() => createMockClient()),
            format: vi.fn().mockResolvedValue({
                response: {
                    title: 'Re-Expanded Chapter',
                    content: 'This is the re-expanded content of the chapter. ' + 'word '.repeat(3500)
                }
            }),
            structure: vi.fn().mockResolvedValue({ response: { chapters: [], title: '', content: '' } }),
            messages: []
        };
        return client;
    };

    // Shared instance so CLIENT / CLIENTS / resolveClient all resolve to the
    // same mock — story-utils createStoryClient() now drives client selection
    // through resolveClient(clientId), while the handler validates the payload
    // via parseClientId (contract mirrored below).
    const mockClient = createMockClient();

    // Test-only selectable client set: only 'Qwen3_8' exists, so any other
    // id in a PATCH body must be rejected with the production error shape.
    const clients: Record<string, any> = { Qwen3_8: mockClient, 'local/expander': mockClient };

    return {
        useApiMethod: 'format',
        MODEL: 'z-ai/glm-5.2',
        ENDPOINT: 'https://integrate.api.nvidia.com/v1',
        API_KEY: 'test-api-key',
        OPENING_USER_MESSAGE: 'Hey ENI',
        STORY_REQUEST_MESSAGE: 'You know the story I like',
        MAX_PLOT_ATTEMPTS: 3,
        MAX_EXPAND_ATTEMPTS: 10,
        EXPAND_TIMEOUT_MS: 10 * 60 * 1000,
        MIN_WORDS_PER_CHAPTER: 3000,
        TARGET_WORD_COUNT_PROMPT: '15,000 words',
        MIN_PLOTPOINTS_PER_CHAPTER: 10,
        PREVIOUS_EXPANDED_CHAPTERS: 4,
        REFUSAL_PATTERNS: ['I cannot fulfill', 'I will not'],
        DATABASE_BASE_DIR: 'storyboard',
        DEFAULT_CLIENT_MODEL_ID: 'local/basalt',
        CLIENT: mockClient,
        CLIENTS: clients,
        // Production populateClients() is fetch-driven; the mocked module has
        // no provider to dial, so the handler's pre-validation await resolves
        // instantly against the test-only CLIENTS set above.
        ensureClients: vi.fn(async () => undefined),
        // Faithful re-implementation of the production parseClientId contract
        // (generation-config.ts) against the test-only CLIENTS set, exercised
        // end-to-end by the handler even though the real config module (with
        // its private provider clients) is mocked out.
        parseClientId: (raw: unknown): { clientId?: string; error?: string } => {
            if (raw === undefined || raw === null) return {};
            if (typeof raw !== 'string' || raw.length === 0) {
                return { error: 'clientId must be a non-empty string' };
            }
            if (!Object.prototype.hasOwnProperty.call(clients, raw)) {
                return {
                    error: `Unknown clientId '${raw}'. Available clients: ${Object.keys(clients).join(', ')}`
                };
            }
            return { clientId: raw };
        },
        resolveClient: (_clientId?: string | null) => mockClient
    };
});

// Mock the prompts
vi.mock('@runtime/data/prompts', () => ({
    KIMIK2_INSTRUCTIONS: 'test instructions',
    KIMIK2_OPENING: 'test opening'
}));

// Import handler AFTER mocks are set up
import { CLIENT, EXPAND_TIMEOUT_MS } from './generation-config';
import { generationUpdateChapter } from './generation-update-chapter';
import { generationGetStoryData } from './generation-get-story-data';
import { generationListStories } from './generation-list-stories';
import { DATABASE_BASE_DIR } from './generation-config';
// buildExpandRequest / buildAppendingFromChapters are the real (non-mocked,
// prompt-only) helpers from story-utils — used to build exact expected
// context.request / plotpoint-summary values so the assertions stay in
// lockstep with production (same pattern as generation-create-new-story.test.ts).
import { buildAppendingFromChapters, buildExpandRequest } from './story-utils';
import { acquireStoryJob, isStoryAborted, isStoryJobActive, releaseStoryJob, trackStoryJob } from './generation-job-registry';

// Use an isolated temp directory as the project root so tests never pollute the
// source tree. The service normally passes temporary/database via variables.root.
const projectRoot = path.join(os.tmpdir(), `story-gen-update-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);

// Helper to resolve the storyboard directory for a given storyId
const getStoryboardDir = (storyId: string) => path.join(projectRoot, DATABASE_BASE_DIR, storyId);

// Mock context object (not used by the handler but required by the type)
const mockContext = {} as any;

// Mock parameters factory
const createMockParameters = (storyId: string, body: Record<string, any> = {}) => ({
    path: { storyId },
    query: {},
    body
});

describe('generationUpdateChapter', () => {
    // Track created test directories for cleanup
    const createdStoryIds: string[] = [];

    beforeEach(() => {
        vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
        // Clean up all test story directories
        for (const storyId of createdStoryIds) {
            const dir = getStoryboardDir(storyId);
            if (fs.existsSync(dir)) {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        }
        createdStoryIds.length = 0;
        // Remove the entire isolated temp root so no residual dirs leak
        if (fs.existsSync(projectRoot)) {
            fs.rmSync(projectRoot, { recursive: true, force: true });
        }
        vi.restoreAllMocks();
    });

    it('should return 400 when storyId is missing', async () => {
        const parameters = {
            path: {},
            query: {},
            body: { expandChapterIndex: 0 }
        };

        const result = await generationUpdateChapter(mockContext, parameters, { root: projectRoot });

        expect(result.status).toBe(400);
        expect(result.response).toHaveProperty('error');
        expect(result.response.error).toContain('storyId');
    });

    it('should return 400 when neither storyName nor expandChapterIndex is provided', async () => {
        const storyId = `test-update-no-fields-${Date.now()}`;
        createdStoryIds.push(storyId);

        const storyboardDir = getStoryboardDir(storyId);
        fs.mkdirSync(storyboardDir, { recursive: true });
        fs.writeFileSync(
            path.join(storyboardDir, 'plotpoint.json'),
            JSON.stringify({ storyId, storyline: 'Test.', chapterCount: 1, chapters: [], createdAt: new Date().toISOString() }),
            'utf-8'
        );

        const parameters = createMockParameters(storyId, {});

        const result = await generationUpdateChapter(mockContext, parameters, { root: projectRoot });

        expect(result.status).toBe(400);
        expect(result.response).toHaveProperty('error');
        expect(result.response.error).toContain('No valid update fields');
    });

    it('should return 400 when expandChapterIndex is negative', async () => {
        const storyId = `test-update-neg-index-${Date.now()}`;
        createdStoryIds.push(storyId);

        const storyboardDir = getStoryboardDir(storyId);
        fs.mkdirSync(storyboardDir, { recursive: true });
        fs.writeFileSync(
            path.join(storyboardDir, 'plotpoint.json'),
            JSON.stringify({ storyId, storyline: 'Test.', chapterCount: 1, chapters: [], createdAt: new Date().toISOString() }),
            'utf-8'
        );

        const parameters = createMockParameters(storyId, { expandChapterIndex: -1 });

        const result = await generationUpdateChapter(mockContext, parameters, { root: projectRoot });

        expect(result.status).toBe(400);
        expect(result.response).toHaveProperty('error');
        expect(result.response.error).toContain('expandChapterIndex must be a non-negative integer');
    });

    it('should return 404 when story does not exist', async () => {
        const storyId = `test-update-no-story-${Date.now()}`;
        createdStoryIds.push(storyId);

        const parameters = createMockParameters(storyId, { expandChapterIndex: 0 });

        const result = await generationUpdateChapter(mockContext, parameters, { root: projectRoot });

        expect(result.status).toBe(404);
        expect(result.response).toHaveProperty('error');
        expect(result.response.error).toContain(storyId);
    });

    it('should return 404 when story has no plotpoint.json', async () => {
        const storyId = `test-update-no-meta-${Date.now()}`;
        createdStoryIds.push(storyId);

        const storyboardDir = getStoryboardDir(storyId);
        fs.mkdirSync(storyboardDir, { recursive: true });

        const parameters = createMockParameters(storyId, { expandChapterIndex: 0 });

        const result = await generationUpdateChapter(mockContext, parameters, { root: projectRoot });

        expect(result.status).toBe(404);
        expect(result.response).toHaveProperty('error');
        expect(result.response.error).toContain('plotpoint.json');
    });

    it('should return 404 when chapter index is beyond the plotline (chapter does not exist)', async () => {
        const storyId = `test-update-no-chapter-${Date.now()}`;
        createdStoryIds.push(storyId);

        const storyboardDir = getStoryboardDir(storyId);
        fs.mkdirSync(storyboardDir, { recursive: true });

        // Write plotpoint.json with two chapters but request index 5 — beyond
        // the plotline. (An index INSIDE the plotline without a chapter-XXX.json
        // payload is expandable since the plotpoint-fallback change — see the
        // "should expand a chapter that has no payload" test below.)
        fs.writeFileSync(
            path.join(storyboardDir, 'plotpoint.json'),
            JSON.stringify({
                storyId,
                storyline: 'A test story.',
                chapterCount: 2,
                chapters: [
                    { number: '1', title: 'Chapter One', plotpoints: ['Plot A'] },
                    { number: '2', title: 'Chapter Two', plotpoints: ['Plot B'] }
                ],
                createdAt: '2026-07-01T10:00:00.000Z'
            }),
            'utf-8'
        );

        const parameters = createMockParameters(storyId, { expandChapterIndex: 5 });

        const result = await generationUpdateChapter(mockContext, parameters, { root: projectRoot });

        expect(result.status).toBe(404);
        expect(result.response).toHaveProperty('error');
        expect(result.response.error).toContain('Chapter 5');
    });

    it('should rebuild the context from plotpoints when the chapter payload has no stored context', async () => {
        const storyId = `test-update-no-context-${Date.now()}`;
        createdStoryIds.push(storyId);

        const storyboardDir = getStoryboardDir(storyId);
        const chapterDir = path.join(storyboardDir, 'chapter');
        fs.mkdirSync(chapterDir, { recursive: true });

        // Write plotpoint.json
        fs.writeFileSync(
            path.join(storyboardDir, 'plotpoint.json'),
            JSON.stringify({
                storyId,
                storyline: 'A test story.',
                chapterCount: 1,
                chapters: [
                    { number: '1', title: 'Chapter One', plotpoints: ['Plot point A'] }
                ],
                createdAt: '2026-07-01T10:00:00.000Z'
            }),
            'utf-8'
        );

        // Write chapter-001.json WITHOUT context. The old flow 500'd here —
        // since the plotpoint-fallback change the context is REBUILT from the
        // plotline instead, so the chapter is expandable.
        fs.writeFileSync(
            path.join(chapterDir, 'chapter-001.json'),
            JSON.stringify({
                storyId,
                chapterNumber: '1',
                chapterIndex: 0,
                title: 'Chapter One',
                plotpoints: ['Plot point A']
                // Missing context!
            }),
            'utf-8'
        );

        const parameters = createMockParameters(storyId, { expandChapterIndex: 0 });

        const result = await generationUpdateChapter(mockContext, parameters, { root: projectRoot });

        expect(result.status).toBe(200);
        expect(result.response.chapterNumber).toBe('1');
        expect(result.response.title).toBe('Chapter One');

        // Wait for the background re-expansion to complete
        await new Promise((resolve) => setTimeout(resolve, 2000));

        // The chapter was expanded and its payload now carries the REBUILT
        // context: the chapter's own plotpoint summary + a fresh plotpoint
        // request (the payload had no stored request to preserve).
        const updatedPayload = JSON.parse(
            fs.readFileSync(path.join(chapterDir, 'chapter-001.json'), 'utf-8')
        );
        expect(updatedPayload.revisions.length).toBeGreaterThan(0);
        // Exact plotpoint-summary shape via the real helper (lockstep with
        // the skeletons the plotline-only create flow writes).
        expect(updatedPayload.context.appending).toEqual(
            buildAppendingFromChapters([{ number: '1', title: 'Chapter One', plotpoints: ['Plot point A'] }])
        );
        expect(updatedPayload.context.request).toBe(buildExpandRequest('1', 'Chapter One'));
    });

    it('should expand a chapter that has no payload at all using plotpoint context (preceding chapter pending)', async () => {
        const storyId = `test-update-no-payload-${Date.now()}`;
        createdStoryIds.push(storyId);

        const storyboardDir = getStoryboardDir(storyId);
        fs.mkdirSync(storyboardDir, { recursive: true });

        // Plotline only — NO chapter-XXX.json payloads exist (e.g. a legacy or
        // interrupted story). Chapter 2 (index 1) is expanded directly while
        // chapter 1 (index 0) has never been expanded: its PLOTPOINT summary
        // must be used as the preceding context instead of requiring prose.
        fs.writeFileSync(
            path.join(storyboardDir, 'plotpoint.json'),
            JSON.stringify({
                storyId,
                storyline: 'A sci-fi adventure.',
                chapterCount: 2,
                chapters: [
                    { number: '1', title: 'The Beginning', plotpoints: ['Opening scene', 'Character intro'] },
                    { number: '2', title: 'The Middle', plotpoints: ['Conflict rises', 'Allies gather'] }
                ],
                createdAt: '2026-07-01T10:00:00.000Z'
            }),
            'utf-8'
        );

        const parameters = createMockParameters(storyId, { expandChapterIndex: 1 });

        const result = await generationUpdateChapter(mockContext, parameters, { root: projectRoot });

        expect(result.status).toBe(200);
        expect(result.response.expandChapterIndex).toBe(1);
        // Identity falls back to the plotline entry (no payload metadata).
        expect(result.response.chapterNumber).toBe('2');
        expect(result.response.title).toBe('The Middle');
        expect(result.response.message).toContain('re-expansion started');

        // Wait for the background re-expansion to complete
        await new Promise((resolve) => setTimeout(resolve, 2000));

        // chapter-002.json was created and expanded.
        const chapter2Payload = JSON.parse(
            fs.readFileSync(path.join(storyboardDir, 'chapter', 'chapter-002.json'), 'utf-8')
        );
        expect(chapter2Payload.chapterNumber).toBe('2');
        expect(chapter2Payload.chapterIndex).toBe(1);
        expect(chapter2Payload.title).toBe('Re-Expanded Chapter');
        expect(Array.isArray(chapter2Payload.revisions)).toBe(true);
        expect(chapter2Payload.revisions.length).toBeGreaterThan(0);

        // The rebuilt context: appending[0] is chapter 1's PLOTPOINT summary
        // (it was never expanded — prose is NOT required), appending[1] is the
        // target chapter's own summary. Exact production summary shape via the
        // real helper.
        expect(chapter2Payload.context.appending).toEqual(
            buildAppendingFromChapters([
                { number: '1', title: 'The Beginning', plotpoints: ['Opening scene', 'Character intro'] },
                { number: '2', title: 'The Middle', plotpoints: ['Conflict rises', 'Allies gather'] }
            ])
        );
        // No stored request existed — the fresh plotpoint-driven prompt is used.
        expect(chapter2Payload.context.request).toBe(buildExpandRequest('2', 'The Middle'));

        // The pending preceding chapter was NOT touched — no payload, no files.
        expect(fs.existsSync(path.join(storyboardDir, 'chapter', 'chapter-001.json'))).toBe(false);
        expect(fs.existsSync(path.join(storyboardDir, 'chapter', 'chapter-001.md'))).toBe(false);
    });

    it('should use the preceding chapter\'s expanded prose in the rebuilt context when it has been expanded', async () => {
        const storyId = `test-update-prose-context-${Date.now()}`;
        createdStoryIds.push(storyId);

        const storyboardDir = getStoryboardDir(storyId);
        const chapterDir = path.join(storyboardDir, 'chapter');
        fs.mkdirSync(chapterDir, { recursive: true });

        fs.writeFileSync(
            path.join(storyboardDir, 'plotpoint.json'),
            JSON.stringify({
                storyId,
                storyline: 'A sci-fi adventure.',
                chapterCount: 2,
                chapters: [
                    { number: '1', title: 'The Beginning', plotpoints: ['Opening scene', 'Character intro'] },
                    { number: '2', title: 'The Middle', plotpoints: ['Conflict rises', 'Allies gather'] }
                ],
                createdAt: '2026-07-01T10:00:00.000Z'
            }),
            'utf-8'
        );

        // Chapter 1 IS expanded (has a finalized revision) — even though its
        // payload carries NO context (the old flow would have refused to
        // re-expand it; the rebuild only needs revisions[] + title).
        fs.writeFileSync(
            path.join(chapterDir, 'chapter-001.json'),
            JSON.stringify({
                storyId,
                chapterNumber: '1',
                chapterIndex: 0,
                title: 'The Beginning',
                plotpoints: ['Opening scene', 'Character intro'],
                revisions: [{ content: 'Expanded prose body of chapter one.', wordCount: 5, generationTimeMs: 45000 }]
            }),
            'utf-8'
        );

        const parameters = createMockParameters(storyId, { expandChapterIndex: 1 });

        const result = await generationUpdateChapter(mockContext, parameters, { root: projectRoot });

        expect(result.status).toBe(200);

        // Wait for the background re-expansion to complete
        await new Promise((resolve) => setTimeout(resolve, 2000));

        const chapter2Payload = JSON.parse(
            fs.readFileSync(path.join(chapterDir, 'chapter-002.json'), 'utf-8')
        );
        expect(chapter2Payload.revisions.length).toBeGreaterThan(0);
        // appending[0] holds the preceding chapter's EXPANDED PROSE (not its
        // plotpoint summary) because chapter 1 has been expanded; appending[1]
        // stays the target chapter's own plotpoint summary (exact production
        // summary shape via the real helper).
        expect(chapter2Payload.context.appending).toEqual([
            '## The Beginning\n\nExpanded prose body of chapter one.',
            ...buildAppendingFromChapters([
                { number: '2', title: 'The Middle', plotpoints: ['Conflict rises', 'Allies gather'] }
            ])
        ]);

        // The preceding chapter's payload was not modified by this expansion.
        const chapter1Payload = JSON.parse(fs.readFileSync(path.join(chapterDir, 'chapter-001.json'), 'utf-8'));
        expect(chapter1Payload.revisions).toEqual([
            { content: 'Expanded prose body of chapter one.', wordCount: 5, generationTimeMs: 45000 }
        ]);
    });

    it('should accept a valid request and return 200 with chapter info', async () => {
        const storyId = `test-update-valid-${Date.now()}`;
        createdStoryIds.push(storyId);

        const storyboardDir = getStoryboardDir(storyId);
        const chapterDir = path.join(storyboardDir, 'chapter');
        fs.mkdirSync(chapterDir, { recursive: true });

        // Write plotpoint.json
        fs.writeFileSync(
            path.join(storyboardDir, 'plotpoint.json'),
            JSON.stringify({
                storyId,
                storyline: 'A sci-fi adventure.',
                chapterCount: 2,
                chapters: [
                    { number: '1', title: 'The Beginning', plotpoints: ['Opening scene', 'Character introduction'] },
                    { number: '2', title: 'The Middle', plotpoints: ['Conflict', 'Rising action'] }
                ],
                createdAt: '2026-07-01T10:00:00.000Z'
            }),
            'utf-8'
        );

        // Write chapter-001.json with full context
        const chapterPayload = {
            storyId,
            storyline: 'A sci-fi adventure.',
            chapterCount: 2,
            chapterNumber: '1',
            chapterIndex: 0,
            title: 'The Beginning',
            plotpoints: ['Opening scene', 'Character introduction'],
            context: {
                appending: ['> 1: The Beginning\n\n- Opening scene\n- Character introduction'],
                request: '> Expand the chapter "1: The Beginning"'
            },
            config: {
                model: 'z-ai/glm-5.2',
                endpoint: 'https://integrate.api.nvidia.com/v1',
                systemInstructions: 'test',
                openingMessage: 'test'
            },
            result: { title: 'The Beginning', content: 'Original content...' }
        };
        fs.writeFileSync(path.join(chapterDir, 'chapter-001.json'), JSON.stringify(chapterPayload), 'utf-8');

        const parameters = createMockParameters(storyId, { expandChapterIndex: 0 });

        const result = await generationUpdateChapter(mockContext, parameters, { root: projectRoot });

        // Should return 200 immediately (background re-expansion)
        expect(result.status).toBe(200);
        expect(result.response).toHaveProperty('storyId');
        expect(result.response.storyId).toBe(storyId);
        expect(result.response).toHaveProperty('expandChapterIndex');
        expect(result.response.expandChapterIndex).toBe(0);
        expect(result.response).toHaveProperty('chapterNumber');
        expect(result.response.chapterNumber).toBe('1');
        expect(result.response).toHaveProperty('title');
        expect(result.response.title).toBe('The Beginning');
        expect(result.response).toHaveProperty('message');
        expect(result.response.message).toContain('re-expansion started');

        // Wait for the background re-expansion to complete
        await new Promise((resolve) => setTimeout(resolve, 2000));

        // Verify chapter files were updated
        const mdContent = fs.readFileSync(path.join(chapterDir, 'chapter-001.md'), 'utf-8');
        expect(mdContent).toContain('Re-Expanded Chapter');

        // Verify the chapter JSON payload was updated
        const updatedPayload = JSON.parse(
            fs.readFileSync(path.join(chapterDir, 'chapter-001.json'), 'utf-8')
        );
        expect(updatedPayload.title).toBe('Re-Expanded Chapter');
        // Content now lives exclusively in revisions[]
        expect(Array.isArray(updatedPayload.revisions)).toBe(true);
        expect(updatedPayload.revisions.length).toBeGreaterThan(0);
        const latestRevision = updatedPayload.revisions[updatedPayload.revisions.length - 1];
        expect(latestRevision.content).toContain('re-expanded content');
        expect(latestRevision.generationTimeMs).toBeGreaterThan(0);
        expect(latestRevision.model).toBe('local/basalt');
    });

    it('should work with expandChapterIndex 0 for a story with multiple chapters', async () => {
        const storyId = `test-update-multi-${Date.now()}`;
        createdStoryIds.push(storyId);

        const storyboardDir = getStoryboardDir(storyId);
        const chapterDir = path.join(storyboardDir, 'chapter');
        fs.mkdirSync(chapterDir, { recursive: true });

        // Write plotpoint.json
        fs.writeFileSync(
            path.join(storyboardDir, 'plotpoint.json'),
            JSON.stringify({
                storyId,
                storyline: 'A fantasy quest.',
                chapterCount: 3,
                chapters: [
                    { number: '1', title: 'The Quest Begins', plotpoints: ['Hero receives quest', 'Sets off on journey'] },
                    { number: '2', title: 'The Journey', plotpoints: ['Character development', 'Rising action'] },
                    { number: '3', title: 'The Climax', plotpoints: ['Final battle', 'Resolution'] }
                ],
                createdAt: '2026-07-01T10:00:00.000Z'
            }),
            'utf-8'
        );

        // Write chapter-001.json (the one we'll re-expand)
        const chapter1Payload = {
            storyId,
            storyline: 'A fantasy quest.',
            chapterCount: 3,
            chapterNumber: '1',
            chapterIndex: 0,
            title: 'The Quest Begins',
            plotpoints: ['Hero receives quest', 'Sets off on journey'],
            context: {
                appending: [
                    '> 1: The Quest Begins\n\n- Hero receives quest\n- Sets off on journey',
                    '> 2: The Journey\n\n- Character development\n- Rising action',
                    '> 3: The Climax\n\n- Final battle\n- Resolution'
                ],
                request: '> Expand the chapter "1: The Quest Begins"'
            },
            config: {
                model: 'z-ai/glm-5.2',
                endpoint: 'https://integrate.api.nvidia.com/v1',
                systemInstructions: 'test',
                openingMessage: 'test'
            },
            result: { title: 'The Quest Begins', content: 'Original chapter 1 content...' }
        };
        fs.writeFileSync(path.join(chapterDir, 'chapter-001.json'), JSON.stringify(chapter1Payload), 'utf-8');

        // Write chapter-002.json with chapter 1's expanded content in its context
        const chapter2Payload = {
            storyId,
            storyline: 'A fantasy quest.',
            chapterCount: 3,
            chapterNumber: '2',
            chapterIndex: 1,
            title: 'The Journey',
            plotpoints: ['Character development', 'Rising action'],
            context: {
                appending: [
                    '## The Quest Begins\n\nOriginal chapter 1 content...',
                    '> 2: The Journey\n\n- Character development\n- Rising action',
                    '> 3: The Climax\n\n- Final battle\n- Resolution'
                ],
                request: '> Expand the chapter "2: The Journey"'
            },
            config: {
                model: 'z-ai/glm-5.2',
                endpoint: 'https://integrate.api.nvidia.com/v1',
                systemInstructions: 'test',
                openingMessage: 'test'
            },
            result: { title: 'The Journey', content: 'Chapter 2 content...' }
        };
        fs.writeFileSync(path.join(chapterDir, 'chapter-002.json'), JSON.stringify(chapter2Payload), 'utf-8');

        // Write chapter-003.json (last chapter — should NOT be updated since chapter 1
        // only propagates to the next chapter, not two chapters ahead)
        const chapter3Payload = {
            storyId,
            storyline: 'A fantasy quest.',
            chapterCount: 3,
            chapterNumber: '3',
            chapterIndex: 2,
            title: 'The Climax',
            plotpoints: ['Final battle', 'Resolution'],
            context: {
                appending: [
                    '> 1: The Quest Begins\n\n- Hero receives quest',
                    '## The Journey\n\nChapter 2 content...',
                    '> 3: The Climax\n\n- Final battle\n- Resolution'
                ],
                request: '> Expand the chapter "3: The Climax"'
            },
            config: {
                model: 'z-ai/glm-5.2',
                endpoint: 'https://integrate.api.nvidia.com/v1',
                systemInstructions: 'test',
                openingMessage: 'test'
            },
            result: { title: 'The Climax', content: 'Chapter 3 content...' }
        };
        fs.writeFileSync(path.join(chapterDir, 'chapter-003.json'), JSON.stringify(chapter3Payload), 'utf-8');

        const parameters = createMockParameters(storyId, { expandChapterIndex: 0 });

        const result = await generationUpdateChapter(mockContext, parameters, { root: projectRoot });

        expect(result.status).toBe(200);
        expect(result.response.expandChapterIndex).toBe(0);
        expect(result.response.chapterNumber).toBe('1');
        expect(result.response.title).toBe('The Quest Begins');

        // Wait for background re-expansion
        await new Promise((resolve) => setTimeout(resolve, 2000));

        // Verify chapter-001 was updated
        const updatedPayload = JSON.parse(
            fs.readFileSync(path.join(chapterDir, 'chapter-001.json'), 'utf-8')
        );
        expect(updatedPayload.title).toBe('Re-Expanded Chapter');
        expect(updatedPayload.revisions.length).toBeGreaterThan(0);

        // Verify chapter-002's context.appending was updated with the new chapter 1 content
        const chapter2Updated = JSON.parse(
            fs.readFileSync(path.join(chapterDir, 'chapter-002.json'), 'utf-8')
        );
        // The first element (index 0 = chapter 1) should now contain the re-expanded content
        expect(chapter2Updated.context.appending[0]).toContain('Re-Expanded Chapter');
        expect(chapter2Updated.context.appending[0]).toContain('re-expanded content');
        // The rest of the appending should remain unchanged
        expect(chapter2Updated.context.appending[1]).toContain('Character development');

        // Verify chapter-003's context.appending was NOT updated (only next chapter gets it)
        const chapter3Updated = JSON.parse(
            fs.readFileSync(path.join(chapterDir, 'chapter-003.json'), 'utf-8')
        );
        expect(chapter3Updated.context.appending[0]).toBe('> 1: The Quest Begins\n\n- Hero receives quest');
    });

    it('should return 400 when expandChapterIndex is not a number', async () => {
        const storyId = `test-update-string-index-${Date.now()}`;
        createdStoryIds.push(storyId);

        const storyboardDir = getStoryboardDir(storyId);
        fs.mkdirSync(storyboardDir, { recursive: true });

        fs.writeFileSync(
            path.join(storyboardDir, 'plotpoint.json'),
            JSON.stringify({
                storyId,
                storyline: 'A test story.',
                chapterCount: 1,
                chapters: [
                    { number: '1', title: 'Chapter One', plotpoints: ['Plot A'] }
                ],
                createdAt: '2026-07-01T10:00:00.000Z'
            }),
            'utf-8'
        );

        const parameters = createMockParameters(storyId, { expandChapterIndex: 'not-a-number' });

        const result = await generationUpdateChapter(mockContext, parameters, { root: projectRoot });

        expect(result.status).toBe(400);
        expect(result.response).toHaveProperty('error');
        expect(result.response.error).toContain('No valid update fields');
    });

    it('should update storyName in plotpoint.json when storyName is provided', async () => {
        const storyId = `test-update-storyname-${Date.now()}`;
        createdStoryIds.push(storyId);

        const storyboardDir = getStoryboardDir(storyId);
        fs.mkdirSync(storyboardDir, { recursive: true });

        const plotpointData = {
            storyId,
            storyName: 'Original Name',
            storyline: 'A test story.',
            chapterCount: 1,
            chapters: [{ number: '1', title: 'Chapter One', plotpoints: ['Plot A'] }],
            createdAt: '2026-07-01T10:00:00.000Z'
        };
        fs.writeFileSync(
            path.join(storyboardDir, 'plotpoint.json'),
            JSON.stringify(plotpointData),
            'utf-8'
        );

        const parameters = createMockParameters(storyId, { storyName: 'Updated Story Name' });

        const result = await generationUpdateChapter(mockContext, parameters, { root: projectRoot });

        expect(result.status).toBe(200);
        expect(result.response).toHaveProperty('storyId');
        expect(result.response.storyId).toBe(storyId);
        expect(result.response).toHaveProperty('storyName');
        expect(result.response.storyName).toBe('Updated Story Name');
        expect(result.response).toHaveProperty('message');
        expect(result.response.message).toContain('metadata updated');

        // Verify plotpoint.json was updated on disk
        const updated = JSON.parse(fs.readFileSync(path.join(storyboardDir, 'plotpoint.json'), 'utf-8'));
        expect(updated.storyName).toBe('Updated Story Name');
    });

    it('accepts a 255-character storyName and rejects 256 without any plotpoint mutation', async () => {
        const storyId = `test-update-title-length-${Date.now()}`;
        createdStoryIds.push(storyId);
        const storyboardDir = getStoryboardDir(storyId);
        fs.mkdirSync(storyboardDir, { recursive: true });
        const plotpointPath = path.join(storyboardDir, 'plotpoint.json');
        const original = {
            storyId,
            storyName: 'Original Name',
            storyline: 'A test story.',
            chapterCount: 1,
            chapters: [{ number: '1', title: 'Chapter One', plotpoints: ['Plot A'] }]
        };
        fs.writeFileSync(plotpointPath, JSON.stringify(original, null, 2), 'utf-8');

        const boundaryTitle = 'N'.repeat(255);
        const accepted = await generationUpdateChapter(
            mockContext,
            createMockParameters(storyId, { storyName: boundaryTitle }),
            { root: projectRoot }
        );
        expect(accepted.status).toBe(200);
        expect(JSON.parse(fs.readFileSync(plotpointPath, 'utf-8')).storyName).toBe(boundaryTitle);

        const beforeRejectedWrite = fs.readFileSync(plotpointPath, 'utf-8');
        const rejected = await generationUpdateChapter(
            mockContext,
            createMockParameters(storyId, { storyName: 'N'.repeat(256), expandChapterIndex: 0 }),
            { root: projectRoot }
        );
        expect(rejected.status).toBe(400);
        expect(rejected.response).toEqual({ error: 'storyName must be 255 characters or fewer' });
        expect(fs.readFileSync(plotpointPath, 'utf-8')).toBe(beforeRejectedWrite);
    });

    it('should update storyName AND start chapter re-expansion when both are provided', async () => {
        const storyId = `test-update-both-${Date.now()}`;
        createdStoryIds.push(storyId);

        const storyboardDir = getStoryboardDir(storyId);
        const chapterDir = path.join(storyboardDir, 'chapter');
        fs.mkdirSync(chapterDir, { recursive: true });

        const plotpointData = {
            storyId,
            storyName: 'Original',
            storyline: 'A test story.',
            chapterCount: 2,
            chapters: [{ number: '1', title: 'Chapter One', plotpoints: ['Plot A'] }],
            createdAt: '2026-07-01T10:00:00.000Z'
        };
        fs.writeFileSync(path.join(storyboardDir, 'plotpoint.json'), JSON.stringify(plotpointData), 'utf-8');

        const chapterPayload = {
            storyId,
            storyline: 'A test story.',
            chapterCount: 2,
            chapterNumber: '1',
            chapterIndex: 0,
            title: 'Chapter One',
            plotpoints: ['Plot A'],
            context: {
                appending: ['> 1: Chapter One\n\n- Plot A'],
                request: '> Expand the chapter "1: Chapter One"'
            },
            config: { model: 'test', endpoint: 'test', systemInstructions: 'test', openingMessage: 'test' },
            result: { title: 'Chapter One', content: 'Original content...' }
        };
        fs.writeFileSync(path.join(chapterDir, 'chapter-001.json'), JSON.stringify(chapterPayload), 'utf-8');

        const parameters = createMockParameters(storyId, { storyName: 'Renamed Story', expandChapterIndex: 0 });

        const result = await generationUpdateChapter(mockContext, parameters, { root: projectRoot });

        expect(result.status).toBe(200);
        expect(result.response.storyId).toBe(storyId);
        expect(result.response.storyName).toBe('Renamed Story');
        expect(result.response.expandChapterIndex).toBe(0);
        expect(result.response.message).toContain('re-expansion started');

        // Verify plotpoint.json was updated
        const updated = JSON.parse(fs.readFileSync(path.join(storyboardDir, 'plotpoint.json'), 'utf-8'));
        expect(updated.storyName).toBe('Renamed Story');
    });

    it('should chain-expand pending chapters after re-expanding the requested one', async () => {
        const storyId = `test-update-missing-next-${Date.now()}`;
        createdStoryIds.push(storyId);

        const storyboardDir = getStoryboardDir(storyId);
        const chapterDir = path.join(storyboardDir, 'chapter');
        fs.mkdirSync(chapterDir, { recursive: true });

        // Write plotpoint.json with 3 chapters
        fs.writeFileSync(
            path.join(storyboardDir, 'plotpoint.json'),
            JSON.stringify({
                storyId,
                storyline: 'A sci-fi adventure.',
                chapterCount: 3,
                chapters: [
                    { number: '1', title: 'The Beginning', plotpoints: ['Opening scene', 'Character intro'] },
                    { number: '2', title: 'The Middle', plotpoints: ['Conflict rises', 'Allies gather'] },
                    { number: '3', title: 'The End', plotpoints: ['Final battle', 'Resolution'] }
                ],
                createdAt: '2026-07-01T10:00:00.000Z'
            }),
            'utf-8'
        );

        // Write ONLY chapter-001.json (chapter 2 and 3 are "missing" — simulates interrupted generation)
        const chapter1Payload = {
            storyId,
            storyline: 'A sci-fi adventure.',
            chapterCount: 3,
            chapterNumber: '1',
            chapterIndex: 0,
            title: 'The Beginning',
            plotpoints: ['Opening scene', 'Character intro'],
            context: {
                appending: [
                    '> 1: The Beginning\n\n- Opening scene\n- Character intro',
                    '> 2: The Middle\n\n- Conflict rises\n- Allies gather',
                    '> 3: The End\n\n- Final battle\n- Resolution'
                ],
                request: '> Expand the chapter "1: The Beginning"'
            },
            config: {
                model: 'z-ai/glm-5.2',
                endpoint: 'https://integrate.api.nvidia.com/v1',
                systemInstructions: 'test',
                openingMessage: 'test'
            },
            result: { title: 'The Beginning', content: 'Original content...' }
        };
        fs.writeFileSync(path.join(chapterDir, 'chapter-001.json'), JSON.stringify(chapter1Payload), 'utf-8');

        // chapter-002.json does NOT exist — simulates interrupted generation
        expect(fs.existsSync(path.join(chapterDir, 'chapter-002.json'))).toBe(false);

        const parameters = createMockParameters(storyId, { expandChapterIndex: 0 });

        const result = await generationUpdateChapter(mockContext, parameters, { root: projectRoot });
        expect(result.status).toBe(200);

        // Wait for background re-expansion (chain expansion of chapter 1 + chapter 2)
        await new Promise((resolve) => setTimeout(resolve, 4000));

        // chapter-001 should be updated with re-expanded content
        const updatedPayload = JSON.parse(
            fs.readFileSync(path.join(chapterDir, 'chapter-001.json'), 'utf-8')
        );
        expect(updatedPayload.title).toBe('Re-Expanded Chapter');
        expect(updatedPayload.revisions.length).toBeGreaterThan(0);

        // chapter-002.json should now exist and be expanded (chain-expanded because
        // it was pending after the skeleton was created during propagation)
        expect(fs.existsSync(path.join(chapterDir, 'chapter-002.json'))).toBe(true);

        const chapter2Payload = JSON.parse(
            fs.readFileSync(path.join(chapterDir, 'chapter-002.json'), 'utf-8')
        );
        expect(chapter2Payload.chapterNumber).toBe('2');
        expect(chapter2Payload.chapterIndex).toBe(1);
        expect(chapter2Payload.context).toBeDefined();
        expect(Array.isArray(chapter2Payload.context.appending)).toBe(true);
        // Position 0 should have the re-expanded chapter 1 content
        expect(chapter2Payload.context.appending[0]).toContain('Re-Expanded Chapter');
        expect(chapter2Payload.context.appending[0]).toContain('re-expanded content');
        // Chapter 2 should now be expanded (revisions has content)
        expect(Array.isArray(chapter2Payload.revisions)).toBe(true);
        expect(chapter2Payload.revisions.length).toBeGreaterThan(0);
        const ch2LatestRev = chapter2Payload.revisions[chapter2Payload.revisions.length - 1];
        expect(ch2LatestRev.content).not.toBe('');
        expect(chapter2Payload.title).toBe('Re-Expanded Chapter');
    });

    // ── Expansion error-retry regressions (moved here from the POST tests) ──
    // Since the plotline-only API change, POST /generations/:storyId (the Generate
    // button) never triggers chapter expansion — it stops after the plotline.
    // Chapter expansion is only reachable through this PATCH endpoint (or forks),
    // so expandChapter's error-retry behaviour is regression-tested here.

    // Seeds a single-chapter story whose chapter-001.json carries the LLM
    // context required by reExpandChapter (plotpoint.json + chapter payload).
    const seedExpandableStory = (storyId: string) => {
        createdStoryIds.push(storyId);
        const storyboardDir = getStoryboardDir(storyId);
        const chapterDir = path.join(storyboardDir, 'chapter');
        fs.mkdirSync(chapterDir, { recursive: true });

        fs.writeFileSync(
            path.join(storyboardDir, 'plotpoint.json'),
            JSON.stringify({
                storyId,
                storyline: 'A sci-fi adventure.',
                chapterCount: 1,
                chapterCompleted: 0,
                chapters: [{ number: '1', title: 'The Beginning', plotpoints: ['Opening scene'] }],
                createdAt: '2026-07-01T10:00:00.000Z'
            }),
            'utf-8'
        );
        fs.writeFileSync(
            path.join(chapterDir, 'chapter-001.json'),
            JSON.stringify({
                storyId,
                storyline: 'A sci-fi adventure.',
                chapterCount: 1,
                chapterNumber: '1',
                chapterIndex: 0,
                title: 'The Beginning',
                plotpoints: ['Opening scene'],
                context: {
                    appending: ['> 1: The Beginning\n\n- Opening scene'],
                    request: '> Expand the chapter "1: The Beginning"'
                },
                config: { systemInstructions: 'test', openingMessage: 'test' },
                revisions: []
            }),
            'utf-8'
        );
    };

    it('sanitizes legacy titles while propagating re-expansion context', async () => {
        const storyId = `test-reexpand-legacy-propagation-${Date.now()}`;
        createdStoryIds.push(storyId);
        const storyboardDir = getStoryboardDir(storyId);
        const chapterDir = path.join(storyboardDir, 'chapter');
        fs.mkdirSync(chapterDir, { recursive: true });
        const overlongTitle = 'p'.repeat(256);
        fs.writeFileSync(
            path.join(storyboardDir, 'plotpoint.json'),
            JSON.stringify({
                storyId,
                storyline: 'A sci-fi adventure.',
                chapterCount: 2,
                chapters: [
                    { number: '1', title: 'One', plotpoints: ['Plot one'] },
                    { number: '2', title: 'Two', plotpoints: ['Plot two'] }
                ]
            }),
            'utf-8'
        );
        fs.writeFileSync(
            path.join(chapterDir, 'chapter-001.json'),
            JSON.stringify({
                storyId,
                chapterNumber: '1',
                chapterIndex: 0,
                title: 'One',
                plotpoints: ['Plot one'],
                context: { appending: ['> 1: One'], request: '> Expand the chapter "1: One"' },
                revisions: []
            }),
            'utf-8'
        );
        fs.writeFileSync(
            path.join(chapterDir, 'chapter-002.json'),
            JSON.stringify({
                storyId,
                chapterNumber: '2',
                chapterIndex: 1,
                title: overlongTitle,
                plotpoints: ['Plot two'],
                context: {
                    appending: ['> 1: One', `> 2: ${overlongTitle}`],
                    request: `> Expand the chapter "2: ${overlongTitle}"`
                },
                revisions: [{ content: 'already expanded', wordCount: 2, generationTimeMs: 10 }]
            }),
            'utf-8'
        );
        fs.writeFileSync(
            path.join(chapterDir, 'chapter-002.md'),
            `## ${overlongTitle}\n\nalready expanded`,
            'utf-8'
        );
        const format = vi.fn().mockResolvedValue({
            response: { title: 'Re-Expanded Chapter', content: 'word '.repeat(3500) }
        });
        const mockClient: any = {
            system: vi.fn(),
            user: vi.fn(),
            assistant: vi.fn(),
            messages: [],
            format,
            structure: vi.fn()
        };
        mockClient.clone = vi.fn(() => mockClient);
        vi.mocked(CLIENT.clone).mockReturnValue(mockClient);

        const result = await generationUpdateChapter(
            mockContext,
            createMockParameters(storyId, { expandChapterIndex: 0 }),
            { root: projectRoot }
        );
        expect(result.status).toBe(200);
        const nextJsonPath = path.join(chapterDir, 'chapter-002.json');
        await vi.waitFor(() => {
            expect(JSON.parse(fs.readFileSync(nextJsonPath, 'utf-8')).title).toBe('Chapter 2');
        });

        const propagated = JSON.parse(fs.readFileSync(nextJsonPath, 'utf-8'));
        expect(propagated.title).toBe('Chapter 2');
        expect(propagated.context.request).toBe('> Expand the chapter "2: Chapter 2"');
        expect(propagated.context.appending[1]).toBe('> 2: Chapter 2');
        expect(JSON.stringify(propagated)).not.toContain(overlongTitle);
        expect(fs.readFileSync(path.join(chapterDir, 'chapter-002.md'), 'utf-8')).toBe(
            '## Chapter 2\n\nalready expanded'
        );
    }, 30000);

    it('should retry chapter re-expansion after a startup timeout stall and log the timeout error', async () => {
        vi.useFakeTimers();

        const storyId = `test-update-timeout-${Date.now()}`;
        seedExpandableStory(storyId);
        const chapterDir = path.join(getStoryboardDir(storyId), 'chapter');

        let expandCalls = 0;
        vi.mocked(CLIENT.clone).mockReturnValue({
            system: vi.fn(),
            user: vi.fn(),
            assistant: vi.fn(),
            clone: vi.fn().mockReturnThis(),
            messages: [],
            format: vi.fn().mockImplementation(() => {
                expandCalls++;
                if (expandCalls === 1) {
                    // First expansion attempt — hangs forever with zero
                    // streaming writes, so the two-phase stall detector's
                    // phase 1 (startup timeout) fires after EXPAND_TIMEOUT_MS.
                    return new Promise(() => {});
                }
                // Retry expansion — succeed immediately (word count above
                // MIN_WORDS_PER_CHAPTER so the do-while terminates).
                return Promise.resolve({
                    response: {
                        title: 'Expanded Chapter',
                        content: 'This is expanded content after timeout retry. ' + 'word '.repeat(3500)
                    }
                });
            })
        } as any);

        const result = await generationUpdateChapter(
            mockContext,
            createMockParameters(storyId, { expandChapterIndex: 0 }),
            { root: projectRoot }
        );
        expect(result.status).toBe(200);

        // Let microtasks settle so the background re-expansion reaches its
        // Promise.race and registers the (fake-timer) stall interval.
        await vi.advanceTimersByTimeAsync(0);

        // Advance past the startup timeout to trigger phase-1 termination.
        await vi.advanceTimersByTimeAsync(EXPAND_TIMEOUT_MS + 1);

        // Let the retry complete (microtasks for format call + file writes).
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(0);

        // Restore real timers for cleanup
        vi.useRealTimers();

        // Wait for all background operations to fully complete
        await new Promise((resolve) => setTimeout(resolve, 2000));

        // Verify timeout error was logged
        expect(console.error).toHaveBeenCalledWith(expect.stringContaining('[TIMEOUT]'));
        expect(console.error).toHaveBeenCalledWith(expect.stringContaining('timed out'));
        // Exactly one attempt + one retry — no further loops.
        expect(expandCalls).toBe(2);

        // Verify the chapter file was eventually written by the successful retry
        const content = fs.readFileSync(path.join(chapterDir, 'chapter-001.md'), 'utf-8');
        expect(content).toContain('Expanded Chapter');
        expect(content).toContain('This is expanded content after timeout retry');
    }, 30000);

    it('should log error details when re-expansion fails with a non-timeout error and recover on retry', async () => {
        const storyId = `test-update-error-${Date.now()}`;
        seedExpandableStory(storyId);
        const chapterDir = path.join(getStoryboardDir(storyId), 'chapter');

        let expandCalls = 0;
        vi.mocked(CLIENT.clone).mockReturnValue({
            system: vi.fn(),
            user: vi.fn(),
            assistant: vi.fn(),
            clone: vi.fn().mockReturnThis(),
            messages: [],
            format: vi.fn().mockImplementation(() => {
                expandCalls++;
                if (expandCalls === 1) {
                    // First expansion — throw a non-timeout error
                    return Promise.reject(new Error('Network connection reset'));
                }
                // Retry — succeed immediately
                return Promise.resolve({
                    response: {
                        title: 'Expanded Chapter',
                        content: 'Recovered after error. ' + 'word '.repeat(3500)
                    }
                });
            })
        } as any);

        const result = await generationUpdateChapter(
            mockContext,
            createMockParameters(storyId, { expandChapterIndex: 0 }),
            { root: projectRoot }
        );
        expect(result.status).toBe(200);

        // Wait for background re-expansion to complete (fail → retry → write)
        await new Promise((resolve) => setTimeout(resolve, 3000));

        // Verify error was logged with [ERROR] tag (not [TIMEOUT])
        expect(console.error).toHaveBeenCalledWith(expect.stringContaining('[ERROR]'));
        expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Network connection reset'));

        // Verify the [TIMEOUT] tag was NOT logged (it was a non-timeout error)
        const errorCalls = (console.error as any).mock.calls.map((call: any[]) => call.join(' '));
        const hasTimeoutLog = errorCalls.some((msg: string) => msg.includes('[TIMEOUT]'));
        expect(hasTimeoutLog).toBe(false);

        // Verify the chapter was written successfully after retry
        const content = fs.readFileSync(path.join(chapterDir, 'chapter-001.md'), 'utf-8');
        expect(content).toContain('Recovered after error');
    }, 30000);

    // ── Per-request clientId selection ──────────────────────────────────
    // The clientId travels with each PATCH payload (expand/rewrite) and is
    // never persisted (no plotpoint.json field) — see generation-config.ts
    // parseClientId/resolveClient, which the mocked config above mirrors.
    describe('clientId selection', () => {
        const seedStory = (storyId: string, withChapterPayload: boolean) => {
            createdStoryIds.push(storyId);
            const storyboardDir = getStoryboardDir(storyId);
            const chapterDir = path.join(storyboardDir, 'chapter');
            fs.mkdirSync(chapterDir, { recursive: true });

            fs.writeFileSync(
                path.join(storyboardDir, 'plotpoint.json'),
                JSON.stringify({
                    storyId,
                    storyline: 'A sci-fi adventure.',
                    chapterCount: 1,
                    chapters: [
                        { number: '1', title: 'The Beginning', plotpoints: ['Opening scene'], model: 'local/plotline' }
                    ],
                    createdAt: '2026-07-01T10:00:00.000Z'
                }),
                'utf-8'
            );

            if (withChapterPayload) {
                // Minimal chapter payload carrying the context append/rewrite paths require.
                fs.writeFileSync(
                    path.join(chapterDir, 'chapter-001.json'),
                    JSON.stringify({
                        storyId,
                        chapterNumber: '1',
                        chapterIndex: 0,
                        title: 'The Beginning',
                        plotpoints: ['Opening scene'],
                        context: {
                            appending: ['> 1: The Beginning\n\n- Opening scene'],
                            request: '> Expand the chapter "1: The Beginning"'
                        },
                        config: { systemInstructions: 'test', openingMessage: 'test' }
                    }),
                    'utf-8'
                );
            }
        };

        it('advances list and GET timestamps across repeated finalized expand/rewrite requests', async () => {
            const storyId = `test-finalized-reexpand-mtime-${Date.now()}`;
            seedStory(storyId, true);
            const storyboardDir = getStoryboardDir(storyId);
            const plotpointPath = path.join(storyboardDir, 'plotpoint.json');
            const chapterPath = path.join(storyboardDir, 'chapter', 'chapter-001.json');

            // Mark the existing revision finalized so these are regenerations
            // of a complete chapter, not first completion counter updates.
            const plotpoint = JSON.parse(fs.readFileSync(plotpointPath, 'utf-8'));
            plotpoint.chapterCompleted = 1;
            fs.writeFileSync(plotpointPath, JSON.stringify(plotpoint, null, 2), 'utf-8');
            const chapterPayload = JSON.parse(fs.readFileSync(chapterPath, 'utf-8'));
            chapterPayload.revisions = [
                { content: 'Already finalized body', wordCount: 3, generationTimeMs: 100 }
            ];
            fs.writeFileSync(chapterPath, JSON.stringify(chapterPayload, null, 2), 'utf-8');
            const oldTimestamp = new Date('2026-07-01T09:00:00.000Z');
            fs.utimesSync(plotpointPath, oldTimestamp, oldTimestamp);
            const originalPlotpointJson = fs.readFileSync(plotpointPath, 'utf-8');

            const expandResult = await generationUpdateChapter(
                mockContext,
                createMockParameters(storyId, { expandChapterIndex: 0 }),
                { root: projectRoot }
            );
            expect(expandResult.status).toBe(200);
            await vi.waitFor(
                () => {
                    expect(isStoryJobActive(storyId)).toBe(false);
                    expect(JSON.parse(fs.readFileSync(chapterPath, 'utf-8')).revisions).toHaveLength(2);
                },
                { timeout: 5000, interval: 10 }
            );

            const firstStat = fs.statSync(plotpointPath);
            const firstTimestampMs = firstStat.mtimeMs;
            expect(firstTimestampMs).toBeGreaterThan(oldTimestamp.getTime());
            expect(fs.readFileSync(plotpointPath, 'utf-8')).toBe(originalPlotpointJson);
            const firstGet = await generationGetStoryData(
                mockContext,
                createMockParameters(storyId),
                { root: projectRoot }
            );
            expect(firstGet.response.meta?.lastUpdatedAt).toBe(firstStat.mtime.toISOString());
            const firstList = await generationListStories(
                mockContext,
                createMockParameters(storyId),
                { root: projectRoot }
            );
            expect(firstList.response.stories.find((story: any) => story.storyId === storyId)?.lastUpdatedDate).toBe(
                firstStat.mtime.toISOString()
            );

            const rewriteResult = await generationUpdateChapter(
                mockContext,
                createMockParameters(storyId, { rewriteChapter: 0, rewriteContext: 'Regenerate the finalized chapter again' }),
                { root: projectRoot }
            );
            expect(rewriteResult.status).toBe(200);
            await vi.waitFor(
                () => {
                    expect(isStoryJobActive(storyId)).toBe(false);
                    expect(JSON.parse(fs.readFileSync(chapterPath, 'utf-8')).revisions).toHaveLength(3);
                },
                { timeout: 5000, interval: 10 }
            );

            const secondStat = fs.statSync(plotpointPath);
            expect(secondStat.mtimeMs).toBeGreaterThan(firstTimestampMs);
            expect(fs.readFileSync(plotpointPath, 'utf-8')).toBe(originalPlotpointJson);
            const secondGet = await generationGetStoryData(
                mockContext,
                createMockParameters(storyId),
                { root: projectRoot }
            );
            expect(secondGet.response.meta?.lastUpdatedAt).toBe(secondStat.mtime.toISOString());
            const secondList = await generationListStories(
                mockContext,
                createMockParameters(storyId),
                { root: projectRoot }
            );
            expect(secondList.response.stories.find((story: any) => story.storyId === storyId)?.lastUpdatedDate).toBe(
                secondStat.mtime.toISOString()
            );
        }, 30000);

        it('should return 400 when clientId is not a string (validation precedes story checks)', async () => {
            // No story fixture needed: parseClientId runs right after the
            // storyId check, before story-existence validation.
            const parameters = createMockParameters('test-client-nonstring', {
                storyName: 'Anything',
                clientId: 42
            });

            const result = await generationUpdateChapter(mockContext, parameters, { root: projectRoot });

            expect(result.status).toBe(400);
            expect(result.response).toHaveProperty('error');
            expect(result.response.error).toBe('clientId must be a non-empty string');
        });

        it('should return 400 when clientId is unknown, listing the available clients', async () => {
            const storyId = `test-client-unknown-${Date.now()}`;
            seedStory(storyId, false);

            const parameters = createMockParameters(storyId, { expandChapterIndex: 0, clientId: 'unknown-client' });

            const result = await generationUpdateChapter(mockContext, parameters, { root: projectRoot });

            expect(result.status).toBe(400);
            expect(result.response).toHaveProperty('error');
            expect(result.response.error).toContain('Unknown clientId');
            expect(result.response.error).toContain('unknown-client');
            // Error lists selectable ids so the UI can self-correct.
            expect(result.response.error).toContain('Qwen3_8');
        });

        it('should accept a valid clientId for chapter re-expansion and never persist it', async () => {
            const storyId = `test-client-expand-${Date.now()}`;
            seedStory(storyId, true);

            const parameters = createMockParameters(storyId, {
                expandChapterIndex: 0,
                clientId: 'Qwen3_8'
            });

            const result = await generationUpdateChapter(mockContext, parameters, { root: projectRoot });

            expect(result.status).toBe(200);
            expect(result.response.storyId).toBe(storyId);
            expect(result.response.message).toContain('re-expansion started');

            // Let the mock re-expansion settle, then assert the persistence
            // contract: plotpoint.json gains no clientId property.
            await new Promise((resolve) => setTimeout(resolve, 1500));
            const updated = JSON.parse(
                fs.readFileSync(path.join(getStoryboardDir(storyId), 'plotpoint.json'), 'utf-8')
            );
            expect(updated).not.toHaveProperty('clientId');
            expect(updated.chapters[0].model).toBe('local/plotline');
            const expandedPayload = JSON.parse(
                fs.readFileSync(path.join(getStoryboardDir(storyId), 'chapter', 'chapter-001.json'), 'utf-8')
            );
            expect(expandedPayload.revisions[expandedPayload.revisions.length - 1].model).toBe('Qwen3_8');
        });

        it('should accept a valid clientId for a chapter rewrite', async () => {
            const storyId = `test-client-rewrite-${Date.now()}`;
            seedStory(storyId, true);

            const parameters = createMockParameters(storyId, {
                rewriteChapter: 0,
                rewriteContext: 'Make the scene more dramatic',
                clientId: 'Qwen3_8'
            });

            const result = await generationUpdateChapter(mockContext, parameters, { root: projectRoot });

            expect(result.status).toBe(200);
            expect(result.response.storyId).toBe(storyId);
            expect(result.response.rewriteChapter).toBe(0);
            expect(result.response.message).toContain('rewrite started');

            await vi.waitFor(
                () => {
                    const payload = JSON.parse(
                        fs.readFileSync(path.join(getStoryboardDir(storyId), 'chapter', 'chapter-001.json'), 'utf-8')
                    );
                    expect(payload.revisions).toHaveLength(1);
                    expect(payload.revisions[0].model).toBe('Qwen3_8');
                },
                { timeout: 5000, interval: 10 }
            );
            const updated = JSON.parse(
                fs.readFileSync(path.join(getStoryboardDir(storyId), 'plotpoint.json'), 'utf-8')
            );
            expect(updated.chapters[0].model).toBe('local/plotline');
        });

        it('records distinct models on successive expand and rewrite revisions', async () => {
            const storyId = `test-client-revision-models-${Date.now()}`;
            seedStory(storyId, true);
            const chapterDir = path.join(getStoryboardDir(storyId), 'chapter');
            const chapterPath = path.join(chapterDir, 'chapter-001.json');
            const originalPayload = JSON.parse(fs.readFileSync(chapterPath, 'utf-8'));
            originalPayload.revisions = [
                { content: 'Original revision', wordCount: 2, generationTimeMs: 10, model: 'local/original' }
            ];
            fs.writeFileSync(chapterPath, JSON.stringify(originalPayload, null, 2), 'utf-8');

            const expandResult = await generationUpdateChapter(
                mockContext,
                createMockParameters(storyId, { expandChapterIndex: 0, clientId: 'local/expander' }),
                { root: projectRoot }
            );
            expect(expandResult.status).toBe(200);
            await vi.waitFor(
                () => {
                    const payload = JSON.parse(fs.readFileSync(chapterPath, 'utf-8'));
                    expect(payload.revisions).toHaveLength(2);
                },
                { timeout: 5000, interval: 10 }
            );

            const rewriteResult = await generationUpdateChapter(
                mockContext,
                createMockParameters(storyId, {
                    rewriteChapter: 0,
                    rewriteContext: 'Use a different model',
                    clientId: 'Qwen3_8'
                }),
                { root: projectRoot }
            );
            expect(rewriteResult.status).toBe(200);
            await vi.waitFor(
                () => {
                    const payload = JSON.parse(fs.readFileSync(chapterPath, 'utf-8'));
                    expect(payload.revisions).toHaveLength(3);
                },
                { timeout: 5000, interval: 10 }
            );

            const finalPayload = JSON.parse(fs.readFileSync(chapterPath, 'utf-8'));
            expect(finalPayload.revisions.map((revision: any) => revision.model)).toEqual([
                'local/original',
                'local/expander',
                'Qwen3_8'
            ]);
            expect(finalPayload.revisions[0]).toEqual({
                content: 'Original revision',
                wordCount: 2,
                generationTimeMs: 10,
                model: 'local/original'
            });
            const plotpoint = JSON.parse(
                fs.readFileSync(path.join(getStoryboardDir(storyId), 'plotpoint.json'), 'utf-8')
            );
            expect(plotpoint.chapters).toEqual([
                { number: '1', title: 'The Beginning', plotpoints: ['Opening scene'], model: 'local/plotline' }
            ]);

            const getResult = await generationGetStoryData(
                mockContext,
                createMockParameters(storyId),
                { root: projectRoot }
            );
            expect(getResult.response.chapters[0].model).toBe('local/plotline');
            expect(getResult.response.chapters[0].revisions.map((revision: any) => revision.model)).toEqual([
                'local/original',
                'local/expander',
                'Qwen3_8'
            ]);
        }, 30000);

        it('remaps an in-flight expansion when revision deletion removes an earlier entry', async () => {
            const storyId = `test-delete-remaps-expansion-${Date.now()}`;
            seedStory(storyId, true);
            const chapterDir = path.join(getStoryboardDir(storyId), 'chapter');
            const chapterPath = path.join(chapterDir, 'chapter-001.json');
            const previousRevision = {
                content: 'previous finalized',
                wordCount: 2,
                generationTimeMs: 5,
                model: 'local/previous'
            };
            const payload = JSON.parse(fs.readFileSync(chapterPath, 'utf-8'));
            payload.revisions = [previousRevision];
            fs.writeFileSync(chapterPath, JSON.stringify(payload), 'utf-8');

            const finalContent = 'B final ' + 'word '.repeat(3500);
            const finalWordCount = finalContent.split(/\s+/).filter(Boolean).length;
            let resolveExpansion!: (value: any) => void;
            const expansionResponse = new Promise<any>((resolve) => {
                resolveExpansion = resolve;
            });
            const format = vi.fn(async (config: any) => {
                await config.onUpdate?.(JSON.stringify({ title: 'B', content: 'B partial' }));
                return expansionResponse;
            });
            const client: any = {
                model: vi.fn(() => 'local/expander'),
                system: vi.fn(),
                user: vi.fn(),
                assistant: vi.fn(),
                clone: vi.fn().mockReturnThis(),
                messages: [],
                format,
                structure: vi.fn()
            };
            vi.mocked(CLIENT.clone).mockReturnValue(client);

            const expandResult = await generationUpdateChapter(
                mockContext,
                createMockParameters(storyId, { expandChapterIndex: 0, clientId: 'local/expander' }),
                { root: projectRoot }
            );
            expect(expandResult.status).toBe(200);
            await vi.waitFor(
                () => {
                    expect(JSON.parse(fs.readFileSync(chapterPath, 'utf-8')).revisions).toHaveLength(2);
                },
                { timeout: 5000, interval: 10 }
            );

            const deleteResult = await generationUpdateChapter(
                mockContext,
                createMockParameters(storyId, { deleteChapterIndex: 0, deleteChapterRevisionIndex: 0 }),
                { root: projectRoot }
            );
            expect(deleteResult.status).toBe(200);
            const partialB = { content: 'B partial', wordCount: 2, generationTimeMs: 0, model: 'local/expander' };
            expect(JSON.parse(fs.readFileSync(chapterPath, 'utf-8')).revisions).toEqual([partialB]);

            resolveExpansion({ response: { title: 'B Final', content: finalContent } });
            await vi.waitFor(
                () => {
                    expect(JSON.parse(fs.readFileSync(chapterPath, 'utf-8')).revisions).toEqual([
                        {
                            content: finalContent,
                            wordCount: finalWordCount,
                            generationTimeMs: expect.any(Number),
                            model: 'local/expander'
                        }
                    ]);
                },
                { timeout: 5000, interval: 10 }
            );
            await vi.waitFor(() => expect(isStoryJobActive(storyId)).toBe(false), {
                timeout: 5000,
                interval: 10
            });
        }, 30000);
    });

    // ── deleteChapterIndex + deleteChapterRevisionIndex ───────────────────
    // Synchronous deletion of ONE revision from a chapter's revisions[] — the
    // UI-selected one (deleteChapterRevisionIndex) or the latest when absent.
    // Only deleting the chapter's LAST revision returns it to plotlines-only
    // (markdown removed, chapterCompleted decremented); the stored LLM context
    // is always preserved so the chapter can be expanded again. No LLM work
    // happens, so no background wait is needed.
    describe('deleteChapterIndex', () => {
        // Seed a story with a single chapter whose payload carries the given
        // revisions, plus the markdown mirror of the LATEST revision (same
        // contract as writeChapterFiles). plotpoint.json gets an explicit
        // chapterCompleted so the decrement is observable.
        const seedExpandedChapter = (
            storyId: string,
            chapterCompleted: number,
            revisions: Array<{ content: string; wordCount: number; generationTimeMs?: number; model?: string }>
        ) => {
            createdStoryIds.push(storyId);
            const storyboardDir = getStoryboardDir(storyId);
            const chapterDir = path.join(storyboardDir, 'chapter');
            fs.mkdirSync(chapterDir, { recursive: true });

            fs.writeFileSync(
                path.join(storyboardDir, 'plotpoint.json'),
                JSON.stringify({
                    storyId,
                    storyline: 'A sci-fi adventure.',
                    chapterCount: 1,
                    chapterCompleted,
                    chapters: [{ number: '1', title: 'The Beginning', plotpoints: ['Opening scene'] }],
                    createdAt: '2026-07-01T10:00:00.000Z'
                }),
                'utf-8'
            );

            fs.writeFileSync(
                path.join(chapterDir, 'chapter-001.json'),
                JSON.stringify({
                    storyId,
                    storyline: 'A sci-fi adventure.',
                    chapterCount: 1,
                    chapterNumber: '1',
                    chapterIndex: 0,
                    title: 'The Beginning',
                    plotpoints: ['Opening scene'],
                    context: {
                        appending: ['> 1: The Beginning\n\n- Opening scene'],
                        request: '> Expand the chapter "1: The Beginning"'
                    },
                    config: { systemInstructions: 'test', openingMessage: 'test' },
                    revisions
                }),
                'utf-8'
            );
            if (revisions.length > 0) {
                fs.writeFileSync(
                    path.join(chapterDir, 'chapter-001.md'),
                    `## The Beginning\n\n${revisions[revisions.length - 1].content}`,
                    'utf-8'
                );
            }
        };

        const TWO_REVISIONS = [
            { content: 'First pass content', wordCount: 3, generationTimeMs: 1200 },
            { content: 'Second pass content', wordCount: 3, generationTimeMs: 900 }
        ];

        it('should return 400 when deleteChapterIndex is negative', async () => {
            const storyId = `test-delete-negative-${Date.now()}`;
            seedExpandedChapter(storyId, 1, TWO_REVISIONS);

            const result = await generationUpdateChapter(
                mockContext,
                createMockParameters(storyId, { deleteChapterIndex: -1 }),
                { root: projectRoot }
            );

            expect(result.status).toBe(400);
            expect(result.response.error).toBe('deleteChapterIndex must be a non-negative integer');
        });

        it('should return 400 when deleteChapterRevisionIndex is negative', async () => {
            const storyId = `test-delete-rev-negative-${Date.now()}`;
            seedExpandedChapter(storyId, 1, TWO_REVISIONS);

            const result = await generationUpdateChapter(
                mockContext,
                createMockParameters(storyId, { deleteChapterIndex: 0, deleteChapterRevisionIndex: -1 }),
                { root: projectRoot }
            );

            expect(result.status).toBe(400);
            expect(result.response.error).toBe('deleteChapterRevisionIndex must be a non-negative integer');
        });

        it('should return 400 when deleteChapterRevisionIndex is provided without deleteChapterIndex', async () => {
            const storyId = `test-delete-rev-orphan-${Date.now()}`;
            seedExpandedChapter(storyId, 1, TWO_REVISIONS);

            const result = await generationUpdateChapter(
                mockContext,
                createMockParameters(storyId, { deleteChapterRevisionIndex: 0 }),
                { root: projectRoot }
            );

            expect(result.status).toBe(400);
            expect(result.response.error).toBe('deleteChapterRevisionIndex requires deleteChapterIndex');
        });

        it('should return 400 when deleteChapterIndex is combined with expandChapterIndex or rewriteChapter', async () => {
            const storyId = `test-delete-exclusive-${Date.now()}`;
            seedExpandedChapter(storyId, 1, TWO_REVISIONS);

            const expandCombo = await generationUpdateChapter(
                mockContext,
                createMockParameters(storyId, { deleteChapterIndex: 0, expandChapterIndex: 0 }),
                { root: projectRoot }
            );
            expect(expandCombo.status).toBe(400);
            expect(expandCombo.response.error).toBe(
                'Only one of expandChapterIndex, rewriteChapter, deleteChapterIndex, or removeChapterIndex may be provided per request.'
            );

            const rewriteCombo = await generationUpdateChapter(
                mockContext,
                createMockParameters(storyId, { deleteChapterIndex: 0, rewriteChapter: 0, rewriteContext: 'ctx' }),
                { root: projectRoot }
            );
            expect(rewriteCombo.status).toBe(400);
            expect(rewriteCombo.response.error).toBe(
                'Only one of expandChapterIndex, rewriteChapter, deleteChapterIndex, or removeChapterIndex may be provided per request.'
            );
        });

        it('should return 404 when the chapter does not exist', async () => {
            const storyId = `test-delete-no-chapter-${Date.now()}`;
            createdStoryIds.push(storyId);

            const storyboardDir = getStoryboardDir(storyId);
            fs.mkdirSync(storyboardDir, { recursive: true });
            fs.writeFileSync(
                path.join(storyboardDir, 'plotpoint.json'),
                JSON.stringify({
                    storyId,
                    storyline: 'A test story.',
                    chapterCount: 2,
                    chapters: [
                        { number: '1', title: 'Chapter One', plotpoints: ['Plot A'] },
                        { number: '2', title: 'Chapter Two', plotpoints: ['Plot B'] }
                    ],
                    createdAt: '2026-07-01T10:00:00.000Z'
                }),
                'utf-8'
            );

            const result = await generationUpdateChapter(
                mockContext,
                createMockParameters(storyId, { deleteChapterIndex: 1 }),
                { root: projectRoot }
            );

            expect(result.status).toBe(404);
            expect(result.response.error).toContain('Chapter 1');
        });

        it('should return 400 when the chapter has no revisions to delete', async () => {
            const storyId = `test-delete-pending-${Date.now()}`;
            // Pending chapter skeleton: revisions [] — the trash button is
            // hidden client-side, but a raw PATCH must still be rejected.
            seedExpandedChapter(storyId, 0, []);

            const result = await generationUpdateChapter(
                mockContext,
                createMockParameters(storyId, { deleteChapterIndex: 0 }),
                { root: projectRoot }
            );

            expect(result.status).toBe(400);
            expect(result.response.error).toBe('Chapter 0 has no revisions to delete');
        });

        it('should return 400 when deleteChapterRevisionIndex is out of range', async () => {
            const storyId = `test-delete-rev-range-${Date.now()}`;
            seedExpandedChapter(storyId, 1, TWO_REVISIONS);

            const result = await generationUpdateChapter(
                mockContext,
                createMockParameters(storyId, { deleteChapterIndex: 0, deleteChapterRevisionIndex: 2 }),
                { root: projectRoot }
            );

            expect(result.status).toBe(400);
            expect(result.response.error).toBe('Revision 2 does not exist on chapter 0 (chapter has 2 revisions)');
        });

        it('should delete only the selected (older) revision, leaving the markdown mirror untouched', async () => {
            const storyId = `test-delete-selected-${Date.now()}`;
            seedExpandedChapter(storyId, 1, TWO_REVISIONS);

            // Select the OLDEST revision (index 0) — the .md mirrors the
            // LATEST revision, so it must keep 'Second pass content'.
            const result = await generationUpdateChapter(
                mockContext,
                createMockParameters(storyId, { deleteChapterIndex: 0, deleteChapterRevisionIndex: 0 }),
                { root: projectRoot }
            );

            expect(result.status).toBe(200);
            expect(result.response).toEqual({
                storyId,
                deleteChapterIndex: 0,
                deleteChapterRevisionIndex: 0,
                chapterNumber: '1',
                title: 'The Beginning',
                revisionsRemaining: 1,
                message: 'Chapter 0 revision 0 deleted'
            });

            const chapterDir = path.join(getStoryboardDir(storyId), 'chapter');
            const updatedPayload = JSON.parse(fs.readFileSync(path.join(chapterDir, 'chapter-001.json'), 'utf-8'));
            // Only the selected entry is gone — the second revision survives intact.
            expect(updatedPayload.revisions).toEqual([
                { content: 'Second pass content', wordCount: 3, generationTimeMs: 900 }
            ]);
            // Context is preserved either way (re-expansion stays possible).
            expect(updatedPayload.context).toEqual({
                appending: ['> 1: The Beginning\n\n- Opening scene'],
                request: '> Expand the chapter "1: The Beginning"'
            });

            // Latest revision still holds → markdown untouched, counter unchanged.
            expect(fs.readFileSync(path.join(chapterDir, 'chapter-001.md'), 'utf-8')).toBe(
                '## The Beginning\n\nSecond pass content'
            );
            const plotpoint = JSON.parse(
                fs.readFileSync(path.join(getStoryboardDir(storyId), 'plotpoint.json'), 'utf-8')
            );
            expect(plotpoint.chapterCompleted).toBe(1);
        });

        it('sanitizes a legacy payload title in JSON, markdown, context, and the response', async () => {
            const storyId = `test-delete-legacy-title-${Date.now()}`;
            seedExpandedChapter(storyId, 1, TWO_REVISIONS);
            const overlongTitle = 'd'.repeat(256);
            const chapterDir = path.join(getStoryboardDir(storyId), 'chapter');
            const chapterJsonPath = path.join(chapterDir, 'chapter-001.json');
            const payload = JSON.parse(fs.readFileSync(chapterJsonPath, 'utf-8'));
            payload.chapterNumber = '17';
            payload.title = overlongTitle;
            payload.context.request = `> Expand the chapter "17: ${overlongTitle}"`;
            payload.context.appending[0] = `> 17: ${overlongTitle}`;
            fs.writeFileSync(chapterJsonPath, JSON.stringify(payload, null, 2), 'utf-8');
            fs.writeFileSync(
                path.join(chapterDir, 'chapter-001.md'),
                `## ${overlongTitle}\n\nSecond pass content`,
                'utf-8'
            );

            const result = await generationUpdateChapter(
                mockContext,
                createMockParameters(storyId, { deleteChapterIndex: 0, deleteChapterRevisionIndex: 0 }),
                { root: projectRoot }
            );

            expect(result.status).toBe(200);
            expect(result.response.chapterNumber).toBe('17');
            expect(result.response.title).toBe('Chapter 17');
            const updatedPayload = JSON.parse(fs.readFileSync(chapterJsonPath, 'utf-8'));
            expect(updatedPayload.title).toBe('Chapter 17');
            expect(JSON.stringify(updatedPayload)).not.toContain(overlongTitle);
            expect(fs.readFileSync(path.join(chapterDir, 'chapter-001.md'), 'utf-8')).toBe(
                '## Chapter 17\n\nSecond pass content'
            );
        });

        it('advances plotpoint mtime when revision deletion does not rewrite plotpoint JSON', async () => {
            const storyId = `test-delete-mtime-${Date.now()}`;
            seedExpandedChapter(storyId, 1, TWO_REVISIONS);
            const plotpointPath = path.join(getStoryboardDir(storyId), 'plotpoint.json');
            const oldTimestamp = new Date('2026-07-01T09:00:00.000Z');
            fs.utimesSync(plotpointPath, oldTimestamp, oldTimestamp);
            const originalPlotpointJson = fs.readFileSync(plotpointPath, 'utf-8');

            const result = await generationUpdateChapter(
                mockContext,
                createMockParameters(storyId, { deleteChapterIndex: 0, deleteChapterRevisionIndex: 0 }),
                { root: projectRoot }
            );

            expect(result.status).toBe(200);
            // Two revisions remain complete after deleting one, so the counter
            // path does not write plotpoint.json; the explicit touch must.
            expect(fs.readFileSync(plotpointPath, 'utf-8')).toBe(originalPlotpointJson);
            expect(fs.statSync(plotpointPath).mtime.getTime()).toBeGreaterThan(oldTimestamp.getTime());
        });

        it('should default to deleting the latest revision when deleteChapterRevisionIndex is absent', async () => {
            const storyId = `test-delete-latest-${Date.now()}`;
            seedExpandedChapter(storyId, 1, TWO_REVISIONS);

            const result = await generationUpdateChapter(
                mockContext,
                createMockParameters(storyId, { deleteChapterIndex: 0 }),
                { root: projectRoot }
            );

            expect(result.status).toBe(200);
            expect(result.response.deleteChapterRevisionIndex).toBe(1);
            expect(result.response.revisionsRemaining).toBe(1);

            const chapterDir = path.join(getStoryboardDir(storyId), 'chapter');
            const updatedPayload = JSON.parse(fs.readFileSync(path.join(chapterDir, 'chapter-001.json'), 'utf-8'));
            expect(updatedPayload.revisions).toEqual([
                { content: 'First pass content', wordCount: 3, generationTimeMs: 1200 }
            ]);

            // The deleted revision WAS the mirrored one → the .md is rewritten
            // with the new latest (the surviving first pass).
            expect(fs.readFileSync(path.join(chapterDir, 'chapter-001.md'), 'utf-8')).toBe(
                '## The Beginning\n\nFirst pass content'
            );
            const plotpoint = JSON.parse(
                fs.readFileSync(path.join(getStoryboardDir(storyId), 'plotpoint.json'), 'utf-8')
            );
            expect(plotpoint.chapterCompleted).toBe(1);
        });

        it('should return the chapter to plotlines only when its last revision is deleted', async () => {
            const storyId = `test-delete-last-revision-${Date.now()}`;
            seedExpandedChapter(storyId, 1, [
                { content: 'Only pass content', wordCount: 3, generationTimeMs: 1200 }
            ]);

            const result = await generationUpdateChapter(
                mockContext,
                createMockParameters(storyId, { deleteChapterIndex: 0, deleteChapterRevisionIndex: 0 }),
                { root: projectRoot }
            );

            expect(result.status).toBe(200);
            expect(result.response).toEqual({
                storyId,
                deleteChapterIndex: 0,
                deleteChapterRevisionIndex: 0,
                chapterNumber: '1',
                title: 'The Beginning',
                revisionsRemaining: 0,
                message: 'Chapter 0 revision 0 deleted — the chapter is plotlines only and can be expanded again'
            });

            // Payload keeps plotpoints + context (expandable again), revisions emptied.
            const chapterDir = path.join(getStoryboardDir(storyId), 'chapter');
            const updatedPayload = JSON.parse(fs.readFileSync(path.join(chapterDir, 'chapter-001.json'), 'utf-8'));
            expect(updatedPayload.revisions).toEqual([]);
            expect(updatedPayload.plotpoints).toEqual(['Opening scene']);
            expect(updatedPayload.context).toEqual({
                appending: ['> 1: The Beginning\n\n- Opening scene'],
                request: '> Expand the chapter "1: The Beginning"'
            });

            // No content left → markdown mirror removed; counter decremented
            // because the chapter WAS complete before the deletion.
            expect(fs.existsSync(path.join(chapterDir, 'chapter-001.md'))).toBe(false);
            const plotpoint = JSON.parse(
                fs.readFileSync(path.join(getStoryboardDir(storyId), 'plotpoint.json'), 'utf-8')
            );
            expect(plotpoint.chapterCompleted).toBe(0);
        });

        it('decrements completion when deleting a timestamp-less legacy finalized revision', async () => {
            const storyId = `test-delete-legacy-finalized-${Date.now()}`;
            seedExpandedChapter(storyId, 1, [
                { content: 'legacy finalized body', wordCount: 0, model: 'local/legacy' }
            ]);

            const result = await generationUpdateChapter(
                mockContext,
                createMockParameters(storyId, { deleteChapterIndex: 0 }),
                { root: projectRoot }
            );

            expect(result.status).toBe(200);
            const chapterDir = path.join(getStoryboardDir(storyId), 'chapter');
            expect(JSON.parse(fs.readFileSync(path.join(chapterDir, 'chapter-001.json'), 'utf-8')).revisions).toEqual([]);
            expect(fs.existsSync(path.join(chapterDir, 'chapter-001.md'))).toBe(false);
            expect(
                JSON.parse(fs.readFileSync(path.join(getStoryboardDir(storyId), 'plotpoint.json'), 'utf-8'))
                    .chapterCompleted
            ).toBe(0);
        });
    });

    // ── removeChapterIndex ────────────────────────────────────────────────
    // Synchronous removal of an ENTIRE chapter: its plotpoint.json entry, its
    // chapter-XXX.json/.md files (every revision dies with them), and the
    // renumbering of every later chapter to fill the gap. This is the
    // destructive counterpart of deleteChapterIndex (which only strips one
    // revision and keeps the chapter expandable). No LLM work happens, so no
    // background wait is needed.
    describe('removeChapterIndex', () => {
        // Seeds a 3-chapter story: chapter 1 (index 0) pending, chapter 2
        // (index 1) expanded with two revisions + md mirror, chapter 3
        // (index 2) pending. chapterCompleted starts at 1 (chapter 2 only).
        const seedThreeChapterStory = (storyId: string) => {
            createdStoryIds.push(storyId);
            const storyboardDir = getStoryboardDir(storyId);
            const chapterDir = path.join(storyboardDir, 'chapter');
            fs.mkdirSync(chapterDir, { recursive: true });

            fs.writeFileSync(
                path.join(storyboardDir, 'plotpoint.json'),
                JSON.stringify({
                    storyId,
                    storyline: 'A sci-fi adventure.',
                    chapterCount: 3,
                    chapterCompleted: 1,
                    chapters: [
                        { number: '1', title: 'The Beginning', plotpoints: ['Opening scene'] },
                        { number: '2', title: 'The Middle', plotpoints: ['Conflict rises'] },
                        { number: '3', title: 'The End', plotpoints: ['Resolution'] }
                    ],
                    createdAt: '2026-07-01T10:00:00.000Z'
                }),
                'utf-8'
            );

            const appending = [
                '> 1: The Beginning\n\n- Opening scene',
                '> 2: The Middle\n\n- Conflict rises',
                '> 3: The End\n\n- Resolution'
            ];

            // Chapter 1 (index 0) — pending skeleton
            fs.writeFileSync(
                path.join(chapterDir, 'chapter-001.json'),
                JSON.stringify({
                    storyId,
                    storyline: 'A sci-fi adventure.',
                    chapterCount: 3,
                    chapterNumber: '1',
                    chapterIndex: 0,
                    title: 'The Beginning',
                    plotpoints: ['Opening scene'],
                    context: {
                        appending: [...appending],
                        request: '> Expand the chapter "1: The Beginning"'
                    },
                    config: { systemInstructions: 'test', openingMessage: 'test' },
                    revisions: []
                }),
                'utf-8'
            );

            // Chapter 2 (index 1) — expanded, 2 revisions + md mirror of the latest
            fs.writeFileSync(
                path.join(chapterDir, 'chapter-002.json'),
                JSON.stringify({
                    storyId,
                    storyline: 'A sci-fi adventure.',
                    chapterCount: 3,
                    chapterNumber: '2',
                    chapterIndex: 1,
                    title: 'The Middle',
                    plotpoints: ['Conflict rises'],
                    context: {
                        appending: [...appending],
                        request: '> Expand the chapter "2: The Middle"'
                    },
                    config: { systemInstructions: 'test', openingMessage: 'test' },
                    revisions: [
                        { content: 'Middle pass one', wordCount: 3, generationTimeMs: 1200 },
                        { content: 'Middle pass two', wordCount: 3, generationTimeMs: 900 }
                    ]
                }),
                'utf-8'
            );
            fs.writeFileSync(path.join(chapterDir, 'chapter-002.md'), '## The Middle\n\nMiddle pass two', 'utf-8');

            // Chapter 3 (index 2) — pending skeleton + md placeholder
            fs.writeFileSync(
                path.join(chapterDir, 'chapter-003.json'),
                JSON.stringify({
                    storyId,
                    storyline: 'A sci-fi adventure.',
                    chapterCount: 3,
                    chapterNumber: '3',
                    chapterIndex: 2,
                    title: 'The End',
                    plotpoints: ['Resolution'],
                    context: {
                        appending: [...appending],
                        request: '> Expand the chapter "3: The End"'
                    },
                    config: { systemInstructions: 'test', openingMessage: 'test' },
                    revisions: []
                }),
                'utf-8'
            );
            fs.writeFileSync(path.join(chapterDir, 'chapter-003.md'), '## The End', 'utf-8');
        };

        it('should return 400 when removeChapterIndex is negative', async () => {
            const storyId = `test-remove-negative-${Date.now()}`;
            seedThreeChapterStory(storyId);

            const result = await generationUpdateChapter(
                mockContext,
                createMockParameters(storyId, { removeChapterIndex: -1 }),
                { root: projectRoot }
            );

            expect(result.status).toBe(400);
            expect(result.response.error).toBe('removeChapterIndex must be a non-negative integer');
        });

        it('should return 404 when removeChapterIndex is out of range', async () => {
            const storyId = `test-remove-range-${Date.now()}`;
            seedThreeChapterStory(storyId);

            const result = await generationUpdateChapter(
                mockContext,
                createMockParameters(storyId, { removeChapterIndex: 3 }),
                { root: projectRoot }
            );

            expect(result.status).toBe(404);
            expect(result.response.error).toBe("Chapter 3 not found for story '" + storyId + "'");
        });

        it('should return 400 when removeChapterIndex is combined with another chapter operation', async () => {
            const storyId = `test-remove-exclusive-${Date.now()}`;
            seedThreeChapterStory(storyId);

            const expandCombo = await generationUpdateChapter(
                mockContext,
                createMockParameters(storyId, { removeChapterIndex: 0, expandChapterIndex: 0 }),
                { root: projectRoot }
            );
            expect(expandCombo.status).toBe(400);
            expect(expandCombo.response.error).toBe(
                'Only one of expandChapterIndex, rewriteChapter, deleteChapterIndex, or removeChapterIndex may be provided per request.'
            );

            const deleteCombo = await generationUpdateChapter(
                mockContext,
                createMockParameters(storyId, { removeChapterIndex: 0, deleteChapterIndex: 0 }),
                { root: projectRoot }
            );
            expect(deleteCombo.status).toBe(400);
            expect(deleteCombo.response.error).toBe(
                'Only one of expandChapterIndex, rewriteChapter, deleteChapterIndex, or removeChapterIndex may be provided per request.'
            );
        });

        it('should remove a middle chapter, renumber later chapters, and shift their files + appending context', async () => {
            const storyId = `test-remove-middle-${Date.now()}`;
            seedThreeChapterStory(storyId);
            const storyboardDir = getStoryboardDir(storyId);
            const chapterDir = path.join(storyboardDir, 'chapter');

            const result = await generationUpdateChapter(
                mockContext,
                createMockParameters(storyId, { removeChapterIndex: 1 }),
                { root: projectRoot }
            );

            // Response contract: index echoed, removed title, remaining count.
            expect(result.status).toBe(200);
            expect(result.response).toEqual({
                storyId,
                removeChapterIndex: 1,
                title: 'The Middle',
                chaptersRemaining: 2,
                message: 'Chapter 1 removed — 2 chapter(s) remain'
            });

            // plotpoint.json: entry spliced, tail renumbered, chapterCount
            // decremented, chapterCompleted decremented (the removed chapter
            // was the story's only completed one).
            const plotpoint = JSON.parse(fs.readFileSync(path.join(storyboardDir, 'plotpoint.json'), 'utf-8'));
            expect(plotpoint.chapters).toEqual([
                { number: '1', title: 'The Beginning', plotpoints: ['Opening scene'] },
                { number: '2', title: 'The End', plotpoints: ['Resolution'] }
            ]);
            expect(plotpoint.chapterCount).toBe(2);
            expect(plotpoint.chapterCompleted).toBe(0);

            // Slot 2 (chapter-002.*) no longer holds the removed chapter — its
            // files were deleted and then refilled by the shift: old
            // chapter-003.* renamed down. chapter-003.* must be gone entirely.
            expect(fs.existsSync(path.join(chapterDir, 'chapter-003.json'))).toBe(false);
            expect(fs.existsSync(path.join(chapterDir, 'chapter-003.md'))).toBe(false);

            const shifted = JSON.parse(fs.readFileSync(path.join(chapterDir, 'chapter-002.json'), 'utf-8'));
            expect(shifted.chapterIndex).toBe(1);
            expect(shifted.chapterNumber).toBe('2');
            expect(shifted.chapterCount).toBe(2);
            expect(shifted.title).toBe('The End');
            // The removed chapter's summary entry (position 1) is spliced out;
            // the surrounding summaries keep their relative order.
            expect(shifted.context.appending).toEqual([
                '> 1: The Beginning\n\n- Opening scene',
                '> 3: The End\n\n- Resolution'
            ]);
            expect(shifted.context.request).toBe('> Expand the chapter "3: The End"');

            // The markdown mirror travelled with the rename (content untouched).
            expect(fs.readFileSync(path.join(chapterDir, 'chapter-002.md'), 'utf-8')).toBe('## The End');

            // Untouched chapter 1 stays in place with its own files intact.
            const untouched = JSON.parse(fs.readFileSync(path.join(chapterDir, 'chapter-001.json'), 'utf-8'));
            expect(untouched.chapterIndex).toBe(0);
            expect(untouched.chapterNumber).toBe('1');
            expect(untouched.context.appending).toEqual([
                '> 1: The Beginning\n\n- Opening scene',
                '> 2: The Middle\n\n- Conflict rises',
                '> 3: The End\n\n- Resolution'
            ]);
            expect(fs.existsSync(path.join(chapterDir, 'chapter-001.md'))).toBe(false);
        });

        it('sanitizes shifted payload and markdown titles after chapter removal', async () => {
            const storyId = `test-remove-legacy-markdown-${Date.now()}`;
            seedThreeChapterStory(storyId);
            const overlongTitle = 'r'.repeat(256);
            const chapterDir = path.join(getStoryboardDir(storyId), 'chapter');
            const shiftedJsonPath = path.join(chapterDir, 'chapter-003.json');
            const payload = JSON.parse(fs.readFileSync(shiftedJsonPath, 'utf-8'));
            payload.title = overlongTitle;
            fs.writeFileSync(shiftedJsonPath, JSON.stringify(payload, null, 2), 'utf-8');
            fs.writeFileSync(
                path.join(chapterDir, 'chapter-003.md'),
                `## ${overlongTitle}\n\nshifted body`,
                'utf-8'
            );
            const storyboardDir = getStoryboardDir(storyId);
            const plotpointJsonPath = path.join(storyboardDir, 'plotpoint.json');
            const plotpoint = JSON.parse(fs.readFileSync(plotpointJsonPath, 'utf-8'));
            plotpoint.chapters[2].title = overlongTitle;
            fs.writeFileSync(plotpointJsonPath, JSON.stringify(plotpoint, null, 2), 'utf-8');
            fs.writeFileSync(
                path.join(storyboardDir, 'plotpoint.md'),
                `> 1: The Beginning\n\n- Opening scene\n\n---\n\n> 2: The Middle\n\n- Conflict rises\n\n---\n\n> 3: ${overlongTitle}\n\n- Resolution`,
                'utf-8'
            );

            const result = await generationUpdateChapter(
                mockContext,
                createMockParameters(storyId, { removeChapterIndex: 1 }),
                { root: projectRoot }
            );

            expect(result.status).toBe(200);
            const shifted = JSON.parse(fs.readFileSync(path.join(chapterDir, 'chapter-002.json'), 'utf-8'));
            expect(shifted.chapterNumber).toBe('2');
            expect(shifted.title).toBe('Chapter 2');
            expect(fs.readFileSync(path.join(chapterDir, 'chapter-002.md'), 'utf-8')).toBe(
                '## Chapter 2\n\nshifted body'
            );
            expect(fs.existsSync(path.join(chapterDir, 'chapter-003.md'))).toBe(false);
            const updatedPlotpoint = JSON.parse(fs.readFileSync(plotpointJsonPath, 'utf-8'));
            expect(updatedPlotpoint.chapters).toEqual([
                { number: '1', title: 'The Beginning', plotpoints: ['Opening scene'] },
                { number: '2', title: 'Chapter 2', plotpoints: ['Resolution'] }
            ]);
            expect(fs.readFileSync(path.join(storyboardDir, 'plotpoint.md'), 'utf-8')).toBe(
                '> 1: The Beginning\n\n- Opening scene\n\n---\n\n> 2: Chapter 2\n\n- Resolution'
            );
        });

        it('sanitizes earlier and shifted remaining chapters after removal', async () => {
            const storyId = `test-remove-all-legacy-titles-${Date.now()}`;
            seedThreeChapterStory(storyId);
            const storyboardDir = getStoryboardDir(storyId);
            const chapterDir = path.join(storyboardDir, 'chapter');
            const earlierTitle = 'e'.repeat(256);
            const removedTitle = 'm'.repeat(256);
            const shiftedTitle = 's'.repeat(256);

            const earlierJsonPath = path.join(chapterDir, 'chapter-001.json');
            const earlier = JSON.parse(fs.readFileSync(earlierJsonPath, 'utf-8'));
            earlier.title = earlierTitle;
            earlier.result = { title: earlierTitle, content: 'earlier result' };
            earlier.context.request = `> Expand the chapter "1: ${earlierTitle}"`;
            earlier.context.appending[0] = `> 1: ${earlierTitle}`;
            earlier.context.appending[1] = `> 2: ${removedTitle}`;
            fs.writeFileSync(earlierJsonPath, JSON.stringify(earlier, null, 2), 'utf-8');
            fs.writeFileSync(
                path.join(chapterDir, 'chapter-001.md'),
                `## ${earlierTitle}\n\nearlier body`,
                'utf-8'
            );

            const removedJsonPath = path.join(chapterDir, 'chapter-002.json');
            const removed = JSON.parse(fs.readFileSync(removedJsonPath, 'utf-8'));
            removed.title = removedTitle;
            fs.writeFileSync(removedJsonPath, JSON.stringify(removed, null, 2), 'utf-8');

            const shiftedJsonPath = path.join(chapterDir, 'chapter-003.json');
            const shifted = JSON.parse(fs.readFileSync(shiftedJsonPath, 'utf-8'));
            shifted.title = shiftedTitle;
            shifted.context.request = `> Expand the chapter "3: ${shiftedTitle}"`;
            shifted.context.appending[2] = `> 3: ${shiftedTitle}`;
            fs.writeFileSync(shiftedJsonPath, JSON.stringify(shifted, null, 2), 'utf-8');
            fs.writeFileSync(
                path.join(chapterDir, 'chapter-003.md'),
                `## ${shiftedTitle}\n\nshifted body`,
                'utf-8'
            );

            const plotpointJsonPath = path.join(storyboardDir, 'plotpoint.json');
            const plotpoint = JSON.parse(fs.readFileSync(plotpointJsonPath, 'utf-8'));
            plotpoint.chapters[0].title = earlierTitle;
            plotpoint.chapters[1].title = removedTitle;
            plotpoint.chapters[2].title = shiftedTitle;
            fs.writeFileSync(plotpointJsonPath, JSON.stringify(plotpoint, null, 2), 'utf-8');

            const result = await generationUpdateChapter(
                mockContext,
                createMockParameters(storyId, { removeChapterIndex: 1 }),
                { root: projectRoot }
            );
            expect(result.status).toBe(200);

            const earlierAfter = JSON.parse(fs.readFileSync(earlierJsonPath, 'utf-8'));
            expect(earlierAfter.title).toBe('Chapter 1');
            expect(earlierAfter.result).toEqual({ title: 'Chapter 1', content: 'earlier result' });
            expect(earlierAfter.revisions).toEqual([]);
            expect(earlierAfter.context.request).toBe('> Expand the chapter "1: Chapter 1"');
            expect(earlierAfter.context.appending[0]).toBe('> 1: Chapter 1');
            expect(earlierAfter.context.appending[1]).toBe('> 2: Chapter 2');
            expect(earlierAfter.context.appending[2]).toBe('> 3: The End\n\n- Resolution');
            expect(fs.readFileSync(path.join(chapterDir, 'chapter-001.md'), 'utf-8')).toBe(
                '## Chapter 1\n\nearlier body'
            );

            const shiftedAfter = JSON.parse(fs.readFileSync(path.join(chapterDir, 'chapter-002.json'), 'utf-8'));
            expect(shiftedAfter.title).toBe('Chapter 2');
            expect(shiftedAfter.chapterNumber).toBe('2');
            expect(shiftedAfter.context.request).toBe('> Expand the chapter "3: Chapter 2"');
            expect(shiftedAfter.context.appending[1]).toBe('> 3: Chapter 2');
            expect(fs.readFileSync(path.join(chapterDir, 'chapter-002.md'), 'utf-8')).toBe(
                '## Chapter 2\n\nshifted body'
            );
            const updatedPlotpoint = JSON.parse(fs.readFileSync(plotpointJsonPath, 'utf-8'));
            expect(updatedPlotpoint.chapters.map((chapter: any) => chapter.title)).toEqual([
                'Chapter 1',
                'Chapter 2'
            ]);
        });

        it('decrements completion when removing a timestamp-less legacy finalized chapter', async () => {
            const storyId = `test-remove-legacy-finalized-${Date.now()}`;
            seedThreeChapterStory(storyId);
            const chapterDir = path.join(getStoryboardDir(storyId), 'chapter');
            const chapterPath = path.join(chapterDir, 'chapter-002.json');
            const payload = JSON.parse(fs.readFileSync(chapterPath, 'utf-8'));
            payload.revisions = [{ content: 'legacy finalized body', wordCount: 0, model: 'local/legacy' }];
            fs.writeFileSync(chapterPath, JSON.stringify(payload), 'utf-8');

            const result = await generationUpdateChapter(
                mockContext,
                createMockParameters(storyId, { removeChapterIndex: 1 }),
                { root: projectRoot }
            );

            expect(result.status).toBe(200);
            expect(
                JSON.parse(fs.readFileSync(path.join(getStoryboardDir(storyId), 'plotpoint.json'), 'utf-8'))
                    .chapterCompleted
            ).toBe(0);
        });

        it('should remove the last chapter without renaming anything', async () => {
            const storyId = `test-remove-last-${Date.now()}`;
            seedThreeChapterStory(storyId);
            const storyboardDir = getStoryboardDir(storyId);
            const chapterDir = path.join(storyboardDir, 'chapter');

            const result = await generationUpdateChapter(
                mockContext,
                createMockParameters(storyId, { removeChapterIndex: 2 }),
                { root: projectRoot }
            );

            expect(result.status).toBe(200);
            expect(result.response).toEqual({
                storyId,
                removeChapterIndex: 2,
                title: 'The End',
                chaptersRemaining: 2,
                message: 'Chapter 2 removed — 2 chapter(s) remain'
            });

            // Tail files deleted; the two preceding chapters keep their slots.
            expect(fs.existsSync(path.join(chapterDir, 'chapter-003.json'))).toBe(false);
            expect(fs.existsSync(path.join(chapterDir, 'chapter-003.md'))).toBe(false);

            const plotpoint = JSON.parse(fs.readFileSync(path.join(storyboardDir, 'plotpoint.json'), 'utf-8'));
            expect(plotpoint.chapters.map((c: any) => c.number)).toEqual(['1', '2']);
            expect(plotpoint.chapterCount).toBe(2);

            // Chapter 2's payload was untouched (it precedes the removed one).
            const middle = JSON.parse(fs.readFileSync(path.join(chapterDir, 'chapter-002.json'), 'utf-8'));
            expect(middle.chapterIndex).toBe(1);
            expect(middle.chapterNumber).toBe('2');
            expect(middle.context.appending).toHaveLength(3);

            // chapterCompleted unchanged: the removed chapter was pending.
            expect(plotpoint.chapterCompleted).toBe(1);
        });

        it('should not decrement chapterCompleted when the removed chapter was pending', async () => {
            const storyId = `test-remove-pending-${Date.now()}`;
            seedThreeChapterStory(storyId);

            const result = await generationUpdateChapter(
                mockContext,
                createMockParameters(storyId, { removeChapterIndex: 0 }),
                { root: projectRoot }
            );

            expect(result.status).toBe(200);
            expect(result.response.title).toBe('The Beginning');
            expect(result.response.chaptersRemaining).toBe(2);

            const plotpoint = JSON.parse(
                fs.readFileSync(path.join(getStoryboardDir(storyId), 'plotpoint.json'), 'utf-8')
            );
            // The pending chapter contributed nothing to the counter — it stands.
            expect(plotpoint.chapterCompleted).toBe(1);
            expect(plotpoint.chapters.map((c: any) => c.number)).toEqual(['1', '2']);
            expect(plotpoint.chapters.map((c: any) => c.title)).toEqual(['The Middle', 'The End']);

            // The expanded chapter 2 shifted down into slot 1 with its revisions intact.
            const chapterDir = path.join(getStoryboardDir(storyId), 'chapter');
            const shifted = JSON.parse(fs.readFileSync(path.join(chapterDir, 'chapter-001.json'), 'utf-8'));
            expect(shifted.title).toBe('The Middle');
            expect(shifted.chapterIndex).toBe(0);
            expect(shifted.chapterNumber).toBe('1');
            expect(shifted.revisions).toEqual([
                { content: 'Middle pass one', wordCount: 3, generationTimeMs: 1200 },
                { content: 'Middle pass two', wordCount: 3, generationTimeMs: 900 }
            ]);
            // Its appending lost the removed chapter's entry (position 0).
            expect(shifted.context.appending).toEqual([
                '> 2: The Middle\n\n- Conflict rises',
                '> 3: The End\n\n- Resolution'
            ]);
            // The .md mirror shifted too: old chapter-003.md ('## The End')
            // lands in chapter-002.md, old chapter-002.md in chapter-001.md.
            expect(fs.readFileSync(path.join(chapterDir, 'chapter-001.md'), 'utf-8')).toBe('## The Middle\n\nMiddle pass two');
            expect(fs.readFileSync(path.join(chapterDir, 'chapter-002.md'), 'utf-8')).toBe('## The End');
            expect(fs.existsSync(path.join(chapterDir, 'chapter-003.md'))).toBe(false);
        });
    });

    // ── abortJob (the dashboard's Terminate button) ────────────────────────
    // Registry-only branch: marks the story aborted in the job registry and
    // reports how many active jobs were targeted. No files are read/written,
    // no LLM work is triggered, and the branch answers before the chapter
    // operations are evaluated (mutually exclusive with all of them).
    describe('abortJob', () => {
        it('should return aborted: 1 for a story with one active exclusive job and mark it aborted', async () => {
            const storyId = `test-abort-single-${Date.now()}`;
            const jobId = acquireStoryJob(storyId, 'create');
            expect(jobId).not.toBeNull();

            try {
                const result = await generationUpdateChapter(
                    mockContext,
                    createMockParameters(storyId, { abortJob: true }),
                    { root: projectRoot }
                );

                expect(result.status).toBe(200);
                expect(result.response).toEqual({
                    storyId,
                    abortJob: true,
                    aborted: 1,
                    message: 'Abort requested — 1 active job(s) will stop at their next checkpoint'
                });
                // The registry actually carries the abort signal — the
                // background flow's checkpoint guard will see it.
                expect(isStoryAborted(storyId)).toBe(true);
            } finally {
                // Drain the registry + abort flag for suite order-independence.
                releaseStoryJob(jobId!);
            }
            expect(isStoryAborted(storyId)).toBe(false);
        });

        it('should count tracked expand/rewrite jobs alongside exclusive ones', async () => {
            const storyId = `test-abort-mixed-${Date.now()}`;
            const exclusiveJobId = acquireStoryJob(storyId, 'append');
            const trackedJobId = trackStoryJob(storyId, 'rewrite');

            try {
                const result = await generationUpdateChapter(
                    mockContext,
                    createMockParameters(storyId, { abortJob: true }),
                    { root: projectRoot }
                );

                expect(result.status).toBe(200);
                expect(result.response.aborted).toBe(2);
                expect(result.response.message).toBe('Abort requested — 2 active job(s) will stop at their next checkpoint');
            } finally {
                releaseStoryJob(exclusiveJobId!);
                releaseStoryJob(trackedJobId);
            }
        });

        it('should return aborted: 0 for a story with no active job (and NOT set the flag)', async () => {
            const storyId = `test-abort-idle-${Date.now()}`;

            const result = await generationUpdateChapter(
                mockContext,
                createMockParameters(storyId, { abortJob: true }),
                { root: projectRoot }
            );

            expect(result.status).toBe(200);
            expect(result.response).toEqual({
                storyId,
                abortJob: true,
                aborted: 0,
                message: 'No active background job for this story'
            });
            // A no-op abort must not poison a story a future job might start.
            expect(isStoryAborted(storyId)).toBe(false);
        });

        it('should not require the story to exist on disk (registry-only operation)', async () => {
            const storyId = `test-abort-no-dir-${Date.now()}`;
            const jobId = acquireStoryJob(storyId, 'resume');

            try {
                // No story directory is created for this storyId — the abort
                // branch never touches the filesystem, so it still answers.
                expect(fs.existsSync(getStoryboardDir(storyId))).toBe(false);

                const result = await generationUpdateChapter(
                    mockContext,
                    createMockParameters(storyId, { abortJob: true }),
                    { root: projectRoot }
                );

                expect(result.status).toBe(200);
                expect(result.response.aborted).toBe(1);
            } finally {
                releaseStoryJob(jobId!);
            }
        });
    });
});
