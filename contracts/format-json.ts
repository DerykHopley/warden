// The one format step for the files `@warden/contracts` publishes (the JSON Schema files, the OpenAPI document): JSON
// as prettier writes it, under the repository's prettier config, so `pnpm format:check` passes on what the scripts write.
import { fileURLToPath } from "node:url";
import * as prettier from "prettier";

/** `value` as the JSON file at `file` holds it. */
export async function formatJson(value: unknown, file: URL): Promise<string> {
  const filepath = fileURLToPath(file);
  const options = (await prettier.resolveConfig(filepath)) ?? {};
  return prettier.format(JSON.stringify(value), { ...options, filepath });
}
