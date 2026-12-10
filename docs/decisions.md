# Architecture Decisions

## 1. Prisma query logging via `LOG_LEVEL=debug` and structured `pino` events

- **What:** `LOG_LEVEL=debug` is the default in `.env.example` (and local `.env`), while `.env.test` keeps `LOG_LEVEL=silent` and production defaults to `LOG_LEVEL=info`. Prisma uses `emit: 'event'` (`warn`, `error`, plus `query` only when `LOG_LEVEL` is `debug` or `trace`) and forwards events through `pino` (`logger.debug` with `query`, `params`, and `durationMs`).
- **Why:** Controlling query logging via `LOG_LEVEL` instead of `NODE_ENV` keeps [SPEC Section 8.1](SPEC.md#L1545) intact while still showing SQL and query durations during local development. Routing Prisma logs through `pino` avoids unstructured plain-text stdout and ensures every log line carries JSON structure and respects log-level filtering.
- **Trade-off:** Setting `LOG_LEVEL=debug` locally also enables any other `logger.debug` calls in development, so production deployments must explicitly keep `LOG_LEVEL=info` to avoid query-event FFI overhead and logging query parameters.

## 2. Lazy Redis connection (`lazyConnect: true`)

- **What:** `createRedis()` configures `ioredis` with `lazyConnect: true`, matching `PrismaClient`'s default lazy connection behaviour.
- **Why:** Importing `createApp()` (for example in unit tests that only exercise `/api/health` or middleware) should not eagerly open network sockets to Redis or Postgres. Connections are opened on demand when the first command or `/api/ready` runs, so unit tests run cleanly even without Docker services up.
- **Trade-off:** Startup succeeds even if Redis is temporarily down; `/api/ready` is relied on to report readiness (`503`) until Redis becomes reachable.
