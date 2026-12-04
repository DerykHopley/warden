import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { closedPort } from "./ports.ts";

// Linux's "any free port" range: where listen(0) and an outgoing connection's own port come from.
const RANGE_FILE = "/proc/sys/net/ipv4/ip_local_port_range";

describe("closedPort", () => {
  it.skipIf(!existsSync(RANGE_FILE))(
    "is outside the range the system hands out as any free port, so no other test's socket can take it (#1060)",
    () => {
      const [low, high] = readFileSync(RANGE_FILE, "utf8").trim().split(/\s+/).map(Number);

      const port = closedPort();

      expect(port < low! || port > high!, `${port} is inside ${low}-${high}`).toBe(true);
    },
  );

  // Through fetch, which also refuses its blocked ports before connecting.
  it("refuses a connection, as fetch reports it", async () => {
    const error = await fetch(`http://127.0.0.1:${closedPort()}/`).catch((error: unknown) => error);

    expect(error).toMatchObject({ cause: { code: "ECONNREFUSED" } });
  });
});
