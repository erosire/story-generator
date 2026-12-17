// Vitest config scoped to this distribution template.
// Uses happy-dom environment for React component testing with global APIs.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Same define as vite.config.ts: vitest.config.ts takes precedence over
// vite.config.ts, so without this the __APP_VERSION__ constant (sidebar
// version display) would be undefined inside tests. Same pattern as
// distribution/ScriptingSpaceFormatter.
//
// Path resolution: process.cwd() (NOT new URL(..., import.meta.url)) — vitest
// always sets cwd to the project root, so a cwd-relative read works for every
// invocation shape (see the matching note in vite.config.ts).
const pkg = JSON.parse(
    readFileSync(resolve(process.cwd(), 'package.json'), 'utf-8'),
) as { version: string };

export default defineConfig({
    define: {
        __APP_VERSION__: JSON.stringify(pkg.version),
    },
    test: {
        environment: 'happy-dom',
        globals: true,
        include: ['src/**/*.{test,spec}.{ts,tsx}'],
        passWithNoTests: true,
        // happy-dom ships NO IndexedDB. The story cache mirrors its localStorage
        // records to IndexedDB (src/context/storyCache.ts — the iOS private
        // mode / ITP eviction survival tier), so the tests exercise the real
        // code paths against fake-indexeddb (devDependency, installed at the
        // workspace root). The 'auto' entry installs the fake globals BEFORE
        // any test module loads.
        setupFiles: ['./src/test/setup.ts', fileURLToPath(new URL('../../vitest.setup.ts', import.meta.url))],
        // Under a wide monorepo test run (yarn runs every workspace in
        // parallel) this suite's app-boot tests regularly exceed vitest's
        // default 5s testTimeout. Explicit headroom keeps a margin without
        // masking hangs.
        testTimeout: 60_000,
        hookTimeout: 60_000
    },
});
