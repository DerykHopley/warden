// The tests' temp folders (#1636): each `tempFolder` is removed once its test file is done, pass or fail, so a run
// leaves nothing in the temp directory.
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { removeTempFolders, tempFolder } from "./temp-folders.ts";

describe("tempFolder", () => {
  it("makes a new, empty folder in the temp directory, named from the prefix", () => {
    const folder = tempFolder("warden-temp-folders-test-");

    expect(dirname(folder)).toBe(tmpdir());
    expect(basename(folder)).toMatch(/^warden-temp-folders-test-.{6}$/);
    expect(readdirSync(folder)).toEqual([]);
    expect(tempFolder("warden-temp-folders-test-")).not.toBe(folder);
  });
});

describe("removeTempFolders", () => {
  it("removes every folder tempFolder made, with what was written in it", () => {
    const first = tempFolder("warden-temp-folders-test-");
    const second = tempFolder("warden-temp-folders-test-");
    mkdirSync(join(second, "results"));
    writeFileSync(join(second, "results", "results.jsonl"), "{}\n");

    removeTempFolders();

    expect(existsSync(first)).toBe(false);
    expect(existsSync(second)).toBe(false);
  });

  it("goes on past a folder the test already removed", () => {
    const removed = tempFolder("warden-temp-folders-test-");
    const kept = tempFolder("warden-temp-folders-test-");
    rmSync(removed, { recursive: true });

    expect(() => removeTempFolders()).not.toThrow();
    expect(existsSync(kept)).toBe(false);
  });
});
