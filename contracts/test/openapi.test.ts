import { describe, expect, it } from "vitest";
import { z } from "zod";
import { openApiDocument, openApiFile, renderOpenApi } from "../openapi/render.ts";
import { DeviceApiError, type DeviceApiRoute } from "../src/index.ts";
import { expectCommitted } from "./committed.ts";

describe("the committed Device API document", () => {
  it("matches what the openapi script writes now", async () => {
    expectCommitted(openApiFile, await renderOpenApi(), "openapi/device-api-v1.json", "openapi");
  });

  it("is OpenAPI 3.0 for /api/v1, version 1", async () => {
    const document = JSON.parse(await renderOpenApi());
    expect(document.openapi).toMatch(/^3\.0\.\d+$/);
    expect(document.info.version).toBe("1");
    expect(document.servers).toEqual([{ url: "/api/v1" }]);
  });

  it("requires the Device token, as an HTTP bearer scheme, on every route that doesn't opt out", async () => {
    const document = JSON.parse(await renderOpenApi());
    expect(document.components.securitySchemes).toEqual({
      device_token: expect.objectContaining({ type: "http", scheme: "bearer" }),
    });
    expect(document.security).toEqual([{ device_token: [] }]);
  });

  it("lists device-code login's start and poll with no token, and GET /device, the profile, the report, the heartbeat and the events under the bearer", async () => {
    const document = JSON.parse(await renderOpenApi());
    expect(Object.keys(document.paths).sort()).toEqual([
      "/device",
      "/device-codes",
      "/device-codes/token",
      "/device/events",
      "/device/heartbeat",
      "/device/profile",
      "/device/reports",
    ]);
    expect(Object.keys(document.paths["/device/events"])).toEqual(["post"]);
    expect(document.paths["/device/events"].post).not.toHaveProperty("security");
    expect(Object.keys(document.paths["/device/profile"])).toEqual(["get"]);
    expect(document.paths["/device/profile"].get).not.toHaveProperty("security");
    expect(Object.keys(document.paths["/device/heartbeat"])).toEqual(["post"]);
    expect(document.paths["/device/heartbeat"].post).not.toHaveProperty("security");
    expect(document.paths["/device/heartbeat"].post).not.toHaveProperty("requestBody");
    expect(document.paths["/device-codes"].post.security).toEqual([]);
    expect(document.paths["/device-codes/token"].post.security).toEqual([]);
    expect(Object.keys(document.paths["/device"])).toEqual(["get"]);
    expect(document.paths["/device"].get).not.toHaveProperty("security");
    expect(Object.keys(document.paths["/device/reports"])).toEqual(["post"]);
    expect(document.paths["/device/reports"].post).not.toHaveProperty("security");
    expect(Object.keys(document.components.schemas)).toEqual(
      expect.arrayContaining([
        "DeviceCodeStartBody",
        "DeviceCodeStarted",
        "DeviceCodePollBody",
        "DeviceTokenIssued",
        "DeviceBody",
        "DeviceProfileBody",
        "DeviceReportBody",
        "DeviceAgentLogin",
        "GuardLocalBuild",
        "InstalledHash",
      ]),
    );
  });

  it("lists the 413 for an oversized body on start and poll, and the 429 for refused tokens on GET /device", async () => {
    const { paths } = JSON.parse(await renderOpenApi());
    expect(Object.keys(paths["/device-codes"].post.responses)).toContain("413");
    expect(Object.keys(paths["/device-codes/token"].post.responses)).toContain("413");
    expect(Object.keys(paths["/device"].get.responses)).toContain("429");
  });

  it("lists the 403 no_laptop_profile on every route that refuses a person with no Laptop profile (#870)", async () => {
    const { paths } = JSON.parse(await renderOpenApi());
    for (const route of [
      paths["/device"].get,
      paths["/device/events"].post,
      paths["/device/heartbeat"].post,
      paths["/device/profile"].get,
      paths["/device/reports"].post,
      paths["/device-codes/token"].post,
    ]) {
      expect(route.responses["403"]).toEqual({
        description: expect.stringContaining("no_laptop_profile"),
        content: {
          "application/json": { schema: { $ref: "#/components/schemas/DeviceApiError" } },
        },
      });
    }
  });

  it("lists the 503 membership_unchecked on every route behind the Device token, and on no other (#1160)", async () => {
    const { paths } = JSON.parse(await renderOpenApi());
    for (const route of [
      paths["/device"].get,
      paths["/device/events"].post,
      paths["/device/heartbeat"].post,
      paths["/device/profile"].get,
      paths["/device/reports"].post,
    ]) {
      expect(route.responses["503"]).toEqual({
        description: expect.stringContaining("membership_unchecked"),
        content: {
          "application/json": { schema: { $ref: "#/components/schemas/DeviceApiError" } },
        },
      });
    }
    expect(paths["/device-codes"].post.responses).not.toHaveProperty("503");
    expect(paths["/device-codes/token"].post.responses).not.toHaveProperty("503");
  });

  it("takes a SafeAgents check, strict, or a hook event, on the events route (#1068)", async () => {
    const document = JSON.parse(await renderOpenApi());
    const body =
      document.paths["/device/events"].post.requestBody.content["application/json"].schema;
    expect(body).toEqual({ $ref: "#/components/schemas/DeviceEventsBody" });
    const { DeviceEventsBody, SafeAgentsCheckEvent, SafeAgentsSignal } =
      document.components.schemas;
    expect(DeviceEventsBody.anyOf).toEqual([
      { $ref: "#/components/schemas/SafeAgentsCheckEvent" },
      { $ref: "#/components/schemas/DeviceAgentEventBody" },
    ]);
    expect(SafeAgentsCheckEvent).toMatchObject({
      additionalProperties: false,
      required: expect.arrayContaining([
        "session_id",
        "hook_event_name",
        "tool_name",
        "safeagents_check",
        "safeagents_reason",
        "safeagents_signals",
      ]),
    });
    expect(SafeAgentsCheckEvent.properties.safeagents_check.enum).toEqual([
      "flagged",
      "suspicious",
    ]);
    expect(SafeAgentsCheckEvent.properties.safeagents_signals).toMatchObject({ maxItems: 20 });
    expect(SafeAgentsSignal.required).toEqual(["id", "severity", "title"]);
  });

  it("keeps a SafeAgents check's lengths as maxLength, which counts code points as the server does (#1068)", async () => {
    const { SafeAgentsCheckEvent, SafeAgentsSignal } = JSON.parse(await renderOpenApi()).components
      .schemas;
    expect(SafeAgentsCheckEvent.properties.safeagents_reason).toEqual({
      type: "string",
      maxLength: 1000,
      nullable: true,
    });
    for (const field of ["id", "severity", "title"]) {
      expect(SafeAgentsSignal.properties[field]).toEqual({ type: "string", maxLength: 256 });
    }
  });

  it("leaves a body named SafeAgentsCheck to the check's schema: the hook event's name pattern refuses it (#1068)", async () => {
    const { DeviceAgentEventBody } = JSON.parse(await renderOpenApi()).components.schemas;
    const { pattern } = DeviceAgentEventBody.properties.hook_event_name;
    const name = new RegExp(pattern, "u");
    expect(name.test("SafeAgentsCheck")).toBe(false);
    for (const taken of ["PostToolUse", "SessionEnd", "SafeAgentsCheckX", "XSafeAgentsCheck"]) {
      expect(name.test(taken)).toBe(true);
    }
  });

  it("marks a report's agents uniqueItems, as near as JSON Schema says 'each agent once' (#823)", async () => {
    const { agents } = JSON.parse(await renderOpenApi()).components.schemas.DeviceReportBody
      .properties;
    expect(agents).toMatchObject({ type: "array", uniqueItems: true });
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

// Stub routes and schemas, in a registry of their own, so these cases don't move with the real routes.
describe("a route in the document", () => {
  const registry = z.registry<{ id: string; description?: string }>();
  registry.add(DeviceApiError, { id: "DeviceApiError" });
  const StubActor = z.strictObject({ name: z.string() }).register(registry, { id: "StubActor" });
  const StubAnswer = z
    .object({ actor: StubActor, state: z.string().default("new") })
    .register(registry, { id: "StubAnswer" });
  const StubBody = z
    .strictObject({ note: z.string().default("") })
    .register(registry, { id: "StubBody" });
  const stubRoute: DeviceApiRoute = {
    method: "post",
    path: "/stubs/{id}",
    summary: "Make a stub",
    body: StubBody,
    answers: [
      { status: 201, description: "Made", schema: StubAnswer },
      { status: 202, description: "Queued" },
      { status: 404, description: "No such stub", schema: DeviceApiError },
    ],
  };
  type Schema = { required?: string[]; additionalProperties?: unknown };
  const render = (routes: DeviceApiRoute[]) => openApiDocument(routes, registry);
  const schemas = (routes: DeviceApiRoute[]) =>
    render(routes).components as { schemas: Record<string, Schema> };

  it("carries its method, path, body and answers, each schema by its registered name", () => {
    expect(render([stubRoute]).paths).toEqual({
      "/stubs/{id}": {
        post: {
          summary: "Make a stub",
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/StubBody" } } },
          },
          responses: {
            "201": {
              description: "Made",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/StubAnswer" } },
              },
            },
            "202": { description: "Queued" },
            "404": {
              description: "No such stub",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/DeviceApiError" } },
              },
            },
          },
        },
      },
    });
    expect(Object.keys(schemas([stubRoute]).schemas).sort()).toEqual([
      "DeviceApiError",
      "StubActor",
      "StubAnswer",
      "StubBody",
    ]);
  });

  it("writes a route with noToken as security: [], so it takes no Device token", () => {
    const paths = render([stubRoute, { ...stubRoute, path: "/open-stubs", noToken: true }])
      .paths as Record<string, Record<string, Record<string, unknown>>>;
    expect(paths["/open-stubs"]!.post!.security).toEqual([]);
    expect(paths["/stubs/{id}"]!.post).not.toHaveProperty("security");
  });

  it("keeps every answer tolerant of fields it doesn't know, a strict schema inside one too", () => {
    const { StubAnswer, StubActor } = schemas([stubRoute]).schemas;
    expect(StubAnswer).not.toHaveProperty("additionalProperties");
    expect(StubActor).not.toHaveProperty("additionalProperties");
  });

  it("writes an answer's defaulted field as required, since the server always sends it", () => {
    expect(schemas([stubRoute]).schemas.StubAnswer!.required).toEqual(["actor", "state"]);
  });

  it("keeps a request body as the server reads it: strict, a defaulted field optional", () => {
    const { StubBody } = schemas([stubRoute]).schemas;
    expect(StubBody!.additionalProperties).toBe(false);
    expect(StubBody!.required).toBeUndefined();
  });

  it("refuses a schema that reads differently as a body and as an answer, naming both", () => {
    const echo: DeviceApiRoute = {
      method: "put",
      path: "/stubs/{id}/note",
      summary: "Echo a body",
      body: StubBody,
      answers: [{ status: 200, description: "The body back", schema: StubBody }],
    };
    expect(() => render([echo])).toThrow(
      "StubBody reads differently as PUT /stubs/{id}/note's body and as PUT /stubs/{id}/note's 200 answer",
    );
  });

  it("refuses a method and path listed twice, naming them", () => {
    expect(() => render([stubRoute, { ...stubRoute, summary: "Again" }])).toThrow(
      "POST /stubs/{id} is listed twice",
    );
  });

  it("refuses a status listed twice in one route, naming the route", () => {
    const twice = {
      ...stubRoute,
      answers: [...stubRoute.answers, { status: 202, description: "Again" }],
    };
    expect(() => render([twice])).toThrow("POST /stubs/{id} lists status 202 twice");
  });

  it("refuses a schema that isn't registered, naming the route", () => {
    const unnamed = { ...stubRoute, body: z.object({ note: z.string() }) };
    expect(() => render([unnamed])).toThrow(
      "POST /stubs/{id}'s body is a schema with no registered id",
    );
  });
});
