# Story Generator

AI-powered storyboard story generator. Creates multi-chapter stories via background LLM generation with progressive reveal — chapters appear one by one as they are expanded.

## Quick Start

```bash
npm install
npm run dev        # Vite dev server at http://localhost:8000
npm run test       # Run all tests
npm run build      # Production build to dist/
```

The UI connects to the storyboard API at `http://192.168.50.109:5252` by default (configurable via `StoryStoreProvider` `configOverrides`). All storyboard routes (list stories, story CRUD, clients) live on the same dedicated service port `5252` (`LOCAL_AREA_NETWORK_STORYBOARD_PORT` in `config/environment/src/port.ts`).

---

## Architecture

```
┌─────────────────────────────────────────────────────┐
│  StoryGeneratorApp                                  │
│  ┌───────────────────────────────────────────────┐  │
│  │  StoryStoreProvider (React context + state)   │  │
│  │  ┌─────────────────────────────────────────┐  │  │
│  │  │  BootstrapLayer (hidden, fetches list)  │  │  │
│  │  └─────────────────────────────────────────┘  │  │
│  │  ┌──────────┬──────────────┬───────────────┐  │  │
│  │  │ Sidebar  │   Content    │    Footer     │  │  │
│  │  │ (tabs)   │ (chapters)   │ (story input) │  │  │
│  │  └──────────┴──────────────┴───────────────┘  │  │
│  └───────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────┘
         │ GET /generations       │ POST/GET/PATCH/DELETE
         ▼                        ▼
┌──────────────────┐   ┌──────────────────────────┐
│  Collection API  │   │   Story-specific API      │
│  GET /generations│   │   /generations/:storyId   │
└──────────────────┘   └──────────────────────────┘
```

### Two-Route API Design

The API is split into two routes:

| Route | Purpose | Methods |
|-------|---------|---------|
| `/v1/storyboard/generations` | Collection — list all stories | `GET` |
| `/v1/storyboard/generations/:storyId` | Story-specific operations | `POST`, `GET`, `PATCH`, `DELETE` |

This is a clean separation: the collection endpoint returns metadata only (for the sidebar), while story-specific endpoints handle creation, data retrieval, updates, and deletion.

---

## API Reference

OpenAPI spec: `src/server/endpoints/story-generator.yml`

### `GET /v1/storyboard/generations`

Returns all stories sorted by `createdDate` descending (newest first).

**Response:**
```json
{
  "stories": [
    {
      "storyId": "a1b2c3d4-...",
      "storyName": "My Sci-Fi Story",
      "chapterRequested": 5,
      "chapterCompleted": 3,
      "createdDate": "2026-07-01T10:00:00.000Z",
      "status": "generating"
    }
  ]
}
```

**Status values:** `generating` | `completed` | `failed`

Storyline is intentionally omitted from the list — it is free-form user text not needed by the sidebar.

### `POST /v1/storyboard/generations/:storyId`

Starts background story generation. Returns the `storyId` immediately while generation continues asynchronously.

**Direct create (the dashboard Generate button) is plotline-only:** the server generates and validates the plot outline, writes `plotpoint.json` with `status: "completed"`, and stops. **Chapters are NOT auto-expanded by default** — the client expands them individually with `PATCH { expandChapterIndex }`, which rebuilds the LLM context at expansion time.

**Request body:**
```json
{
  "storyline": "A sci-fi adventure about a crew discovering alien artifacts on Mars.",
  "chapterCount": 5,
  "clientId": "local/basalt",
  "autoExpand": true
}
```

