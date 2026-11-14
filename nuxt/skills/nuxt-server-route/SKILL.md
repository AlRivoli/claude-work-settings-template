---
name: nuxt-server-route
description: Create or modify a Nuxt server route the secure way — a Nitro/h3 event handler under server/api -> Zod validation -> authentication -> authorization -> server-side service -> typed response -> createError handling. Use whenever adding, changing, or reviewing anything in server/api, server/routes, server middleware, or a Nitro handler in a Nuxt project.
---

# Secure Nuxt server route (Nitro / h3)

Nuxt's backend is Nitro: event handlers in `server/api/**` and `server/routes/**`, with
`server/middleware/**` for cross-cutting logic and `server/utils/**` for shared server code.
Adapt to the repo's real layout; don't restructure working code.

## Required flow for every handler
1. **Validate input** — never trust `body`, `query`, or route params. Use h3's validated readers
   with a Zod schema:
   - `await readValidatedBody(event, schema.parse)`
   - `await getValidatedQuery(event, schema.parse)`
   - `await getValidatedRouterParams(event, schema.parse)`
   Define the schema once and derive the type with `z.infer` — no parallel interface that can drift.
   Use `.strict()` on bodies to reject unknown keys.
2. **Authenticate** — is this route public by design? If not, require an authenticated principal
   first (session util / `getUserSession` / your auth middleware) before anything else.
3. **Authorize** — check that THIS user may perform THIS action on THIS resource. Never trust a
   client-supplied id without an ownership/role check (prevent IDOR). "Logged in" is not "allowed".
4. **Delegate** — the handler orchestrates only; put business logic in `server/utils` / a service
   layer, framework-agnostic. No DB access inlined in the handler.
5. **Shape output** — return only what the client needs; validate the response DTO with Zod so
   internal or PII fields can't leak. Remember the response is serialized to the client and, on
   SSR, embedded in the HTML payload.
6. **Errors** — throw `createError({ statusCode, statusMessage })` with safe, generic messages.
   Never leak stack traces, SQL, or internal detail. Log the real cause server-side only.

## Secrets & config
- Server-only secrets live in `runtimeConfig` (read with `useRuntimeConfig(event)`), fed by env
  (`NUXT_*`). NEVER put a secret under `runtimeConfig.public` / `NUXT_PUBLIC_*` — that ships to the
  browser. API keys, DB URLs, tokens stay server-side.
- Never log, echo, or return secrets or PII.

## Cross-cutting (confirm, don't re-add blindly)
- Rate limiting and security headers (e.g. nitro `routeRules`, `nuxt-security` if the repo uses it)
  on public and auth endpoints; strict CORS allowlist. Set caching/`routeRules` deliberately.

## Tests (Vitest / @nuxt/test-utils)
Cover, at minimum: happy path returns the expected typed response; invalid input is rejected;
unauthenticated request is denied; authenticated-but-unauthorized (wrong owner/role) is denied;
the error branch returns a generic, non-leaking message.

## Escalate
- Generic vulnerability concerns → built-in /security-review.
- Anything touching personal data, retention, consent, or new processors → nis2-review skill, or
  the security-reviewer subagent for a full read-only review.
