/**
 * Auth options for EVERY supabase-js client created on the server (route handlers, server components, crons).
 *
 * supabase-js defaults to `autoRefreshToken: true`. Outside a browser that starts a 30 s refresh ticker
 * (setInterval) that is never cleared, so the client can never be garbage-collected. A client created per
 * request therefore leaked ~62 KB per request and grew next-server past 1 GB in two days (HIOP 2026-12-02).
 * Server clients use a static key or a per-request bearer token, never a stored session, so none of the
 * session features are needed. Guarded by tests/security/supabase-server-clients.test.mjs.
 */
export const SERVER_AUTH = {
  autoRefreshToken: false,
  persistSession: false,
  detectSessionInUrl: false,
} as const;
