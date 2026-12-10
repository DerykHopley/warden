// The browser tests' stand-in for Clerk's script (clerk-js's clerk.browser.js, which Clerk loads from its Frontend API).
// It holds nothing: the Clerk stand-in (clerk-stand-in.tsx) counts Clerk as loaded once this file has loaded, so a
// test that aborts or holds back its request blocks or delays Clerk, as an ad blocker or a slow network does (#1520).
