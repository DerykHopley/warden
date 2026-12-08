// Renders the Device API v1 OpenAPI document from `deviceApiV1Routes` and the zod schemas they name, formatted as
// prettier would write it. `write.ts` writes it; a contracts test fails when the committed file differs, and Guard
// Local's Rust types are generated from the committed file.
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { formatJson } from "../format-json.ts";
import {
  contractsRegistry,
  DeviceApiError,
  type DeviceApiRoute,
  deviceApiV1Routes,
  uniqueItemsRegistry,
} from "../src/index.ts";

export const openApiFile = new URL("./device-api-v1.json", import.meta.url);

/**
 * The security scheme every route requires but a `noToken` one: the Device token Guard Local holds, sent as a bearer
 * token.
 */
const DEVICE_TOKEN = "device_token";

type JsonSchema = { [key: string]: unknown };
type Registry = typeof contractsRegistry;

/** Moves zod's `definitions` refs to the document's `components.schemas`. */
function toComponentRefs(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(toComponentRefs);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => [
      key,
      key === "$ref" && typeof inner === "string"
        ? inner.replace(/^#\/definitions\//, "#/components/schemas/")
        : toComponentRefs(inner),
    ]),
  );
}

/** `value` without any `additionalProperties: false`, so a reader of it ignores a field it doesn't know. */
function tolerant(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(tolerant);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key, inner]) => !(key === "additionalProperties" && inner === false))
      .map(([key, inner]) => [key, tolerant(inner)]),
  );
}

/**
 * The document's `components.schemas`, filled as the routes name their schemas. A request body is written as the
 * server reads it (zod's `input` side: a defaulted field optional, a strict object refusing unknown fields). An answer
 * is written as the server sends it (the `output` side: a defaulted field required), and tolerant of fields its reader
 * doesn't know, so the server may add one within `/v1`. A schema that reads differently in two places is refused,
 * since the document holds one schema per name.
 */
function components(registry: Registry) {
  const schemas: Record<string, JsonSchema> = {};
  const firstSeen: Record<string, string> = {};

  /** Adds `schema` and the registered schemas it holds; `where` names it in an error. */
  function add(schema: z.ZodType, side: "body" | "answer", where: string): void {
    const json = z.toJSONSchema(schema, {
      target: "openapi-3.0",
      metadata: registry,
      io: side === "body" ? "input" : "output",
      override: ({ zodSchema, jsonSchema }) => {
        if (uniqueItemsRegistry.has(zodSchema)) jsonSchema.uniqueItems = true;
      },
    }) as JsonSchema & { definitions?: Record<string, JsonSchema> };
    for (const [name, definition] of Object.entries(json.definitions ?? {})) {
      const component = toComponentRefs(
        side === "body" ? definition : tolerant(definition),
      ) as JsonSchema;
      const before = schemas[name];
      if (before !== undefined && !isDeepStrictEqual(before, component)) {
        throw new Error(
          `${name} reads differently as ${firstSeen[name]} and as ${where}: register a schema for each`,
        );
      }
      schemas[name] = component;
      firstSeen[name] ??= where;
    }
  }

  /** A `$ref` to `schema`'s component, adding it first. */
  function ref(schema: z.ZodType, side: "body" | "answer", where: string) {
    const id = registry.get(schema)?.id;
    if (id === undefined) {
      throw new Error(
        `${where} is a schema with no registered id: register it in contractsRegistry`,
      );
    }
    add(schema, side, where);
    return { $ref: `#/components/schemas/${id}` };
  }

  return { schemas, ref };
}

/** The document's content: the routes, the security scheme and the schemas. Tests pass stub routes and a registry. */
export function openApiDocument(
  routes: readonly DeviceApiRoute[] = deviceApiV1Routes,
  registry: Registry = contractsRegistry,
): JsonSchema {
  const { schemas, ref } = components(registry);
  ref(DeviceApiError, "answer", "every refusal");
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of routes) {
    const name = `${route.method.toUpperCase()} ${route.path}`;
    const operations = (paths[route.path] ??= {});
    if (route.method in operations) throw new Error(`${name} is listed twice`);
    const requestBody =
      route.body === undefined
        ? {}
        : {
            requestBody: {
              required: true,
              content: {
                "application/json": { schema: ref(route.body, "body", `${name}'s body`) },
              },
            },
          };
    const responses: Record<string, unknown> = {};
    for (const answer of route.answers) {
      const status = String(answer.status);
      if (status in responses) throw new Error(`${name} lists status ${status} twice`);
      const where = `${name}'s ${status} answer`;
      responses[status] = {
        description: answer.description,
        ...(answer.schema === undefined
          ? {}
          : { content: { "application/json": { schema: ref(answer.schema, "answer", where) } } }),
      };
    }
    operations[route.method] = {
      summary: route.summary,
      // An empty requirement overrides the document's: the route takes no Device token.
      ...(route.noToken ? { security: [] } : {}),
      ...requestBody,
      responses,
    };
  }
  return {
    openapi: "3.0.3",
    info: {
      title: "Warden Device API",
      version: "1",
      description:
        "What Guard Local and Warden say to each other (ADR 0010). Authenticated by the Device token, never by Clerk; device-code login's start and poll take none.",
    },
    servers: [{ url: "/api/v1" }],
    security: [{ [DEVICE_TOKEN]: [] }],
    paths,
    components: {
      securitySchemes: {
        [DEVICE_TOKEN]: {
          type: "http",
          scheme: "bearer",
          description: "The Device token Warden issued to this Guard Local.",
        },
      },
      schemas,
    },
  };
}

/** The document as the `openapi` script writes it. */
export function renderOpenApi(): Promise<string> {
  return formatJson(openApiDocument(), openApiFile);
}
