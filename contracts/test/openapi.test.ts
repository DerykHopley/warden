import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { openApiFile, renderOpenApi } from "../openapi/render.ts";

describe("the committed Device API document", () => {
  it("matches what the openapi script writes now", async () => {
    let committed = "";
    try {
      committed = readFileSync(openApiFile, "utf8");
    } catch {
      // A missing file reads as empty, so the message below names the script.
    }
    expect(
      committed,
      "openapi/device-api-v1.json is out of date: run `pnpm --filter @warden/contracts openapi`",
    ).toBe(await renderOpenApi());
  });

  it("is OpenAPI 3.0 for /api/v1, version 1", async () => {
    const document = JSON.parse(await renderOpenApi());
    expect(document.openapi).toMatch(/^3\.0\.\d+$/);
    expect(document.info.version).toBe("1");
    expect(document.servers).toEqual([{ url: "/api/v1" }]);
  });

  it("requires the Device token, as an HTTP bearer scheme, on every route", async () => {
    const document = JSON.parse(await renderOpenApi());
    expect(document.components.securitySchemes).toEqual({
      device_token: expect.objectContaining({ type: "http", scheme: "bearer" }),
    });
    expect(document.security).toEqual([{ device_token: [] }]);
  });

  it("names DeviceApiError under components.schemas, tolerant of fields it doesn't know", async () => {
    const error = JSON.parse(await renderOpenApi()).components.schemas.DeviceApiError;
    expect(error.type).toBe("object");
    expect(error.required).toEqual(["error"]);
    expect(Object.keys(error.properties)).toEqual(["error", "code"]);
    // A Rust generator reads `additionalProperties: false` as deny-unknown-fields.
    expect(error).not.toHaveProperty("additionalProperties");
  });
});
