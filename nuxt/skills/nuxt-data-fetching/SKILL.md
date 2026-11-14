---
name: nuxt-data-fetching
description: Fetch data in a Nuxt app the SSR-safe way — choosing between useFetch, useAsyncData and $fetch, avoiding double fetches and hydration mismatches, keeping server-only secrets off the client, and sharing state with useState. Use whenever adding or changing data loading in pages, components, composables, or plugins of a Nuxt project.
---

# Nuxt data fetching (SSR-safe)

Nuxt renders on the server then hydrates on the client. The wrong fetch tool causes double
requests, hydration mismatches, or leaked secrets. Pick deliberately.

## Which tool
- **`useFetch(url)`** — the default for component/page data tied to a URL. Runs on server during
  SSR, serializes the result into the payload, and does NOT refetch on hydration. Give it a stable
  `key` (auto from the call site, explicit when the call is dynamic).
- **`useAsyncData(key, fn)`** — when the data comes from logic, multiple calls, or a non-URL source.
  Wrap the work in `fn`; the `key` dedupes and caches across SSR→client.
- **`$fetch(url)`** — for imperative calls in event handlers (on click, on submit) or inside server
  routes. Do NOT call `$fetch` directly at setup top-level for initial data: it runs twice (server
  + client) and skips the payload cache. Use `useFetch`/`useAsyncData` there instead.

## SSR correctness
- Return the same data on server and client for the first render, or you get a hydration mismatch.
  Don't branch initial rendered output on `import.meta.client` / `window`.
- Use `lazy`/`server:false` only when you intend client-only loading (e.g. user-specific,
  non-SEO data), and render a real pending state.
- Select only the fields you need (`pick`/`transform`) so the SSR payload stays small — everything
  returned is embedded in the HTML sent to the browser.

## Secrets & privacy
- A composable running during SSR can touch server config, but its RESULT is serialized to the
  client. Never return secrets, tokens, or internal fields from a `useFetch`/`useAsyncData` — fetch
  through a server route that shapes a safe DTO.
- Keep secret-bearing calls in `server/api` and call that route from the client, never the upstream
  secret-authenticated API directly from the browser.

## Shared state
- Use `useState(key, init)` for SSR-friendly shared/reactive state (serialized and hydrated).
  Never use a module-level `ref` for request state — it leaks across requests on the server.

## Tests
Test composables for the right tool choice and for not leaking fields; test that client-only paths
render a pending state and don't break SSR.
