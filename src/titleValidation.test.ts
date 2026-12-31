import { describe, expect, it } from 'vitest';
import {
    buildChapterTitleReplacementMap,
    isTitleTooLong,
    MAX_TITLE_LENGTH,
    replaceChapterTitleMap,
    replaceChapterTitleText,
    safeChapterTitle,
    safeForkStoryTitle,
    safeStoryName,
    sanitizeChapterMarkdown,
    sanitizeChapterTitleFields
} from './titleValidation';

describe('title validation', () => {
    it('accepts exactly 255 characters and rejects 256 with the shared limit', () => {
        const boundaryTitle = 'T'.repeat(255);
        const overlongTitle = 'T'.repeat(256);

        expect(MAX_TITLE_LENGTH).toBe(255);
        expect(boundaryTitle).toHaveLength(255);
        expect(isTitleTooLong(boundaryTitle)).toBe(false);
        expect(isTitleTooLong(overlongTitle)).toBe(true);
        expect(isTitleTooLong(undefined)).toBe(false);
        expect(isTitleTooLong(null)).toBe(false);
    });

    it('preserves valid and empty values while replacing only overlong chapter titles', () => {
        expect(safeChapterTitle('Valid title', 3)).toBe('Valid title');
        expect(safeChapterTitle('', 3)).toBe('');
        expect(safeChapterTitle(null, 3)).toBeNull();
        expect(safeChapterTitle('x'.repeat(256), 3)).toBe('Chapter 3');
        expect(safeChapterTitle('x'.repeat(256), '11')).toBe('Chapter 11');
    });

    it('clamps an overlong chapter-number fallback to the shared limit', () => {
        const chapterNumber = '9'.repeat(300);
        const fallback = safeChapterTitle('x'.repeat(256), chapterNumber);

        expect(fallback).toBe(`Chapter ${chapterNumber}`.slice(0, MAX_TITLE_LENGTH));
        expect(fallback).toHaveLength(MAX_TITLE_LENGTH);
        expect(safeChapterTitle('x'.repeat(256), 1)).toBe('Chapter 1');
    });

    it('uses an eight-character storyId fallback only for overlong story names', () => {
        expect(safeStoryName('Valid story', 'abcdefgh-rest')).toBe('Valid story');
        expect(safeStoryName('', 'abcdefgh-rest')).toBe('');
        expect(safeStoryName('x'.repeat(256), 'abcdefgh-rest')).toBe('abcdefgh');
        expect(safeForkStoryTitle('', 'abcdefgh-rest')).toBe('fork-abcdefgh');
        expect(safeForkStoryTitle('x'.repeat(256), 'abcdefgh-rest')).toBe('fork-abcdefgh');
        expect(safeForkStoryTitle('T'.repeat(255), 'abcdefgh-rest')).toBe(
            `fork-${'T'.repeat(255)}`.slice(0, MAX_TITLE_LENGTH)
        );
        expect(safeForkStoryTitle('T'.repeat(255), 'abcdefgh-rest')).toHaveLength(255);
    });

    it('sanitizes markdown-only headings with the stored chapter number', () => {
        const markdown = `## ${'x'.repeat(256)}\n\nbody`;
        expect(sanitizeChapterMarkdown(markdown, '17', 'Valid plotline title')).toBe('## Chapter 17\n\nbody');
        expect(sanitizeChapterMarkdown('## Valid\n\nbody', 17, 'Valid plotline title')).toBe('## Valid\n\nbody');
        expect(sanitizeChapterMarkdown('## Valid\n\nbody', 17, 'x'.repeat(256))).toBe('## Chapter 17\n\nbody');
        expect(replaceChapterTitleText(`request ${'x'.repeat(256)}`, 'x'.repeat(256), 'Chapter 17')).toBe(
            'request Chapter 17'
        );
        expect(replaceChapterTitleText('ordinary prose', 'x'.repeat(256), 'Chapter 17')).toBe('ordinary prose');

        const legacyPayload = {
            title: 'Valid',
            result: { title: 'x'.repeat(256), content: 'result prose' },
            history: [{ title: 'y'.repeat(256), content: 'history prose' }],
            context: { request: 'ordinary prose' }
        };
        sanitizeChapterTitleFields(legacyPayload, 17);
        expect(legacyPayload).toEqual({
            title: 'Valid',
            result: { title: 'Chapter 17', content: 'result prose' },
            history: [{ title: 'Chapter 17', content: 'history prose' }],
            context: { request: 'ordinary prose' }
        });
    });

    it('maps nested-only legacy titles for structured and context sanitization', () => {
        const nestedTitle = 'n'.repeat(256);
        const payload = {
            title: 'Valid',
            result: { title: nestedTitle, content: 'result prose' }
        };
        const replacements = buildChapterTitleReplacementMap([
            { payload, chapterNumber: 17, plotpointTitle: 'Valid plotline' }
        ]);

        expect(replaceChapterTitleMap(`request ${nestedTitle}`, replacements)).toBe('request Chapter 17');
        sanitizeChapterTitleFields(payload, 17);
        expect(payload).toEqual({
            title: 'Valid',
            result: { title: 'Chapter 17', content: 'result prose' }
        });
    });

    it('uses independent payload and plotpoint chapter numbers', () => {
        const payloadTitle = 'p'.repeat(256);
        const plotpointTitle = 'q'.repeat(256);
        const replacements = buildChapterTitleReplacementMap([
            {
                payload: { title: payloadTitle },
                chapterNumber: '17',
                plotpointChapterNumber: '1',
                plotpointTitle
            }
        ]);

        expect(replaceChapterTitleMap(`payload ${payloadTitle}; plotpoint ${plotpointTitle}`, replacements)).toBe(
            'payload Chapter 17; plotpoint Chapter 1'
        );
    });

    it('skips duplicate context replacements when chapter fallbacks differ', () => {
        const duplicateTitle = 'd'.repeat(256);
        const replacements = buildChapterTitleReplacementMap([
            { payload: { title: duplicateTitle }, chapterNumber: 1 },
            { payload: { title: duplicateTitle }, chapterNumber: 2 }
        ]);
        const context = `> 1: ${duplicateTitle}\n> 2: ${duplicateTitle}`;

        expect(replaceChapterTitleMap(context, replacements)).toBe(context);
        const first = { title: duplicateTitle };
        const second = { title: duplicateTitle };
        sanitizeChapterTitleFields(first, 1);
        sanitizeChapterTitleFields(second, 2);
        expect(first.title).toBe('Chapter 1');
        expect(second.title).toBe('Chapter 2');
    });
});
