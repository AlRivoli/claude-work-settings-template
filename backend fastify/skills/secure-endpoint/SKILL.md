---
name: secure-endpoint
description: Create or modify a Fastify HTTP endpoint the secure way — route/controller -> Zod validation -> authentication -> authorization -> service -> typed response -> central error handling. Use whenever adding, changing, or reviewing a route, controller, or handler in this backend.
---

# Secure Fastify endpoint

Adapt to the existing layered layout of this repo (routes → controllers → services → entities).
Do not restructure working code; follow the real folder/handler names already in use.

## Required flow for every endpoint
1. Validate input: define/reuse a Zod schema for body, params, and query. Use .strict() on bodies to reject unknown keys. Derive types with z.infer — never a parallel interface that can drift.
2. Authenticate: is this route public by design? If not, require an authenticated principal before anything else.
3. Authorize: check that THIS user may perform THIS action on THIS resource. Never trust a client-supplied ID without an ownership/role check (prevent IDOR). "Logged in" is not "allowed".
4. Delegate: the handler orchestrates only — call a service. No business logic and no direct DB access in the HTTP layer.
5. Shape output: validate the response DTO with Zod so internal or PII fields can never leak by accident. Return only what the client needs.
6. Errors: throw typed errors; let the central error handler map them to generic client responses. Never leak stack traces, SQL, or internal messages to the client.

## Wire Zod into Fastify (not just in the handler)
- Fastify validates against JSON Schema, not Zod, so a Zod schema used only inside the handler bypasses the framework's validation pipeline. Register the schema through the repo's type provider (e.g. fastify-type-provider-zod) or convert it to JSON Schema in the route `schema`, so validation runs before the handler and types stay inferred.
- Follow whatever mechanism the repo already uses; don't introduce a second validation style.

## Cross-cutting (confirm already registered, don't re-add blindly)
- @fastify/helmet (security headers), strict CORS allowlist, rate limiting (@fastify/rate-limit) on public and auth endpoints.

## Logging
- Log security events (auth/authz failures) with enough context to investigate.
- Never log secrets, tokens, or PII — and never log full request bodies that may contain personal data.

## Tests to add (Vitest)
Cover, at minimum (prefer `fastify.inject()`):
- happy path returns the expected typed response,
- invalid input is rejected by validation,
- unauthenticated request is denied,
- authenticated-but-unauthorized (wrong owner/role) is denied,
- the error branch returns a generic, non-leaking message.

## Complexity
- Check the endpoint isn't introducing an N+1 query or unbounded work per request; paginate list endpoints.

## Escalate
- Generic vulnerability concerns → built-in /security-review.
- Anything touching personal data, retention, consent, or new processors → nis2-review skill, or the security-reviewer subagent for a full read-only review.
