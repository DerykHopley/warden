// @vitest-environment node
// The landing's "Warden in 20 seconds" video (#1568) starts with its index (faststart): its `moov` box comes before its
// `mdat`, so the browser can start playing it before the whole file has downloaded. Read from the committed file's
// top-level boxes, so no ffprobe is needed.
import { openSync, closeSync, readSync, fstatSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const VIDEO = fileURLToPath(new URL("../public/warden-in-20-seconds.mp4", import.meta.url));

/** The file's top-level boxes, in order: each one's four-letter type. */
function topLevelBoxes(path: string): string[] {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const header = Buffer.alloc(16);
    const types: string[] = [];
    let at = 0;
    while (at + 8 <= size) {
      readSync(fd, header, 0, 16, at);
      let length = header.readUInt32BE(0);
      const type = header.toString("latin1", 4, 8);
      // 1: a 64-bit size follows the type; 0: the box runs to the file's end.
      if (length === 1) length = Number(header.readBigUInt64BE(8));
      else if (length === 0) length = size - at;
      if (length < 8) throw new Error(`a ${type} box of ${length} bytes at ${at}`);
      types.push(type);
      at += length;
    }
    return types;
  } finally {
    closeSync(fd);
  }
}

describe("the landing's video file", () => {
  it("has its moov box before its mdat box (faststart)", () => {
    const boxes = topLevelBoxes(VIDEO);
    expect(boxes).toContain("moov");
    expect(boxes).toContain("mdat");
    expect(boxes.indexOf("moov"), `the boxes: ${boxes.join(", ")}`).toBeLessThan(
      boxes.indexOf("mdat"),
    );
  });
});
