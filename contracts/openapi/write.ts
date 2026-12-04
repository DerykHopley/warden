// `pnpm --filter @warden/contracts openapi`: writes the Device API v1 OpenAPI document next to this script. Then
// rewrite Guard Local's Rust types from it: `guard-local/scripts/cargo.sh run --example device-api`.
import { writeFileSync } from "node:fs";
import { openApiFile, renderOpenApi } from "./render.ts";

writeFileSync(openApiFile, await renderOpenApi());
console.log("wrote openapi/device-api-v1.json");
