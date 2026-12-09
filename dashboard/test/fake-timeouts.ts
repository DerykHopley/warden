import { act } from "@testing-library/react";

/**
 * Under fake timeouts (`vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })`): lets the answers already given
 * be read and rendered without moving the fake clock, by waiting on a few turns of the real event loop (`setImmediate`
 * isn't faked).
 */
export const answersRead = () =>
  act(async () => {
    for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  });
