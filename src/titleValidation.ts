// Shared title constraint for plotline chapters, expansion results, story
// names, and markdown mirrors. Keep this module free of React/server imports
// so both the dashboard and generation endpoints can use the same rules.

export const MAX_TITLE_LENGTH = 255;

// JavaScript string length is the contract used by native input maxLength and
// by the existing slice-based UI limits. Unknown values are left to the
// existing normalization/fallback logic rather than causing a validation crash.
export const isTitleTooLong = (title: unknown): title is string =>
    typeof title === 'string' && title.length > MAX_TITLE_LENGTH;

// Return every valid value unchanged (including empty and null legacy values),
// replacing only an overlong title with the deterministic chapter fallback.
// The fallback itself is clamped because legacy chapterNumber values can also
// exceed the shared title ceiling.
export const safeChapterTitle = <T>(title: T, chapterNumber: string | number): T | string =>
    isTitleTooLong(title) ? `Chapter ${chapterNumber}`.slice(0, MAX_TITLE_LENGTH) : title;

// Legacy story names use the same 255-character ceiling. The fallback is the
// first eight storyId characters, matching the dashboard's existing title
// fallback; reads never need to rewrite the stored metadata.
export const safeStoryName = <T>(storyName: T, storyId: unknown): T | string =>
    isTitleTooLong(storyName) ? String(storyId ?? '').slice(0, 8) : storyName;

// Build the local fork label without allowing the `fork-` prefix to push a
// legacy source name past the shared limit. Overlong source names use the
// storyId fallback before the prefix is added.
export const safeForkStoryTitle = (storyName: unknown, storyId: unknown): string => {
    const safeSourceName = safeStoryName(storyName, storyId) || String(storyId ?? '').slice(0, 8);
    return `fork-${String(safeSourceName)}`.slice(0, MAX_TITLE_LENGTH);
};

// Replace only exact occurrences of a known overlong title in a string. This
// is deliberately narrower than rewriting free-form prose or truncating every
// long string in a context payload.
export const replaceChapterTitleText = <T>(text: T, previousTitle: unknown, safeTitle: string): T => {
    if (typeof text !== 'string' || typeof previousTitle !== 'string' || !isTitleTooLong(previousTitle)) {
        return text;
    }
    return text.split(previousTitle).join(safeTitle) as T;
};

export type ChapterTitleSource = {
    payload?: unknown;
    // Payload titles and plotpoint titles can carry different legacy numbers.
    chapterNumber: string | number;
    plotpointChapterNumber?: string | number;
    plotpointTitle?: unknown;
};

// Collect every known overlong title occurrence, including nested legacy
// result/expansion/history fields. A title is replaceable in free-form context
// only when all of its occurrences agree on one fallback. Duplicate titles with
// different chapter fallbacks remain ambiguous and are deliberately skipped.
export const buildChapterTitleReplacementMap = (
    sources: ChapterTitleSource[]
): ReadonlyMap<string, string> => {
    const fallbacks = new Map<string, Set<string>>();
    const register = (title: unknown, chapterNumber: string | number): void => {
        if (!isTitleTooLong(title)) return;
        const fallback = safeChapterTitle(title, chapterNumber) as string;
        const chapterFallbacks = fallbacks.get(title) ?? new Set<string>();
        chapterFallbacks.add(fallback);
        fallbacks.set(title, chapterFallbacks);
    };
    const visit = (value: unknown, chapterNumber: string | number, seen: Set<object>): void => {
        if (!value || typeof value !== 'object' || seen.has(value)) return;
        seen.add(value);
        if (Array.isArray(value)) {
            for (const entry of value) visit(entry, chapterNumber, seen);
            return;
        }
        for (const [key, child] of Object.entries(value)) {
            if (key === 'title') {
                register(child, chapterNumber);
            } else if (key !== 'context' && key !== 'revisions') {
                visit(child, chapterNumber, seen);
            }
        }
    };

    for (const source of sources) {
        // Keep the two numbering domains independent: a payload's stored
        // chapterNumber must never change the plotpoint title's fallback.
        const plotpointChapterNumber = source.plotpointChapterNumber ?? source.chapterNumber;
        register(source.plotpointTitle, plotpointChapterNumber);
        visit(source.payload, source.chapterNumber, new Set<object>());
    }

    const replacements = new Map<string, string>();
    for (const [previousTitle, chapterFallbacks] of fallbacks) {
        if (chapterFallbacks.size === 1) {
            replacements.set(previousTitle, [...chapterFallbacks][0]);
        }
    }
    return replacements;
};

// Apply only the unambiguous title mapping assembled above. Non-string context
// values and arbitrary prose are left untouched.
export const replaceChapterTitleMap = <T>(text: T, replacements: ReadonlyMap<string, string>): T => {
    if (typeof text !== 'string') return text;
    let result: string = text;
    // Replace longer titles first so overlapping legacy titles cannot be
    // partially rewritten by a shorter entry.
    const entries = [...replacements].sort(([left], [right]) => right.length - left.length);
    for (const [previousTitle, safeTitle] of entries) {
        if (isTitleTooLong(previousTitle)) result = result.split(previousTitle).join(safeTitle);
    }
    return result as unknown as T;
};

// Recursively sanitize title properties in legacy chapter payload containers
// (result/expansion/history and any nested metadata). Only properties literally
// named `title` are changed; arbitrary prose and revision content are untouched.
export const sanitizeChapterTitleFields = (
    value: unknown,
    chapterNumber: string | number,
    seen = new Set<object>()
): void => {
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
        for (const entry of value) sanitizeChapterTitleFields(entry, chapterNumber, seen);
        return;
    }
    for (const [key, child] of Object.entries(value)) {
        if (key === 'title') {
            (value as Record<string, unknown>)[key] = safeChapterTitle(child, chapterNumber);
        }
        sanitizeChapterTitleFields(child, chapterNumber, seen);
    }
};

// Sanitize a markdown chapter heading independently of the JSON title fields.
// Valid markdown is returned byte-for-byte; an overlong heading (or an
// overlong stored title supplied by the caller) becomes Chapter N using the
// stored chapter number whenever one is available.
export const sanitizeChapterMarkdown = (
    markdown: string,
    chapterNumber: string | number,
    ...storedTitles: unknown[]
): string => {
    const headingMatch = /^##(?!#)[ \t]*[^\r\n]*/.exec(markdown);
    const headingTitle = headingMatch?.[0].replace(/^##(?!#)[ \t]*/, '') ?? '';
    const storedOverlongTitle = storedTitles.find((title) => isTitleTooLong(title));
    const rawTitle = isTitleTooLong(headingTitle) ? headingTitle : storedOverlongTitle;

    if (!isTitleTooLong(headingTitle) && !storedOverlongTitle) return markdown;

    const safeTitle = safeChapterTitle(rawTitle ?? headingTitle, chapterNumber);
    const replacement = `## ${safeTitle}`;
    if (headingMatch) return markdown.replace(headingMatch[0], replacement);
    return `${replacement}\n\n${markdown}`;
};
