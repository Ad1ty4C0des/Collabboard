# Decisions

One entry per major choice: what was decided and why.

## Server setup (Step 0.2)

### Prisma query logging via `LOG_LEVEL=debug` and structured `pino` events

- **What:** `LOG_LEVEL=debug` is the default in `.env.example` (and local `.env`), while `.env.test` keeps `LOG_LEVEL=silent` and production defaults to `LOG_LEVEL=info`. Prisma uses `emit: 'event'` (`warn`, `error`, plus `query` only when `LOG_LEVEL` is `debug` or `trace`) and forwards events through `pino` (`logger.debug` with `query`, `params`, and `durationMs`).
- **Why:** Controlling query logging via `LOG_LEVEL` instead of `NODE_ENV` keeps [SPEC Section 8.1](SPEC.md#L1545) intact while still showing SQL and query durations during local development. Routing Prisma logs through `pino` avoids unstructured plain-text stdout and ensures every log line carries JSON structure and respects log-level filtering.
- **Trade-off:** Setting `LOG_LEVEL=debug` locally also enables any other `logger.debug` calls in development, so production deployments must explicitly keep `LOG_LEVEL=info` to avoid query-event FFI overhead and logging query parameters.

### Lazy Redis connection (`lazyConnect: true`)

- **What:** `createRedis()` configures `ioredis` with `lazyConnect: true`, matching `PrismaClient`'s default lazy connection behaviour.
- **Why:** Importing `createApp()` (for example in unit tests that only exercise `/api/health` or middleware) should not eagerly open network sockets to Redis or Postgres. Connections are opened on demand when the first command or `/api/ready` runs, so unit tests run cleanly even without Docker services up.
- **Trade-off:** Startup succeeds even if Redis is temporarily down; `/api/ready` is relied on to report readiness (`503`) until Redis becomes reachable.

## Data model (Step 1.2)

The ERD is in [`schema.dbml`](schema.dbml) (paste it into dbdiagram.io) and [`erd.png`](erd.png).

### Delete behaviour

| Deleted        | Effect                                                                                                                                         |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Workspace      | Cascades to members, invitations, projects, boards, columns, tasks, labels, activity                                                           |
| Project        | Cascades to its boards and everything under them                                                                                               |
| Board          | Cascades to columns, tasks, activity events of that board                                                                                      |
| Column         | Allowed only when it has no non-deleted tasks (`422 COLUMN_NOT_EMPTY`); soft-deleted tasks in it are then removed by cascade                   |
| Task           | Soft delete: `deletedAt = now()`, `version + 1`. Hidden from every read                                                                        |
| Member removed | Membership row deleted; their tasks in that workspace get `assigneeId = null` (no version bump, clients refetch the board on `member.removed`) |
| User           | Not supported in the API                                                                                                                       |

Every foreign key cascades except `Task.assigneeId`, which is `SET NULL`: a task should outlive the person it was assigned to, but not the workspace it belongs to.

### Soft delete for tasks, hard delete for everything else

Tasks are the only rows that undo has to bring back, and the activity log keeps pointing at them by `entityId`. A soft delete keeps the row so undo can clear `deletedAt` through the normal versioned write path. Nothing else is undoable, so nothing else pays the cost of filtering `deletedAt IS NULL` on every read.

### Positions are `TEXT` fractional keys, not floats

A float midpoint runs out of precision after roughly 50 inserts into the same gap, and two tasks end up with the same position. String keys can always grow longer, so there is always room between two neighbours. The column uses `COLLATE "C"` so Postgres compares byte by byte, exactly like JavaScript's `<`; the default `en_US` collation would sort `"a"` before `"B"` and disagree with the client. Two clients can still generate the same key for the same gap, so every ordering adds `id` as a tie-breaker.

### `version` on `Task` and `Column`

Both start at 1 and increase on every write. Writes send the version the client last saw and the server updates `WHERE id = $1 AND version = $2`; zero rows updated means someone else changed it first, and the API answers `409`. This is optimistic concurrency: no row locks are held while a user is dragging.

### Denormalized `workspaceId` and `boardId`

`Board.workspaceId`, `Task.workspaceId` and `Task.boardId` can be derived through joins, but they never change (tasks cannot move between boards). Storing them lets authorization find a resource's workspace in one lookup, and lets search filter by workspace without joining through boards and projects.

## Authentication (Step 1.4)

### Opaque, stateful refresh tokens with rotating families

- **What:** Access tokens are stateless 15-minute HS256 JWTs carrying `sub` and `jti` (revoked `jti`s live in Redis until expiry on logout). Refresh tokens are 32-byte opaque random values stored as SHA-256 hashes in `RefreshToken`, grouped by `familyId`, and rotated on every refresh.
- **Why:** Access tokens stay fast to verify without a DB lookup on every request, while hashed opaque refresh tokens enable indexed lookup, rotation, and whole-family revocation on reuse. The refresh cookie uses `Path=/api/auth` (instead of `/api/auth/refresh`) so `/api/auth/logout` can read and revoke its family while keeping the cookie off every other API endpoint.

### 10-second `REFRESH_RACE` grace window

- **What:** If a rotated refresh token (with `replacedById` set) is presented again within 10 seconds of `revokedAt`, the server returns `409 REFRESH_RACE` without clearing cookies or revoking the token family. After 10 seconds, reuse revokes the entire family and returns `401`.
- **Why:** When two browser tabs refresh an expired access token at the same moment, one tab finishes first and writes the new cookie to the browser; the second tab receives `409` and retries cleanly instead of kicking the user out.
- **Trade-off (accepted):** A stolen refresh token replayed within 10 seconds of a legitimate rotation is not detected as reuse. This narrow window is accepted because false-positive logouts across normal multi-tab browsing happen far more often, and any replay after 10 seconds still kills the entire session family.
