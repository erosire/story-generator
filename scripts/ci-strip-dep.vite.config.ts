// Minimal Vite config for `scripts/ci-strip-dep.ts`.
//
// The CI strip step runs BEFORE `npm install`, so neither `vite` nor
// `@vitejs/plugin-react` (imported by the project's vite.config.ts) exists yet.
// Passing this config via `--config` stops vite-node from auto-loading
// vite.config.ts and failing with UNRESOLVED_IMPORT for those packages.
// It has no imports and no plugins on purpose.
export default {};
