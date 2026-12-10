// Zod without its compiled parsers, in a browser (#1517). The contracts' entry imports this module first, so it runs
// before any of their schemas is built, whichever chunk the dashboard's bundle puts them in: building a `z.object` runs
// Zod's eval probe (`new Function("")`), and the CSP's `script-src`, which has no 'unsafe-eval' and keeps none, blocks
// it and reports a violation on every page load. Under `jitless` Zod skips the probe and parses as it does wherever
// eval is blocked (https://zod.dev/compile, "Content Security Policy"). Outside a browser (the server, Node tests)
// Zod keeps its default. The contracts are typed without the DOM, so the browser is told apart by its `document`.
import { config } from "zod/v4/core";

if ("document" in globalThis) config({ jitless: true });