`clientId` (optional) selects the LLM client for this generation; `autoExpand` (optional, default off — the footer's "auto expand" checkbox) makes the SAME background job chain full chapter expansion right after the plotline completes, reusing the PATCH expansion machinery with the SAME per-request `clientId`. Omitted/false keeps the plotline-only behavior exactly as before; the flag is per-request and never stored with the story.

**Fork mode** (alternative to creating from scratch):
```json
{
  "forkFrom": {
    "sourceStoryId": "original-story-uuid",
    "chapterIndex": 2
  }
}
```

Unlike direct creates, fork mode re-expands chapters from `chapterIndex` onwards in the background (full plotline + expansion flow).

**Response:**
```json
{ "storyId": "a1b2c3d4-..." }
```

### `GET /v1/storyboard/generations/:storyId`

Returns the story's chapters with plotpoints and expansion status.

**Response:**
```json
{
  "chapters": [
    {
      "chapterNumber": "1",
      "chapterIndex": 0,
      "title": "The Arrival",
      "plotpoints": ["Crew lands on Mars", "Discovery of artifact"],
      "expanded": true,
      "canReExpand": true,
      "revisions": [
        {
          "content": "## The Arrival\n\nThe shuttle descended...",
          "wordCount": 5200,
          "generationTimeMs": 45230
        }
      ]
    }
  ],
  "meta": {
    "storyline": "A sci-fi adventure...",
    "chapterCount": 5,
    "createdAt": "2026-07-01T10:00:00.000Z"
  }
}
```

**Expanded vs pending chapters:**
- `expanded: true` — chapter has full content in `revisions[]`
- `expanded: false` — only plotpoints available, awaiting LLM expansion
- `canReExpand: true` — chapter-XXX.json payload exists (stored LLM context from past expansions; informational — any chapter in the plotline is expandable)

### `PATCH /v1/storyboard/generations/:storyId`

Update story metadata, re-expand a chapter, rewrite a chapter, delete a revision, or remove a chapter entirely.

**Rename:**
```json
{ "storyName": "My Renamed Story" }
```

**Expand any chapter at index 2** (chains to subsequent pending chapters — the preceding chapters do NOT need to be expanded first: each expanded preceding chapter contributes its latest revision prose to the LLM context, each pending one contributes its plotpoints instead):
```json
{ "expandChapterIndex": 2 }
```

**Rewrite chapter at index 2** with custom instructions (single chapter, no chain):
```json
{
  "rewriteChapter": 2,
  "rewriteContext": "Make the scene more dramatic and add tension"
}
```

**Delete one revision** from the chapter at index 2 (synchronous; the chapter returns to plotlines-only when its last revision is deleted):
```json
{ "deleteChapterIndex": 2, "deleteChapterRevisionIndex": 0 }
```

**Remove chapter 1 entirely** (synchronous; deletes its plotpoints, every revision, and its files — later chapters renumber to fill the gap):
```json
{ "removeChapterIndex": 0 }
```

**Terminate the running background job** (the Terminate button in the content banner; synchronous registry mark — every active job for the story stops at its next checkpoint boundary, generated content is kept, an interrupted plotline stays resumable):
```json
{ "abortJob": true }
```

Response: `{ "storyId", "abortJob": true, "aborted": <active jobs targeted>, "message" }` — `aborted: 0` means nothing was running.

`expandChapterIndex`, `rewriteChapter`, `deleteChapterIndex`, and `removeChapterIndex` are mutually exclusive. `abortJob` answers before those are evaluated.

### `DELETE /v1/storyboard/generations/:storyId`

Permanently deletes a story and all its data. Aborts any in-progress generation.

**Response:**
```json
{ "success": true, "storyId": "a1b2c3d4-..." }
```

---

## Server-Side

All server code lives in `src/server/endpoints/generations/`.

### Files

| File | Role |
|------|------|
| `service-route.ts` | Collection route (`GET /generations`) — delegates to `generationListStories` |
| `service-route-storyId.ts` | Story route (`/generations/:storyId`) — maps `POST/GET/PATCH/DELETE` to handlers |
| `generation-list-stories.ts` | Lists all stories with metadata from `plotpoint.json` |
| `generation-create-new-story.ts` | POST handler — validates body, writes placeholder `plotpoint.json`, kicks off background `generateStory()` (plotline-only for direct creates; fork mode expands) |
| `generation-get-story-data.ts` | GET handler — reads `plotpoint.json` + `chapter/*.json` files, builds unified chapter array |
| `generation-update-chapter.ts` | PATCH handler — updates metadata, re-expands chapters, or rewrites with user context |
| `generation-delete-story.ts` | DELETE handler — removes the entire story directory |
| `generation-fork-story.ts` | Fork logic — copies chapters from a source story, re-expands from the fork point |
| `generation-config.ts` | All tunable settings (model, prompts, timeouts, retry limits, paths) |
| `story-utils.ts` | Shared LLM helpers — `expandChapter()`, `writeChapterFiles()`, `callStructured()`, etc. |

### Data Flow

1. **POST** creates `temporary/database/storyboard/{storyId}/` with `plotpoint.json` (placeholder) and `chapter/` directory
2. **Background `generateStory()`** (direct creates, plotline-only) calls the LLM for the plot outline → writes `plotpoint.json` with `chapters` array + `status: "completed"` → writes a skeleton `chapter-XXX.json` payload per chapter (stored LLM context, `revisions: []`). Fork mode additionally expands chapters from the fork point: writes `chapter-XXX.md` + full `chapter-XXX.json` files
3. **GET** reads `plotpoint.json` (for metadata/plotpoints) + `chapter/*.json` (for expansion data) → returns unified chapter array
4. **PATCH** expands any chapter with a plotline entry — the LLM context is rebuilt dynamically (`buildExpansionContext` in story-utils.ts): expanded preceding chapters contribute their latest revision prose (within the rolling window), pending ones contribute their plotpoint summaries; a chapter without a `chapter-XXX.json` payload gets a skeleton written from plotpoint.json first. Rewrite still uses the stored chapter context
5. **DELETE** removes the entire `temporary/database/storyboard/{storyId}/` directory

### Progressive Plotline Generation + Chapter Retry

Plotline generation is progressive: the server requests ONE chapter's plotpoints per LLM call, accumulating accepted chapters in the conversation as sequential tool calls (the request for chapter N sees the tool calls that produced chapters 1..N-1).

When a chapter's call fails (refusals, validation errors, stalls), the SAME chapter payload is retried in place — byte-identical, up to `MAX_PLOT_ATTEMPTS = 3` retries. The model gets another attempt without the server telling it that it was wrong; the failed attempt never enters the conversation chain.

If a chapter still fails after its retries, the story is marked `status: "failed"` in `plotpoint.json` with every accepted chapter preserved. No `-retry-N` story entries are created; the failed entry can be inspected, forked, or expanded manually.

### Rolling Context Window

During chapter expansion, only the most recent `PREVIOUS_EXPANDED_CHAPTERS = 4` expanded chapters are kept in full in the LLM context. Older chapters are restored to their plotpoint summaries to keep context bounded.

---

## Frontend

### Components

| Component | File | Role |
|-----------|------|------|
| `StoryGeneratorApp` | `StoryGeneratorApp.tsx` | Root — composes layout, header controls (rename, delete, sidebar toggle) |
| `BootstrapLayer` | `BootstrapLayer.tsx` | Hidden — hydrates from localStorage, fetches collection from server, merges into store |
| `SectionStoryTabs` | `sections/SectionStoryTabs.tsx` | Sidebar — vertical story list with auto-refresh every 30s |
| `SectionStoryContent` | `sections/SectionStoryContent.tsx` | Content area — story stats bar (total chapters / total words / estimated tokens), progressive chapter rendering with expand/collapse, re-expand, rewrite, and a Terminate control inside the processing banner (PATCH `abortJob`) |
| `SectionStoryInput` | `sections/SectionStoryInput.tsx` | Footer — storyline textarea + chapter count input + Generate button |
| `Collapsible` | `Collapsible.tsx` | Generic expand/collapse wrapper for chapters and plotpoints |
| `MarkdownContent` | `MarkdownContent.tsx` | Renders markdown content from expanded chapters |

### Bootstrap Sequence

On mount, `BootstrapLayer`:
1. **Hydrates from localStorage** — instant dashboard appearance with cached stories and chapter content
2. **Fetches `GET /v1/storyboard/generations`** — gets fresh story list from server
3. **Merges** server entries into the store, preserving locally-cached chapter data for entries that already exist

### Polling

`SectionStoryContent` is **job-gated** — it polls only while a background thread is running for the selected story:

- **Job signals**: `isProcessing` (a flow this session started: create/append/resume/re-expand/rewrite) or `serverProcessing` (the server's job registry, via the sidebar's list sync — covers jobs started by other sessions/devices).
- **No job → no polling**: an idle story's files cannot change, so the loop does not run at all (a single catch-up GET fires on selection only when the story has no cached data yet).
- **While a job runs**: the loop polls at the fast `activePollIntervalMs` cadence (default 2s):
  - **With `chapterRequested`**: terminates when `chapters.length >= chapterRequested` and all are expanded
  - **Without `chapterRequested`** (remote story): uses poll-stability — terminates after 2 consecutive identical responses
  - **404**: treated as "not yet started", keeps polling
- **Job end**: the sidebar's list sync retires both flags from the registry's verdict (`processing: false`), which cancels the loop — there is no timer-driven re-arm.
- **Cancellation**: unmounting or selecting a different story sets `shouldStop = true`

### State Management

`src/context/store.tsx` provides `StoryStoreProvider` with:
- **`records`**: array of `StoryEntry` objects (each with `storyId`, `storyline`, `data`, `isProcessing`, etc.)
- **`selected`**: currently active entry
- **`config`**: `baseUrl` + `pollIntervalMs`
- **`setStore`**: updater function for React state
- **`deleteStory`**: calls DELETE API then removes from store

Records auto-persist to localStorage via `requestIdleCallback` (non-blocking).

### API Client

`src/api/storyboard.ts` exports:
- `fetchStoryList(baseUrl)` — GET collection
- `createNewStory(baseUrl, storyId, body, forkFrom?)` — POST new story
- `fetchStoryData(baseUrl, storyId)` — GET story data (returns `PollResult`)
- `pollStoryData(params)` — polling loop with progressive `onData` callbacks
- `updateChapter(baseUrl, storyId, chapterIndex)` — PATCH re-expand
- `rewriteChapter(baseUrl, storyId, chapterIndex, context, revisionIndex?)` — PATCH rewrite
- `updateStoryMeta(baseUrl, storyId, body)` — PATCH metadata
- `deleteStory(baseUrl, storyId)` — DELETE

---

## File Structure

```
distribution/story-generator/
├── src/
│   ├── api/
│   │   ├── storyboard.ts           # API client functions
│   │   ├── storyboard.test.ts      # API client tests
│   │   └── index.ts                # Barrel export
│   ├── components/
│   │   ├── BootstrapLayer.tsx       # Server hydration on mount
│   │   ├── Collapsible.tsx          # Generic expand/collapse
│   │   ├── MarkdownContent.tsx      # Markdown renderer
│   │   ├── StoryGeneratorApp.tsx    # Root layout + header controls
│   │   ├── StoryGeneratorDashboard.tsx  # Two-column dashboard layout
│   │   └── sections/
│   │       ├── SectionStoryTabs.tsx     # Sidebar story list
│   │       ├── SectionStoryContent.tsx  # Chapter content display
│   │       └── SectionStoryInput.tsx    # Story input form
│   ├── context/
│   │   ├── store.tsx                # React context + state + localStorage persistence
│   │   └── index.ts
│   ├── server/
│   │   └── endpoints/
│   │       ├── story-generator.yml     # OpenAPI 3.0 spec
│   │       └── generations/
│   │           ├── service-route.ts            # GET /generations (listing)
│   │           ├── service-route-storyId.ts    # POST/GET/PATCH/DELETE /generations/:storyId
│   │           ├── generation-list-stories.ts  # List handler
│   │           ├── generation-create-new-story.ts  # POST handler + background generation
│   │           ├── generation-get-story-data.ts    # GET handler
│   │           ├── generation-update-chapter.ts    # PATCH handler
│   │           ├── generation-delete-story.ts      # DELETE handler
│   │           ├── generation-fork-story.ts        # Fork logic
│   │           ├── generation-config.ts            # All settings
│   │           └── story-utils.ts                  # Shared LLM helpers
│   ├── styles/                       # Theme + styled components
│   ├── App.tsx                       # Entry point
│   └── index.ts                      # Barrel export
├── index.html
├── package.json
├── tsconfig.json
├── vite.config.ts
└── vitest.config.ts
```

---

## Configuration

### Server Config (`generation-config.ts`)

| Setting | Default | Description |
|---------|---------|-------------|
| `MIN_WORDS_PER_CHAPTER` | 3000 | Minimum words per expanded chapter |
| `TARGET_WORD_COUNT_PROMPT` | 15,000 words | Target word count in expansion prompt |
| `MIN_PLOTPOINTS_PER_CHAPTER` | 10 | Minimum plotpoints per chapter |
| `MAX_PLOT_ATTEMPTS` | 3 | Retries per chapter when plotpoint generation/validation fails (identical payload re-issued) |
| `MAX_STALL_RETRIES` | 10 | Retries when LLM streaming stalls |
| `PREVIOUS_EXPANDED_CHAPTERS` | 4 | Rolling context window size |
| `PLOTPOINT_STALL_TIMEOUT_MS` | 5 min | Stall detection timeout |
| `DATABASE_BASE_DIR` | `temporary/database/storyboard` | Story storage path |

### Frontend Config

Via `StoryStoreProvider` `configOverrides`:

| Setting | Default | Description |
|---------|---------|-------------|
| `baseUrl` | `http://192.168.50.109:5252/v1/storyboard/generations` | API base URL (dedicated storyboard service port `5252`) |
| `pollIntervalMs` | 10000 | Cadence for the per-chapter completion pollers (re-expand / rewrite) |
| `activePollIntervalMs` | 2000 | Fast cadence for the story poll loop while a background job runs (idle stories are never polled) |

---

## Testing

```bash
npm run test          # Run all tests
npm run test:watch    # Watch mode
npm run typecheck     # TypeScript type check
```

Tests use `vitest` with mocked `fetch`. Key test files:
- `src/api/storyboard.test.ts` — API client unit tests
- `src/server/endpoints/generations/generation-list-stories.test.ts` — List handler (node env)
- `src/server/endpoints/generations/generation-get-story-data.test.ts` — Get handler (node env)
- `src/App.test.tsx` — Full integration tests (happy-dom env)
