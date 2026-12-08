import { describe, expect, it } from "vitest";
import { ProductInput } from "../src/index.ts";
import { expectIssueAt, expectRefused } from "./refused.ts";

const input = {
  name: "Support bot",
  repo_urls: ["https://github.com/example/support-bot"],
  dependencies: [
    { framework: "langchain", version: "0.3.27", usage: "library", internet_facing: true },
    { framework: "ollama", version: null, usage: "self_hosted", internet_facing: false },
  ],
};

describe("ProductInput", () => {
  it("takes a name, https Repo URLs and dependencies", () => {
    expect(ProductInput.parse(input)).toEqual(input);
  });

  it("trims the name, so 200 characters with spaces around them are taken", () => {
    const name = "x".repeat(200);
    expect(ProductInput.parse({ ...input, name: `  ${name} ` }).name).toBe(name);
    expect(ProductInput.parse({ ...input, name: "Checkout " }).name).toBe("Checkout");
    expectRefused(ProductInput, { ...input, name: "x".repeat(201) }, "name");
  });

  it("refuses the same framework twice, naming the second", () => {
    const body = {
      ...input,
      dependencies: [
        ...input.dependencies,
        { ...input.dependencies[0]!, version: "0.3.28", usage: "transitive" },
      ],
    };
    expectIssueAt(ProductInput, body, ["dependencies", 2, "framework"], /dependencies\[0\]/);
  });

  it.each([
    ["an http Repo URL", { ...input, repo_urls: ["http://github.com/example/app"] }, "repo_urls"],
    ["a blank name", { ...input, name: " " }, "name"],
    ["a team", { ...input, team: "org_other" }, "team"],
  ])("refuses %s", (_name, body, field) => {
    expectRefused(ProductInput, body, field);
  });
});
