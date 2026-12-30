import fs from 'node:fs';
import path from 'node:path';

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
        const current = fs.statSync(plotpointJsonPath);
        // Keep mtime strictly increasing even for multiple jobs in the same
        // millisecond (or when a filesystem reports a future mtime).
        const nextTimestamp = new Date(Math.max(Date.now(), current.mtimeMs + 1));
        fs.utimesSync(plotpointJsonPath, nextTimestamp, nextTimestamp);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') {
            console.warn(`[story] Could not update plotpoint mtime for '${databaseDir}':`, error);
        }
    }
};
