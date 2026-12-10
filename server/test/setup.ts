// Runs before each of the server's test files (the vitest config's `setupFiles`): once the file's tests are done, pass
// or fail, the temp folders they made are removed (#1636).
import { afterAll } from "vitest";
import { removeTempFolders } from "./temp-folders.ts";

afterAll(removeTempFolders);
