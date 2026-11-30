// Loaded with `--import` into the e2e server (the global setup's NODE_OPTIONS): a stand-in for Clerk's Backend API in
// place of `globalThis.fetch` for https://api.clerk.com, as no test reaches the real one. A first visit reads the Role an
// invitation carried from the person's membership: this stand-in has no invitations, so each list of memberships is
// empty and the person joins as a Member, as they did before invitations. Any other call answers 501, so a test that
// starts making one fails loudly rather than reaching Clerk. The invitation stand-in itself is slice 1b's (#575).
const CLERK_API = "api.clerk.com";
const MEMBERSHIPS = /^\/v1\/organizations\/[^/]+\/memberships$/;

const passOn = globalThis.fetch;

globalThis.fetch = async (input, init) => {
  // Read without building a Request: one built from a Request would use up the body passed on.
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname !== CLERK_API) return passOn(input, init);
  const request = new Request(input, init);
  if (request.method === "GET" && MEMBERSHIPS.test(url.pathname)) {
    return Response.json({ data: [], total_count: 0 });
  }
  return Response.json(
    { errors: [{ code: "e2e_not_faked", message: `${request.method} ${url.pathname}` }] },
    { status: 501 },
  );
};
