// Renders the Device API v1 OpenAPI document from `deviceApiV1Routes` and the zod schemas they name, formatted as
// prettier would write it. `write.ts` writes it; a contracts test fails when the committed file differs, and Guard
// Local's Rust types are generated from the committed file.
import { fileURLToPath } from "node:url";
import * as prettier from "prettier";
import { z } from "zod";
import { contractsRegistry, DeviceApiError, deviceApiV1Routes } from "../src/index.ts";

export const openApiFile = new URL("./device-api-v1.json", import.meta.url);

/** The security scheme every route requires: the Device token Guard Local holds, sent as a bearer token. */
const DEVICE_TOKEN = "device_token";

type JsonSchema = { [key: string]: unknown };

/**
 * A registered schema's name, which zod's `openapi-3.0` target writes as `$ref: "#/definitions/<name>"` and the
 * document as `#/components/schemas/<name>`.
 */
function registeredName(schema: z.ZodType): string {
  const id = contractsRegistry.get(schema)?.id;
  if (id === undefined)
    throw new Error("a Device API route names a schema not registered in contractsRegistry");
  return id;
}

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

/**
 * Every schema the document names, by its registered name, with the registered schemas they hold. As an answer's
 * reader sees it (zod's `input` side), so an object that tolerates unknown fields carries no `additionalProperties`.
 */
function componentSchemas(roots: z.ZodType[]): Record<string, JsonSchema> {
  const schemas: Record<string, JsonSchema> = {};
  for (const root of roots) {
    const json = z.toJSONSchema(root, {
      target: "openapi-3.0",
      metadata: contractsRegistry,
      io: "input",
    }) as JsonSchema & { definitions?: Record<string, JsonSchema> };
    for (const [name, schema] of Object.entries(json.definitions ?? {})) {
      schemas[name] = toComponentRefs(schema) as JsonSchema;
    }
  }
  return schemas;
}

const ref = (schema: z.ZodType) => ({ $ref: `#/components/schemas/${registeredName(schema)}` });

/** The document's content: the routes, the security scheme and the schemas. */
export function openApiDocument(): JsonSchema {
  const roots: z.ZodType[] = [DeviceApiError];
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of deviceApiV1Routes) {
    const responses: Record<string, unknown> = {};
    for (const answer of route.answers) {
      if (answer.schema !== undefined) roots.push(answer.schema);
      responses[String(answer.status)] = {
        description: answer.description,
        ...(answer.schema === undefined
          ? {}
          : { content: { "application/json": { schema: ref(answer.schema) } } }),
      };
    }
    if (route.body !== undefined) roots.push(route.body);
    (paths[route.path] ??= {})[route.method] = {
      summary: route.summary,
      ...(route.body === undefined
        ? {}
        : {
            requestBody: {
              required: true,
              content: { "application/json": { schema: ref(route.body) } },
            },
          }),
      responses,
    };
  }
  return {
    openapi: "3.0.3",
    info: {
      title: "Warden Device API",
      version: "1",
      description:
        "What Guard Local and Warden say to each other (ADR 0010). Authenticated by the Device token, never by Clerk.",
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
      schemas: componentSchemas(roots),
    },
  };
}

/** The document as the `openapi` script writes it. */
export async function renderOpenApi(): Promise<string> {
  const filepath = fileURLToPath(openApiFile);
  const options = (await prettier.resolveConfig(filepath)) ?? {};
  return prettier.format(JSON.stringify(openApiDocument()), { ...options, filepath });
}
