# CollabBoard — Implementation Specification

Version 1.0 · 2026-12-10 · Companion to `CollabBoard — Final Build Guide.md`

This document is written for an **AI coding agent** that builds CollabBoard together with the developer. It removes the judgment calls: every contract (database, API, events, file layout) is fixed here, the hard algorithms come with reference code, and every step ends with commands that prove it works.

Put this file in the repository as `docs/SPEC.md` once the repository exists (Step 1.1).

---

## Contents

0. How to use this document (rules for the agent and the developer)
1. Product scope
2. Architecture
3. Tech stack and versions
4. Repository layout
5. Conventions (TypeScript, API, errors, environment)
6. Data model (Prisma schema, raw SQL migration, seed)
7. Shared package (fractional keys, permissions, schemas, DTOs, events, board reducer)
8. Server (auth, RBAC, mutations, conflicts, real-time, search, activity, undo)
9. Web client (API client, routing, board sync, drag-and-drop, UI)
10. Testing (unit, integration, socket, end-to-end, load)
11. Docker and local full stack
12. Continuous integration
13. Deployment
14. Build plan: ordered steps with "Done when" checks
15. Known pitfalls checklist
16. Decisions log seed and README template
17. Prompt templates for driving the agent

---

## 0. How to use this document

### 0.1 Rules for the AI agent

1. **Work through Section 14 in order, one step at a time.** Do not start a step until every "Done when" check of the previous step passes.
2. **This document is the source of truth.** Table names, field names, routes, request and response shapes, socket event names, error codes and file paths are contracts. Use them exactly. If a contract must change, stop, explain why to the developer, and update this document in the same change.
3. **Reference implementations are to be used as given.** When a section says "Reference implementation", copy it and only adapt imports. When it gives a contract, write code that satisfies it.
4. **No new dependencies** beyond Section 3 without asking the developer.
5. **Never delete, skip (`.skip`, `.only`, `xit`) or weaken a test to make it pass.** Fix the code. If you believe a test is wrong, say so and ask.
6. **After every step run** `npm run lint`, `npm run typecheck` and `npm test` from the repository root. All three must pass before you report the step as done.
7. **When a library API differs from this document**, read the installed version's type definitions in `node_modules` and its official documentation. Do not guess, and do not silently change the major version.
8. **No `any`.** Use `unknown` and parse with Zod at every boundary (HTTP body, query, params, socket payload, environment, JSON from the database).
9. **Small files:** about 250 lines maximum, one concern per module.
10. **Never put secrets in code or commits.** Only `.env.example` and `.env.test` (local Docker credentials) are committed.
11. **End every step with a report:** files created or changed, commands run and their results, anything you were unsure about, and a suggested commit message in Conventional Commits format (`feat(tasks): add move endpoint`).
12. **If something is ambiguous, ask.** Do not invent behaviour that this document does not describe.

### 0.2 Rules for the developer

- Read every diff before committing. The resume entry claims this work, and interviewers will ask about it. You must be able to explain the hard parts (Sections 7.1, 7.6, 8.5, 8.6, 8.7, 9.4, 9.5) without notes.
- One branch and one pull request per step once CI exists (Step 6.2). Before that, one commit per step.
- Record measured numbers in `docs/results.md` the moment you measure them. Never put a number on the resume that is not in that file.

---

## 1. Product scope

CollabBoard is a real-time Kanban workspace: **workspaces → projects → boards → columns → tasks**. Several people edit the same board at once and nothing silently overwrites anything else.

### 1.1 In scope

- Email and password accounts; rotating refresh tokens with reuse detection; a read-only guest demo login
- Workspaces with four roles (OWNER, ADMIN, MEMBER, VIEWER) and email invitations
- Projects, boards, columns, tasks, comments, labels, assignee, priority, due date
- Drag-and-drop of tasks (within and across columns) and of columns, with mouse and keyboard
- Real-time sync over Socket.IO with ordered, gap-free events per board and replay after reconnect
- Optimistic concurrency with versions, field-level merge, and `409` conflicts the UI explains
- Presence: who is viewing the board, who is editing which task
- Activity feed with cursor pagination; undo of your own last 20 task actions
- Full-text search across your workspaces with a `Cmd+K` / `Ctrl+K` palette
- Docker Compose, GitHub Actions CI, deployment, measured performance numbers

### 1.2 Out of scope (do not build)

Rich-text descriptions, file attachments, notifications and email digests, OAuth or SSO, email verification, password reset, mobile apps, moving tasks between boards, CRDTs, multiple owners per workspace.

---

## 2. Architecture

### 2.1 Components

```
                         Browser (React SPA)
   TanStack Query cache ── board reducer (shared) ── Socket.IO client
        │  REST over HTTPS, cookies              │  WebSocket, cookies
        ▼                                        ▼
 ┌──────────── Nginx (Docker Compose only: load balancer, WebSocket upgrade) ────────────┐
 ▼                                                                                       ▼
 App instance 1: Express + Socket.IO (same HTTP server)                       App instance 2
   routes → requireAuth → authorize(action, resolver) → handler (Zod parse) → service
   service → runMutation: one transaction { lock board (seq++), check versions, write, ActivityEvent }
          → after commit: emit board event to room board:<id>
 └───────────────┬──────────────────────────────────────────────────┬─────────────────────┘
                 ▼                                                  ▼
         PostgreSQL 16                                           Redis 7
  data, activity log (also the event log),          Socket.IO adapter (pub/sub across instances),
  full-text search (tsvector + GIN)                 presence, revoked access tokens, rate limits
```

In production on Render a single app instance serves the built SPA, the REST API and Socket.IO from one origin. Docker Compose runs two app instances behind Nginx to prove that real-time events cross instances.

### 2.2 Lifecycle of a write

1. The client creates a `clientMutationId` (UUID), applies the change optimistically, and sends the request with header `X-Client-Mutation-Id` and the entity `version` it last saw.
2. `requireAuth` → `authorize(action, resolver)` → handler parses the body with the shared Zod schema → service.
3. The service calls `runMutation`. Inside **one transaction** it:
   1. increments `Board.seq` (this row lock serializes every write to that board),
   2. loads the entity and checks the version (Section 8.7),
   3. writes the change and increments the entity `version`,
   4. inserts one `ActivityEvent` row carrying `boardSeq`, `changedFields`, before and after values, and the exact event payload to broadcast.
4. **After the transaction commits**, the server emits `board:event` to room `board:<boardId>`. The Redis adapter delivers it to clients connected to any instance.
5. The response returns `{ data: <entity>, meta: { eventId, boardSeq } }`. The client reconciles.
6. Every other client applies the event through the same pure reducer, but only when `event.boardSeq === state.seq + 1`. A gap triggers a replay from `GET /api/boards/:id/events?after=<seq>`.

### 2.3 Why one lock per board

Incrementing `Board.seq` first takes a row lock on that board for the rest of the transaction. As a result:

- `boardSeq` is gap-free and strictly ordered, because a failed transaction rolls back its increment
- version checks and position calculations read a stable state without `SELECT ... FOR UPDATE` on each task
- no deadlocks, because every board write takes the same single lock first
- positions are always computed by the server under the lock, so two tasks can never receive the same position key

Cost: writes to one board run one at a time. Writes to different boards still run in parallel. The load test (Step 4.6) measures whether this matters.

### 2.4 How a client stays in sync

1. Fetch the board (`GET /api/boards/:id`, which includes `seq`).
2. Join room `board:<id>` with an acknowledgement.
3. After the join is acknowledged, replay any events after the fetched `seq` (covers events emitted between the fetch and the join).
4. Apply live events in `boardSeq` order; buffer out-of-order ones; replay on a gap; refetch the whole board when the gap is over 200 events.
5. On reconnect, repeat steps 2–4. Show "Connecting…", "Synced", "Reconnecting…" or "Resyncing…" in the board header.

---

## 3. Tech stack and versions

Use **Node.js 22 LTS** and **npm 10+ workspaces**. Install the latest release of each major version listed. When a major version is not listed, install the latest.

| Area | Package | Major | Purpose |
| --- | --- | --- | --- |
| Language | `typescript` | 5 | `strict` everywhere |
| Server | `express` | 5 | HTTP API (async errors are forwarded automatically) |
| | `cookie-parser`, `cookie` | latest | Read cookies in Express and in the Socket.IO handshake |
| | `helmet` | 8 | Security headers |
| | `zod` | 3 | Validation and inferred types (shared with the client) |
| | `jsonwebtoken` (+ `@types/jsonwebtoken`) | 9 | Access tokens |
| | `bcryptjs` | 3 | Password hashing (pure JS, no native build) |
| | `@prisma/client`, `prisma` | 6 | ORM and migrations. `prisma` is a **dependency** (not dev) so the image can run `migrate deploy` |
| | `socket.io` | 4 | Real-time |
| | `@socket.io/redis-adapter` | 8 | Cross-instance events |
| | `ioredis` | 5 | Redis client |
| | `pino`, `pino-http` | latest | Structured logs (`pino-pretty` as a dev dependency) |
| | `@sentry/node` | latest | Optional error tracking (Step 6.3) |
| Dev tools | `tsx` | latest | Run TypeScript in development |
| | `tsup` | latest | Bundle the server for production |
| | `concurrently` | latest | `npm run dev` starts both apps |
| | `eslint` (9, flat config), `typescript-eslint`, `eslint-plugin-react-hooks`, `prettier` | latest | Lint and format |
| Tests | `vitest`, `@vitest/coverage-v8` | latest | Unit and integration tests |
| | `supertest` (+ types) | latest | HTTP integration tests |
| | `socket.io-client` | 4 | Socket tests and the load script |
| | `fast-check` | latest | Property tests for fractional keys |
| | `@playwright/test` | latest | End-to-end tests |
| Web | `react`, `react-dom` | 19 | UI |
| | `vite`, `@vitejs/plugin-react` | latest | Dev server and build |
| | `react-router` | 7 | Routing (library mode with `createBrowserRouter`) |
| | `@tanstack/react-query` | 5 | Server state, optimistic updates, serial mutations (`scope`) |
| | `@dnd-kit/core`, `@dnd-kit/sortable`, `@dnd-kit/utilities` | latest | Accessible drag-and-drop |
| | `socket.io-client` | 4 | Real-time |
| | `tailwindcss`, `@tailwindcss/vite` | 4 | Styling (CSS-first configuration) |
| | shadcn/ui (CLI) with `sonner`, `lucide-react`, `cmdk` | latest | Components, toasts, icons, command palette |
| | `date-fns` | latest | Date formatting |

---

## 4. Repository layout

```
collabboard/
├─ package.json                  # npm workspaces + root scripts
├─ package-lock.json
├─ tsconfig.base.json
├─ eslint.config.js
├─ .prettierrc
├─ .gitignore
├─ .env.example                  # documents every variable (copy to apps/server/.env)
├─ docker-compose.dev.yml        # Postgres + Redis for local development
├─ docker-compose.yml            # full stack: postgres, redis, migrate, app ×2, nginx
├─ Dockerfile                    # one image: built web + bundled server
├─ docker/postgres-init.sql      # creates the test and e2e databases
├─ nginx/nginx.conf
├─ .github/workflows/ci.yml
├─ .github/workflows/migrate.yml # manual production migration
├─ docs/
│  ├─ SPEC.md                    # this file
│  ├─ decisions.md
│  ├─ results.md                 # measured numbers only
│  └─ schema.dbml                # ERD source for dbdiagram.io
├─ packages/shared/
│  ├─ package.json               # name: @collabboard/shared
│  ├─ tsconfig.json
│  └─ src/
│     ├─ index.ts                # re-exports everything below
│     ├─ fractional.ts           # keyBetween   (+ fractional.test.ts)
│     ├─ permissions.ts          # can()        (+ permissions.test.ts)
│     ├─ errors.ts               # error codes
│     ├─ dto.ts                  # response types
│     ├─ events.ts               # socket event names and payload types
│     ├─ activity.ts             # describeActivity()
│     ├─ board/state.ts          # normalizeBoard, applyEvent, applyLocalMove (+ state.test.ts)
│     └─ schemas/                # auth.ts workspace.ts board.ts column.ts task.ts comment.ts label.ts common.ts
├─ apps/server/
│  ├─ package.json               # name: @collabboard/server
│  ├─ tsconfig.json
│  ├─ tsup.config.ts
│  ├─ vitest.config.ts
│  ├─ .env                       # git-ignored
│  ├─ .env.test                  # committed: local Docker credentials only
│  ├─ .env.e2e                   # committed: local Docker credentials only
│  ├─ prisma/
│  │  ├─ schema.prisma
│  │  ├─ migrations/
│  │  └─ seed.ts                 # calls src/seed/demo.ts
│  ├─ scripts/
│  │  ├─ load-test.ts
│  │  └─ seed-search.ts          # 50,000 tasks for EXPLAIN ANALYZE
│  └─ src/
│     ├─ index.ts                # boot: env, HTTP server, Socket.IO, listen, shutdown
│     ├─ app.ts                  # createApp(): Express app without listen()
│     ├─ env.ts
│     ├─ types/express.d.ts      # req.user, req.ctx
│     ├─ lib/                    # prisma.ts redis.ts logger.ts errors.ts cookies.ts tokens.ts password.ts http.ts email.ts
│     ├─ middleware/             # requireAuth.ts authorize.ts rateLimit.ts requireJson.ts errorHandler.ts notFound.ts
│     ├─ authz/resolvers.ts      # workspace resolvers for every resource
│     ├─ mutation/               # runMutation.ts conflicts.ts snapshot.ts
│     ├─ realtime/               # io.ts emit.ts presence.ts rooms.ts
│     ├─ seed/demo.ts            # seedDemo(prisma): used by prisma/seed.ts and the e2e reset route
│     ├─ modules/
│     │  ├─ auth/                # auth.routes.ts auth.service.ts
│     │  ├─ workspaces/  members/  invitations/  projects/  boards/  columns/
│     │  ├─ tasks/               # tasks.routes.ts tasks.service.ts tasks.position.ts tasks.dto.ts
│     │  ├─ comments/  labels/  events/  activity/  undo/  search/  health/  testing/
│     │  └─ (each: <name>.routes.ts, <name>.service.ts, optional <name>.dto.ts, tests next to them)
│     └─ test/                   # globalSetup.ts setup.ts loadTestEnv.ts helpers.ts factories.ts
└─ apps/web/
   ├─ package.json               # name: @collabboard/web
   ├─ tsconfig.json
   ├─ vite.config.ts
   ├─ components.json            # shadcn
   ├─ index.html
   ├─ playwright.config.ts
   ├─ e2e/                       # *.spec.ts + helpers.ts
   └─ src/
      ├─ main.tsx  App.tsx  router.tsx  index.css
      ├─ lib/                    # api.ts queryClient.ts queryKeys.ts socket.ts mutationId.ts undoStack.ts utils.ts
      ├─ components/             # AppLayout.tsx Sidebar.tsx ErrorBoundary.tsx EmptyState.tsx ThemeToggle.tsx RequireAuth.tsx
      ├─ components/ui/          # generated by shadcn (not linted)
      └─ features/
         ├─ auth/                # LoginPage RegisterPage useMe useLogin useLogout
         ├─ workspaces/          # WorkspaceHome CreateWorkspaceDialog useWorkspaces useRole
         ├─ settings/            # SettingsPage MembersTab InvitesTab LabelsTab DangerZone
         ├─ invitations/         # AcceptInvitePage
         ├─ board/               # BoardPage Board ColumnView TaskCard TaskPanel SyncIndicator PresenceAvatars
         │                       # useBoard useBoardSync useMoveTask useMoveColumn useUpdateTask useTaskMutations usePresence
         ├─ activity/            # ActivityFeed useActivity
         └─ search/              # CommandPalette useSearch
```

---

## 5. Conventions

### 5.1 TypeScript and modules

- Every `package.json` has `"type": "module"`.
- Every package uses `"module": "ESNext"` and `"moduleResolution": "Bundler"`. Imports need no `.js` extension. The server is bundled by `tsup` for production and run by `tsx` in development, so this works everywhere.
- `@collabboard/shared` is consumed **as TypeScript source**. Vite, `tsx` and Vitest compile it; `tsup` inlines it into the server bundle (`noExternal`). There is no separate build step for `shared`.

**Reference implementation — `tsconfig.base.json`:**

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "noImplicitOverride": true,
    "esModuleInterop": true,
    "resolveJsonModule": true,
    "isolatedModules": true,
    "skipLibCheck": true,
    "forceConsistentCasingInFileNames": true
  }
}
```

- `packages/shared/tsconfig.json`: extends base, `"lib": ["ES2022"]`, `"noEmit": true`, `"include": ["src"]`.
- `apps/server/tsconfig.json`: extends base, `"lib": ["ES2022"]`, `"types": ["node"]`, `"noEmit": true`, `"include": ["src", "prisma", "scripts"]`.
- `apps/web/tsconfig.json`: extends base, `"lib": ["ES2022", "DOM", "DOM.Iterable"]`, `"jsx": "react-jsx"`, `"types": ["vite/client"]`, `"baseUrl": "."`, `"paths": { "@/*": ["./src/*"] }`, `"noEmit": true`, `"include": ["src", "e2e", "playwright.config.ts", "vite.config.ts"]`.

**`packages/shared/package.json`:**

```json
{
  "name": "@collabboard/shared",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "exports": { ".": { "types": "./src/index.ts", "default": "./src/index.ts" } },
  "scripts": {
    "test": "vitest run",
    "test:coverage": "vitest run --coverage",
    "typecheck": "tsc --noEmit"
  },
  "dependencies": { "zod": "^3" },
  "devDependencies": { "fast-check": "*", "vitest": "*", "typescript": "*" }
}
```

The server and web packages depend on it with `"@collabboard/shared": "*"`. npm workspaces link it locally.

**`apps/server/tsup.config.ts`:**

```ts
import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  outDir: 'dist',
  sourcemap: true,
  clean: true,
  noExternal: ['@collabboard/shared'],
});
```

**Root `package.json` scripts:**

```json
{
  "name": "collabboard",
  "private": true,
  "workspaces": ["packages/*", "apps/*"],
  "scripts": {
    "dev": "concurrently -n server,web -c blue,green \"npm run dev -w @collabboard/server\" \"npm run dev -w @collabboard/web\"",
    "build": "npm run build -w @collabboard/web && npm run build -w @collabboard/server",
    "lint": "eslint .",
    "format": "prettier --write .",
    "typecheck": "npm run typecheck --workspaces --if-present",
    "test": "npm run test --workspaces --if-present",
    "test:coverage": "npm run test:coverage --workspaces --if-present",
    "test:e2e": "npm run test:e2e -w @collabboard/web",
    "db:up": "docker compose -f docker-compose.dev.yml up -d",
    "db:down": "docker compose -f docker-compose.dev.yml down",
    "db:migrate": "npm run db:migrate -w @collabboard/server",
    "db:seed": "npm run db:seed -w @collabboard/server"
  }
}
```

**`apps/server/package.json` scripts:**

```json
{
  "dev": "tsx watch --env-file=.env src/index.ts",
  "dev:e2e": "tsx --env-file=.env.e2e src/index.ts",
  "build": "tsup",
  "start": "node dist/index.js",
  "typecheck": "tsc --noEmit",
  "test": "vitest run",
  "test:coverage": "vitest run --coverage",
  "db:migrate": "prisma migrate dev",
  "db:seed": "prisma db seed",
  "load-test": "tsx --env-file=.env scripts/load-test.ts",
  "seed:search": "tsx --env-file=.env scripts/seed-search.ts",
  "seed:demo": "tsx --env-file=.env scripts/seed-demo.ts"
}
```

With `"prisma": { "seed": "tsx --env-file=.env prisma/seed.ts" }` in the same file. Node's `--env-file` does **not** override variables already set in the environment, so CI can override any of them.

**`apps/web/package.json` scripts:** `"dev": "vite"`, `"build": "tsc --noEmit && vite build"`, `"preview": "vite preview"`, `"typecheck": "tsc --noEmit"`, `"test": "vitest run --passWithNoTests"`, `"test:e2e": "playwright test"`.

**Reference implementation — `eslint.config.js` (root):**

```js
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**', '**/node_modules/**', '**/coverage/**',
      'apps/web/src/components/ui/**', '**/playwright-report/**', '**/test-results/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['apps/web/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    rules: { ...reactHooks.configs.recommended.rules },
  },
  {
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },
);
```

`.prettierrc`: `{ "singleQuote": true, "semi": true, "printWidth": 100, "trailingComma": "all" }`.

### 5.2 API conventions

- Base path `/api`. JSON only. `express.json({ limit: '100kb' })`.
- **CSRF rule:** `POST`, `PUT` and `PATCH` requests must have `Content-Type: application/json`, otherwise `415 UNSUPPORTED_MEDIA_TYPE` (middleware `requireJson`). The client always sends a JSON body, even `{}`. Together with `SameSite=Lax` cookies this blocks cross-site form posts.
- **Success body:** `{ "data": T }`. Paginated lists: `{ "data": T[], "nextCursor": string | null }`. Writes on board-scoped resources: `{ "data": T, "meta": { "eventId": string, "boardSeq": number | null } }`. `204` for logout and deletes of non-board resources.
- **Error body:** `{ "error": { "code": ErrorCode, "message": string, "details"?: unknown } }`.
- IDs are UUID strings. Dates are ISO 8601 strings in UTC.
- Route parameter for the primary resource is always `:id`. Secondary parameters are `:userId`, `:labelId`, `:token`.
- Optional header `X-Client-Mutation-Id: <uuid>` on every write; stored on the `ActivityEvent` and echoed in the socket event.
- **Not a member → `404`, not `403`.** Never reveal that a workspace exists to someone outside it. A member whose role is too low gets `403`.

### 5.3 Error codes

| Code | Status | When |
| --- | --- | --- |
| `VALIDATION_FAILED` | 400 | Zod failure, malformed JSON, invalid reference |
| `UNAUTHENTICATED` | 401 | No or invalid access token, revoked session |
| `TOKEN_EXPIRED` | 401 | Access token expired (client should refresh) |
| `FORBIDDEN` | 403 | Member whose role cannot do the action |
| `INVITE_EMAIL_MISMATCH` | 403 | Invitation was sent to a different email |
| `NOT_FOUND` | 404 | Missing resource, or caller is not a member |
| `CONFLICT` | 409 | Unique violation (for example email already registered) |
| `VERSION_CONFLICT` | 409 | Stale version touching the same fields (Section 8.7) |
| `REFRESH_RACE` | 409 | Refresh token was rotated seconds ago by another tab |
| `ALREADY_UNDONE` | 409 | Undo of an event that was already undone |
| `UNSUPPORTED_MEDIA_TYPE` | 415 | Write without JSON content type |
| `LAST_OWNER` | 422 | The owner tried to leave or be demoted or removed |
| `COLUMN_NOT_EMPTY` | 422 | Delete of a column that still has tasks |
| `NOT_UNDOABLE` | 422 | Undo of an event that is not yours, too old, or of an unsupported type |
| `RATE_LIMITED` | 429 | Too many auth attempts |
| `INTERNAL` | 500 | Anything else; no stack trace in production |

`VERSION_CONFLICT` details: `{ current: TaskDTO | ColumnDTO, conflictingFields: string[], by: { id: string, name: string } | null }`.

### 5.4 Environment variables

All parsed and validated at startup by `apps/server/src/env.ts` (Section 8.1). The server refuses to boot if any is invalid.

| Variable | Example | Notes |
| --- | --- | --- |
| `NODE_ENV` | `development` | `development`, `test` or `production` |
| `PORT` | `5000` | |
| `DATABASE_URL` | `postgresql://collab:collab@localhost:5432/collabboard` | Neon: the **pooled** URL with `?sslmode=require&pgbouncer=true` |
| `DIRECT_URL` | same as above locally | Neon: the **direct** URL, used by migrations |
| `REDIS_URL` | `redis://localhost:6379/0` | Upstash: `rediss://...` |
| `JWT_SECRET` | 32+ random characters | |
| `ACCESS_TOKEN_TTL_SEC` | `900` | 15 minutes |
| `REFRESH_TOKEN_TTL_DAYS` | `7` | |
| `BCRYPT_COST` | `12` | `4` in tests |
| `COOKIE_SECURE` | `false` | `true` in production |
| `APP_URL` | `http://localhost:5173` | Used in invitation links |
| `SERVE_STATIC_DIR` | unset | Set to the built web folder in the Docker image |
| `LOG_LEVEL` | `info` | |
| `AUTH_LOGIN_LIMIT_PER_MIN` | `10` | Raise temporarily for the load test |
| `DEMO_USER_EMAIL` | `guest@collabboard.dev` | Enables `POST /api/auth/guest` when set |
| `E2E_RESET_ENABLED` | `false` | Only `true` in `.env.e2e`; ignored unless `NODE_ENV=test` |
| `RESEND_API_KEY`, `EMAIL_FROM` | unset | Optional; without them invitation links are logged |
| `SENTRY_DSN` | unset | Optional |

