# Fullstack — Nuxt 3/4 (Vue + Nitro)

Inherits the global rules in ~/.claude/CLAUDE.md. This file adds stack conventions only.
Nuxt is fullstack: the SAME project holds the Vue frontend and the Nitro (h3) backend. Keep the
boundary between them explicit — the server owns secrets and trust, the client owns none.

## Working with an existing codebase (read first)
- Adapt to the CURRENT layout and conventions; don't restructure working code to match this file.
- Prefer the smallest safe change. Preserve public contracts (route paths, payload shapes) unless a
  change is explicitly requested.

## Stack
- Nuxt 3/4, TypeScript in strict mode, `<script setup lang="ts">`.
- Backend: Nitro server engine, h3 event handlers under `server/`.
- Validation & types: Zod as the single source of truth, on BOTH sides (server validation + shared
  schemas for forms/DTOs).
- Tests: Vitest + @nuxt/test-utils.

## Structure (adapt to the real one)
- app/ or root: `pages/`, `components/`, `layouts/`, `composables/`, `middleware/` (route mw), `plugins/`
- `server/api/`, `server/routes/` — Nitro handlers (the backend)
- `server/middleware/` — server cross-cutting (auth, headers)
- `server/utils/` — framework-agnostic server logic + DB access (business layer)
- `shared/` or `types/` — Zod schemas and types shared client↔server
- `nuxt.config.ts` — modules, `runtimeConfig`, `routeRules`

## Commands (verify against package.json)
- Dev: `npm run dev` · Build: `npm run build` · Preview: `npm run preview`
- Test: `npm test` · Typecheck: `npx nuxi typecheck` · Lint: `npm run lint`

## The client/server boundary (the thing to get right)
- Code in `server/**` never ships to the browser; everything else can. Don't import server utils
  into components.
- Secrets live in `runtimeConfig` (server-only). `runtimeConfig.public` / `NUXT_PUBLIC_*` is shipped
  to the client — never put a secret there.
- The browser must not call a secret-authenticated upstream API directly. Proxy it through
  `server/api`, which shapes a safe DTO.
- Anything a `useFetch`/`useAsyncData` returns is serialized into the HTML payload — treat it as
  public. Never return internal or PII fields.

## Server routes (backend)
- Validate EVERY handler's input with Zod via `readValidatedBody` / `getValidatedQuery` /
  `getValidatedRouterParams`. Authenticate, then authorize (ownership/role — prevent IDOR).
- Orchestrate only in the handler; business logic + DB in `server/utils`/services.
- Errors via `createError` with generic client messages; real cause logged server-side only.
- → use the **nuxt-server-route** skill.

## Data fetching (frontend)
- `useFetch`/`useAsyncData` for initial/SSR data (stable keys, no double fetch); `$fetch` only for
  imperative actions and server-to-server. Render real pending/error states.
- `useState` for SSR-shared state; never a module-level `ref` for request-scoped data (it leaks
  across requests on the server).
- → use the **nuxt-data-fetching** skill.

## Components & design
- `<script setup lang="ts">`, shared logic in composables, auto-imports (don't re-import what Nuxt
  auto-imports). For component craft, design and animation, enable the `frontend-vue` plugin
  alongside this one (its skills apply to Nuxt's Vue layer).

## Security baseline (first-class)
- All external input is hostile — Zod-validated at every server boundary.
- Authorization on every non-public route and server action.
- Security headers, strict CORS allowlist, rate limiting on public/auth endpoints (nitro
  `routeRules` / `nuxt-security` if present). Client-facing errors are generic.
- Log security events (auth/authz failures); never log secrets or PII.

## GDPR & NIS2 (principles — full review via the nis2-review skill / security-reviewer subagent)
- Minimize PII; justify each personal field; encrypt in transit and at rest; support erasure/export.
- Logs record access to personal data, never the data itself. Flag any change touching auth, crypto,
  PII, or external boundaries as SECURITY-RELEVANT.

## Pointers (procedural → skills)
- New/altered server route → nuxt-server-route skill
- Data loading in pages/components/composables → nuxt-data-fetching skill
- Component/design/animation work → frontend-vue plugin skills
- Generic vulnerability review → built-in /security-review
- GDPR / NIS2 compliance review → nis2-review skill, or the security-reviewer subagent (read-only)
