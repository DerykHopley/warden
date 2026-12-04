// The real server as its own process, for the start-up tests: started with only the environment given (plus PATH
// and HOME), its output kept, and killed after each test.
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach } from "vitest";
import { cleanEnvironment } from "./child-process.ts";

const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));

const children: ChildProcess[] = [];
afterEach(() => {
  children.splice(0).forEach((child) => child.kill());
});

export function startServer(env: Record<string, string>) {
  const child = spawn(process.execPath, [entry], { env: cleanEnvironment(env) });
  children.push(child);
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
  // After its output has all been read, which "exit" can come before.
  const closed = new Promise<number | null>((resolve) => child.on("close", resolve));
  return { child, exited, closed, output: () => output };
}

/**
 * Where the test's Postgres is, for the server's environment: PGHOST, PGPORT (`port` when given) and PGPASSWORD, each
 * only when set, so an unset one stays unset (pg's default) rather than an empty string.
 */
export function pgConnection(port = process.env.PGPORT): Record<string, string> {
  const { PGHOST, PGPASSWORD } = process.env;
  return {
    ...(PGHOST ? { PGHOST } : {}),
    ...(port ? { PGPORT: port } : {}),
    ...(PGPASSWORD ? { PGPASSWORD } : {}),
  };
}

/**
 * The port in the server's "listening" line, once it's there. A server (`startServer`'s) that ends before it listens
 * throws at once with its output (a taken port, #1056), rather than after the whole wait.
 */
export async function waitForListening({
  output,
  closed,
}: Pick<ReturnType<typeof startServer>, "output" | "closed">): Promise<number> {
  let ended: { code: number | null } | undefined;
  void closed.then((code) => (ended = { code }));
  for (let i = 0; i < 100; i++) {
    const listening = output()
      .split("\n")
      .find((line) => line.includes('"message":"listening"'));
    if (listening !== undefined) return (JSON.parse(listening) as { port: number }).port;
    if (ended !== undefined) {
      throw new Error(`server exited with code ${ended.code} before listening: ${output()}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`server did not start: ${output()}`);
}