Local databases (created by `docker/postgres-init.sql`): `collabboard` (development), `collabboard_test` (Vitest), `collabboard_e2e` (Playwright). Tests use Redis database `1`, end-to-end tests use database `2`.

---

## 6. Data model

### 6.1 Decisions baked into the schema

- **UUID primary keys** (`@db.Uuid`), `createdAt` and `updatedAt` on every model, `Timestamptz(3)` for every timestamp.
- **Denormalized `workspaceId`** on `Board` and `Task`, and `boardId` on `Task`. They never change (tasks cannot move between boards), so authorization and search need no joins.
- **Positions are `TEXT` fractional keys** sorted with the `C` collation (Section 6.3). Never floats.
- **Versions:** `Task.version` and `Column.version` start at 1 and increase by 1 on every write that goes through `runMutation`.
- **Tasks are soft-deleted** (`deletedAt`) so that undo can restore them and the activity log keeps pointing at real rows. Everything else is hard-deleted.
- **Exactly one OWNER per workspace.** Ownership moves only through the transfer endpoint.
- **`ActivityEvent` is both the audit log and the event log.** Its `payload.broadcast` holds the exact socket payload, so replay after reconnect returns identical events.

### 6.2 Reference implementation — `apps/server/prisma/schema.prisma`

```prisma
generator client {
  provider = "prisma-client-js"
}

datasource db {
  provider  = "postgresql"
  url       = env("DATABASE_URL")
  directUrl = env("DIRECT_URL")
}

enum Role {
  OWNER
  ADMIN
  MEMBER
  VIEWER
}

enum Priority {
  NONE
  LOW
  MEDIUM
  HIGH
  URGENT
}

model User {
  id           String   @id @default(uuid()) @db.Uuid
  email        String   @unique // always stored lower-case
  name         String
  passwordHash String
  avatarColor  String   @default("#6366f1")
  createdAt    DateTime @default(now()) @db.Timestamptz(3)
  updatedAt    DateTime @updatedAt @db.Timestamptz(3)

  memberships     WorkspaceMember[]
  refreshTokens   RefreshToken[]
  invitationsSent Invitation[]
  assignedTasks   Task[]            @relation("TaskAssignee")
  createdTasks    Task[]            @relation("TaskCreator")
  comments        Comment[]
  activity        ActivityEvent[]
}

model Workspace {
  id        String   @id @default(uuid()) @db.Uuid
  name      String
  createdAt DateTime @default(now()) @db.Timestamptz(3)
  updatedAt DateTime @updatedAt @db.Timestamptz(3)

  members     WorkspaceMember[]
  invitations Invitation[]
  projects    Project[]
  boards      Board[]
  tasks       Task[]
  labels      Label[]
  activity    ActivityEvent[]
}

model WorkspaceMember {
  id          String   @id @default(uuid()) @db.Uuid
  workspaceId String   @db.Uuid
  userId      String   @db.Uuid
  role        Role
  createdAt   DateTime @default(now()) @db.Timestamptz(3)
  updatedAt   DateTime @updatedAt @db.Timestamptz(3)

  workspace Workspace @relation(fields: [workspaceId], references: [id], onDelete: Cascade)
  user      User      @relation(fields: [userId], references: [id], onDelete: Cascade)

  @@unique([workspaceId, userId])
  @@index([userId])
}

model Invitation {
  id          String    @id @default(uuid()) @db.Uuid
  workspaceId String    @db.Uuid
  email       String
  role        Role
  tokenHash   String    @unique
  invitedById String    @db.Uuid
  expiresAt   DateTime  @db.Timestamptz(3)
  acceptedAt  DateTime? @db.Timestamptz(3)
  revokedAt   DateTime? @db.Timestamptz(3)
  createdAt   DateTime  @default(now()) @db.Timestamptz(3)
  updatedAt   DateTime  @updatedAt @db.Timestamptz(3)

  workspace Workspace @relation(fields: [workspaceId], references: [id], onDelete: Cascade)
  invitedBy User      @relation(fields: [invitedById], references: [id], onDelete: Cascade)

  @@index([workspaceId, email])
}

model Project {
  id          String   @id @default(uuid()) @db.Uuid
  workspaceId String   @db.Uuid
  name        String
  description String   @default("")
  createdAt   DateTime @default(now()) @db.Timestamptz(3)
  updatedAt   DateTime @updatedAt @db.Timestamptz(3)

  workspace Workspace @relation(fields: [workspaceId], references: [id], onDelete: Cascade)
  boards    Board[]

  @@index([workspaceId])
}

model Board {
  id          String   @id @default(uuid()) @db.Uuid
  projectId   String   @db.Uuid
  workspaceId String   @db.Uuid
  name        String
  seq         Int      @default(0) // last boardSeq handed out; incremented first in every board write
  createdAt   DateTime @default(now()) @db.Timestamptz(3)
  updatedAt   DateTime @updatedAt @db.Timestamptz(3)

  project   Project         @relation(fields: [projectId], references: [id], onDelete: Cascade)
  workspace Workspace       @relation(fields: [workspaceId], references: [id], onDelete: Cascade)
  columns   Column[]
  tasks     Task[]
  activity  ActivityEvent[]

  @@index([projectId])
  @@index([workspaceId])
}

model Column {
  id        String   @id @default(uuid()) @db.Uuid
  boardId   String   @db.Uuid
  name      String
  position  String // fractional key, COLLATE "C" (migration 2)
  version   Int      @default(1)
  createdAt DateTime @default(now()) @db.Timestamptz(3)
  updatedAt DateTime @updatedAt @db.Timestamptz(3)

  board Board  @relation(fields: [boardId], references: [id], onDelete: Cascade)
  tasks Task[]

  @@index([boardId, position])
}

model Task {
  id          String    @id @default(uuid()) @db.Uuid
  workspaceId String    @db.Uuid
  boardId     String    @db.Uuid
  columnId    String    @db.Uuid
  title       String
  description String    @default("")
  position    String // fractional key, COLLATE "C" (migration 2)
  priority    Priority  @default(NONE)
  dueDate     DateTime? @db.Timestamptz(3)
  assigneeId  String?   @db.Uuid
  creatorId   String    @db.Uuid
  version     Int       @default(1)
  deletedAt   DateTime? @db.Timestamptz(3)
  createdAt   DateTime  @default(now()) @db.Timestamptz(3)
  updatedAt   DateTime  @updatedAt @db.Timestamptz(3)
  search      Unsupported("tsvector")? // maintained by a trigger (migration 2)

  workspace Workspace   @relation(fields: [workspaceId], references: [id], onDelete: Cascade)
  board     Board       @relation(fields: [boardId], references: [id], onDelete: Cascade)
  column    Column      @relation(fields: [columnId], references: [id], onDelete: Cascade)
  assignee  User?       @relation("TaskAssignee", fields: [assigneeId], references: [id], onDelete: SetNull)
  creator   User        @relation("TaskCreator", fields: [creatorId], references: [id], onDelete: Cascade)
  comments  Comment[]
  labels    TaskLabel[]

  @@index([columnId, position])
  @@index([boardId])
  @@index([workspaceId])
  @@index([assigneeId])
  @@index([search], type: Gin)
}

model Label {
  id          String   @id @default(uuid()) @db.Uuid
  workspaceId String   @db.Uuid
  name        String
  color       String // #rrggbb
  createdAt   DateTime @default(now()) @db.Timestamptz(3)
  updatedAt   DateTime @updatedAt @db.Timestamptz(3)

  workspace Workspace   @relation(fields: [workspaceId], references: [id], onDelete: Cascade)
  tasks     TaskLabel[]

  @@unique([workspaceId, name])
}

model TaskLabel {
  taskId  String @db.Uuid
  labelId String @db.Uuid

  task  Task  @relation(fields: [taskId], references: [id], onDelete: Cascade)
  label Label @relation(fields: [labelId], references: [id], onDelete: Cascade)

  @@id([taskId, labelId])
  @@index([labelId])
}

model Comment {
  id        String   @id @default(uuid()) @db.Uuid
  taskId    String   @db.Uuid
  authorId  String   @db.Uuid
  body      String
  createdAt DateTime @default(now()) @db.Timestamptz(3)
  updatedAt DateTime @updatedAt @db.Timestamptz(3)

  task   Task @relation(fields: [taskId], references: [id], onDelete: Cascade)
  author User @relation(fields: [authorId], references: [id], onDelete: Cascade)

  @@index([taskId, createdAt])
}

model RefreshToken {
  id           String    @id @default(uuid()) @db.Uuid
  userId       String    @db.Uuid
  familyId     String    @db.Uuid // one family per login; rotation keeps the family
  tokenHash    String    @unique // sha256 of the opaque token
  expiresAt    DateTime  @db.Timestamptz(3)
  revokedAt    DateTime? @db.Timestamptz(3)
  replacedById String?   @db.Uuid
  userAgent    String?
  createdAt    DateTime  @default(now()) @db.Timestamptz(3)

  user User @relation(fields: [userId], references: [id], onDelete: Cascade)

  @@index([familyId])
  @@index([userId])
}

model ActivityEvent {
  id               String   @id @default(uuid()) @db.Uuid
  workspaceId      String   @db.Uuid
  boardId          String?  @db.Uuid
  boardSeq         Int?
  taskId           String?  @db.Uuid // set for task and comment events (task panel feed)
  actorId          String   @db.Uuid
  type             String // e.g. "task.moved" (BoardEventType | WorkspaceEventType)
  entityType       String // task | column | board | comment | label | member | invitation | project | workspace
  entityId         String   @db.Uuid
  entityVersion    Int? // entity version AFTER this change (tasks and columns)
  changedFields    String[] @default([])
  payload          Json // { before, after, meta, broadcast }
  clientMutationId String?  @db.Uuid
  undoOfId         String?  @unique @db.Uuid // at most one undo per event
  createdAt        DateTime @default(now()) @db.Timestamptz(3)

  workspace Workspace @relation(fields: [workspaceId], references: [id], onDelete: Cascade)
  board     Board?    @relation(fields: [boardId], references: [id], onDelete: Cascade)
  actor     User      @relation(fields: [actorId], references: [id], onDelete: Cascade)

  @@unique([boardId, boardSeq])
  @@index([workspaceId, createdAt(sort: Desc), id(sort: Desc)])
  @@index([entityId, entityVersion])
  @@index([taskId, createdAt(sort: Desc)])
  @@index([actorId, createdAt(sort: Desc)])
}
```

### 6.3 Migrations

1. **`init`**: `npx prisma migrate dev --name init` generates everything above, including the `search` column and its GIN index.
2. **`search_trigger_and_collation`**: `npx prisma migrate dev --create-only --name search_trigger_and_collation` creates an empty migration. Replace its contents with the SQL below, then run `npx prisma migrate dev`.

**Reference implementation — migration 2:**

```sql
-- Positions must sort byte by byte, exactly like JavaScript's < on ASCII strings.
-- The default collation (en_US.utf8) would sort "a" before "B" and break ordering.
ALTER TABLE "Task"   ALTER COLUMN "position" TYPE TEXT COLLATE "C";
ALTER TABLE "Column" ALTER COLUMN "position" TYPE TEXT COLLATE "C";

-- Keep Task.search up to date. A trigger is used instead of a generated column because
-- Prisma does not model generated columns and could try to rewrite them in later migrations.
CREATE OR REPLACE FUNCTION task_search_update() RETURNS trigger AS $$
BEGIN
  NEW.search :=
    setweight(to_tsvector('english', coalesce(NEW.title, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(NEW.description, '')), 'B');
  RETURN NEW;
END
$$ LANGUAGE plpgsql;

CREATE TRIGGER task_search_trigger
  BEFORE INSERT OR UPDATE OF title, description ON "Task"
  FOR EACH ROW EXECUTE FUNCTION task_search_update();
```

**Drift check (required):** run `npx prisma migrate dev` once more. It must report that the schema is already in sync and create **no** new migration. If Prisma proposes to change the `position` columns, delete migration 2's two `ALTER TABLE` lines, re-run, and rely on the explicit `COLLATE "C"` in every raw SQL `ORDER BY` plus JavaScript sorting (both are already required by this spec). Record what happened in `docs/decisions.md`.

**Rule:** every query that orders by `position` either runs in JavaScript with `comparePosition` (Section 7.6) or is raw SQL with `ORDER BY position COLLATE "C", id`. Never use Prisma `orderBy: { position: ... }`.

### 6.4 Delete behaviour

| Deleted | Effect |
| --- | --- |
| Workspace | Cascades to members, invitations, projects, boards, columns, tasks, labels, activity |
| Project | Cascades to its boards and everything under them |
| Board | Cascades to columns, tasks, activity events of that board |
| Column | Allowed only when it has no non-deleted tasks (`422 COLUMN_NOT_EMPTY`); soft-deleted tasks in it are then removed by cascade |
| Task | Soft delete: `deletedAt = now()`, `version + 1`. Hidden from every read |
| Member removed | Membership row deleted; their tasks in that workspace get `assigneeId = null` (no version bump, clients refetch the board on `member.removed`) |
| User | Not supported in the API |

### 6.5 Seed data

`apps/server/src/seed/demo.ts` exports `seedDemo(prisma): Promise<DemoSeed>` and assumes an empty database. `prisma/seed.ts` calls it only when `User` is empty.

- Users (password `password123`, hashed with `BCRYPT_COST`): `alice@demo.dev` (Alice Kumar), `bob@demo.dev` (Bob Mehta), `carol@demo.dev` (Carol Das), `dave@demo.dev` (Dave Iyer), `guest@collabboard.dev` (Guest)
- Workspace "Acme Product": Alice OWNER, Bob ADMIN, Carol MEMBER, Dave VIEWER, Guest VIEWER
- Labels: Bug `#ef4444`, Feature `#3b82f6`, Design `#a855f7`, Chore `#64748b`
- Project "Website relaunch" → board "Sprint 12" with columns To Do, In Progress, Review, Done
- 15 tasks spread over the columns with varied priority, labels, assignees and due dates. One task in To Do is titled exactly **"Fix login redirect"** (the end-to-end tests use it)
- Positions generated with `keysAfter(null, n)` from the shared package

`DemoSeed` returns the IDs: `{ users: Record<'alice'|'bob'|'carol'|'dave'|'guest', string>, workspaceId, projectId, boardId, columns: Record<string, string>, tasks: Record<string, string> }` (keys are names and titles).

---

## 7. Shared package (`packages/shared`)

Everything here is pure TypeScript with no Node or browser APIs, so both apps and the load script use it.

### 7.1 Fractional keys — reference implementation (`src/fractional.ts`)

Keys are base-62 strings (`0-9`, `A-Z`, `a-z`, in ASCII order) read as a fraction `0.<key>`. A valid key is non-empty and does not end in `0`, which guarantees there is always room between two keys.

```ts
export const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const KEY_PATTERN = /^[0-9A-Za-z]*[1-9A-Za-z]$/;

export function isValidKey(key: string): boolean {
  return KEY_PATTERN.test(key);
}

/** Midpoint of a and b, where a < b. a may be '' (meaning 0); b === null means 1. */
function midpoint(a: string, b: string | null): string {
  if (b !== null && a >= b) throw new Error(`midpoint: ${a} >= ${b}`);
  if (b !== null) {
    // Skip the common prefix (a is padded with '0').
    let n = 0;
    while ((a[n] ?? '0') === b[n]) n++;
    if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n));
  }
  const digitA = a.length > 0 ? DIGITS.indexOf(a[0]!) : 0;
  const digitB = b !== null ? DIGITS.indexOf(b[0]!) : DIGITS.length;
  if (digitB - digitA > 1) {
    return DIGITS[Math.round((digitA + digitB) / 2)]!;
  }
  // The first digits are adjacent.
  if (b !== null && b.length > 1) return b.slice(0, 1);
  return DIGITS[digitA]! + midpoint(a.slice(1), null);
}

/** A key strictly between a and b. null means "no neighbour on that side". */
export function keyBetween(a: string | null, b: string | null): string {
  if (a !== null && !isValidKey(a)) throw new Error(`Invalid key: ${a}`);
  if (b !== null && !isValidKey(b)) throw new Error(`Invalid key: ${b}`);
  if (a !== null && b !== null && a >= b) throw new Error(`keyBetween: ${a} >= ${b}`);
  return midpoint(a ?? '', b);
}

/** n increasing keys after a (used by seeds and bulk creation). */
export function keysAfter(a: string | null, n: number): string[] {
  const keys: string[] = [];
  let prev = a;
  for (let i = 0; i < n; i++) {
    prev = keyBetween(prev, null);
    keys.push(prev);
  }
  return keys;
}
```

