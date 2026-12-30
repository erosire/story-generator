import fs from 'node:fs';
import path from 'node:path';

// Numeric seconds preserve sub-millisecond precision when the filesystem
// rounds timestamps. Date objects truncate to whole milliseconds and can make
// repeated touches land on the same rounded mtime.
const MAX_TOUCH_ATTEMPTS = 5;

/**
 * Advance a story's persisted activity timestamp without rewriting plotpoint.json.
 *
 * The list and GET endpoints expose this file's mtime as lastUpdatedDate and
 * meta.lastUpdatedAt. Background jobs can therefore mark both job start and
 * completion even when their final chapter write does not rewrite plotpoint.json
 * (notably repeated expand/rewrite requests for an already-complete chapter).
 *
 * A missing story directory or plotpoint.json is expected while create/fork jobs
 * are being acquired, so those cases are silent no-ops. Other filesystem errors
 * are logged but never allowed to fail the request that started the job.
 */
export const touchStoryLastUpdated = (databaseDir: string | undefined): void => {
    if (!databaseDir) return;

    const plotpointJsonPath = path.join(databaseDir, 'plotpoint.json');
    try {
        let stepMs = 1;
        let previousTargetMs = Number.NEGATIVE_INFINITY;

        // Verify every write. If rounding consumes the requested delta, retry
        // with a larger, explicitly numeric-seconds target instead of looping
        // forever or returning a touch that did not advance the mtime.
        for (let attempt = 0; attempt < MAX_TOUCH_ATTEMPTS; attempt++) {
            const current = fs.statSync(plotpointJsonPath);
            const targetMs = Math.max(
                Date.now(),
                current.mtimeMs + stepMs,
                previousTargetMs + stepMs
            );
            previousTargetMs = targetMs;
            const targetSeconds = targetMs / 1000;
            fs.utimesSync(plotpointJsonPath, targetSeconds, targetSeconds);

            const updated = fs.statSync(plotpointJsonPath);
            if (updated.mtimeMs > current.mtimeMs) return;
            stepMs = Math.max(stepMs * 10, 10);
        }

        console.warn(`[story] Could not advance plotpoint mtime for '${databaseDir}' after ${MAX_TOUCH_ATTEMPTS} attempts`);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') {
            console.warn(`[story] Could not update plotpoint mtime for '${databaseDir}':`, error);
        }
    }
};
