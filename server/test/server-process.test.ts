import { describe, expect, it } from "vitest";
import { waitForListening } from "./server-process.ts";

const never = new Promise<number | null>(() => {});

describe("waitForListening", () => {
  it("returns the port the server's listening line names", async () => {
    const server = {
      output: () => '{"severity":"INFO","message":"listening","port":40123}\n',
      closed: never,
    };

    expect(await waitForListening(server)).toBe(40123);
  });

  // Well under the 5 s the wait would otherwise poll for (#1060).
  it(
    "fails at once with the server's output when the server exits before listening",
    { timeout: 1000 },
    async () => {
      const server = {
        output: () => "Error: listen EADDRINUSE: address already in use :::40123\n",
        closed: Promise.resolve(1),
      };

      await expect(waitForListening(server)).rejects.toThrow(
        /exited with code 1 before listening: Error: listen EADDRINUSE/,
      );
    },
  );
});