Known limitation (write it in the README's trade-offs): appending repeatedly at the end grows keys by about one character per six appends, and inserting repeatedly into the same gap by about one character per six inserts. Thousands of tasks per column stay well under 1 KB. A rebalancing job would be the next step.

**Required tests (`src/fractional.test.ts`):**

1. `keyBetween(null, null)` is valid.
2. Before the first: `keyBetween(null, 'V') < 'V'`. After the last: `keyBetween('V', null) > 'V'`.
3. Throws on `a >= b`, on keys ending in `0`, and on characters outside the alphabet.
4. 1,000 inserts into the same gap (always between the previous result and a fixed upper key) stay strictly ordered and valid.
5. 1,000 appends with `keysAfter` are strictly increasing.
6. Property test with `fast-check`: build a list by inserting at random indexes `fc.array(fc.nat(), { maxLength: 300 })`; after every insert the list is strictly increasing under `<` and every key is valid.
7. Ordering agrees with byte order: for generated keys, `[...keys].sort()` equals the list (default JavaScript sort compares UTF-16 code units, which equals the `C` collation for ASCII).

### 7.2 Permissions — reference implementation (`src/permissions.ts`)

```ts
export const ROLES = ['OWNER', 'ADMIN', 'MEMBER', 'VIEWER'] as const;
export type Role = (typeof ROLES)[number];
export const ASSIGNABLE_ROLES = ['ADMIN', 'MEMBER', 'VIEWER'] as const;
export type AssignableRole = (typeof ASSIGNABLE_ROLES)[number];

export const ACTIONS = [
  'workspace:read', 'workspace:update', 'workspace:delete', 'workspace:transfer',
  'member:read', 'member:invite', 'member:updateRole', 'member:remove',
  'project:create', 'project:update', 'project:delete',
  'board:create', 'board:update', 'board:delete',
  'column:create', 'column:update', 'column:move', 'column:delete',
  'task:create', 'task:update', 'task:move', 'task:delete', 'task:label',
  'comment:create', 'comment:delete',
  'label:manage', 'activity:read', 'event:undo',
] as const;
export type Action = (typeof ACTIONS)[number];

const RANK: Record<Role, number> = { VIEWER: 0, MEMBER: 1, ADMIN: 2, OWNER: 3 };

const MIN_ROLE: Record<Action, Role> = {
  'workspace:read': 'VIEWER',
  'member:read': 'VIEWER',
  'activity:read': 'VIEWER',
  'task:create': 'MEMBER',
  'task:update': 'MEMBER',
  'task:move': 'MEMBER',
  'task:delete': 'MEMBER',
  'task:label': 'MEMBER',
  'comment:create': 'MEMBER',
  'comment:delete': 'MEMBER', // own comments; ADMIN+ any (checked in the service)
  'event:undo': 'MEMBER',
  'workspace:update': 'ADMIN',
  'member:invite': 'ADMIN',
  'member:updateRole': 'ADMIN',
  'member:remove': 'ADMIN',
  'project:create': 'ADMIN',
  'project:update': 'ADMIN',
  'project:delete': 'ADMIN',
  'board:create': 'ADMIN',
  'board:update': 'ADMIN',
  'board:delete': 'ADMIN',
  'column:create': 'ADMIN',
  'column:update': 'ADMIN',
  'column:move': 'ADMIN',
  'column:delete': 'ADMIN',
  'label:manage': 'ADMIN',
  'workspace:delete': 'OWNER',
  'workspace:transfer': 'OWNER',
};

export function can(role: Role, action: Action): boolean {
  return RANK[role] >= RANK[MIN_ROLE[action]];
}

/** Changing someone's role. The OWNER is never changed here (use transfer). */
export function canChangeRole(actor: Role, target: Role, newRole: Role): boolean {
  if (!can(actor, 'member:updateRole')) return false;
  if (target === 'OWNER' || newRole === 'OWNER') return false;
  return true;
}

/** Removing someone else. Leaving yourself is handled separately (anyone but the OWNER). */
export function canRemoveMember(actor: Role, target: Role): boolean {
  if (!can(actor, 'member:remove')) return false;
  return target !== 'OWNER';
}
```

**Required tests:** a table-driven test that lists the expected boolean for **every** role × action (4 × 28 rows written out explicitly in the test, not derived from `MIN_ROLE`), plus `canChangeRole` and `canRemoveMember` cases for OWNER targets, OWNER as new role, and ADMIN actors.

### 7.3 Error codes (`src/errors.ts`)

```ts
export const ERROR_CODES = [
  'VALIDATION_FAILED', 'UNAUTHENTICATED', 'TOKEN_EXPIRED', 'FORBIDDEN', 'INVITE_EMAIL_MISMATCH',
  'NOT_FOUND', 'CONFLICT', 'VERSION_CONFLICT', 'REFRESH_RACE', 'ALREADY_UNDONE',
  'UNSUPPORTED_MEDIA_TYPE', 'LAST_OWNER', 'COLUMN_NOT_EMPTY', 'NOT_UNDOABLE', 'RATE_LIMITED', 'INTERNAL',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export type ApiErrorBody = { error: { code: ErrorCode; message: string; details?: unknown } };

export type VersionConflictDetails<T> = {
  current: T;
  conflictingFields: string[];
  by: { id: string; name: string } | null;
};
```

### 7.4 DTOs (`src/dto.ts`)

```ts
import type { Role } from './permissions';

export type Priority = 'NONE' | 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT';

export type UserDTO = { id: string; email: string; name: string; avatarColor: string };
export type WorkspaceDTO = { id: string; name: string; role: Role; createdAt: string };
export type MemberDTO = {
  userId: string; name: string; email: string; avatarColor: string; role: Role; joinedAt: string;
};
export type InvitationDTO = {
  id: string; email: string; role: Role; expiresAt: string;
  invitedBy: { id: string; name: string }; createdAt: string;
};
export type BoardSummaryDTO = { id: string; projectId: string; name: string };
export type ProjectDTO = {
  id: string; workspaceId: string; name: string; description: string;
  boards: BoardSummaryDTO[]; createdAt: string;
};
export type LabelDTO = { id: string; workspaceId: string; name: string; color: string };
export type ColumnDTO = { id: string; boardId: string; name: string; position: string; version: number };
export type TaskDTO = {
  id: string; workspaceId: string; boardId: string; columnId: string;
  title: string; description: string; position: string; priority: Priority;
  dueDate: string | null; assigneeId: string | null; creatorId: string;
  version: number; labelIds: string[]; commentCount: number;
  createdAt: string; updatedAt: string;
};
export type BoardDTO = {
  id: string; projectId: string; workspaceId: string; name: string; seq: number;
  columns: ColumnDTO[]; tasks: TaskDTO[]; labels: LabelDTO[]; members: MemberDTO[];
};
export type CommentDTO = {
  id: string; taskId: string; body: string; createdAt: string;
  author: { id: string; name: string; avatarColor: string };
};
export type ActivityMeta = Record<string, string | string[] | boolean | null>;
export type ActivityItemDTO = {
  id: string; type: string; entityType: string; entityId: string;
  taskId: string | null; boardId: string | null; undoOfId: string | null;
  actor: { id: string; name: string; avatarColor: string };
  meta: ActivityMeta; createdAt: string;
};
export type SearchResultDTO = {
  taskId: string; boardId: string; boardName: string; workspaceId: string;
  title: string; snippet: string; rank: number;
};
export type InvitationPreviewDTO = { workspaceName: string; role: Role; invitedBy: string; email: string };

export type MutationMeta = { eventId: string; boardSeq: number | null };
export type DataResponse<T> = { data: T };
export type MutationResponse<T> = { data: T; meta: MutationMeta };
export type PageResponse<T> = { data: T[]; nextCursor: string | null };
```

### 7.5 Socket events (`src/events.ts`)

```ts
import type { ActivityItemDTO, ColumnDTO, TaskDTO } from './dto';
import type { ErrorCode } from './errors';

export type BoardEventData =
  | {
      type: 'task.created' | 'task.updated' | 'task.moved' | 'task.restored' | 'task.labeled' | 'task.unlabeled';
      task: TaskDTO;
    }
  | { type: 'task.deleted'; taskId: string; version: number }
  | { type: 'column.created' | 'column.updated' | 'column.moved'; column: ColumnDTO }
  | { type: 'column.deleted'; columnId: string }
  | { type: 'comment.created' | 'comment.deleted'; taskId: string; commentId: string; commentCount: number }
  | { type: 'board.updated'; name: string };

export type BoardEventType = BoardEventData['type'];

export type BoardEventBase = {
  eventId: string;
  boardId: string;
  boardSeq: number;
  actor: { id: string; name: string };
  clientMutationId: string | null;
  createdAt: string;
};
export type BoardEvent = BoardEventBase & BoardEventData;

export type WorkspaceEventType =
  | 'workspace.updated' | 'workspace.deleted' | 'ownership.transferred'
  | 'member.added' | 'member.updated' | 'member.removed'
  | 'invitation.created' | 'invitation.revoked'
  | 'project.created' | 'project.updated' | 'project.deleted'
  | 'board.created' | 'board.deleted'
  | 'label.created' | 'label.updated' | 'label.deleted';

export type WorkspaceEvent = {
  eventId: string;
  type: WorkspaceEventType;
  workspaceId: string;
  entityId: string;
  actor: { id: string; name: string };
  createdAt: string;
};

export type ActivityType = BoardEventType | WorkspaceEventType;

export type JoinAck = { ok: true; seq: number } | { ok: false; error: ErrorCode };

export type PresenceViewer = { userId: string; name: string; avatarColor: string };
export type PresenceState = {
  boardId: string;
  viewers: PresenceViewer[];
  editing: Record<string, string[]>; // taskId → userIds with the task panel open
};

export interface ServerToClientEvents {
  'board:event': (event: BoardEvent) => void;
  'workspace:event': (event: WorkspaceEvent) => void;
  'activity:new': (item: ActivityItemDTO) => void;
  'presence:update': (state: PresenceState) => void;
  'access:revoked': (payload: { workspaceId: string }) => void;
}

export interface ClientToServerEvents {
  'board:join': (payload: { boardId: string }, ack: (res: JoinAck) => void) => void;
  'board:leave': (payload: { boardId: string }) => void;
  'presence:heartbeat': (payload: { boardId: string }) => void;
  'task:focus': (payload: { boardId: string; taskId: string }) => void;
  'task:blur': (payload: { boardId: string; taskId: string }) => void;
}
```

Socket.IO's generic types (`Server<ClientToServerEvents, ServerToClientEvents>` and `Socket<ServerToClientEvents, ClientToServerEvents>`) make every event name and payload type-checked on both sides.

### 7.6 Board state and reducer — reference implementation (`src/board/state.ts`)

The same pure functions are used for optimistic updates, live socket events, replayed events, and the load-test client. Every function returns a new object and never mutates its input. **Every reducer is idempotent:** applying the same event twice has no extra effect, because task and column updates are only applied when the incoming `version` is higher.

```ts
import type { BoardDTO, ColumnDTO, LabelDTO, MemberDTO, TaskDTO } from '../dto';
import type { BoardEvent } from '../events';
import { keyBetween } from '../fractional';

export type BoardState = {
  board: { id: string; name: string; projectId: string; workspaceId: string };
  seq: number;
  columnsById: Record<string, ColumnDTO>;
  columnOrder: string[];
  tasksById: Record<string, TaskDTO>;
  taskIdsByColumn: Record<string, string[]>;
  labels: LabelDTO[];
  members: MemberDTO[];
};

type Positioned = { position: string; id: string };

/** Byte-order comparison with id as tie-breaker. Never use localeCompare here. */
export function comparePosition(a: Positioned, b: Positioned): number {
  if (a.position !== b.position) return a.position < b.position ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}

export function normalizeBoard(dto: BoardDTO): BoardState {
  const columns = [...dto.columns].sort(comparePosition);
  const taskIdsByColumn: Record<string, string[]> = {};
  for (const c of columns) taskIdsByColumn[c.id] = [];
  const tasksById: Record<string, TaskDTO> = {};
  for (const t of [...dto.tasks].sort(comparePosition)) {
    tasksById[t.id] = t;
    (taskIdsByColumn[t.columnId] ??= []).push(t.id);
  }
  return {
    board: { id: dto.id, name: dto.name, projectId: dto.projectId, workspaceId: dto.workspaceId },
    seq: dto.seq,
    columnsById: Object.fromEntries(columns.map((c) => [c.id, c])),
    columnOrder: columns.map((c) => c.id),
    tasksById,
    taskIdsByColumn,
    labels: dto.labels,
    members: dto.members,
  };
}

/** Put a task in its column at the right place. No version check. */
function placeTask(state: BoardState, task: TaskDTO): BoardState {
  const previous = state.tasksById[task.id];
  const tasksById = { ...state.tasksById, [task.id]: task };
  const taskIdsByColumn = { ...state.taskIdsByColumn };
  if (previous && previous.columnId !== task.columnId) {
    taskIdsByColumn[previous.columnId] = (taskIdsByColumn[previous.columnId] ?? []).filter(
      (id) => id !== task.id,
    );
  }
  const list = (taskIdsByColumn[task.columnId] ?? []).filter((id) => id !== task.id);
  list.push(task.id);
  list.sort((x, y) => comparePosition(tasksById[x]!, tasksById[y]!));
  taskIdsByColumn[task.columnId] = list;
  return { ...state, tasksById, taskIdsByColumn };
}

/** Apply a task from the server only if it is newer than what we have. */
export function upsertTask(state: BoardState, task: TaskDTO): BoardState {
  const current = state.tasksById[task.id];
  if (current && current.version >= task.version) return state;
  return placeTask(state, task);
}

/** Overwrite a task regardless of version (rollback, or the server's copy after a 409). */
export function replaceTask(state: BoardState, task: TaskDTO): BoardState {
  return placeTask(state, task);
}

export function removeTask(state: BoardState, taskId: string, version?: number): BoardState {
  const current = state.tasksById[taskId];
  if (!current) return state;
  if (version !== undefined && current.version >= version) return state;
  const { [taskId]: _removed, ...tasksById } = state.tasksById;
  return {
    ...state,
    tasksById,
    taskIdsByColumn: {
      ...state.taskIdsByColumn,
      [current.columnId]: (state.taskIdsByColumn[current.columnId] ?? []).filter((id) => id !== taskId),
    },
  };
}

function placeColumn(state: BoardState, column: ColumnDTO): BoardState {
  const columnsById = { ...state.columnsById, [column.id]: column };
  const columnOrder = Object.values(columnsById).sort(comparePosition).map((c) => c.id);
  const taskIdsByColumn = state.taskIdsByColumn[column.id]
    ? state.taskIdsByColumn
    : { ...state.taskIdsByColumn, [column.id]: [] };
  return { ...state, columnsById, columnOrder, taskIdsByColumn };
}

export function upsertColumn(state: BoardState, column: ColumnDTO): BoardState {
  const current = state.columnsById[column.id];
  if (current && current.version >= column.version) return state;
  return placeColumn(state, column);
}

export function replaceColumn(state: BoardState, column: ColumnDTO): BoardState {
  return placeColumn(state, column);
}

export function removeColumn(state: BoardState, columnId: string): BoardState {
  if (!state.columnsById[columnId]) return state;
  const { [columnId]: _c, ...columnsById } = state.columnsById;
  const { [columnId]: removedIds = [], ...taskIdsByColumn } = state.taskIdsByColumn;
  const tasksById = { ...state.tasksById };
  for (const id of removedIds) delete tasksById[id];
  return {
    ...state,
    columnsById,
    columnOrder: state.columnOrder.filter((id) => id !== columnId),
    taskIdsByColumn,
    tasksById,
  };
}

export type LocalMove = { taskId: string; toColumnId: string; prevId: string | null; nextId: string | null };

/** Optimistic move. The server recomputes the real key; this one only orders the UI. */
export function applyLocalMove(state: BoardState, move: LocalMove): BoardState {
  const task = state.tasksById[move.taskId];
  if (!task) return state;
  const prevPos = move.prevId ? (state.tasksById[move.prevId]?.position ?? null) : null;
  const nextPos = move.nextId ? (state.tasksById[move.nextId]?.position ?? null) : null;
  let position: string;
  try {
    position = keyBetween(prevPos, nextPos);
  } catch {
    return state;
  }
  return placeTask(state, { ...task, columnId: move.toColumnId, position });
}

export type LocalColumnMove = { columnId: string; prevId: string | null; nextId: string | null };

export function applyLocalColumnMove(state: BoardState, move: LocalColumnMove): BoardState {
  const column = state.columnsById[move.columnId];
  if (!column) return state;
  const prevPos = move.prevId ? (state.columnsById[move.prevId]?.position ?? null) : null;
  const nextPos = move.nextId ? (state.columnsById[move.nextId]?.position ?? null) : null;
  try {
    return placeColumn(state, { ...column, position: keyBetween(prevPos, nextPos) });
  } catch {
    return state;
  }
}

export function applyEvent(state: BoardState, event: BoardEvent): BoardState {
  let next: BoardState;
  switch (event.type) {
    case 'task.created':
    case 'task.updated':
    case 'task.moved':
    case 'task.restored':
    case 'task.labeled':
    case 'task.unlabeled':
      next = upsertTask(state, event.task);
      break;
    case 'task.deleted':
      next = removeTask(state, event.taskId, event.version);
      break;
    case 'column.created':
    case 'column.updated':
    case 'column.moved':
      next = upsertColumn(state, event.column);
      break;
    case 'column.deleted':
      next = removeColumn(state, event.columnId);
      break;
    case 'comment.created':
    case 'comment.deleted': {
      const task = state.tasksById[event.taskId];
      next = task
        ? { ...state, tasksById: { ...state.tasksById, [task.id]: { ...task, commentCount: event.commentCount } } }
        : state;
      break;
    }
    case 'board.updated':
      next = { ...state, board: { ...state.board, name: event.name } };
      break;
    default: {
      const unreachable: never = event;
      return unreachable;
    }
  }
  return { ...next, seq: Math.max(next.seq, event.boardSeq) };
}
```

**Required tests (`src/board/state.test.ts`):** `normalizeBoard` sorts by position with id tie-breaker; `upsertTask` ignores equal and older versions; a task moved across columns leaves the old column's list; `applyLocalMove` places the task between its neighbours; `applyEvent` is idempotent (applying the same event twice equals applying it once); `seq` never decreases; `removeColumn` drops its tasks.

### 7.7 Activity descriptions (`src/activity.ts`)

`describeActivity(item: ActivityItemDTO): string` returns the text after the actor's name. The `meta` keys each event type must carry are fixed here; the server must always fill them.

| Type | Required `meta` | Text |
| --- | --- | --- |
| `task.created` | `title`, `column` | created "{title}" in {column} |
| `task.updated` | `title`, `fields` (string[]) | updated {fields joined with ", "} on "{title}" |
| `task.moved` | `title`, `fromColumn`, `toColumn` | moved "{title}" from {fromColumn} to {toColumn} (same column: reordered "{title}" in {toColumn}) |
| `task.deleted` / `task.restored` | `title` | deleted "{title}" / restored "{title}" |
| `task.labeled` / `task.unlabeled` | `title`, `label` | added label {label} to "{title}" / removed label {label} from "{title}" |
| `comment.created` / `comment.deleted` | `title` | commented on "{title}" / deleted a comment on "{title}" |
| `column.created` / `column.updated` / `column.moved` / `column.deleted` | `column` | added / renamed / moved / deleted column {column} |
| `board.created` / `board.updated` / `board.deleted` | `board` | created / renamed / deleted board {board} |
| `project.created` / `project.updated` / `project.deleted` | `project` | created / updated / deleted project {project} |
| `member.added` | `targetName`, `role` | added {targetName} as {role} (actor = target: joined the workspace) |
| `member.updated` | `targetName`, `role` | changed {targetName}'s role to {role} |
| `member.removed` | `targetName` | removed {targetName} (actor = target: left the workspace) |
| `invitation.created` / `invitation.revoked` | `email`, `role` | invited {email} as {role} / revoked the invitation for {email} |
| `label.created` / `label.updated` / `label.deleted` | `label` | created / updated / deleted label {label} |
| `workspace.updated` | `name` | renamed the workspace to {name} |
| `ownership.transferred` | `targetName` | transferred ownership to {targetName} |

When `meta.undo === true`, append " (undo)". Unknown types return "made a change". Write one test per row.

### 7.8 Zod schemas (`src/schemas/*`)

Each schema exports the schema and its inferred input type (`export type MoveTaskInput = z.infer<typeof moveTaskSchema>`).

```ts
// common.ts
export const uuid = z.string().uuid();
export const idParams = z.object({ id: uuid });
export const cursorQuery = z.object({
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});
export const eventsQuery = z.object({ after: z.coerce.number().int().min(0) });
export const searchQuery = z.object({
  q: z.string().trim().min(1).max(200),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

// auth.ts
const email = z.string().trim().toLowerCase().email().max(254);
export const registerSchema = z.object({
  name: z.string().trim().min(1).max(80),
  email,
  password: z.string().min(8).max(128),
});
export const loginSchema = z.object({ email, password: z.string().min(1).max(128) });

// workspace.ts
export const workspaceNameSchema = z.object({ name: z.string().trim().min(1).max(80) });
export const transferOwnershipSchema = z.object({ userId: uuid });
export const updateMemberSchema = z.object({ role: z.enum(ASSIGNABLE_ROLES) });
export const createInvitationSchema = z.object({ email, role: z.enum(ASSIGNABLE_ROLES) });

// board.ts (projects and boards)
export const createProjectSchema = z.object({
  name: z.string().trim().min(1).max(80),
  description: z.string().max(2000).default(''),
});
export const updateProjectSchema = createProjectSchema.partial();
export const createBoardSchema = z.object({
  name: z.string().trim().min(1).max(80),
  columns: z.array(z.string().trim().min(1).max(40)).max(10).default(['To Do', 'In Progress', 'Done']),
});
export const updateBoardSchema = z.object({ name: z.string().trim().min(1).max(80) });

// column.ts
export const createColumnSchema = z.object({ name: z.string().trim().min(1).max(40) });
export const updateColumnSchema = z.object({
  version: z.number().int().positive(),
  name: z.string().trim().min(1).max(40),
});
export const moveColumnSchema = z.object({
  prevId: uuid.nullable(), // column directly to the LEFT after the move, null if first
  nextId: uuid.nullable(), // column directly to the RIGHT after the move, null if last
  version: z.number().int().positive(),
});

// task.ts
export const prioritySchema = z.enum(['NONE', 'LOW', 'MEDIUM', 'HIGH', 'URGENT']);
export const TASK_EDITABLE_FIELDS = ['title', 'description', 'priority', 'dueDate', 'assigneeId'] as const;
export type TaskEditableField = (typeof TASK_EDITABLE_FIELDS)[number];
export const createTaskSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().max(10000).default(''),
});
export const updateTaskSchema = z.object({
  version: z.number().int().positive(),
  changes: z
    .object({
      title: z.string().trim().min(1).max(200),
      description: z.string().max(10000),
      priority: prioritySchema,
      dueDate: z.string().datetime().nullable(),
      assigneeId: uuid.nullable(),
    })
    .partial()
    .strict()
    .refine((c) => Object.keys(c).length > 0, { message: 'No changes' }),
});
export const moveTaskSchema = z.object({
  toColumnId: uuid,
  prevId: uuid.nullable(), // task directly ABOVE the moved task after the move, null if top
  nextId: uuid.nullable(), // task directly BELOW the moved task after the move, null if bottom
  version: z.number().int().positive(),
});

// comment.ts
export const createCommentSchema = z.object({ body: z.string().trim().min(1).max(5000) });

// label.ts
export const createLabelSchema = z.object({
  name: z.string().trim().min(1).max(30),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
});
export const updateLabelSchema = createLabelSchema.partial();
```

The guide called the move neighbours `beforeId` and `afterId`. This spec uses **`prevId` (above or left) and `nextId` (below or right)** because "before" is ambiguous. Use these names everywhere.

---

## 8. Server (`apps/server`)

### 8.1 Boot, environment and app factory

**Reference implementation — `src/env.ts`:**

```ts
import { z } from 'zod';

const bool = z.enum(['true', 'false']).transform((v) => v === 'true');

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(5000),
  DATABASE_URL: z.string().url(),
  DIRECT_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  JWT_SECRET: z.string().min(32),
  ACCESS_TOKEN_TTL_SEC: z.coerce.number().int().positive().default(900),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(7),
  BCRYPT_COST: z.coerce.number().int().min(4).max(15).default(12),
  COOKIE_SECURE: bool.default('false'),
  APP_URL: z.string().url().default('http://localhost:5173'),
  SERVE_STATIC_DIR: z.string().min(1).optional(),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  AUTH_LOGIN_LIMIT_PER_MIN: z.coerce.number().int().positive().default(10),
  DEMO_USER_EMAIL: z.string().email().optional(),
  E2E_RESET_ENABLED: bool.default('false'),
  RESEND_API_KEY: z.string().min(1).optional(),
  EMAIL_FROM: z.string().min(1).optional(),
  SENTRY_DSN: z.string().url().optional(),
});

export type Env = z.infer<typeof EnvSchema>;

/** Throws with every invalid variable listed. Empty strings count as unset. */
export function parseEnv(source: Record<string, string | undefined>): Env {
  const cleaned = Object.fromEntries(Object.entries(source).filter(([, v]) => v !== ''));
  const result = EnvSchema.safeParse(cleaned);
  if (!result.success) {
    const lines = Object.entries(result.error.flatten().fieldErrors).map(
      ([key, messages]) => `  ${key}: ${(messages ?? []).join(', ')}`,
    );
    throw new Error(`Invalid environment variables:\n${lines.join('\n')}`);
  }
  return result.data;
}

export const env = parseEnv(process.env);
```

`env` is evaluated on import, so a missing `DATABASE_URL` or `JWT_SECRET` stops the process before anything else runs. Test `parseEnv` directly (missing variable, short secret, empty string, defaults).

**`src/index.ts` (boot order):** import `env` → `createApp()` → `http.createServer(app)` → `createIo(server)` → `setIo(io)` → `server.listen(env.PORT)`. On `SIGTERM` and `SIGINT`: `io.close()` (closes the HTTP server too), `prisma.$disconnect()`, `redis.disconnect()`, exit 0.

**Reference implementation — `src/app.ts`:**

```ts
import path from 'node:path';
import express, { type Express } from 'express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { env } from './env';
import { httpLogger } from './lib/logger';
import { requireJson } from './middleware/requireJson';
import { apiNotFound } from './middleware/notFound';
import { errorHandler } from './middleware/errorHandler';
import { apiRouter } from './routes';

export function createApp(): Express {
  const app = express();
  app.set('trust proxy', 1); // behind Nginx / Render: req.ip is the client IP
  app.disable('x-powered-by');
  app.use(helmet());
  app.use(httpLogger);
  app.use(express.json({ limit: '100kb' }));
  app.use(cookieParser());
  app.use('/api', requireJson, apiRouter, apiNotFound);

  if (env.SERVE_STATIC_DIR) {
    const dir = path.resolve(env.SERVE_STATIC_DIR);
    app.use(
      express.static(dir, {
        index: false,
        setHeaders(res, filePath) {
          if (filePath.includes(`${path.sep}assets${path.sep}`)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          }
        },
      }),
    );
    // SPA fallback for every non-API path (Express 5 accepts a RegExp path).
    app.get(/^\/(?!api\/|socket\.io\/).*/, (_req, res) => res.sendFile(path.join(dir, 'index.html')));
  }

  app.use(errorHandler);
  return app;
}
```

`src/routes.ts` builds `apiRouter` by mounting every module's router (each module router defines full paths such as `/workspaces/:id/members`). The testing router is mounted only when `env.NODE_ENV === 'test' && env.E2E_RESET_ENABLED`.

**Shared infrastructure (`src/lib`):**

- `prisma.ts`: one `PrismaClient`. Log `warn` and `error`; add `query` only when `LOG_LEVEL` is `debug` or `trace`.
- `redis.ts`: `createRedis()` returns `new Redis(env.REDIS_URL, { maxRetriesPerRequest: 3 })`; export one shared `redis`.
- `logger.ts`: `pino` with `level: env.LOG_LEVEL`, `redact: ['req.headers.cookie', 'req.headers.authorization', 'res.headers["set-cookie"]']`, `pino-pretty` transport only in development; `pinoHttp` with `genReqId` from `X-Request-Id` or `randomUUID()`, and `/api/health` excluded from auto logging. Tests use `LOG_LEVEL=silent`.
- `http.ts`: `getUser(req)`, `getCtx(req)`, `mutationContext(req)`, `sendMutation(res, result, status?)` (Section 8.5).

**`src/types/express.d.ts`:**

```ts
import type { Role } from '@collabboard/shared';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: { id: string; email: string; name: string; avatarColor: string; jti: string; tokenExp: number };
      ctx?: { workspaceId: string; boardId: string | null; role: Role };
    }
  }
}
export {};
```

**Parse inputs inside handlers, not in middleware.** In Express 5 `req.query` is a read-only getter, so a middleware cannot replace it. Every handler does `const body = schema.parse(req.body)` and `const query = schema.parse(req.query)`; a `ZodError` becomes `400` in the error handler.

### 8.2 Errors

**Reference implementation — `src/lib/errors.ts`:**

```ts
import type { ErrorCode } from '@collabboard/shared';

export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: ErrorCode,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const Errors = {
  validation: (message = 'Invalid request', details?: unknown) =>
    new AppError(400, 'VALIDATION_FAILED', message, details),
  unauthenticated: (message = 'Not signed in') => new AppError(401, 'UNAUTHENTICATED', message),
  forbidden: (message = 'Your role does not allow this') => new AppError(403, 'FORBIDDEN', message),
  notFound: (what = 'Resource') => new AppError(404, 'NOT_FOUND', `${what} not found`),
  conflict: (message: string) => new AppError(409, 'CONFLICT', message),
};
```

**Reference implementation — `src/middleware/errorHandler.ts`:**

```ts
import type { ErrorRequestHandler } from 'express';
import { Prisma } from '@prisma/client';
import { ZodError } from 'zod';
import { env } from '../env';
import { AppError } from '../lib/errors';

export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  if (err instanceof AppError) {
    res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
    return;
  }
  if (err instanceof ZodError) {
    res.status(400).json({ error: { code: 'VALIDATION_FAILED', message: 'Invalid request', details: err.flatten() } });
    return;
  }
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2002') {
      res.status(409).json({ error: { code: 'CONFLICT', message: 'Already exists' } });
      return;
    }
    if (err.code === 'P2025' || err.code === 'P2023') {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Resource not found' } });
      return;
    }
    if (err.code === 'P2003') {
      res.status(400).json({ error: { code: 'VALIDATION_FAILED', message: 'A referenced resource does not exist' } });
      return;
    }
  }
  if (typeof err === 'object' && err !== null && 'type' in err && err.type === 'entity.parse.failed') {
    res.status(400).json({ error: { code: 'VALIDATION_FAILED', message: 'Malformed JSON' } });
    return;
  }
  req.log.error({ err }, 'unhandled error');
  const stack = env.NODE_ENV === 'production' ? undefined : (err as Error).stack;
  res.status(500).json({ error: { code: 'INTERNAL', message: 'Internal server error', details: stack } });
};
```

`requireJson`: for `POST`, `PUT` and `PATCH`, throw `415 UNSUPPORTED_MEDIA_TYPE` unless `req.is('application/json')`. In tests always call `.send({})` on bodiless writes. `apiNotFound`: `404 NOT_FOUND` JSON for any unmatched `/api` path.

### 8.3 Authentication

**Tokens and cookies**

| Token | Format | Lifetime | Cookie | Stored server-side |
| --- | --- | --- | --- | --- |
| Access | JWT HS256, claims `sub` (user id) and `jti` | `ACCESS_TOKEN_TTL_SEC` (15 min) | `cb_at`, `Path=/`, `HttpOnly`, `SameSite=Lax`, `Secure` when `COOKIE_SECURE` | No; revoked `jti`s live in Redis until expiry |
| Refresh | 32 random bytes, base64url, opaque | `REFRESH_TOKEN_TTL_DAYS` (7 days), sliding | `cb_rt`, `Path=/api/auth`, same flags | Yes, as a SHA-256 hash in `RefreshToken` |

The refresh cookie path is `/api/auth` (not `/api/auth/refresh` as the guide said) so that logout can read and revoke it. It is still never sent to any other endpoint.

**Reference implementation — `src/lib/tokens.ts`:**

```ts
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { env } from '../env';
import { AppError } from './errors';

export function signAccessToken(userId: string): { token: string; jti: string } {
  const jti = randomUUID();
  const token = jwt.sign({ jti }, env.JWT_SECRET, {
    subject: userId,
    expiresIn: env.ACCESS_TOKEN_TTL_SEC,
    algorithm: 'HS256',
  });
  return { token, jti };
}

export function verifyAccessToken(token: string): { userId: string; jti: string; exp: number } {
  try {
    const payload = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] });
    if (typeof payload === 'string' || !payload.sub || typeof payload.jti !== 'string' || !payload.exp) {
      throw new Error('bad claims');
    }
    return { userId: payload.sub, jti: payload.jti, exp: payload.exp };
  } catch (err) {
    if (err instanceof jwt.TokenExpiredError) throw new AppError(401, 'TOKEN_EXPIRED', 'Access token expired');
    throw new AppError(401, 'UNAUTHENTICATED', 'Invalid access token');
  }
}

export const newOpaqueToken = (): string => randomBytes(32).toString('base64url');
export const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
```

`src/lib/cookies.ts` exports `ACCESS_COOKIE = 'cb_at'`, `REFRESH_COOKIE = 'cb_rt'`, `setAuthCookies(res, { accessToken, refreshToken, refreshExpiresAt })` (access cookie `maxAge = ACCESS_TOKEN_TTL_SEC * 1000`, refresh cookie `expires = refreshExpiresAt`) and `clearAuthCookies(res)` (same options, so the browser matches them).

`src/lib/password.ts`: `hashPassword` and `verifyPassword` with `bcryptjs` and `env.BCRYPT_COST`, plus `DUMMY_HASH = bcrypt.hashSync('timing-equalizer', env.BCRYPT_COST)`. Login compares against `DUMMY_HASH` when the email is unknown, so response time does not reveal which emails have accounts.

**Endpoints**

| Endpoint | Rate limit | Behaviour |
| --- | --- | --- |
| `POST /api/auth/register` | 5/min/IP | Parse `registerSchema`; create user (`avatarColor` picked deterministically from the email out of 8 colours); duplicate email → `409 CONFLICT` "Email is already registered"; start a session; `201 { data: { user } }` |
| `POST /api/auth/login` | `AUTH_LOGIN_LIMIT_PER_MIN`/min/IP | Wrong email or password → `401 UNAUTHENTICATED` "Email or password is incorrect" (same message for both); start a session; `200 { data: { user } }` |
| `POST /api/auth/refresh` | 60/min/IP | Rotation with reuse detection (below); sets both cookies; `200 { data: { user } }`. On `401` also clears cookies |
| `POST /api/auth/logout` | none | No `requireAuth` (works with an expired access token). Revoke the refresh token's whole family if the cookie is present; if the access token is still valid, store `revoked:jti:<jti>` in Redis with TTL = seconds until `exp`; clear cookies; `204` |
| `GET /api/auth/me` | none | `requireAuth`; `200 { data: { user } }` |
| `POST /api/auth/guest` | login limit | Only when `DEMO_USER_EMAIL` is set, else `404`. Starts a session for that user (a VIEWER in the demo workspace) |

"Start a session" = create a `RefreshToken` with a new `familyId` (`randomUUID()`), the hashed opaque token, `expiresAt`, and the `User-Agent`; sign an access token; set both cookies.

**Reference implementation — refresh with rotation and reuse detection (`auth.service.ts`):**

```ts
const REFRESH_RACE_GRACE_MS = 10_000;

export async function refreshSession(rawToken: string | undefined, userAgent: string | undefined) {
  if (!rawToken) throw Errors.unauthenticated();
  const existing = await prisma.refreshToken.findUnique({ where: { tokenHash: sha256(rawToken) } });
  if (!existing) throw Errors.unauthenticated();

  if (existing.revokedAt) {
    const age = Date.now() - existing.revokedAt.getTime();
    // Two tabs refreshed at once: the other tab already rotated this token and the browser
    // already holds the new cookie. Tell the client to retry instead of killing the session.
    if (existing.replacedById && age < REFRESH_RACE_GRACE_MS) {
      throw new AppError(409, 'REFRESH_RACE', 'Session was just refreshed; retry the request');
    }
    // A revoked token was presented again: assume it was stolen. Revoke the whole family.
    await prisma.refreshToken.updateMany({
      where: { familyId: existing.familyId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    logger.warn({ userId: existing.userId, familyId: existing.familyId }, 'refresh token reuse; family revoked');
    throw Errors.unauthenticated('Session revoked');
  }
  if (existing.expiresAt.getTime() <= Date.now()) throw Errors.unauthenticated('Session expired');

  const raw = newOpaqueToken();
  const expiresAt = new Date(Date.now() + env.REFRESH_TOKEN_TTL_DAYS * 86_400_000);
  await prisma.$transaction(async (tx) => {
    const created = await tx.refreshToken.create({
      data: { userId: existing.userId, familyId: existing.familyId, tokenHash: sha256(raw), expiresAt, userAgent },
    });
    const revoked = await tx.refreshToken.updateMany({
      where: { id: existing.id, revokedAt: null },
      data: { revokedAt: new Date(), replacedById: created.id },
    });
    // Another request rotated the same token between our read and this write.
    if (revoked.count === 0) throw new AppError(409, 'REFRESH_RACE', 'Session was just refreshed; retry the request');
  });

  const user = await prisma.user.findUniqueOrThrow({ where: { id: existing.userId } });
  return {
    user: toUserDTO(user),
    tokens: { accessToken: signAccessToken(user.id).token, refreshToken: raw, refreshExpiresAt: expiresAt },
  };
}
```

Trade-off for `docs/decisions.md`: a stolen token replayed within 10 seconds of a legitimate rotation is not detected. The grace window prevents logging users out whenever two tabs refresh at the same moment.

**Reference implementation — `src/middleware/requireAuth.ts`:**

```ts
export const requireAuth: RequestHandler = async (req, _res, next) => {
  const token: unknown = req.cookies?.[ACCESS_COOKIE];
  if (typeof token !== 'string' || token.length === 0) throw Errors.unauthenticated();
  const claims = verifyAccessToken(token); // throws TOKEN_EXPIRED or UNAUTHENTICATED
  if (await redis.exists(`revoked:jti:${claims.jti}`)) throw Errors.unauthenticated('Session ended');
  const user = await prisma.user.findUnique({
    where: { id: claims.userId },
    select: { id: true, email: true, name: true, avatarColor: true },
  });
  if (!user) throw Errors.unauthenticated();
  req.user = { ...user, jti: claims.jti, tokenExp: claims.exp };
  next();
};
```

**Required tests (`auth.int.test.ts`):** register → me → refresh → me → logout → me is `401`; duplicate email `409`; wrong password `401` with the generic message; unknown email `401` with the same message; expired access token gives `TOKEN_EXPIRED` (sign one with `expiresIn: -1` in the test); a logged-out access token is rejected; reusing a rotated refresh token more than 10 seconds later revokes the family (set `revokedAt` back in time with Prisma) and the newest token then fails too; reuse within 10 seconds returns `409 REFRESH_RACE` and keeps the family alive; the 11th login attempt in a minute returns `429`.

### 8.4 Authorization

**Resolvers (`src/authz/resolvers.ts`)** map the route's resource to its workspace (and board, when the resource lives on one). Each returns `null` when the id is not a UUID or the row does not exist.

| Resolver | Loads | Returns |
| --- | --- | --- |
| `fromWorkspace` | `Workspace` by `:id` | `{ workspaceId, boardId: null }` |
| `fromProject` | `Project` by `:id` | `{ workspaceId, boardId: null }` |
| `fromBoard` | `Board` by `:id` | `{ workspaceId, boardId: board.id }` |
| `fromColumn` | `Column` by `:id` with `board.workspaceId` | `{ workspaceId, boardId }` |
| `fromTask` | `Task` by `:id` where `deletedAt` is null | `{ workspaceId, boardId }` |
| `fromComment` | `Comment` by `:id` with `task.workspaceId`, `task.boardId` | `{ workspaceId, boardId }` |
| `fromLabel` | `Label` by `:id` | `{ workspaceId, boardId: null }` |
| `fromInvitation` | `Invitation` by `:id` | `{ workspaceId, boardId: null }` |
| `fromEvent` | `ActivityEvent` by `:id` | `{ workspaceId, boardId }` |

**Reference implementation — `src/middleware/authorize.ts`:**

```ts
import type { Request, RequestHandler } from 'express';
import { can, type Action } from '@collabboard/shared';
import { prisma } from '../lib/prisma';
import { Errors } from '../lib/errors';
import { getUser } from '../lib/http';

export type Target = { workspaceId: string; boardId: string | null };
export type Resolver = (req: Request) => Promise<Target | null>;

/**
 * Loads the resource's workspace, checks membership and role, and sets req.ctx.
 * Non-members get 404 so that the resource's existence is not revealed.
 */
export function authorize(action: Action, resolve: Resolver): RequestHandler {
  return async (req, _res, next) => {
    const user = getUser(req);
    const target = await resolve(req);
    if (!target) throw Errors.notFound();
    const membership = await prisma.workspaceMember.findUnique({
      where: { workspaceId_userId: { workspaceId: target.workspaceId, userId: user.id } },
      select: { role: true },
    });
    if (!membership) throw Errors.notFound();
    if (!can(membership.role, action)) throw Errors.forbidden();
    req.ctx = { workspaceId: target.workspaceId, boardId: target.boardId, role: membership.role };
    next();
  };
}
```

The resolver only loads ids. The service loads the full row again **inside** the transaction, after the board lock, because only that read is safe for version checks. This is deliberate; explain it in `docs/decisions.md`.

**Rules enforced in services, not in `can()`:**

- The OWNER cannot leave, be removed or be demoted (`422 LAST_OWNER`); ownership moves only through transfer.
- ADMINs cannot change or remove the OWNER, and nobody can assign OWNER through the role endpoint (`canChangeRole`, `canRemoveMember`).
- Anyone except the OWNER may remove themselves (`DELETE /api/workspaces/:id/members/<own id>` with action `member:read`).
- MEMBERs may delete only their own comments; ADMIN+ may delete any.
- An assignee must be a member of the task's workspace (`400 VALIDATION_FAILED` otherwise).
- A label added to a task must belong to the task's workspace.

**Required tests:** for each of OWNER, ADMIN, MEMBER, VIEWER and an outsider, call one representative endpoint per row of the permission table in the guide and assert `2xx`, `403` or `404`. Include: VIEWER creating a task → `403`; outsider reading a board → `404`; ADMIN demoting the OWNER → `403`; OWNER leaving → `422`.

### 8.5 The mutation helper

Every write that changes data goes through `runMutation`. It is the only place that opens a write transaction, takes the board lock, inserts `ActivityEvent` rows and emits real-time events.

**Reference implementation — `src/mutation/runMutation.ts`:**

```ts
import { Prisma } from '@prisma/client';
import type {
  ActivityMeta, ActivityType, BoardEvent, BoardEventData, WorkspaceEvent, WorkspaceEventType,
} from '@collabboard/shared';
import { prisma } from '../lib/prisma';
import { logger } from '../lib/logger';
import { emitActivity, emitBoardEvent, emitWorkspaceEvent } from '../realtime/emit';
import { toActivityItem } from '../modules/activity/activity.dto';

export type Tx = Prisma.TransactionClient;

export type MutationContext = {
  actor: { id: string; name: string };
  workspaceId: string;
  boardId: string | null; // set → board lock + board event
  clientMutationId: string | null;
};

export type RecordInput = {
  type: ActivityType;
  entityType: 'task' | 'column' | 'board' | 'comment' | 'label' | 'member' | 'invitation' | 'project' | 'workspace';
  entityId: string;
  taskId?: string | null;
  entityVersion?: number | null;
  changedFields?: string[];
  before?: Prisma.InputJsonObject | null;
  after?: Prisma.InputJsonObject | null;
  meta: ActivityMeta;
  broadcast?: BoardEventData; // required when ctx.boardId is set; broadcast.type must equal type
  undoOfId?: string | null;
};

export type Recorder = (input: RecordInput) => Promise<void>;
export type MutationResult<T> = { value: T; eventId: string; boardSeq: number | null };

export async function runMutation<T>(
  ctx: MutationContext,
  fn: (tx: Tx, record: Recorder) => Promise<T>,
): Promise<MutationResult<T>> {
  const afterCommit: Array<() => void> = [];
  const state: { eventId: string | null; boardSeq: number | null } = { eventId: null, boardSeq: null };

  const value = await prisma.$transaction(
    async (tx) => {
      if (ctx.boardId) {
        // Takes a row lock on the board until commit: every write to this board is serialized.
        const board = await tx.board.update({
          where: { id: ctx.boardId },
          data: { seq: { increment: 1 } },
          select: { seq: true },
        });
        state.boardSeq = board.seq;
      }

      const record: Recorder = async (input) => {
        if (state.eventId) throw new Error('record() may be called only once per mutation');
        if (ctx.boardId && !input.broadcast) throw new Error('board-scoped mutations must broadcast');
        if (input.broadcast && input.broadcast.type !== input.type) throw new Error('broadcast.type !== type');

        const row = await tx.activityEvent.create({
          data: {
            workspaceId: ctx.workspaceId,
            boardId: ctx.boardId,
            boardSeq: state.boardSeq,
            taskId: input.taskId ?? null,
            actorId: ctx.actor.id,
            type: input.type,
            entityType: input.entityType,
            entityId: input.entityId,
            entityVersion: input.entityVersion ?? null,
            changedFields: input.changedFields ?? [],
            clientMutationId: ctx.clientMutationId,
            undoOfId: input.undoOfId ?? null,
            payload: {
              before: input.before ?? null,
              after: input.after ?? null,
              meta: input.meta,
              broadcast: (input.broadcast ?? null) as Prisma.InputJsonValue | null,
            },
          },
          include: { actor: { select: { id: true, name: true, avatarColor: true } } },
        });
        state.eventId = row.id;
        const createdAt = row.createdAt.toISOString();

        if (ctx.boardId && input.broadcast && state.boardSeq !== null) {
          const event: BoardEvent = {
            ...input.broadcast,
            eventId: row.id,
            boardId: ctx.boardId,
            boardSeq: state.boardSeq,
            actor: ctx.actor,
            clientMutationId: ctx.clientMutationId,
            createdAt,
          };
          afterCommit.push(() => emitBoardEvent(event));
        } else {
          const event: WorkspaceEvent = {
            eventId: row.id,
            type: input.type as WorkspaceEventType,
            workspaceId: ctx.workspaceId,
            entityId: input.entityId,
            actor: ctx.actor,
            createdAt,
          };
          afterCommit.push(() => emitWorkspaceEvent(event));
        }
        const item = toActivityItem(row);
        afterCommit.push(() => emitActivity(ctx.workspaceId, item));
      };

      const result = await fn(tx, record);
      if (!state.eventId) throw new Error('every mutation must call record() exactly once');
      return result;
    },
    { maxWait: 5_000, timeout: 15_000 },
  );

  // Only reached after COMMIT. Never emit inside the transaction: a rollback would leave
  // clients holding an event that never happened.
  for (const emit of afterCommit) {
    try {
      emit();
    } catch (err) {
      logger.error({ err }, 'emit after commit failed');
    }
  }
  return { value, eventId: state.eventId!, boardSeq: state.boardSeq };
}
```

**Pattern for every service:** a core function that takes `(tx, record, ...)` and a public wrapper that calls `runMutation`. Undo (Section 8.12) reuses the core functions.

```ts
export function moveTask(ctx: MutationContext, taskId: string, input: MoveTaskInput) {
  return runMutation(ctx, (tx, record) => moveTaskCore(tx, record, taskId, input));
}
```

**`src/lib/http.ts` helpers:**

```ts
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function mutationContext(req: Request): MutationContext {
  const user = getUser(req);
  const ctx = getCtx(req);
  const header = req.get('X-Client-Mutation-Id');
  return {
    actor: { id: user.id, name: user.name },
    workspaceId: ctx.workspaceId,
    boardId: ctx.boardId,
    clientMutationId: header && UUID_RE.test(header) ? header : null,
  };
}

export function sendMutation<T>(res: Response, result: MutationResult<T>, status = 200): void {
  res.status(status).json({ data: result.value, meta: { eventId: result.eventId, boardSeq: result.boardSeq } });
}
```

**Exceptions** (no `runMutation`): user registration, workspace creation (no one else can see it yet), and workspace deletion (its events would be deleted by the cascade; delete in a plain transaction, then emit `workspace.deleted` with a fresh UUID as `eventId` and remove every socket from its rooms).

**Required tests:** a mutation emits exactly one board event with `boardSeq` = previous + 1; a mutation that throws (for example a `409`) emits nothing and leaves `Board.seq` unchanged; 20 concurrent task creations on one board (`Promise.all` against the service) produce `boardSeq` values 1..20 with no gaps or duplicates.

### 8.6 Positions on the server

The client sends neighbour **ids**, never a position. The server recomputes the key from the rows as they are now, under the board lock, so a stale client view cannot corrupt ordering.

**Rules for `computeTaskPosition(tx, columnId, prevId, nextId, movingId)`:**

1. If `prevId` is a live task in the target column: place right after it, between it and its **current** successor.
2. Else if `nextId` is a live task in the target column: place right before it, between its **current** predecessor and it.
3. Else if `prevId` is null and `nextId` was given: place at the top.
4. Else: place at the end.

**Reference implementation — `src/modules/tasks/tasks.position.ts`:**

```ts
import { keyBetween } from '@collabboard/shared';
import type { Tx } from '../../mutation/runMutation';

type Row = { position: string };

async function positionAfter(tx: Tx, columnId: string, pivot: string, excludeId: string | null) {
  const rows = await tx.$queryRaw<Row[]>`
    SELECT "position" FROM "Task"
    WHERE "columnId" = ${columnId}::uuid AND "deletedAt" IS NULL
      AND (${excludeId}::uuid IS NULL OR "id" <> ${excludeId}::uuid)
      AND "position" COLLATE "C" > ${pivot} COLLATE "C"
    ORDER BY "position" COLLATE "C" ASC, "id" ASC
    LIMIT 1`;
  return rows[0]?.position ?? null;
}

async function positionBefore(tx: Tx, columnId: string, pivot: string | null, excludeId: string | null) {
  const rows = await tx.$queryRaw<Row[]>`
    SELECT "position" FROM "Task"
    WHERE "columnId" = ${columnId}::uuid AND "deletedAt" IS NULL
      AND (${excludeId}::uuid IS NULL OR "id" <> ${excludeId}::uuid)
      AND (${pivot}::text IS NULL OR "position" COLLATE "C" < ${pivot}::text COLLATE "C")
    ORDER BY "position" COLLATE "C" DESC, "id" DESC
    LIMIT 1`;
  return rows[0]?.position ?? null;
}

export async function computeTaskPosition(
  tx: Tx,
  columnId: string,
  prevId: string | null,
  nextId: string | null,
  movingId: string | null,
): Promise<string> {
  const ids = [prevId, nextId].filter((id): id is string => id !== null && id !== movingId);
  const neighbours = ids.length
    ? await tx.task.findMany({
        where: { id: { in: ids }, columnId, deletedAt: null },
        select: { id: true, position: true },
      })
    : [];
  const prev = neighbours.find((n) => n.id === prevId);
  const next = neighbours.find((n) => n.id === nextId);

  if (prev) return keyBetween(prev.position, await positionAfter(tx, columnId, prev.position, movingId));
  if (next) return keyBetween(await positionBefore(tx, columnId, next.position, movingId), next.position);
  if (prevId === null && nextId !== null) {
    const first = await positionAfter(tx, columnId, '', movingId);
    return keyBetween(null, first);
  }
  return keyBetween(await positionBefore(tx, columnId, null, movingId), null); // end of column
}

/** A fresh key at the place where `oldKey` used to be (used by undo of a move). */
export async function positionNear(tx: Tx, columnId: string, oldKey: string, movingId: string) {
  const before = await positionBefore(tx, columnId, oldKey, movingId);
  const atOrAfter = await positionAfter(tx, columnId, before ?? '', movingId);
  return keyBetween(before, atOrAfter);
}
```

New tasks go to the end of their column: `computeTaskPosition(tx, columnId, null, null, null)`.

`computeColumnPosition(tx, boardId, prevId, nextId, movingId)` follows the same four rules over `"Column"` rows filtered by `"boardId"` (columns have no `deletedAt`). Write it in `columns/columns.position.ts`.

**Required tests:** stale `prevId` (the neighbour moved to another column) still produces a valid, strictly ordered column; `prevId`/`nextId` both deleted → end of column; moving to the top; moving within the same column up and down; positions in the column stay unique after 50 random moves.

### 8.7 Optimistic concurrency and field-level merge

Every `PATCH` and every move sends `version`, the entity version the client last saw.

**Rule (the same for edits and moves):** the write is rejected only if a field it changes was changed by someone else since `version`.

- `version === current` → apply.
- `version > current` → `409` (the client is confused; give it the truth).
- `version < current` → look up the `ActivityEvent` rows for this entity with `entityVersion > version` and collect their `changedFields`. If they overlap with the fields this write changes → `409 VERSION_CONFLICT`. Otherwise apply (merge) and increment the version.

Task edits change the fields named in `changes`. Moves change `['columnId', 'position']`. Label add and remove change `['labelIds']` but skip the check (adding and removing labels commute).

Why the activity log instead of per-field version columns: the log already records exactly which fields each version changed, so no extra columns or migrations are needed when a field is added, and the same rule works for every entity. Cost: one indexed query (`@@index([entityId, entityVersion])`), and only when the client is behind.

**Reference implementation — `src/mutation/conflicts.ts`:**

```ts
import { AppError } from '../lib/errors';
import type { Tx } from './runMutation';

type Actor = { id: string; name: string };

export function versionConflict<T>(current: T, conflictingFields: string[], by: Actor | null): AppError {
  const message = by ? `${by.name} changed this first` : 'This item changed since you loaded it';
  return new AppError(409, 'VERSION_CONFLICT', message, { current, conflictingFields, by });
}

export async function assertNoConflict<T>(
  tx: Tx,
  args: {
    entityId: string;
    currentVersion: number;
    baseVersion: number;
    fields: readonly string[];
    current: () => T;
  },
): Promise<void> {
  if (args.baseVersion === args.currentVersion) return;
  if (args.baseVersion > args.currentVersion) throw versionConflict(args.current(), [...args.fields], null);

  const events = await tx.activityEvent.findMany({
    where: { entityId: args.entityId, entityVersion: { gt: args.baseVersion } },
    orderBy: { entityVersion: 'asc' },
    select: { changedFields: true, actor: { select: { id: true, name: true } } },
  });
  const conflicting = new Set<string>();
  let by: Actor | null = null;
  for (const event of events) {
    const overlap = event.changedFields.filter((f) => args.fields.includes(f));
    if (overlap.length > 0) {
      overlap.forEach((f) => conflicting.add(f));
      by = event.actor; // the most recent conflicting actor wins the message
    }
  }
  if (conflicting.size > 0) throw versionConflict(args.current(), [...conflicting], by);
}
```

**Reference implementation — task update and move cores (`tasks.service.ts`):**

```ts
export const taskInclude = {
  labels: { select: { labelId: true } },
  _count: { select: { comments: true } },
  column: { select: { name: true } },
} satisfies Prisma.TaskInclude;

const MOVE_FIELDS = ['columnId', 'position'] as const;

export async function updateTaskCore(
  tx: Tx, record: Recorder, taskId: string, input: UpdateTaskInput, opts: { undoOfId?: string } = {},
): Promise<TaskDTO> {
  const task = await tx.task.findFirst({ where: { id: taskId, deletedAt: null }, include: taskInclude });
  if (!task) throw Errors.notFound('Task');
  const fields = Object.keys(input.changes) as TaskEditableField[];

  await assertNoConflict(tx, {
    entityId: task.id,
    currentVersion: task.version,
    baseVersion: input.version,
    fields,
    current: () => toTaskDTO(task),
  });
  if (input.changes.assigneeId) await assertWorkspaceMember(tx, task.workspaceId, input.changes.assigneeId);

  const updated = await tx.task.update({
    where: { id: task.id, version: task.version },
    data: { ...toTaskUpdateData(input.changes), version: { increment: 1 } },
    include: taskInclude,
  });
  const dto = toTaskDTO(updated);
  await record({
    type: 'task.updated',
    entityType: 'task',
    entityId: task.id,
    taskId: task.id,
    entityVersion: updated.version,
    changedFields: fields,
    before: snapshot(task, fields),
    after: snapshot(updated, fields),
    meta: { title: updated.title, fields },
    broadcast: { type: 'task.updated', task: dto },
    undoOfId: opts.undoOfId ?? null,
  });
  return dto;
}

export async function moveTaskCore(
  tx: Tx, record: Recorder, taskId: string, input: MoveTaskInput, opts: { undoOfId?: string; position?: string } = {},
): Promise<TaskDTO> {
  const task = await tx.task.findFirst({ where: { id: taskId, deletedAt: null }, include: taskInclude });
  if (!task) throw Errors.notFound('Task');

  await assertNoConflict(tx, {
    entityId: task.id,
    currentVersion: task.version,
    baseVersion: input.version,
    fields: MOVE_FIELDS,
    current: () => toTaskDTO(task),
  });

  const toColumn = await tx.column.findFirst({ where: { id: input.toColumnId, boardId: task.boardId } });
  if (!toColumn) throw Errors.validation('Target column is not on this board');

  const position =
    opts.position ?? (await computeTaskPosition(tx, toColumn.id, input.prevId, input.nextId, task.id));
  const updated = await tx.task.update({
    where: { id: task.id, version: task.version },
    data: { columnId: toColumn.id, position, version: { increment: 1 } },
    include: taskInclude,
  });
  const dto = toTaskDTO(updated);
  await record({
    type: 'task.moved',
    entityType: 'task',
    entityId: task.id,
    taskId: task.id,
    entityVersion: updated.version,
    changedFields: [...MOVE_FIELDS],
    before: { columnId: task.columnId, position: task.position },
    after: { columnId: updated.columnId, position: updated.position },
    meta: { title: task.title, fromColumn: task.column.name, toColumn: toColumn.name },
    broadcast: { type: 'task.moved', task: dto },
    undoOfId: opts.undoOfId ?? null,
  });
  return dto;
}
```

Helpers in `tasks.dto.ts`: `toTaskDTO(row)` (dates to ISO strings, `labelIds` from `labels`, `commentCount` from `_count.comments`, drop `column`), `toTaskUpdateData(changes)` (`dueDate` string → `Date`), and `snapshot(row, fields)` (picks the fields as JSON, dates as ISO strings). Column update and move cores follow the same pattern with `entityType: 'column'`.

**Required tests:** A changes the title and B (stale version) changes the description → both succeed, final task has both; A and B both change the title → B gets `409` with `conflictingFields: ['title']`, `by.name` = A's name and `current.title` = A's title; A moves and B (stale) edits the title → both succeed; A moves and B (stale) moves → B gets `409`; `version` higher than current → `409`.

### 8.8 Endpoint catalogue

All endpoints except `/api/health`, `/api/ready`, and `POST /api/auth/{register,login,refresh,logout,guest}` require `requireAuth`. "Board" in the last column means the response is `{ data, meta }` and a board event is emitted.

| Method and path | Action / resolver | Input | Success | Notes |
| --- | --- | --- | --- | --- |
| `GET /api/health` | — | — | `{ status: 'ok' }` (no `data` wrapper) | Liveness |
| `GET /api/ready` | — | — | `200` or `503` | Checks `SELECT 1` and Redis `PING` |
| `GET /api/workspaces` | — | — | `WorkspaceDTO[]` | Caller's workspaces with role |
| `POST /api/workspaces` | — | `workspaceNameSchema` | `201 WorkspaceDTO` | Creates workspace + OWNER membership; caller's sockets join its room |
| `GET /api/workspaces/:id` | `workspace:read` / `fromWorkspace` | — | `WorkspaceDTO` | |
| `PATCH /api/workspaces/:id` | `workspace:update` / `fromWorkspace` | `workspaceNameSchema` | `WorkspaceDTO` | Event `workspace.updated` |
| `DELETE /api/workspaces/:id` | `workspace:delete` / `fromWorkspace` | — | `204` | See exceptions in 8.5 |
| `POST /api/workspaces/:id/transfer` | `workspace:transfer` / `fromWorkspace` | `transferOwnershipSchema` | `MemberDTO[]` | Target must be a member; target → OWNER, caller → ADMIN |
| `GET /api/workspaces/:id/members` | `member:read` / `fromWorkspace` | — | `MemberDTO[]` | |
| `PATCH /api/workspaces/:id/members/:userId` | `member:updateRole` / `fromWorkspace` | `updateMemberSchema` | `MemberDTO` | `canChangeRole`; event `member.updated` |
| `DELETE /api/workspaces/:id/members/:userId` | `member:read` / `fromWorkspace` | — | `204` | Self-leave or `canRemoveMember`; unassign tasks; revoke rooms; event `member.removed` |
| `GET /api/workspaces/:id/invitations` | `member:invite` / `fromWorkspace` | — | `InvitationDTO[]` | Pending only (not accepted, revoked or expired) |
| `POST /api/workspaces/:id/invitations` | `member:invite` / `fromWorkspace` | `createInvitationSchema` | `201 InvitationDTO` (+ `devLink` outside production) | Section 8.14 |
| `DELETE /api/invitations/:id` | `member:invite` / `fromInvitation` | — | `204` | Sets `revokedAt`; event `invitation.revoked` |
| `GET /api/invitations/by-token/:token` | logged in | — | `InvitationPreviewDTO` | `404` if invalid, used, revoked or expired |
| `POST /api/invitations/by-token/:token/accept` | logged in | `{}` | `WorkspaceDTO` | Section 8.14 |
| `GET /api/workspaces/:id/projects` | `workspace:read` / `fromWorkspace` | — | `ProjectDTO[]` | With board summaries |
| `POST /api/workspaces/:id/projects` | `project:create` / `fromWorkspace` | `createProjectSchema` | `201 ProjectDTO` | |
| `GET`/`PATCH`/`DELETE /api/projects/:id` | `workspace:read` / `project:update` / `project:delete`, `fromProject` | `updateProjectSchema` | `ProjectDTO` / `204` | |
| `POST /api/projects/:id/boards` | `board:create` / `fromProject` | `createBoardSchema` | `201 BoardDTO` | Columns created with `keysAfter` |
| `GET /api/boards/:id` | `workspace:read` / `fromBoard` | — | `BoardDTO` | Columns, live tasks, labels, members, `seq`; sort with `comparePosition` |
| `PATCH /api/boards/:id` | `board:update` / `fromBoard` | `updateBoardSchema` | Board: `BoardSummaryDTO` | Event `board.updated` |
| `DELETE /api/boards/:id` | `board:delete` / `fromBoard` | — | `204` | Workspace event `board.deleted`: call `runMutation` with `boardId: null` (the board and its events are being deleted, so no board lock or board event) |
| `GET /api/boards/:id/events?after=N` | `workspace:read` / `fromBoard` | `eventsQuery` | `{ events: BoardEvent[], tooFar: boolean }` | Section 8.10 |
| `POST /api/boards/:id/columns` | `column:create` / `fromBoard` | `createColumnSchema` | Board: `ColumnDTO` (201) | At the end |
| `PATCH /api/columns/:id` | `column:update` / `fromColumn` | `updateColumnSchema` | Board: `ColumnDTO` | Version check on `['name']` |
| `POST /api/columns/:id/move` | `column:move` / `fromColumn` | `moveColumnSchema` | Board: `ColumnDTO` | Version check on `['position']` |
| `DELETE /api/columns/:id` | `column:delete` / `fromColumn` | — | Board: `{ id }` | `422 COLUMN_NOT_EMPTY` if it has live tasks |
| `POST /api/columns/:id/tasks` | `task:create` / `fromColumn` | `createTaskSchema` | Board: `TaskDTO` (201) | At the end of the column |
| `GET /api/tasks/:id` | `workspace:read` / `fromTask` | — | `TaskDTO` | |
| `PATCH /api/tasks/:id` | `task:update` / `fromTask` | `updateTaskSchema` | Board: `TaskDTO` | Section 8.7 |
| `POST /api/tasks/:id/move` | `task:move` / `fromTask` | `moveTaskSchema` | Board: `TaskDTO` | Sections 8.6 and 8.7 |
| `DELETE /api/tasks/:id` | `task:delete` / `fromTask` | — | Board: `{ id, version }` | Soft delete; event `task.deleted` |
| `PUT /api/tasks/:id/labels/:labelId` | `task:label` / `fromTask` | `{}` | Board: `TaskDTO` | Idempotent; event `task.labeled` |
| `DELETE /api/tasks/:id/labels/:labelId` | `task:label` / `fromTask` | — | Board: `TaskDTO` | Event `task.unlabeled` |
| `GET /api/tasks/:id/comments` | `workspace:read` / `fromTask` | — | `CommentDTO[]` | Oldest first |
| `POST /api/tasks/:id/comments` | `comment:create` / `fromTask` | `createCommentSchema` | Board: `CommentDTO` (201) | Event `comment.created` with new `commentCount` |
| `DELETE /api/comments/:id` | `comment:delete` / `fromComment` | — | Board: `{ id }` | Author or ADMIN+ |
| `GET /api/tasks/:id/activity` | `activity:read` / `fromTask` | `cursorQuery` | Page of `ActivityItemDTO` | Filter `taskId` |
| `GET /api/workspaces/:id/labels` | `workspace:read` / `fromWorkspace` | — | `LabelDTO[]` | |
| `POST /api/workspaces/:id/labels` | `label:manage` / `fromWorkspace` | `createLabelSchema` | `201 LabelDTO` | Duplicate name → `409` |
| `PATCH`/`DELETE /api/labels/:id` | `label:manage` / `fromLabel` | `updateLabelSchema` | `LabelDTO` / `204` | |
| `GET /api/workspaces/:id/activity` | `activity:read` / `fromWorkspace` | `cursorQuery` + optional `boardId` | Page of `ActivityItemDTO` | Section 8.11 |
| `POST /api/events/:id/undo` | `event:undo` / `fromEvent` | `{}` | Board: the restored entity | Section 8.12 |
| `GET /api/search?q=` | logged in | `searchQuery` | `SearchResultDTO[]` | Section 8.13 |
| `POST /api/test/reset` | test only | `{}` | `DemoSeed` | Mounted only when `NODE_ENV=test` and `E2E_RESET_ENABLED=true` |

The invitation token routes use `/by-token/:token` so they never collide with `/api/invitations/:id`.

### 8.9 Real-time server

**Rooms:** `user:<userId>` (all of a user's sockets), `workspace:<workspaceId>` (joined on connect for every membership; receives workspace events and activity items), `board:<boardId>` (joined through `board:join` after an authorization check).

**Reference implementation — `src/realtime/io.ts`:**

```ts
import type http from 'node:http';
import { Server } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { parse as parseCookie } from 'cookie';
import { z } from 'zod';
import type { ClientToServerEvents, ServerToClientEvents } from '@collabboard/shared';
import { ACCESS_COOKIE } from '../lib/cookies';
import { verifyAccessToken } from '../lib/tokens';
import { AppError } from '../lib/errors';
import { prisma } from '../lib/prisma';
import { createRedis, redis } from '../lib/redis';
import { logger } from '../lib/logger';
import { presence } from './presence';

type SocketData = { user: { id: string; name: string; avatarColor: string }; boards: Set<string> };
export type IoServer = Server<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;

const boardPayload = z.object({ boardId: z.string().uuid() });
const taskPayload = z.object({ boardId: z.string().uuid(), taskId: z.string().uuid() });

export function createIo(httpServer: http.Server): IoServer {
  const io: IoServer = new Server(httpServer, { path: '/socket.io', serveClient: false });
  const pub = createRedis();
  io.adapter(createAdapter(pub, pub.duplicate()));

  // Authentication: the same access-token cookie as the REST API.
  io.use(async (socket, next) => {
    try {
      const cookies = parseCookie(socket.handshake.headers.cookie ?? '');
      const token = cookies[ACCESS_COOKIE];
      if (!token) return next(new Error('UNAUTHENTICATED'));
      const claims = verifyAccessToken(token);
      if (await redis.exists(`revoked:jti:${claims.jti}`)) return next(new Error('UNAUTHENTICATED'));
      const user = await prisma.user.findUnique({
        where: { id: claims.userId },
        select: { id: true, name: true, avatarColor: true },
      });
      if (!user) return next(new Error('UNAUTHENTICATED'));
      socket.data.user = user;
      socket.data.boards = new Set();
      next();
    } catch (err) {
      next(new Error(err instanceof AppError ? err.code : 'UNAUTHENTICATED'));
    }
  });

  io.on('connection', async (socket) => {
    const { user } = socket.data;
    await socket.join(`user:${user.id}`);
    const memberships = await prisma.workspaceMember.findMany({
      where: { userId: user.id },
      select: { workspaceId: true },
    });
    await socket.join(memberships.map((m) => `workspace:${m.workspaceId}`));

    // Authorization: only members of the board's workspace may listen to it.
    socket.on('board:join', async (raw, ack) => {
      if (typeof ack !== 'function') return;
      try {
        const parsed = boardPayload.safeParse(raw);
        if (!parsed.success) return ack({ ok: false, error: 'VALIDATION_FAILED' });
        const { boardId } = parsed.data;
        const board = await prisma.board.findUnique({ where: { id: boardId }, select: { workspaceId: true, seq: true } });
        const member =
          board &&
          (await prisma.workspaceMember.findUnique({
            where: { workspaceId_userId: { workspaceId: board.workspaceId, userId: user.id } },
            select: { id: true },
          }));
        if (!board || !member) return ack({ ok: false, error: 'NOT_FOUND' });
        await socket.join(`board:${boardId}`);
        socket.data.boards.add(boardId);
        await presence.join(io, boardId, socket.id, user);
        ack({ ok: true, seq: board.seq });
      } catch (err) {
        logger.error({ err }, 'board:join failed');
        ack({ ok: false, error: 'INTERNAL' });
      }
    });

    socket.on('board:leave', async (raw) => {
      const parsed = boardPayload.safeParse(raw);
      if (!parsed.success) return;
      await socket.leave(`board:${parsed.data.boardId}`);
      socket.data.boards.delete(parsed.data.boardId);
      await presence.leave(io, parsed.data.boardId, socket.id);
    });

    socket.on('presence:heartbeat', async (raw) => {
      const parsed = boardPayload.safeParse(raw);
      if (parsed.success && socket.data.boards.has(parsed.data.boardId)) {
        await presence.heartbeat(io, parsed.data.boardId, socket.id, user);
      }
    });

    socket.on('task:focus', async (raw) => {
      const parsed = taskPayload.safeParse(raw);
      if (parsed.success && socket.data.boards.has(parsed.data.boardId)) {
        await presence.setEditing(io, parsed.data.boardId, socket.id, user, parsed.data.taskId);
      }
    });

    socket.on('task:blur', async (raw) => {
      const parsed = taskPayload.safeParse(raw);
      if (parsed.success && socket.data.boards.has(parsed.data.boardId)) {
        await presence.setEditing(io, parsed.data.boardId, socket.id, user, null);
      }
    });

    socket.on('disconnect', async () => {
      for (const boardId of socket.data.boards) await presence.leave(io, boardId, socket.id);
    });
  });

  return io;
}
```

**`src/realtime/emit.ts`:** keeps the `io` instance (`setIo(io)` at boot). `emitBoardEvent(event)` → `io.to('board:' + event.boardId).emit('board:event', event)`; `emitWorkspaceEvent(event)` → workspace room; `emitActivity(workspaceId, item)` → workspace room `activity:new`. When `io` is not set (HTTP-only tests), every function is a no-op.

**`src/realtime/rooms.ts`** (called by services **after** `runMutation` returns):

- `grantWorkspaceAccess(userId, workspaceId)`: `io.in('user:' + userId).socketsJoin('workspace:' + workspaceId)`.
- `revokeWorkspaceAccess(userId, workspaceId)`: load the workspace's board ids, then `io.in('user:' + userId).socketsLeave(['workspace:' + workspaceId, ...boardIds.map((id) => 'board:' + id)])` and `io.to('user:' + userId).emit('access:revoked', { workspaceId })`. The Redis adapter applies both on every instance.

A demotion keeps read access (VIEWER can read), so it only emits `member.updated`; the client refetches its role.

**Required tests (`realtime.int.test.ts`, real HTTP server on port 0, `socket.io-client` with `extraHeaders: { cookie }` from a login response):** connection without a cookie fails with `UNAUTHENTICATED`; a non-member's `board:join` gets `{ ok: false, error: 'NOT_FOUND' }`; a member receives `board:event` with `boardSeq` = 1 after a REST move; a removed member's socket stops receiving events and gets `access:revoked`.

### 8.10 Presence and event replay

**Presence (`src/realtime/presence.ts`):** one Redis hash per board, `presence:board:<boardId>`. Field = socket id; value = JSON `{ userId, name, avatarColor, editingTaskId: string | null, at: epochMs }`.

- `join` and `heartbeat`: `HSET` the field with `at = Date.now()`, set the key's expiry to 120 seconds, then broadcast.
- `setEditing`: update `editingTaskId`, then broadcast.
- `leave`: `HDEL`, then broadcast.
- Broadcast: `HGETALL`, drop and `HDEL` entries with `at` older than 45 seconds (crashed tabs), deduplicate viewers by `userId`, build `editing` (taskId → userIds), and emit `presence:update` to `board:<id>`.
- The client sends `presence:heartbeat` every 15 seconds while the board is open.

**Event replay (`GET /api/boards/:id/events?after=N`):**

```ts
const MAX_REPLAY = 200;
const rows = await prisma.activityEvent.findMany({
  where: { boardId, boardSeq: { gt: after } },
  orderBy: { boardSeq: 'asc' },
  take: MAX_REPLAY + 1,
  include: { actor: { select: { id: true, name: true } } },
});
if (rows.length > MAX_REPLAY) return res.json({ data: { events: [], tooFar: true } });
res.json({ data: { events: rows.map(toBoardEvent), tooFar: false } });
```

`toBoardEvent(row)` rebuilds the `BoardEvent` from `payload.broadcast` plus the row's id, `boardId`, `boardSeq`, actor, `clientMutationId` and `createdAt`. The payload was written by `runMutation`; check that `broadcast` is an object whose `type` equals `row.type`, then cast. This is the one allowed cast from database JSON.

**Required tests:** replay returns events in order and identical to what was emitted live; more than 200 events → `tooFar: true`.

### 8.11 Activity feed

`GET /api/workspaces/:id/activity?cursor=<c>&limit=30[&boardId=<id>]` and `GET /api/tasks/:id/activity` (filter `taskId`).

- Order `createdAt DESC, id DESC`. **Cursor pagination**, never `OFFSET`.
- Cursor = base64url of `JSON.stringify({ createdAt, id })` of the last item returned. An undecodable cursor → `400`.
- Next page condition: `createdAt < c.createdAt OR (createdAt = c.createdAt AND id < c.id)`.
- Fetch `limit + 1` rows; if there are more than `limit`, `nextCursor` is the cursor of item number `limit`, else `null`.
- `toActivityItem(row)` maps to `ActivityItemDTO` with `meta` taken from `payload.meta`.

**Required tests:** 75 events read with `limit=30` → pages of 30, 30, 15, no duplicates, no gaps, last `nextCursor` null; events with identical `createdAt` paginate correctly (insert them with a fixed `createdAt`).

### 8.12 Undo

`POST /api/events/:id/undo`, action `event:undo`. Ctrl+Z on the board sends it for the newest event id on the client's undo stack.

1. The event must belong to the caller (`actorId`), be among the caller's 20 most recent non-undo events in that workspace, and have type `task.updated`, `task.moved`, `task.created` or `task.deleted`; otherwise `422 NOT_UNDOABLE`.
2. If an event with `undoOfId = id` exists → `409 ALREADY_UNDONE` (also guaranteed by the unique index).
3. Run in one `runMutation` with the event's `boardId`, reusing the core functions with `undoOfId` set and `meta.undo = true`:

| Original | Undo | Conflict check |
| --- | --- | --- |
| `task.updated` | `updateTaskCore` with `version = event.entityVersion` and `changes = payload.before` | Same field rule: if any of those fields changed after the event → `409` |
| `task.moved` | `moveTaskCore` with `version = event.entityVersion`, `toColumnId = payload.before.columnId`, `position = positionNear(tx, column, payload.before.position, taskId)` | `columnId`/`position` changed since → `409`. Original column deleted → `409` |
| `task.created` | Soft-delete (`task.deleted`) | Any change after creation → `409` |
| `task.deleted` | Restore: `deletedAt = null`, `version + 1`, new position with `positionNear` (event `task.restored`) | Column deleted → `409` |

The old position key is never reused as-is: another task may have been given the same key since, so `positionNear` computes a fresh key at that place.

**Required tests:** undo of an edit restores the old title; undo after someone else changed the same field → `409`; undo twice → `409 ALREADY_UNDONE`; undo of another user's event → `422`; undo of a move puts the task back in its column.

### 8.13 Full-text search

`GET /api/search?q=fix login bug&limit=20`.

```ts
const rows = await prisma.$queryRaw<SearchRow[]>`
  WITH query AS (SELECT websearch_to_tsquery('english', ${q}) AS tsq)
  SELECT t."id" AS "taskId", t."boardId", b."name" AS "boardName", t."workspaceId", t."title",
         ts_headline('english', t."title" || ' — ' || t."description", query.tsq,
           'StartSel=[[[, StopSel=]]], MaxWords=24, MinWords=8, MaxFragments=1') AS "snippet",
         ts_rank(t."search", query.tsq) AS "rank"
  FROM "Task" t
  JOIN "Board" b ON b."id" = t."boardId"
  JOIN "WorkspaceMember" m ON m."workspaceId" = t."workspaceId" AND m."userId" = ${userId}::uuid
  CROSS JOIN query
  WHERE t."deletedAt" IS NULL AND t."search" @@ query.tsq
  ORDER BY "rank" DESC, t."updatedAt" DESC
  LIMIT ${limit}`;
```

- `websearch_to_tsquery`, never `to_tsquery` (which throws on ordinary input such as `fix login bug`).
- **The join on `WorkspaceMember` scopes results to the caller's workspaces.** A search that returns other workspaces' tasks is a security bug.
- `ts_headline` marks matches with `[[[` and `]]]`, **not HTML**. Titles and descriptions are user input; the client splits on the markers and renders `<mark>` elements with React, never `dangerouslySetInnerHTML`.
- `rank` comes back as a number (`real`); convert with `Number()` to be safe.

**Measurement (Step 5.3):** `npm run seed:search -w @collabboard/server` runs `scripts/seed-search.ts`, which inserts 50,000 tasks into a dedicated workspace with `createMany` in batches of 1,000 using a small vocabulary so that queries match. Then in `psql`, run `EXPLAIN ANALYZE` on the query above with the user id and `fix login` filled in, first after `DROP INDEX "Task_search_idx";` and then after recreating it (`CREATE INDEX "Task_search_idx" ON "Task" USING GIN ("search");`). Record both execution times in `docs/results.md`. Check the real index name with `\d "Task"` first.

**Required tests:** results only from the caller's workspaces; deleted tasks excluded; `fix login bug` does not error; the snippet contains `[[[`.

### 8.14 Invitations and email

**Create** (`POST /api/workspaces/:id/invitations`): if the email already belongs to a member → `409`; revoke any pending invitation for the same email in this workspace; create a new one with a fresh opaque token (store only `sha256`), `expiresAt` = now + 7 days; record `invitation.created`; **after commit** send the email. Link: `${APP_URL}/invite/${rawToken}`. Outside production also return `devLink` in the response so the developer can test without email.

**Email (`src/lib/email.ts`):** when `RESEND_API_KEY` and `EMAIL_FROM` are set, `POST https://api.resend.com/emails` with `fetch` (no SDK) and a plain-text body; otherwise log the link at `info`. A failed email is logged, never thrown.

**Accept** (`POST /api/invitations/by-token/:token/accept`): find by hash; `404` if missing, accepted, revoked or expired; `403 INVITE_EMAIL_MISMATCH` if the caller's email differs (case-insensitive); if already a member just mark accepted and return the workspace; else create the membership and mark accepted in `runMutation` (actor = the new member, event `member.added`), then `grantWorkspaceAccess`.

### 8.15 Rate limiting

**Reference implementation — `src/middleware/rateLimit.ts` (fixed window in Redis):**

```ts
export function rateLimit(opts: { name: string; limit: number | (() => number); windowSec: number }): RequestHandler {
  return async (req, res, next) => {
    const limit = typeof opts.limit === 'function' ? opts.limit() : opts.limit;
    const key = `rl:${opts.name}:${req.ip}`;
    const results = await redis.multi().incr(key).expire(key, opts.windowSec, 'NX').exec();
    const count = Number(results?.[0]?.[1] ?? 0);
    if (count > limit) {
      const ttl = await redis.ttl(key);
      res.setHeader('Retry-After', String(Math.max(ttl, 1)));
      throw new AppError(429, 'RATE_LIMITED', 'Too many attempts. Try again shortly.');
    }
    next();
  };
}
```

If the developer's Redis Shield project has a sliding-window limiter, it may replace this one as long as the behaviour and the `429` body stay the same.

---

## 9. Web client (`apps/web`)

### 9.1 Setup

**Reference implementation — `vite.config.ts`:**

```ts
import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': 'http://localhost:5000',
      '/socket.io': { target: 'http://localhost:5000', ws: true },
    },
  },
});
```

The browser only ever talks to its own origin (`/api`, `/socket.io`), in development through the Vite proxy and in production because Express serves the SPA. **Never call `http://localhost:5000` from the web app.**

**shadcn/ui:** run `npx shadcn@latest init` inside `apps/web` (Tailwind v4, CSS variables, neutral base colour), then add: `button input label textarea card dialog sheet dropdown-menu avatar badge select popover command tooltip skeleton tabs separator scroll-area alert-dialog sonner`. Mount `<Toaster richColors closeButton />` once in `App.tsx`.

**Dark mode:** class-based (`dark` on `<html>`), default dark, toggle stored in `localStorage` under `cb-theme`. Apply the class in an inline-free way: read the preference in `main.tsx` before `createRoot`.

### 9.2 API client — reference implementation (`src/lib/api.ts`)

```ts
import type { ErrorCode } from '@collabboard/shared';

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: ErrorCode,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

type Options = { method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; body?: unknown; mutationId?: string; signal?: AbortSignal };

const NO_REFRESH = ['/auth/login', '/auth/register', '/auth/refresh', '/auth/logout', '/auth/guest'];

let refreshing: Promise<boolean> | null = null;
let onSessionExpired: () => void = () => {};
export function setSessionExpiredHandler(handler: () => void): void {
  onSessionExpired = handler;
}

/** One refresh at a time per tab; every caller waits for the same promise. */
export function refreshSession(): Promise<boolean> {
  refreshing ??= fetch('/api/auth/refresh', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })
    // 409 REFRESH_RACE: another tab already rotated the token and the browser has the new cookie.
    .then((res) => res.ok || res.status === 409)
    .catch(() => false)
    .finally(() => {
      refreshing = null;
    });
  return refreshing;
}

export async function api<T>(path: string, options: Options = {}, isRetry = false): Promise<T> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = {};
  const init: RequestInit = { method, credentials: 'include', headers, signal: options.signal };
  if (method !== 'GET') {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(options.body ?? {});
  }
  if (options.mutationId) headers['X-Client-Mutation-Id'] = options.mutationId;

  const res = await fetch(`/api${path}`, init);
  if (res.status === 204) return undefined as T;
  const json: unknown = await res.json().catch(() => null);
  if (res.ok) return json as T;

  if (res.status === 401 && !isRetry && !NO_REFRESH.includes(path)) {
    if (await refreshSession()) return api<T>(path, options, true);
    onSessionExpired();
  }
  const error = (json as { error?: { code: ErrorCode; message: string; details?: unknown } } | null)?.error;
  throw new ApiError(res.status, error?.code ?? 'INTERNAL', error?.message ?? res.statusText, error?.details);
}
```

`setSessionExpiredHandler` is set once in `App.tsx`: clear the query cache, disconnect the socket, navigate to `/login?next=<current path>`.

**`src/lib/queryClient.ts`:** `retry: (count, err) => !(err instanceof ApiError && err.status < 500) && count < 2`, `staleTime: 30_000`, mutations `retry: false`.

**`src/lib/queryKeys.ts`:**

```ts
export const qk = {
  me: ['me'] as const,
  workspaces: ['workspaces'] as const,
  workspace: (id: string) => ['workspace', id] as const,
  members: (id: string) => ['workspace', id, 'members'] as const,
  invitations: (id: string) => ['workspace', id, 'invitations'] as const,
  projects: (id: string) => ['workspace', id, 'projects'] as const,
  labels: (id: string) => ['workspace', id, 'labels'] as const,
  activity: (id: string, boardId?: string) => ['workspace', id, 'activity', boardId ?? 'all'] as const,
  board: (id: string) => ['board', id] as const,
  comments: (taskId: string) => ['task', taskId, 'comments'] as const,
  taskActivity: (taskId: string) => ['task', taskId, 'activity'] as const,
  search: (q: string) => ['search', q] as const,
};
```

### 9.3 Routes and layout

| Path | Page | Notes |
| --- | --- | --- |
| `/login`, `/register` | Auth pages | Public; honour `?next=`; "Try the demo" button calls `POST /auth/guest` |
| `/invite/:token` | `AcceptInvitePage` | Requires login (redirect with `next`); shows preview, then Accept |
| `/` | Redirect | To the first workspace, or an empty state with "Create workspace" |
| `/w/:workspaceId` | `WorkspaceHome` | Projects and their boards; activity feed on the right |
| `/w/:workspaceId/settings` | `SettingsPage` | Tabs: General, Members, Invitations, Labels, Danger zone (role-gated) |
| `/b/:boardId` | `BoardPage` | Task panel opens with `?task=<id>` so it can be linked |
| `*` | Not found | |

`RequireAuth` wraps every private route: `useMe()` (`retry: false`); while loading show a skeleton; on error redirect to `/login?next=...`. When `me` loads, connect the socket (`getSocket().connect()`); on logout disconnect it and clear the cache.

`AppLayout`: sidebar (workspace switcher, projects → boards tree, settings link, user menu with theme toggle and logout), main area, global `CommandPalette`, and the `useWorkspaceEvents()` hook:

| Event | Client reaction |
| --- | --- |
| `workspace.updated`, `ownership.transferred` | Invalidate `workspaces`, `workspace(id)`, `members(id)` |
| `workspace.deleted` | Remove its queries, toast, navigate to `/` if inside it |
| `member.*` | Invalidate `members(id)`, `workspaces`, and every `['board']` query (members are embedded) |
| `invitation.*` | Invalidate `invitations(id)` |
| `project.*`, `board.created`, `board.deleted` | Invalidate `projects(id)`; on `board.deleted` leave the board page if open |
| `label.*` | Invalidate `labels(id)` and every `['board']` query |
| `access:revoked` | Remove the workspace's queries, toast "You were removed from this workspace", navigate to `/` |

**Role-aware UI:** `useRole(workspaceId)` reads the role from the workspace query. Use `can(role, action)` from the shared package to hide or disable controls. The server enforces the same rules; the UI only avoids showing buttons that would fail.

### 9.4 Real-time board sync

**`src/lib/socket.ts`:**

```ts
import { io, type Socket } from 'socket.io-client';
import type { ClientToServerEvents, ServerToClientEvents } from '@collabboard/shared';
import { refreshSession } from './api';

export type AppSocket = Socket<ServerToClientEvents, ClientToServerEvents>;
let socket: AppSocket | null = null;
let authRetries = 0;

declare global {
  interface Window {
    __cb?: { socket: AppSocket };
  }
}

export function getSocket(): AppSocket {
  if (socket) return socket;
  const s: AppSocket = io({ path: '/socket.io', transports: ['websocket'], withCredentials: true, autoConnect: false });
  s.on('connect', () => {
    authRetries = 0;
  });
  // A rejection by the server's auth middleware stops automatic reconnection (socket.active === false).
  s.on('connect_error', async () => {
    if (s.active) return; // temporary network failure: Socket.IO retries by itself
    if (authRetries >= 3) return;
    authRetries += 1;
    if (await refreshSession()) setTimeout(() => s.connect(), 500 * authRetries);
  });
  if (import.meta.env.VITE_E2E === 'true') window.__cb = { socket: s };
  socket = s;
  return s;
}
```

`transports: ['websocket']` skips HTTP long-polling, so several server instances behind a load balancer need no sticky sessions.

**`useBoard(boardId)`:** `useQuery({ queryKey: qk.board(id), queryFn: fetch + normalizeBoard, staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false })`. The socket keeps it fresh; automatic refetches would overwrite optimistic state in the middle of a drag.

**Reference implementation — `src/features/board/useBoardSync.ts`:**

```ts
import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { applyEvent, type BoardEvent, type BoardState } from '@collabboard/shared';
import { api } from '@/lib/api';
import { getSocket } from '@/lib/socket';
import { qk } from '@/lib/queryKeys';

export type SyncStatus = 'connecting' | 'synced' | 'reconnecting' | 'resyncing' | 'error';
type EventsResponse = { data: { events: BoardEvent[]; tooFar: boolean } };

export function useBoardSync(boardId: string): SyncStatus {
  const qc = useQueryClient();
  const [status, setStatus] = useState<SyncStatus>('connecting');

  useEffect(() => {
    const socket = getSocket();
    const key = qk.board(boardId);
    let pending: BoardEvent[] = [];
    let flushing = false;
    let catchingUp = false;
    let disposed = false;

    const current = () => qc.getQueryData<BoardState>(key);

    /** Apply buffered events that continue the sequence. Returns true if a gap remains. */
    function flush(): boolean {
      const state = current();
      if (!state || flushing) return pending.length > 0;
      flushing = true;
      pending.sort((a, b) => a.boardSeq - b.boardSeq);
      let next = state;
      const waiting: BoardEvent[] = [];
      for (const event of pending) {
        if (event.boardSeq <= next.seq) continue; // already applied
        if (event.boardSeq === next.seq + 1) next = applyEvent(next, event);
        else waiting.push(event); // gap: keep it until the missing events arrive
      }
      pending = waiting;
      if (next !== state) qc.setQueryData(key, next);
      flushing = false;
      return pending.length > 0;
    }

    async function catchUp(): Promise<void> {
      if (catchingUp || disposed) return;
      catchingUp = true;
      setStatus('resyncing');
      try {
        const state = current();
        if (state) {
          const res = await api<EventsResponse>(`/boards/${boardId}/events?after=${state.seq}`);
          if (res.data.tooFar) await qc.refetchQueries({ queryKey: key, exact: true });
          else pending.push(...res.data.events);
        }
        // Still a gap after replay (should not happen): fall back to a full refetch.
        if (flush()) {
          await qc.refetchQueries({ queryKey: key, exact: true });
          flush();
        }
      } catch {
        await qc.refetchQueries({ queryKey: key, exact: true });
      } finally {
        catchingUp = false;
      }
      if (!disposed) setStatus(socket.connected ? 'synced' : 'reconnecting');
    }

    const onEvent = (event: BoardEvent) => {
      if (event.boardId !== boardId) return;
      pending.push(event);
      if (flush()) void catchUp();
    };

    const join = () => {
      setStatus('connecting');
      socket.emit('board:join', { boardId }, (res) => {
        if (!res.ok) {
          setStatus('error');
          return;
        }
        // Covers events emitted between the board fetch and this join.
        void catchUp();
      });
    };
    const onDisconnect = () => setStatus('reconnecting');

    // When the initial fetch (or a refetch) lands, apply whatever was buffered meanwhile.
    const unsubscribe = qc.getQueryCache().subscribe((e) => {
      if (e.type === 'updated' && e.action.type === 'success' && e.query.queryKey[1] === boardId && e.query.queryKey[0] === 'board') {
        if (!flushing && flush()) void catchUp();
      }
    });

    socket.on('connect', join);
    socket.on('disconnect', onDisconnect);
    socket.on('board:event', onEvent);
    if (socket.connected) join();

    const heartbeat = window.setInterval(() => {
      if (socket.connected) socket.emit('presence:heartbeat', { boardId });
    }, 15_000);

    return () => {
      disposed = true;
      window.clearInterval(heartbeat);
      unsubscribe();
      socket.off('connect', join);
      socket.off('disconnect', onDisconnect);
      socket.off('board:event', onEvent);
      if (socket.connected) socket.emit('board:leave', { boardId });
    };
  }, [boardId, qc]);

  return status;
}
```

`SyncIndicator` in the board header shows a dot and text: Connecting… (grey), Synced (green), Reconnecting… (amber), Resyncing… (amber), Error (red, with a Reload button). It has `data-testid="sync-status"`.

**Echo of your own writes:** each event carries `clientMutationId`. The reducers are idempotent (Section 7.6), so your own event is harmless whether it arrives before or after the HTTP response. Keep the ids of in-flight mutations in a `Set` and use it only for presentation: do not flash or announce changes that you made yourself.

### 9.5 Mutations: optimistic, serialized, conflict-aware

Rules for every board write (task create, edit, move, delete, label, comment; column create, rename, move, delete):

1. **All of a tab's writes to one board run one at a time**: every board mutation uses `scope: { id: 'board-writes:' + boardId }` (TanStack Query v5 runs mutations with the same scope serially). Otherwise a quick second move of the same task would be sent with the version from before the first one and conflict with yourself.
2. **Apply the optimistic change in the event handler, before calling `mutate`**, not in `onMutate` (a queued mutation's `onMutate` may run later). Pass the pre-change entity as `previous` in the variables.
3. **Read the base version when the request is sent**, inside `mutationFn`: `max(previous.version, ownVersions.get(id) ?? 0)`. `src/lib/ownVersions.ts` is a `Map<string, number>` updated in `onSuccess` with the version the server returned for your own write. Using the version of your own last successful write never hides another user's change, because any change made before your write was already checked against it.
4. **On success:** `upsertTask` (or `upsertColumn`) with the returned entity; push `meta.eventId` onto the undo stack when the type is undoable.
5. **On `409 VERSION_CONFLICT`:** replace the entity with `details.current` (if its version is not older than the local one) and show `toast.warning`: moves → "{by.name} moved this task first"; edits → "{by.name} changed {fields} first. Your change to {fields} was not saved."
6. **On any other error:** roll back to `previous` only if the local entity still has `previous.version` (a newer server version may have arrived since); `toast.error(err.message)`.

**Reference implementation — `useMoveTask.ts`:**

```ts
export type MoveInput = { taskId: string; toColumnId: string; prevId: string | null; nextId: string | null };
type MoveVars = MoveInput & { previous: TaskDTO; mutationId: string };

export function useMoveTask(boardId: string) {
  const qc = useQueryClient();
  const key = qk.board(boardId);

  const mutation = useMutation({
    scope: { id: `board-writes:${boardId}` },
    mutationFn: (v: MoveVars) => {
      const version = Math.max(v.previous.version, ownVersions.get(v.taskId) ?? 0);
      return api<MutationResponse<TaskDTO>>(`/tasks/${v.taskId}/move`, {
        method: 'POST',
        body: { toColumnId: v.toColumnId, prevId: v.prevId, nextId: v.nextId, version },
        mutationId: v.mutationId,
      });
    },
    onSuccess: (res) => {
      ownVersions.set(res.data.id, res.data.version);
      qc.setQueryData<BoardState>(key, (s) => (s ? upsertTask(s, res.data) : s));
      undoStack.push(boardId, res.meta.eventId);
    },
    onError: (err, v) => {
      if (err instanceof ApiError && err.code === 'VERSION_CONFLICT') {
        const details = err.details as VersionConflictDetails<TaskDTO>;
        qc.setQueryData<BoardState>(key, (s) => {
          const local = s?.tasksById[v.taskId];
          return s && (!local || local.version <= details.current.version) ? replaceTask(s, details.current) : s;
        });
        toast.warning(`${details.by?.name ?? 'Someone'} moved this task first`);
        return;
      }
      qc.setQueryData<BoardState>(key, (s) =>
        s && s.tasksById[v.taskId]?.version === v.previous.version ? replaceTask(s, v.previous) : s,
      );
      toast.error(err instanceof ApiError ? err.message : 'Could not move the task');
    },
  });

  return (input: MoveInput) => {
    const state = qc.getQueryData<BoardState>(key);
    const previous = state?.tasksById[input.taskId];
    if (!state || !previous) return;
    qc.setQueryData(key, applyLocalMove(state, input)); // optimistic, immediately
    mutation.mutate({ ...input, previous, mutationId: crypto.randomUUID() });
  };
}
```

`useUpdateTask` follows the same rules: the optimistic update merges `changes` into the task (same version), the request sends only the changed fields, and the `409` toast names the conflicting fields. `useMoveColumn` mirrors `useMoveTask` with `applyLocalColumnMove`, `upsertColumn` and `replaceColumn`.

### 9.6 Drag-and-drop board

**Structure:** one `DndContext` for the board. A horizontal `SortableContext` of columns (`horizontalListSortingStrategy`); inside each column a vertical `SortableContext` of its tasks (`verticalListSortingStrategy`); a `DragOverlay` that renders a copy of the dragged card or column.

**IDs must be unique across the whole context:** use `task:<uuid>` and `column:<uuid>`. Each `useSortable` call also gets `disabled` from the role (`can(role, 'task:move')` or `can(role, 'column:move')`).

**Sensors:** `PointerSensor` with `activationConstraint: { distance: 5 }` (so a click still opens the task), and `KeyboardSensor` with `coordinateGetter: sortableKeyboardCoordinates` and `keyboardCodes: { start: ['Space'], cancel: ['Escape'], end: ['Space'] }`, so that **Enter opens the task panel and Space picks up and drops**.

**Reference implementation — handlers in `Board.tsx`:**

```tsx
type DragItem = { type: 'task'; taskId: string } | { type: 'column'; columnId: string };

const taskDndId = (id: string) => `task:${id}`;
const columnDndId = (id: string) => `column:${id}`;

function parseDndId(id: UniqueIdentifier): DragItem | null {
  const s = String(id);
  if (s.startsWith('task:')) return { type: 'task', taskId: s.slice(5) };
  if (s.startsWith('column:')) return { type: 'column', columnId: s.slice(7) };
  return null;
}

/** Columns only collide with columns; tasks use closestCorners across everything. */
const collisionDetection: CollisionDetection = (args) => {
  if (parseDndId(args.active.id)?.type === 'column') {
    return closestCenter({
      ...args,
      droppableContainers: args.droppableContainers.filter((c) => String(c.id).startsWith('column:')),
    });
  }
  return closestCorners(args);
};

// Inside the component:
const [draft, setDraft] = useState<Record<string, string[]> | null>(null); // task lists during a drag
const [active, setActive] = useState<DragItem | null>(null);
const lists = draft ?? state.taskIdsByColumn;

const columnOf = (taskId: string, l: Record<string, string[]>) =>
  Object.keys(l).find((columnId) => l[columnId]!.includes(taskId)) ?? null;

function onDragStart(e: DragStartEvent) {
  const item = parseDndId(e.active.id);
  setActive(item);
  if (item?.type === 'task') setDraft(structuredClone(state.taskIdsByColumn));
}

// Only cross-column moves change the draft here; same-column order is resolved in onDragEnd.
function onDragOver(e: DragOverEvent) {
  const a = parseDndId(e.active.id);
  const o = e.over ? parseDndId(e.over.id) : null;
  if (a?.type !== 'task' || !o) return;
  setDraft((prev) => {
    if (!prev) return prev;
    const from = columnOf(a.taskId, prev);
    const to = o.type === 'column' ? o.columnId : columnOf(o.taskId, prev);
    if (!from || !to || from === to) return prev;
    const target = [...(prev[to] ?? [])];
    const overIndex = o.type === 'task' ? target.indexOf(o.taskId) : -1;
    target.splice(overIndex < 0 ? target.length : overIndex, 0, a.taskId);
    return { ...prev, [from]: prev[from]!.filter((id) => id !== a.taskId), [to]: target };
  });
}

function onDragEnd(e: DragEndEvent) {
  const a = parseDndId(e.active.id);
  const o = e.over ? parseDndId(e.over.id) : null;
  const finalLists = draft;
  setActive(null);
  setDraft(null);
  if (!a || !o) return;

  if (a.type === 'column') {
    const overColumnId = o.type === 'column' ? o.columnId : state.tasksById[o.taskId]?.columnId;
    if (!overColumnId || overColumnId === a.columnId) return;
    const order = arrayMove(state.columnOrder, state.columnOrder.indexOf(a.columnId), state.columnOrder.indexOf(overColumnId));
    const i = order.indexOf(a.columnId);
    moveColumn({ columnId: a.columnId, prevId: order[i - 1] ?? null, nextId: order[i + 1] ?? null });
    return;
  }

  if (!finalLists) return;
  const to = columnOf(a.taskId, finalLists);
  if (!to) return;
  let list = finalLists[to]!;
  if (o.type === 'task' && o.taskId !== a.taskId && list.includes(o.taskId)) {
    list = arrayMove(list, list.indexOf(a.taskId), list.indexOf(o.taskId));
  }
  const index = list.indexOf(a.taskId);
  const prevId = list[index - 1] ?? null;
  const nextId = list[index + 1] ?? null;

  const original = state.tasksById[a.taskId];
  if (!original) return;
  const before = state.taskIdsByColumn[original.columnId] ?? [];
  const at = before.indexOf(a.taskId);
  const unchanged = to === original.columnId && (before[at - 1] ?? null) === prevId && (before[at + 1] ?? null) === nextId;
  if (!unchanged) moveTask({ taskId: a.taskId, toColumnId: to, prevId, nextId });
}

function onDragCancel() {
  setActive(null);
  setDraft(null);
}
```

**Accessibility:** pass `accessibility={{ announcements }}` to `DndContext` with messages that use task titles and column names ("Picked up Fix login redirect. Position 2 of 5 in To Do."). Columns and cards have `aria-label`s. Test the whole board with the keyboard only.

**Required tests:** unit tests of the reducer functions already cover ordering (Section 7.6). The end-to-end tests (Section 10.5) cover dragging between columns, reordering, and the order surviving a refresh.

### 9.7 Board UI details

- **`TaskCard`** (`data-testid="task-card"`, `data-task-title={title}`): title, label chips, priority icon, assignee avatar, due date (red when overdue), comment count, and "Bob is editing" from presence.
- **`ColumnView`** (`data-testid={'column-' + name}`): header with name, count and a role-gated menu (rename, delete); task list; "Add task" input at the bottom (Enter creates; Escape cancels).
- **`TaskPanel`** (shadcn `Sheet` on the right, opened by `?task=<id>`): title input (save on blur or Enter), description textarea (save on blur), priority select, assignee select (board members), due date, label toggles, comments with a composer, and the task's activity. Every field is read-only for VIEWERs. Emit `task:focus` when opened and `task:blur` when closed. A field shows the server value again after a `409`.
- **`PresenceAvatars`** in the header: stacked avatars with tooltips for everyone viewing the board, from `presence:update`.
- **Undo:** `src/lib/undoStack.ts` keeps up to 20 event ids per board in memory. A `keydown` listener on the board page handles `Ctrl+Z` / `Cmd+Z` when focus is not in an input, textarea or contenteditable: pop the newest id, `POST /api/events/:id/undo`, upsert the returned entity, toast "Undone"; on error toast the message.
- **Empty states and loading:** skeleton columns while the board loads; friendly empty states for no workspaces, no projects, no boards, no tasks; an `ErrorBoundary` around each page with a "Reload" button.

### 9.8 Command palette and activity feed

**`CommandPalette`:** shadcn `CommandDialog`, opened with `Ctrl+K` / `Cmd+K` anywhere. Input debounced by 200 ms; query `GET /api/search?q=` enabled when the trimmed query has at least 2 characters, with `placeholderData: keepPreviousData`. **Set `shouldFilter={false}` on `Command`** because the server already filtered; otherwise cmdk hides server results. Each result shows the title, the board name, and the snippet rendered by splitting on `[[[` / `]]]` into text and `<mark>` elements. Enter navigates to `/b/<boardId>?task=<taskId>`.

**`ActivityFeed`:** `useInfiniteQuery` over `GET /api/workspaces/:id/activity` with `getNextPageParam: (last) => last.nextCursor ?? undefined`; a "Load more" button; each line is `<actor> <describeActivity(item)>` with a relative time (`date-fns` `formatDistanceToNow`). Live items from `activity:new` are prepended to the first page with `setQueryData`. The task panel uses the same component with `GET /api/tasks/:id/activity`.

### 9.9 Visual design

Linear is the reference: dark by default, neutral greys, one accent colour, 13–14 px body text, dense lists, subtle borders instead of shadows, no gradients and no emoji in the UI. Columns are 288 px wide with a horizontally scrolling board. Cards have 8 px radius and 12 px padding. Every interactive element has a visible focus ring. Respect `prefers-reduced-motion` (no drop animation when set).

---

## 10. Testing

### 10.1 Where tests live

| Kind | Tool | Location | Database |
| --- | --- | --- | --- |
| Unit (pure functions) | Vitest | `packages/shared/src/**/*.test.ts`, `apps/server/src/**/*.test.ts` | None |
| API integration | Vitest + Supertest | `apps/server/src/**/*.int.test.ts` | `collabboard_test`, Redis db 1 |
| Socket integration | Vitest + `socket.io-client` | `apps/server/src/realtime/*.int.test.ts` | Same |
| End-to-end | Playwright | `apps/web/e2e/*.spec.ts` | `collabboard_e2e`, Redis db 2 |
| Load | `tsx` script | `apps/server/scripts/load-test.ts` | Development database |

### 10.2 Server test setup

**`apps/server/.env.test`** (committed):

```
NODE_ENV=test
DATABASE_URL=postgresql://collab:collab@localhost:5432/collabboard_test
DIRECT_URL=postgresql://collab:collab@localhost:5432/collabboard_test
REDIS_URL=redis://localhost:6379/1
JWT_SECRET=test-secret-test-secret-test-secret-123
BCRYPT_COST=4
LOG_LEVEL=silent
```

**`src/test/loadTestEnv.ts`:**

```ts
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';

/** Values from .env.test; real environment variables (CI) override them. */
export function loadTestEnv(): Record<string, string> {
  const file = parseEnv(readFileSync(path.resolve(process.cwd(), '.env.test'), 'utf8')) as Record<string, string>;
  const merged: Record<string, string> = { ...file };
  for (const key of Object.keys(file)) {
    const fromProcess = process.env[key];
    if (fromProcess !== undefined) merged[key] = fromProcess;
  }
  return merged;
}
```

**`vitest.config.ts`:**

```ts
import { defineConfig } from 'vitest/config';
import { loadTestEnv } from './src/test/loadTestEnv';

export default defineConfig({
  test: {
    environment: 'node',
    env: loadTestEnv(),
    globalSetup: ['./src/test/globalSetup.ts'],
    setupFiles: ['./src/test/setup.ts'],
    fileParallelism: false, // one shared test database
    testTimeout: 20_000,
    hookTimeout: 30_000,
    coverage: { provider: 'v8', include: ['src/**'], exclude: ['src/test/**', 'src/index.ts'] },
  },
});
```

- `globalSetup.ts`: `execSync('npx prisma migrate deploy', { stdio: 'inherit', env: { ...process.env, ...loadTestEnv() } })`.
- `setup.ts`: `beforeEach(resetDatabase)`; `afterAll` disconnects Prisma and Redis.
- `src/lib/resetDatabase.ts` (also used by the e2e reset route): **throws unless `env.NODE_ENV === 'test'`**; truncates every table in `public` except `_prisma_migrations` with `TRUNCATE ... RESTART IDENTITY CASCADE`; runs `redis.flushdb()` (only the test database number from `REDIS_URL`).

**`src/test/helpers.ts`:**

- `agent()` → `supertest.agent(createApp())` (keeps cookies between requests)
- `signUp(agent, overrides?)` → registers a unique user (`user-<n>@test.dev`) and returns the `UserDTO`
- `setupBoard()` → OWNER, ADMIN, MEMBER, VIEWER and an outsider, each with their own agent, plus a workspace, project, board with three columns and five tasks. Returns every id and agent. Most integration tests start with this.
- Factories in `factories.ts` insert rows directly with Prisma for speed; use the API whenever the behaviour under test is the API.

**Socket tests:** start `http.createServer(createApp())` on port 0 with `createIo` and `setIo`; get the `cb_at` cookie from a login response's `set-cookie` header; connect with `ioClient(url, { path: '/socket.io', transports: ['websocket'], extraHeaders: { cookie } })`. In `afterEach`, disconnect clients and `await io.close()`; also quit the adapter's Redis clients (`createIo` must return or expose them so tests can close them).

### 10.3 Coverage expectations

No headline percentage. What must be covered, with the tests listed in each section above: `packages/shared` (fractional keys, permissions, reducer, activity text) close to 100 %; auth (8.3), authorization (8.4), `runMutation` (8.5), positions (8.6), conflicts (8.7), real-time (8.9), replay (8.10), activity pagination (8.11), undo (8.12) and search scoping (8.13).

### 10.4 Web unit tests

The reducer lives in `packages/shared`, so most client logic is already unit-tested there. In `apps/web`, Vitest runs with `--passWithNoTests`; add tests for `ownVersions`, `undoStack` and the snippet highlighter.

### 10.5 End-to-end tests

**`apps/server/.env.e2e`** (committed): like `.env.test` but `NODE_ENV=test`, database `collabboard_e2e`, Redis db `2`, `E2E_RESET_ENABLED=true`, `APP_URL=http://localhost:5173`, `AUTH_LOGIN_LIMIT_PER_MIN=1000`.

**`apps/web/playwright.config.ts`:**

```ts
import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: 1, // tests reset the shared e2e database
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'list',
  globalSetup: './e2e/global-setup.ts', // prisma migrate deploy against collabboard_e2e
  use: { baseURL: 'http://localhost:5173', trace: 'retain-on-failure', video: 'retain-on-failure' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    {
      command: 'npm run dev:e2e -w @collabboard/server',
      cwd: '../..',
      url: 'http://localhost:5000/api/health',
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: 'npm run dev -w @collabboard/web',
      cwd: '../..',
      url: 'http://localhost:5173',
      reuseExistingServer: false,
      timeout: 60_000,
      env: { VITE_E2E: 'true' },
    },
  ],
});
```

Stop `npm run dev` before running the end-to-end tests (the ports are the same). The reset route exists only in the e2e server, so a stray development server can never be wiped.

**`e2e/helpers.ts`:**

```ts
import { expect, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test';

export async function resetAndSeed(request: APIRequestContext) {
  const res = await request.post('/api/test/reset', { data: {} });
  expect(res.ok()).toBeTruthy();
  return (await res.json()).data as DemoSeed;
}

export async function loginAs(context: BrowserContext, email: string) {
  const res = await context.request.post('/api/auth/login', { data: { email, password: 'password123' } });
  expect(res.ok()).toBeTruthy(); // the context's request shares cookies with its pages
}

export const columnEl = (page: Page, name: string) => page.getByTestId(`column-${name}`);
export const card = (page: Page, title: string) => page.locator(`[data-testid="task-card"][data-task-title="${title}"]`);

/** Keyboard drag: Space picks up, arrows move, Space drops. */
export async function keyboardMove(page: Page, title: string, keys: string[]) {
  await card(page, title).focus();
  await page.keyboard.press('Space');
  for (const key of keys) {
    await page.keyboard.press(key);
    await page.waitForTimeout(150);
  }
  await page.keyboard.press('Space');
}
```

`DemoSeed` is imported from the server's seed module types or redeclared in the helpers.

**Reference implementation — `e2e/conflict.spec.ts` (the signature test):**

```ts
import { expect, test } from '@playwright/test';
import { card, columnEl, keyboardMove, loginAs, resetAndSeed } from './helpers';

test('concurrent moves of the same task converge and the stale client sees a conflict', async ({ browser, request }) => {
  const seed = await resetAndSeed(request);
  const boardUrl = `/b/${seed.boardId}`;
  const title = 'Fix login redirect';

  const alice = await browser.newContext();
  const bob = await browser.newContext();
  await loginAs(alice, 'alice@demo.dev');
  await loginAs(bob, 'bob@demo.dev');
  const pa = await alice.newPage();
  const pb = await bob.newPage();
  await Promise.all([pa.goto(boardUrl), pb.goto(boardUrl)]);
  await expect(pa.getByTestId('sync-status')).toHaveText(/Synced/);
  await expect(pb.getByTestId('sync-status')).toHaveText(/Synced/);

  // Bob stops receiving events, so his view of the task goes stale.
  await pb.evaluate(() => window.__cb!.socket.disconnect());

  // Alice moves the task two columns right (To Do → Review).
  await keyboardMove(pa, title, ['ArrowRight', 'ArrowRight']);
  await expect(columnEl(pa, 'Review')).toContainText(title);

  // Bob, still on the old version, moves it one column right (To Do → In Progress).
  await keyboardMove(pb, title, ['ArrowRight']);
  await expect(pb.getByText('moved this task first')).toBeVisible();

  // Bob reconnects and replays the events he missed.
  await pb.evaluate(() => window.__cb!.socket.connect());
  await expect(pb.getByTestId('sync-status')).toHaveText(/Synced/);

  for (const page of [pa, pb]) {
    await expect(columnEl(page, 'Review')).toContainText(title);
    await expect(columnEl(page, 'In Progress')).not.toContainText(title);
  }
  await expect(card(pa, title)).toHaveCount(1);
  await expect(card(pb, title)).toHaveCount(1);

  // Both views survive a refresh unchanged.
  await pb.reload();
  await expect(columnEl(pb, 'Review')).toContainText(title);
});
```

**Other required end-to-end tests:**

1. `merge.spec.ts`: Bob disconnected; Alice edits the title, Bob edits the description of the same task; no conflict toast; after Bob reconnects both pages show both changes.
2. `dnd.spec.ts`: reorder within a column and move across columns (mouse: `page.mouse.move` with `{ steps: 10 }`), reload, order kept; a VIEWER cannot pick up a card.
3. `auth.spec.ts`: register, logout, login, `next` redirect, guest demo is read-only.
4. `realtime.spec.ts`: Alice creates a task and Bob sees it without reloading; presence shows both avatars.
5. `search.spec.ts`: `Ctrl+K`, type "login", Enter opens the task panel.

If keyboard dragging proves flaky in CI, switch the helper to mouse dragging; do not add sleeps longer than 300 ms, and do not retry inside the test.

### 10.6 Load test (`apps/server/scripts/load-test.ts`)

Run with the development stack up: `npm run load-test -w @collabboard/server -- --clients 20 --rate 5 --duration 60`.

1. **Setup** with Prisma directly (`src/seed/loadTest.ts`): a new workspace "Load test <timestamp>", `clients` users as MEMBERs, one board with 4 columns and 200 tasks.
2. **Auth without the login endpoint:** sign an access token per user with `signAccessToken` from `src/lib/tokens.ts` (15 minutes is longer than the run). Cookie header: `cb_at=<token>`.
3. **Clients:** each fetches the board over REST (with the cookie), keeps a local `BoardState` with the shared `normalizeBoard` and `applyEvent`, and connects with `socket.io-client` (`transports: ['websocket']`, `extraHeaders: { cookie }`), then `board:join`.
4. **Load:** every `1000 / rate` ms each client picks a random task and a random target column and index from its local state, sends `POST /api/tasks/:id/move` with a fresh `X-Client-Mutation-Id`, and stores `sentAt[mutationId] = performance.now()` in a map shared by all clients (same process, same clock).
5. **Measure:** when any client receives a `board:event` whose `clientMutationId` is in `sentAt` and whose actor is another user, record `now - sentAt` as one delivery-latency sample. Also record each HTTP response time and status.
6. **Report:** writes, `2xx`, `409`, other errors, events delivered, writes per second, delivery latency p50/p95/p99, HTTP latency p50/p95. Print a table and write JSON to `docs/results/load-<ISO date>.json`. Then copy the numbers, the command and the machine (CPU, RAM, OS) into `docs/results.md`.

`409`s are expected (clients move the same tasks); they show the conflict path working under load.

---

## 11. Docker and the local full stack

### 11.1 Development infrastructure (`docker-compose.dev.yml`)

```yaml
services:
  postgres:
    image: postgres:16
    environment:
      POSTGRES_USER: collab
      POSTGRES_PASSWORD: collab
      POSTGRES_DB: collabboard
    ports: ['5432:5432']
    volumes:
      - pgdata:/var/lib/postgresql/data
      - ./docker/postgres-init.sql:/docker-entrypoint-initdb.d/init.sql:ro
    healthcheck:
      test: ['CMD-SHELL', 'pg_isready -U collab -d collabboard']
      interval: 5s
      timeout: 3s
      retries: 10
  redis:
    image: redis:7
    ports: ['6379:6379']
    healthcheck:
      test: ['CMD', 'redis-cli', 'ping']
      interval: 5s
      timeout: 3s
      retries: 10
volumes:
  pgdata: {}
```

`docker/postgres-init.sql`:

```sql
CREATE DATABASE collabboard_test;
CREATE DATABASE collabboard_e2e;
```

The init script runs only when the volume is first created. If the volume already exists, run `docker compose -f docker-compose.dev.yml down -v` once (this deletes local data).

### 11.2 Production image (`Dockerfile`, repository root)

One image contains the bundled server and the built SPA. Express serves both when `SERVE_STATIC_DIR` is set.

```dockerfile
# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim AS base
WORKDIR /app
RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# All dependencies, for building
FROM base AS deps
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN npm ci

FROM deps AS build
COPY . .
RUN npx prisma generate --schema apps/server/prisma/schema.prisma
RUN npm run build -w @collabboard/web && npm run build -w @collabboard/server

# Production dependencies only, with the generated Prisma client
FROM base AS prod-deps
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN npm ci --omit=dev
COPY apps/server/prisma apps/server/prisma
RUN npx prisma generate --schema apps/server/prisma/schema.prisma

FROM base AS runtime
ENV NODE_ENV=production PORT=5000 SERVE_STATIC_DIR=/app/public
COPY --from=prod-deps --chown=node:node /app /app
COPY --from=build --chown=node:node /app/apps/server/dist /app/apps/server/dist
COPY --from=build --chown=node:node /app/apps/web/dist /app/public
USER node
EXPOSE 5000
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:5000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "apps/server/dist/index.js"]
```

`.dockerignore`: `node_modules`, `**/node_modules`, `**/dist`, `**/coverage`, `.git`, `**/.env`, `**/playwright-report`, `**/test-results`.

### 11.3 Full stack (`docker-compose.yml`)

```yaml
x-app-env: &app-env
  DATABASE_URL: postgresql://collab:collab@postgres:5432/collabboard
  DIRECT_URL: postgresql://collab:collab@postgres:5432/collabboard
  REDIS_URL: redis://redis:6379/0
  JWT_SECRET: ${JWT_SECRET:-local-compose-secret-change-me-0123456789}
  COOKIE_SECURE: 'false'
  APP_URL: http://localhost:8080
  DEMO_USER_EMAIL: guest@collabboard.dev

services:
  postgres:
    image: postgres:16
    environment: { POSTGRES_USER: collab, POSTGRES_PASSWORD: collab, POSTGRES_DB: collabboard }
    volumes: [pgdata:/var/lib/postgresql/data]
    ports: ['5433:5432'] # for seeding from the host; 5432 stays free for the dev database
    healthcheck:
      test: ['CMD-SHELL', 'pg_isready -U collab -d collabboard']
      interval: 5s
      timeout: 3s
      retries: 10
  redis:
    image: redis:7
    healthcheck:
      test: ['CMD', 'redis-cli', 'ping']
      interval: 5s
      timeout: 3s
      retries: 10
  migrate: # one-off: runs migrations, then exits
    image: collabboard:local
    build: .
    command: ['npx', 'prisma', 'migrate', 'deploy', '--schema', 'apps/server/prisma/schema.prisma']
    environment: *app-env
    depends_on:
      postgres: { condition: service_healthy }
    restart: 'no'
  app: # two instances prove that events cross instances through Redis
    image: collabboard:local
    environment: *app-env
    deploy: { replicas: 2 }
    depends_on:
      postgres: { condition: service_healthy }
      redis: { condition: service_healthy }
      migrate: { condition: service_completed_successfully }
  nginx:
    image: nginx:1.27-alpine
    ports: ['8080:80']
    volumes: ['./nginx/nginx.conf:/etc/nginx/conf.d/default.conf:ro']
    depends_on:
      app: { condition: service_healthy }
volumes:
  pgdata: {}
```

**`nginx/nginx.conf`:**

```nginx
upstream app {
  server app:5000; # Docker DNS returns every replica; Nginx balances between them
}

map $http_upgrade $connection_upgrade {
  default upgrade;
  ''      close;
}

server {
  listen 80;

  location / {
    proxy_pass http://app;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 75s;
    add_header X-Served-By $upstream_addr always;
  }
}
```

**Done when:** from a fresh clone, `docker compose up --build` brings everything up; `http://localhost:8080` loads; two browser windows connected to different instances (check `X-Served-By` in the network tab) see each other's moves live. Seed the demo data from your machine (the image has no dev tools): the compose `postgres` service also publishes `5433:5432`, so run `DATABASE_URL=postgresql://collab:collab@localhost:5433/collabboard DIRECT_URL=postgresql://collab:collab@localhost:5433/collabboard npm run seed:demo -w @collabboard/server` (PowerShell: set both with `$env:NAME='...'` first). Write this in the README.

---

## 12. Continuous integration (`.github/workflows/ci.yml`)

```yaml
name: CI

on:
  push:
    branches: [main]
  pull_request:

concurrency:
  group: ci-${{ github.ref }}
  cancel-in-progress: true

env:
  NODE_VERSION: 22

jobs:
  test:
    runs-on: ubuntu-latest
    services:
      postgres:
        image: postgres:16
        env: { POSTGRES_USER: collab, POSTGRES_PASSWORD: collab, POSTGRES_DB: collabboard_test }
        ports: ['5432:5432']
        options: >-
          --health-cmd "pg_isready -U collab" --health-interval 5s --health-timeout 3s --health-retries 10
      redis:
        image: redis:7
        ports: ['6379:6379']
        options: >-
          --health-cmd "redis-cli ping" --health-interval 5s --health-timeout 3s --health-retries 10
    env:
      DATABASE_URL: postgresql://collab:collab@localhost:5432/collabboard_test
      DIRECT_URL: postgresql://collab:collab@localhost:5432/collabboard_test
      REDIS_URL: redis://localhost:6379/1
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: '${{ env.NODE_VERSION }}', cache: npm }
      - run: npm ci
      - run: npx prisma generate --schema apps/server/prisma/schema.prisma
      - run: npm run lint
      - run: npm run typecheck
      - run: npm run test:coverage
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: coverage
          path: |
            apps/server/coverage
            packages/shared/coverage

  e2e:
    needs: test
    runs-on: ubuntu-latest
    services:
      postgres:
        image: postgres:16
        env: { POSTGRES_USER: collab, POSTGRES_PASSWORD: collab, POSTGRES_DB: collabboard_e2e }
        ports: ['5432:5432']
        options: >-
          --health-cmd "pg_isready -U collab" --health-interval 5s --health-timeout 3s --health-retries 10
      redis:
        image: redis:7
        ports: ['6379:6379']
        options: >-
          --health-cmd "redis-cli ping" --health-interval 5s --health-timeout 3s --health-retries 10
    env:
      CI: 'true'
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: '${{ env.NODE_VERSION }}', cache: npm }
      - run: npm ci
      - run: npx prisma generate --schema apps/server/prisma/schema.prisma
      - run: npx playwright install --with-deps chromium
        working-directory: apps/web
      - run: npm run test:e2e
      - uses: actions/upload-artifact@v4
        if: failure()
        with:
          name: playwright-report
          path: apps/web/playwright-report

  docker:
    needs: test
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: docker/setup-buildx-action@v3
      - uses: docker/build-push-action@v6
        with:
          context: .
          push: false
          tags: collabboard:ci
          cache-from: type=gha
          cache-to: type=gha,mode=max
```

`packages/shared` needs a `test:coverage` script (`vitest run --coverage`) for `npm run test:coverage` to cover it. The `.env.test` and `.env.e2e` files supply the remaining variables; CI only overrides the URLs.

After the first green run: protect `main` (require the `test`, `e2e` and `docker` checks), and from then on merge every step through a pull request. Add the CI badge to the README.

**`.github/workflows/migrate.yml`** (manual production migrations):

```yaml
name: Migrate production
on: workflow_dispatch
jobs:
  migrate:
    runs-on: ubuntu-latest
    environment: production
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22, cache: npm }
      - run: npm ci
      - run: npx prisma migrate deploy --schema apps/server/prisma/schema.prisma
        env:
          DATABASE_URL: ${{ secrets.PROD_DIRECT_URL }}
          DIRECT_URL: ${{ secrets.PROD_DIRECT_URL }}
```

---

## 13. Deployment

| Piece | Service | Notes |
| --- | --- | --- |
| App (API + Socket.IO + SPA) | Render Web Service, deployed from the `Dockerfile` | Free tier sleeps after inactivity: mention the cold start in the README. Health check path `/api/health` |
| PostgreSQL | Neon | `DATABASE_URL` = pooled URL with `?sslmode=require&pgbouncer=true&connection_limit=5`; `DIRECT_URL` = direct URL (migrations only) |
| Redis | Upstash | `REDIS_URL` = the `rediss://` URL; check the connection limit (the app opens 3 connections per instance: shared client, adapter pub, adapter sub) |
| Email (optional) | Resend free tier | `RESEND_API_KEY`, `EMAIL_FROM` from a verified domain; otherwise say in the README that invitation links are logged |
| Errors (optional) | Sentry free tier | `SENTRY_DSN`; initialise `@sentry/node` in `index.ts` only when set |

**One origin, so cookies stay `SameSite=Lax`.** The guide suggested Vercel for the web app. This spec serves the SPA from the same Render service instead: the browser sees one origin, cookies need no `SameSite=None`, and there is no CORS configuration. Record this in `docs/decisions.md`.

**Render environment:** `NODE_ENV=production`, `COOKIE_SECURE=true`, `APP_URL=https://<service>.onrender.com`, `JWT_SECRET` (generated, 48+ characters), `DATABASE_URL`, `DIRECT_URL`, `REDIS_URL`, `DEMO_USER_EMAIL=guest@collabboard.dev`, `LOG_LEVEL=info`.

**Order of a release:** CI green on `main` → run the "Migrate production" workflow → Render deploys the new image (auto-deploy on `main`, or manual).

**Demo data:** `npm run seed:demo -w @collabboard/server` runs an idempotent `scripts/seed-demo.ts` (upserts the demo users and workspace if missing) with `DATABASE_URL` pointing at the Neon direct URL. Run it once from your machine. The login page's "Try the demo" button signs in as the read-only guest.

---

## 14. Build plan

Do the steps in this order. Step numbers follow the build guide; Phase 0's Prisma setup (0.2) happens right after the monorepo exists (1.1).

Every step ends with the **standard checks**: `npm run lint`, `npm run typecheck` and `npm test` all pass. "Done when" lists only the extra checks.

### Step 0.1 — Docker development infrastructure

- **Build:** `git init`; `.gitignore` (node_modules, dist, coverage, `.env`, playwright-report, test-results); `docker-compose.dev.yml` and `docker/postgres-init.sql` (Section 11.1); `.env.example` with every variable from Section 5.4.
- **Done when:** `docker compose -f docker-compose.dev.yml up -d` shows both containers healthy; `docker compose -f docker-compose.dev.yml exec postgres psql -U collab -l` lists `collabboard`, `collabboard_test`, `collabboard_e2e`; `docker compose -f docker-compose.dev.yml exec redis redis-cli ping` prints `PONG`.
- **Commit:** `chore: add docker development infrastructure`

### Step 1.1 — Monorepo skeleton

- **Build:** root `package.json` (Section 5.1), `tsconfig.base.json`, `eslint.config.js`, `.prettierrc`; `packages/shared` with `src/index.ts` and `src/errors.ts`; `apps/server` with `env.ts`, `app.ts`, `index.ts`, logger, `AppError`, error handler, `requireJson`, `apiNotFound`, `GET /api/health`; `apps/web` with Vite, React, Tailwind v4, shadcn init, React Query provider, Router, a home page that calls `/api/health` and shows the result; Vitest in server and shared; copy this file to `docs/SPEC.md`; create empty `docs/decisions.md` and `docs/results.md`.
- **Tests:** `GET /api/health` returns `200 { status: 'ok' }`; unknown `/api/x` returns `404` JSON; `parseEnv` rejects a missing `DATABASE_URL`, a short `JWT_SECRET`, and treats empty strings as unset; a `POST` without JSON returns `415`.
- **Done when:** `npm run dev` starts both apps; `http://localhost:5173` shows "API: ok" through the Vite proxy; starting the server without `JWT_SECRET` prints the variable name and exits.
- **Commit:** `chore: scaffold monorepo with server, web and shared packages`

### Step 0.2 — Prisma setup

- **Build:** add `prisma` (dependency) and `@prisma/client` to the server; `prisma/schema.prisma` with only the generator and datasource; `src/lib/prisma.ts`; `GET /api/ready` checking Postgres and Redis (`src/lib/redis.ts`).
- **Done when:** `npx prisma validate` passes; `GET /api/ready` returns `200`; with Redis stopped it returns `503`.
- **Commit:** `chore(server): add prisma and redis clients`

### Step 1.2 — ERD

- **Build:** `docs/schema.dbml` describing every table of Section 6.2 in DBML (for dbdiagram.io), and the delete behaviour table (Section 6.4) in `docs/decisions.md`.
- **Done when:** the developer has pasted the DBML into dbdiagram.io, exported `docs/erd.png`, and approved it. **Stop and wait for the developer here.**
- **Commit:** `docs: add entity relationship diagram`

### Step 1.3 — Schema, migrations, seed

- **Build:** the full schema (Section 6.2); migration `init`; migration `search_trigger_and_collation` (Section 6.3); the drift check; `packages/shared/src/fractional.ts` (needed by the seed, Section 7.1) with its tests; `src/seed/demo.ts` and `prisma/seed.ts` (Section 6.5).
- **Tests:** fractional key tests (Section 7.1); a database test that inserts tasks with positions `"a"`, `"B"`, `"a0V"` and reads them with `ORDER BY position COLLATE "C"` in JavaScript sort order; a test that the trigger fills `search` on insert and on title update.
- **Done when:** `npm run db:migrate` reports no pending changes after migration 2; `npm run db:seed` creates the demo data; `SELECT title FROM "Task" WHERE search @@ websearch_to_tsquery('english','login');` returns "Fix login redirect".
- **Commit:** `feat(db): add schema, search trigger, collation and demo seed`

### Step 1.4 — Authentication (server)

- **Build:** Section 8.3 completely, `requireAuth`, `rateLimit` (Section 8.15), `src/lib/http.ts`, `types/express.d.ts`; shared `schemas/auth.ts`, `dto.ts`.
- **Tests:** every test listed in Section 8.3.
- **Done when:** `curl -i` through register → me → refresh → logout shows the cookies with the right `Path`, `HttpOnly` and `SameSite` attributes.
- **Commit:** `feat(auth): add register, login, refresh rotation and logout`

### Step 1.5 — Authentication (web)

- **Build:** `api.ts` (Section 9.2), `queryClient.ts`, `queryKeys.ts`, `useMe`, `RequireAuth`, login and register pages (shadcn form controls, inline validation errors from the shared Zod schemas), logout in a user menu, the session-expired handler, `next` redirects.
- **Done when:** in the browser: register, reload (still signed in), wait or manually delete the `cb_at` cookie and click something (silent refresh works), logout (redirected to `/login`).
- **Commit:** `feat(web): add login, register and session handling`

### Step 2.1 — Authorization and mutation foundations

- **Build:** shared `permissions.ts` (Section 7.2), `events.ts` (7.5), `activity.ts` (7.7); `authz/resolvers.ts` and `authorize` (8.4); `runMutation` (8.5); `realtime/emit.ts` with no-op behaviour when `io` is unset; `activity.dto.ts` with `toActivityItem`.
- **Tests:** permission table test; `describeActivity` tests; `runMutation` tests from Section 8.5 (use a temporary test-only service that creates a task, or wait and add them in Step 2.5 if no board service exists yet; do not skip them).
- **Commit:** `feat(server): add RBAC middleware and transactional mutation helper`

### Step 2.2 — Workspaces slice

- **Build:** workspace endpoints (list, create, get, rename, delete, transfer) per Section 8.8; web: sidebar layout, workspace switcher, create-workspace dialog, `/` redirect, `/w/:id` page skeleton, `useRole`.
- **Tests:** create makes the caller OWNER; outsider gets `404`; MEMBER rename gets `403`; ADMIN delete gets `403`; transfer makes the target OWNER and the caller ADMIN.
- **Commit:** `feat(workspaces): add workspace CRUD and ownership transfer`

### Step 2.3 — Members and invitations slice

- **Build:** members and invitation endpoints (Sections 8.4, 8.8, 8.14), `email.ts`; web: settings page with Members and Invitations tabs, invite dialog showing `devLink` in development, `/invite/:token` page.
- **Tests:** invite → accept with the right email works; wrong email → `403 INVITE_EMAIL_MISMATCH`; expired or revoked token → `404`; ADMIN cannot demote or remove the OWNER; OWNER cannot leave; MEMBER can leave; removing a member unassigns their tasks.
- **Commit:** `feat(members): add roles, invitations and member management`

### Step 2.4 — Projects and boards slice

- **Build:** project and board endpoints; `GET /api/boards/:id` returning `BoardDTO`; shared `board/state.ts` (Section 7.6) with tests; web: projects and boards on the workspace home, create dialogs, a read-only board page that renders columns and cards from `useBoard`.
- **Tests:** board read returns columns and tasks sorted with `comparePosition`, excludes deleted tasks, and includes `seq`, labels and members; reducer tests (Section 7.6).
- **Commit:** `feat(boards): add projects, boards and board view`

### Step 2.5 — Task, comment and label slices

- **Build:** column create/rename/delete; task create, get, update (plain version check for now; field merge comes in 4.4), delete; comments; labels and task labels; web: add-task input, task panel (Section 9.7) with all fields, comments, labels manager in settings.
- **Tests:** every write creates exactly one `ActivityEvent` in the same transaction (force an error after the write and assert nothing was saved); VIEWER `403` on task create; comment delete rules; label from another workspace rejected; the `runMutation` tests if they were deferred.
- **Commit:** `feat(tasks): add tasks, comments and labels`

### Step 3.1 — Fractional keys review

- **Build:** nothing new if Step 1.3 already added `fractional.ts`. Make sure every test in Section 7.1 exists, including the property test, and add `keysAfter` usage for board creation.
- **Commit:** `test(shared): complete fractional key tests` (skip if nothing changed)

### Step 3.2 — Move endpoints

- **Build:** `tasks.position.ts` and `columns.position.ts` (Section 8.6); `POST /api/tasks/:id/move` and `POST /api/columns/:id/move` with the version check (plain equality for now).
- **Tests:** Section 8.6 tests; a move updates `columnId`, `position` and `version` and writes one event, all in one transaction.
- **Commit:** `feat(tasks): add server-computed moves for tasks and columns`

### Step 3.3 — Drag-and-drop with optimistic updates

- **Build:** `Board.tsx`, `ColumnView`, `TaskCard`, `DragOverlay`, sensors, collision detection, announcements (Section 9.6); `useMoveTask`, `useMoveColumn` with optimistic updates, scope, `ownVersions` (Section 9.5).
- **Done when:** in the browser, move cards within and across columns and reorder columns with the mouse and with the keyboard only; refresh and the order is unchanged; a VIEWER cannot drag; with the server stopped, a move rolls back with a toast.
- **Commit:** `feat(web): add drag-and-drop board with optimistic moves`

### Step 4.1 — Socket.IO server

- **Build:** `realtime/io.ts` (Section 8.9), Redis adapter, `rooms.ts`, wiring in `index.ts`, room changes on member add and remove; `presence.ts` stub methods that only broadcast viewers (editing comes in 4.5).
- **Tests:** Section 8.9 tests.
- **Commit:** `feat(realtime): add authenticated socket server with room authorization`

### Step 4.2 — Events and replay

- **Build:** confirm every board mutation emits after commit (already in `runMutation`); `GET /api/boards/:id/events` (Section 8.10).
- **Tests:** Section 8.10 tests; emitted events equal replayed events (compare the JSON).
- **Commit:** `feat(realtime): add per-board event sequence and replay endpoint`

### Step 4.3 — Client sync

- **Build:** `socket.ts`, `useBoardSync` (Section 9.4), `SyncIndicator`, `useWorkspaceEvents` in the layout, socket connect and disconnect with the session.
- **Done when:** two browsers (one normal, one private window, different users) on the same board see each other's moves, creates, edits and deletes without reloading; stopping the server shows "Reconnecting…", restarting shows "Synced" and missed changes appear.
- **Commit:** `feat(web): add real-time board sync with gap detection and replay`

### Step 4.4 — Conflicts and field-level merge

- **Build:** `conflicts.ts` and the update/move cores (Section 8.7); `useUpdateTask` and the conflict toasts (Section 9.5).
- **Tests:** Section 8.7 tests.
- **Done when:** start the web app with `VITE_E2E=true` (PowerShell: `$env:VITE_E2E='true'; npm run dev -w @collabboard/web`), open the board in two browsers, run `window.__cb.socket.disconnect()` in one console, then edit the same task in both: different fields merge, the same field shows the conflict toast. (DevTools "Offline" mode does not close an already-open WebSocket, so use the console command.)
- **Commit:** `feat(tasks): add versioned writes with field-level merge`

### Step 4.5 — Presence

- **Build:** full `presence.ts` (Section 8.10), `usePresence`, `PresenceAvatars`, "is editing" on cards, `task:focus` and `task:blur` from the panel.
- **Done when:** avatars appear and disappear as tabs open and close; killing a tab removes its avatar within 45 seconds.
- **Commit:** `feat(realtime): add board presence and editing indicators`

### Step 4.6 — Proof: end-to-end tests and load test

- **Build:** Playwright config, global setup, helpers, `POST /api/test/reset`, `conflict.spec.ts`, `merge.spec.ts`, `realtime.spec.ts` (Section 10.5); `scripts/load-test.ts` and `src/seed/loadTest.ts` (Section 10.6).
- **Done when:** `npm run test:e2e` passes three times in a row; the load test has run and `docs/results.md` contains its numbers, the command and the machine.
- **Commit:** `test: add multi-browser conflict tests and load test`

### Step 5.1 — Activity feed

- **Build:** activity endpoints with cursor pagination (Section 8.11); `ActivityFeed` on the workspace page and in the task panel, live updates (Section 9.8).
- **Tests:** Section 8.11 tests.
- **Commit:** `feat(activity): add paginated live activity feed`

### Step 5.2 — Undo

- **Build:** `POST /api/events/:id/undo` (Section 8.12), `positionNear`, `undoStack.ts`, the keyboard shortcut.
- **Tests:** Section 8.12 tests.
- **Commit:** `feat(undo): add undo for task edits, moves, creates and deletes`

### Step 5.3 — Search

- **Build:** `GET /api/search` (Section 8.13), `CommandPalette` (Section 9.8), `scripts/seed-search.ts`.
- **Tests:** Section 8.13 tests; `search.spec.ts`.
- **Done when:** the two `EXPLAIN ANALYZE` timings are in `docs/results.md`.
- **Commit:** `feat(search): add scoped full-text search and command palette`

### Step 5.4 — Remaining UI

- **Build:** settings tabs complete (general, members, invitations, labels, danger zone with transfer and delete confirmations), empty states, skeletons, error boundaries, 404 page, `dnd.spec.ts` and `auth.spec.ts`, Resend email when configured.
- **Done when:** a full manual pass as each role finds no button that leads to a `403`.
- **Commit:** `feat(web): complete settings, empty states and error handling`

### Step 6.1 — Docker image and Compose

- **Build:** `Dockerfile`, `.dockerignore`, `docker-compose.yml`, `nginx/nginx.conf` (Section 11).
- **Done when:** the Section 11.3 checks pass from a fresh clone in a new folder.
- **Commit:** `build: add production image and compose stack with two app instances`

### Step 6.2 — CI

- **Build:** `.github/workflows/ci.yml` and `migrate.yml` (Section 12); push to GitHub.
- **Done when:** all three jobs are green on GitHub; `main` is protected.
- **Commit:** `ci: add lint, typecheck, test, e2e and docker build workflow`

### Step 6.3 — Deploy

- **Build:** Neon, Upstash and Render set up as in Section 13 (the developer creates the accounts and enters the secrets; the agent writes the instructions and the scripts); `scripts/seed-demo.ts`; optional Sentry.
- **Done when:** the live URL works, the guest demo is read-only, and two browsers see each other's moves on the live site.
- **Commit:** `chore: add production seeding and deployment notes`

### Step 6.4 — README

- **Build:** the README from Section 16.2, with a GIF of two windows editing the same board, the architecture diagram, the "Hard problems" section, and the measured numbers from `docs/results.md`.
- **Commit:** `docs: write README`

---

## 15. Known pitfalls

Read this list before every step.

1. **Express 5:** `req.query` is read-only (parse it in the handler); wildcard routes use `/{*splat}` or a RegExp; async errors reach the error handler automatically, so do not add `express-async-errors`.
2. **Invalid UUIDs:** Prisma throws on a malformed UUID in a `@db.Uuid` filter. Resolvers check the format first; the error handler maps `P2023` to `404`.
3. **Never emit inside a transaction.** Only `runMutation` emits, and only after commit.
4. **Interactive transactions:** `runMutation` sets `timeout: 15_000`. With Neon's pooler, the pooled URL needs `pgbouncer=true`.
5. **Never sort positions with `localeCompare`** or Prisma `orderBy: { position }`. Use `comparePosition` or raw SQL with `COLLATE "C"`.
6. **Socket.IO:** an auth rejection disables automatic reconnection; `socket.ts` handles it. The Vite proxy needs `ws: true` for `/socket.io`.
7. **Same origin only:** the web app calls `/api/...`, never `http://localhost:5000`.
8. **Board query:** `staleTime: Infinity` and no refetch on focus; the socket keeps it fresh.
9. **dnd-kit IDs:** prefixed (`task:`, `column:`) so tasks and columns never collide.
10. **Board writes are serial per tab** (`scope`), and the base version is read when the request is sent (`ownVersions`).
11. **cmdk filters on its own:** set `shouldFilter={false}` for server results.
12. **Dates:** Prisma returns `Date`; DTO mappers convert to ISO strings. JSON payloads must not contain `Date` objects.
13. **`noUncheckedIndexedAccess`:** array and record lookups return `T | undefined`; handle it instead of adding `!` everywhere (the reference code uses `!` only where the value was just checked).
14. **Search snippets:** markers `[[[` and `]]]`, rendered with React. Never `dangerouslySetInnerHTML`.
15. **Writes without a body:** still send `{}` with `Content-Type: application/json`, or `requireJson` returns `415`.
16. **ESM:** use `import.meta.url` or `process.cwd()`, not `__dirname`, in server code.
17. **Tests share one database:** `fileParallelism: false`, `resetDatabase` before each test, unique emails per test.
18. **Playwright and the dev server use the same ports:** stop `npm run dev` before `npm run test:e2e`.
19. **Upstash and Neon free tiers have connection limits:** keep `connection_limit` low and do not create Redis clients per request.
20. **`docker/postgres-init.sql` runs only on a new volume.**

---

## 16. Decisions log and README

### 16.1 Seed for `docs/decisions.md`

Write one short paragraph for each (what, why, what was given up):

1. Shallow routes with the workspace derived from the resource (prevents cross-workspace access bugs)
2. `404` instead of `403` for non-members
3. One row lock per board (`Board.seq`) to serialize writes, order events and keep positions unique
4. Conflict detection from the activity log instead of per-field version columns
5. Same-field rule for both edits and moves; label changes exempt
6. String fractional keys with the `C` collation; server-computed positions from neighbour ids (`prevId`/`nextId`)
7. Soft delete for tasks only
8. Exactly one owner per workspace; transfer instead of multiple owners
9. Opaque, hashed, rotating refresh tokens with family revocation; the 10-second race window
10. Refresh cookie path `/api/auth` instead of `/api/auth/refresh`
11. Search trigger instead of a generated column
12. Events emitted only after commit; replay from the same rows
13. Board reducer in the shared package, reused by the client and the load test
14. WebSocket-only transport (no sticky sessions needed)
15. One deployed origin serving the SPA and the API (no cross-site cookies, no CORS)
16. Anything that turned out differently from this spec, with the reason

### 16.2 README outline

1. Name and one-line pitch: "A real-time Kanban workspace where simultaneous edits never silently overwrite each other."
2. GIF: two windows editing the same board, one getting a conflict toast
3. Live demo link, "Try the demo" (read-only guest), and the cold-start note
4. Features list (short)
5. Architecture diagram (Section 2.1) and the write lifecycle in five lines
6. **Hard problems**, one short paragraph each with links to the code: ordered events with one lock per board; versioned writes with field-level merge and `409`s; replay after reconnect; string fractional keys; socket room authorization; refresh token rotation with reuse detection
7. **Measured numbers** from `docs/results.md`: sync latency p50/p95 under load, `409` count, search time before and after the GIN index, number of tests
8. Tech stack
9. Run locally: `docker compose up --build` for the full stack; `npm run db:up && npm install && npm run db:migrate && npm run db:seed && npm run dev` for development
10. Tests: `npm test`, `npm run test:e2e`, the load test command
11. Trade-offs and next steps: CRDTs for rich-text descriptions, key rebalancing, horizontal scaling tests beyond two instances, per-board write throughput limits

Every number in the README must come from `docs/results.md`.

---

## 17. Prompt templates for driving the agent

Use one agent conversation per step where possible, so earlier steps do not crowd its context. Make sure `docs/SPEC.md` is in the repository.

**Start a step:**

> Read `docs/SPEC.md` Section 0 (rules), Section 15 (pitfalls), and the sections referenced by Step X.Y in Section 14. Then implement Step X.Y exactly as specified. Use the reference implementations as given. Do not start any other step. When you finish, run `npm run lint`, `npm run typecheck`, `npm test` and the step's "Done when" checks, fix anything that fails, and report: files changed, commands and results, open questions, and a commit message.

**When it gets stuck:**

> Stop changing code. Show me the exact error output, the file and line, what you expected, and two hypotheses for the cause. Check the installed package's type definitions before proposing a fix.

**When it wants to deviate from the spec:**

> Do not change the contract yet. Explain what in `docs/SPEC.md` does not work, show the evidence, propose the smallest change, and wait for my approval. If I approve, update `docs/SPEC.md` and `docs/decisions.md` in the same commit.

**Review before you commit (developer checklist):**

- Did it follow the contract (names, routes, response shapes, error codes)?
- Are there tests for every behaviour the step lists, and do they test behaviour rather than implementation details?
- Any `any`, `.skip`, `.only`, disabled lint rules, or `console.log` left behind?
- Any write outside `runMutation`, or any emit inside a transaction?
- Can you explain every line of the hard parts in your own words?
