import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CLOSED_PORT } from "./ports.ts";

// Linux's "any free port" range: where listen(0) and an outgoing connection's own port come from.
const RANGE_FILE = "/proc/sys/net/ipv4/ip_local_port_range";

describe("CLOSED_PORT", () => {
  it.skipIf(!existsSync(RANGE_FILE))(
    "is outside the range the system hands out as any free port, so no other test's socket can take it (#1060)",
    () => {
      const [low, high] = readFileSync(RANGE_FILE, "utf8").trim().split(/\s+/).map(Number);

      expect(
        CLOSED_PORT < low! || CLOSED_PORT > high!,
        `${CLOSED_PORT} is inside ${low}-${high}`,
      ).toBe(true);
    },
  );

  // Through fetch, which also refuses its blocked ports before connecting.
  it("refuses a connection, as fetch reports it", async () => {
    const error = await fetch(`http://127.0.0.1:${CLOSED_PORT}/`).catch((error: unknown) => error);

    expect(error).toMatchObject({ cause: { code: "ECONNREFUSED" } });
  });
});
