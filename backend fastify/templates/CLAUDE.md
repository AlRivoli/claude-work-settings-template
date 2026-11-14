# Backend — Node.js + TypeScript + Fastify

Inherits the global rules in ~/.claude/CLAUDE.md. This file adds stack conventions only.

## Working with an existing production codebase (read first)
- This is live software. Adapt to the CURRENT layout and conventions; do NOT restructure working code to match this file.
- The structure below describes a standard layered layout as a reference. If real folder/file names differ, follow the real ones.
- Prefer the smallest safe change. When touching production code, preserve existing public contracts (routes, DTOs, DB schema) unless a change is explicitly requested.
- If existing code violates a rule here, don't mass-refactor it; note it and improve incrementally within the change you're already making.

## Stack
- Node.js LTS, TypeScript in strict mode.
- HTTP: Fastify.
- Validation & types: Zod as the single source of truth.
- ORM: TypeORM (migrations only; never `synchronize` on shared/prod DBs).
- Tests: Vitest.

## Structure — standard layered layout (adapt to the real one)
- src/routes/       — route definitions, group by resource
- src/controllers/  — request handlers: orchestration only (optional; some apps inline handlers in routes)
- src/services/     — business logic, framework-agnostic
- src/entities/     — TypeORM entities
- src/schemas/      — Zod schemas (request/response DTOs)
- src/plugins/      — cross-cutting Fastify plugins (auth, db, error handler)
- src/middlewares/ or src/hooks/ — cross-cutting request logic
- src/migrations/
- src/config/       — env/config loading and validation
- src/utils/        — shared helpers
- src/types/        — shared types

## Commands (verify against package.json)
- Dev: npm run dev · Build: npm run build · Test: npm run test
- Typecheck: npm run typecheck · Lint: npm run lint
- Migrations: npm run migration:generate · npm run migration:run

## Layering rules
- Flow of a request: route → (controller) → service → repository/entity.
- Routes/controllers orchestrate only: validate input → call a service → shape the response. No business logic in the HTTP layer.
- Business logic lives in services and is framework-agnostic (no `reply`/`request` inside services).
- Don't let layers leak upward: HTTP concerns stay in routes/controllers, persistence concerns stay in the repository/entity layer.

## Fastify
- Validate EVERY route with a schema; never trust body/query/params unvalidated.
- Fastify validates via JSON Schema, not Zod directly: wire Zod into the validation pipeline with a type provider (e.g. fastify-type-provider-zod) or compile the Zod schema to JSON Schema — so the schema actually runs at runtime and types stay inferred. Match whatever the repo already uses.
- Register cross-cutting concerns (auth, error handling, db) as plugins.
- One central error handler maps errors to safe HTTP responses. Never leak stack traces, SQL, or internal messages to the client.

## Zod = single source of truth
- Define the schema once; derive the TS type with z.infer. Don't keep a separate interface that can drift.
- Parse input at the boundary; validate output DTOs so PII/internal fields never leak by accident.
- Use .strict() on request bodies to reject unknown keys unless there's a reason not to.

## TypeORM
- Schema changes go through migrations, never `synchronize` on shared/prod DBs.
- Repository / query-builder with parameters only; never concatenate user input into SQL.
- Select only the columns/relations you use (time and space).
- Keep entities free of business logic.

## Testing (Vitest)
- Test behavior and edge cases, not implementation details.
- Always cover the unhappy paths: validation rejections, authz denials, error branches — not just the happy path.
- Fast unit tests on services; integration tests for DB/route wiring (prefer `fastify.inject()` over a live port).
- When fixing a bug in production code, add a regression test that fails before the fix.

## Security baseline (first-class)
- All external input is hostile — validated by Zod at every boundary.
- Authorization on every non-public route: check that THIS user may perform THIS action on THIS resource, not just that they are logged in.
- Secrets only from env/secret manager; never hardcoded, logged, or returned.
- Security headers (@fastify/helmet), strict CORS allowlist, rate limiting on public/auth endpoints.
- Client-facing errors are generic; details go to server logs only.
- Log security events (auth/authz failures); never log secrets or PII.

## GDPR & NIS2 (principles — full review runs via the nis2-review skill / security-reviewer subagent)
- Minimize PII; justify each personal field; encrypt in transit and at rest; support erasure/export.
- Logs record access to personal data, never the data itself.
- Treat this as an important-entity component: pinned/audited dependencies, documented security decisions, incident-relevant events logged.
- Flag any change touching auth, crypto, PII, or external boundaries as SECURITY-RELEVANT.

## Pointers (procedural → skills, kept out of context until needed)
- New/altered endpoint → secure-endpoint skill
- New/altered DB schema → typeorm-migration skill
- Generic vulnerability review → built-in /security-review
- GDPR / NIS2 compliance review of a change → nis2-review skill, or the security-reviewer subagent (read-only)
