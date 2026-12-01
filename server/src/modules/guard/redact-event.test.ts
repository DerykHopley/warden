// Redaction on arrival (#184, threat H8): `redactEvent` masks the home folder, Guard's nine secret types and the log
// redactor's patterns in every string and object key of what the tier filter kept, at any depth.
import { describe, expect, it } from "vitest";
import {
  AWS_KEY,
  GITHUB_TOKEN,
  join,
  mask,
  SECRET_OF_EACH_TYPE,
} from "../../../test/secret-fixtures.ts";
import { redactEvent } from "./redact-event.ts";
import { filterToTier } from "./tier-filter.ts";

describe("redactEvent: Guard's secret types", () => {
  // Each secret ends its string, so a private key's header, masked to the string's end, masks the same text.
  it.each(Object.entries(SECRET_OF_EACH_TYPE))(
    "masks a %s in a top-level string, a nested object, an array and an object key",
    (_type, secret) => {
      const text = `token: ${secret}`;
      const masked = `token: ${mask(secret)}`;

      const redacted = redactEvent({
        error: text,
        tool_input: { env: { TOKEN: text } },
        tool_response: [1, [text]],
        keys: { [text]: true },
      });

      expect(redacted).toEqual({
        error: masked,
        tool_input: { env: { TOKEN: masked } },
        tool_response: [1, [masked]],
        keys: { [masked]: true },
      });
      expect(JSON.stringify(redacted)).not.toContain(secret);
    },
  );

  it("masks two secrets in one string, each with its own mask", () => {
    expect(redactEvent({ prompt: `${AWS_KEY} and ${GITHUB_TOKEN}.` })).toEqual({
      prompt: `${mask(AWS_KEY)} and ${mask(GITHUB_TOKEN)}.`,
    });
  });

  it.each([
    ["an AWS placeholder", join("AKIA", "XXXXXXXXXXXXXXXX")],
    ["AWS's documented example key", join("AKIA", "IOSFODNN7EXAMPLE")],
    ["a Slack placeholder", join("xox", "b-your-bot-token-here")],
  ])("leaves %s as it is", (_name, placeholder) => {
    expect(redactEvent({ prompt: `key=${placeholder}` })).toEqual({
      prompt: `key=${placeholder}`,
    });
  });
});

describe("redactEvent: a private key", () => {
  const body = ["MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn", "r5mN2kQ8bT7vW1xYz3Aq9", "Lp4Rs6Tv1Wx5"];
  const header = join("-----BEGIN ", "OPENSSH PRIVATE KEY-----");
  const footer = join("-----END ", "OPENSSH PRIVATE KEY-----");

  it("masks the whole block, from its BEGIN line through its END line", () => {
    const text = ["before", header, ...body, footer, "after"].join("\n");

    const { tool_response: redacted } = redactEvent({ tool_response: text });

    expect(redacted).toBe(`before\n${mask(header)}\nafter`);
    for (const line of body) expect(redacted).not.toContain(line);
  });

  it("masks to the string's end when there's no END line", () => {
    const text = ["before", header, ...body].join("\n");

    const { tool_response: redacted } = redactEvent({ tool_response: text });

    expect(redacted).toBe(`before\n${mask(header)}`);
    for (const line of body) expect(redacted).not.toContain(line);
  });

  it("masks to the string's end when the END line names another kind of key", () => {
    const text = [header, ...body, join("-----END ", "RSA PRIVATE KEY-----"), "after"].join("\n");

    expect(redactEvent({ tool_response: text })).toEqual({ tool_response: mask(header) });
  });

  it("masks two blocks in one string apart, keeping the text between them", () => {
    const block = [header, ...body, footer].join("\n");

    expect(redactEvent({ tool_response: `${block}\nmiddle\n${block}` })).toEqual({
      tool_response: `${mask(header)}\nmiddle\n${mask(header)}`,
    });
  });
});

describe("redactEvent: the home folder", () => {
  it.each([
    ["/home/<name>/…", "/home/alice/app/a.ts", "~/app/a.ts"],
    ["/var/home/<name>/…", "/var/home/alice/app", "~/app"],
    ["/Users/<name>/…", "/Users/alice/app", "~/app"],
    ["C:\\Users\\<name>\\…", "C:\\Users\\alice\\app", "~\\app"],
    ["c:/users/<name>/…", "c:/users/alice/app", "~/app"],
    ["C:\\\\Users\\\\<name>\\\\… (JSON-escaped)", "C:\\\\Users\\\\alice\\\\app", "~\\\\app"],
    ["\\/home\\/<name>\\/… (JSON-escaped)", "\\/home\\/alice\\/app", "~\\/app"],
    ["a bare /home/<name>", "/home/alice", "~"],
    ["a bare /Users/<name> in quotes", 'cd "/Users/alice"', 'cd "~"'],
    ["a path in a command", "cd /home/alice/app && ls -la", "cd ~/app && ls -la"],
    ["a file:// URL", "open file:///home/alice/app/index.html", "open file:~/app/index.html"],
    ["two home folders", "cp /home/alice/a /home/bob/b", "cp ~/a ~/b"],
    ["a name followed by a shell operator", "ls /home/alice;whoami", "ls ~;whoami"],
    [
      "paths straight after a compiler's flags",
      "gcc -I/home/alice/include -L/home/alice/lib",
      "gcc -I~/include -L~/lib",
    ],
    ["a path straight after tar's -C", "tar -C/home/alice/x", "tar -C~/x"],
    ["a path straight after a secret", `${AWS_KEY}/home/alice/x`, `${mask(AWS_KEY)}~/x`],
    ["a home folder deeper in a path", "/mnt/backup/home/alice/x", "/mnt/backup~/x"],
    ["/HOME/<name>/… in upper case", "/HOME/alice/x", "~/x"],
    ["doubled separators", "//home//alice/x", "~/x"],
    // #440: a percent-encoded path and `~<name>` name the person as the plain path does.
    ["a percent-encoded /home/<name>/…", "%2Fhome%2Falice%2Fx", "~%2Fx"],
    ["a percent-encoded /Users/<name>/… in lower case", "%2fUsers%2falice", "~"],
    // #580: a JSON `\u002F`-escaped path names the person as the plain path does.
    ["a \\u002F-escaped /home/<name>/…", "\\u002Fhome\\u002Falice\\u002Fx", "~\\u002Fx"],
    ["a \\u002f-escaped /Users/<name> in lower case", "\\u002fUsers\\u002falice", "~"],
    ["a \\u005C-escaped C:\\Users\\<name>\\…", "C:\\u005CUsers\\u005Calice\\u005Cx", "~\\u005Cx"],
    ["a doubly escaped \\u002F path", "\\\\u002Fhome\\\\u002Falice", "~"],
    ["~<name>/…", "~alice/x", "~/x"],
    ["~<name> in a command", "cd ~alice && ls", "cd ~ && ls"],
    ["~<name> after =", "--prefix=~alice/.local", "--prefix=~/.local"],
    [
      "a path after a web URL",
      "curl https://example.com/home/x -o /home/alice/x",
      "curl https://example.com/home/x -o ~/x",
    ],
    ["a file:// URL with a host", "file://localhost/home/alice/x", "file://localhost~/x"],
    ["an editor's link", "vscode://file/home/alice/app/x.ts:3", "vscode://file~/app/x.ts:3"],
    [
      "an ssh:// URL's path (its user part masked too)",
      "git clone ssh://git@host/home/alice/repo.git",
      "git clone ssh://***@host~/repo.git",
    ],
    // JSON-encoded tool output holds a newline as a backslash and an n, with no space after the URL.
    [
      "a path after a URL and a JSON-escaped newline",
      "fetched https://x.com/a\\n/home/alice/app",
      "fetched https://x.com/a\\n~/app",
    ],
    [
      "a path after a URL and a tab",
      "see https://x.com\t/home/alice/app",
      "see https://x.com\t~/app",
    ],
    ["a path after a URL and a comma", "https://x.com,/home/alice/app", "https://x.com,~/app"],
    ["a path after a URL and a colon", "https://x.com:/home/alice/bin", "https://x.com:~/bin"],
    [
      "a path after a Markdown link",
      "[d](https://x.com)/home/alice/app",
      "[d](https://x.com)~/app",
    ],
    // #579: a web URL is kept whole only with a host; with none, the path after it is a plain path.
    ["a web URL with an empty host", "echo http:///home/alice/secret", "echo http:~/secret"],
    ["an https URL with an empty host", "https:///Users/alice/x", "https:~/x"],
    ["a JSON-escaped web URL with an empty host", "http:\\/\\/\\/home\\/alice", "http:~"],
    ["a web URL with a port and no host", "https://:8080/home/alice/x", "https://:8080~/x"],
    ["a git-bash path", "/c/Users/alice/app", "~/app"],
    ["a git-bash path in a command", 'cd "/c/Users/alice/app"', 'cd "~/app"'],
    ["a JSON-escaped git-bash path", "\\/c\\/Users\\/alice\\/app", "~\\/app"],
    ["a one-letter folder before /home/", "/srv/a/home/alice/x", "/srv/a~/x"],
    ["a one-letter folder before /Users/", "/opt/b/Users/alice/x", "/opt/b~/x"],
    ["a WSL path", "/mnt/c/Users/alice/app", "~/app"],
    ["a Windows long path", "\\\\?\\C:\\Users\\alice\\app", "~\\app"],
    ["doubled separators after var", "/var//home/alice/x", "~/x"],
    [
      "an encoded -users- folder in lower case",
      "/Users/alice/.claude/projects/-users-alice-app/s.jsonl",
      "~/.claude/projects/~/s.jsonl",
    ],
    [
      "an encoded .claude/projects/-home-<name>-… folder",
      "/home/alice/.claude/projects/-home-alice-app/s.jsonl",
      "~/.claude/projects/~/s.jsonl",
    ],
    [
      "an encoded -var-home- folder",
      "/var/home/alice/.claude/projects/-var-home-alice-my-app/s.jsonl",
      "~/.claude/projects/~/s.jsonl",
    ],
    [
      "an encoded -Users- folder",
      "/Users/alice/.claude/projects/-Users-alice-app/s.jsonl",
      "~/.claude/projects/~/s.jsonl",
    ],
    [
      "an encoded C--Users- folder",
      "C:\\Users\\alice\\.claude\\projects\\C--Users-alice-app\\s.jsonl",
      "~\\.claude\\projects\\~\\s.jsonl",
    ],
  ])("turns %s into ~", (_form, text, redacted) => {
    expect(redactEvent({ cwd: text })).toEqual({ cwd: redacted });
  });

  it("masks a home folder in an object key and a nested string", () => {
    expect(
      redactEvent({ tool_response: { "/home/alice/a.ts": [{ path: "/Users/alice/b" }] } }),
    ).toEqual({ tool_response: { "~/a.ts": [{ path: "~/b" }] } });
  });

  // #435: keys that mask to the same text all reach the Judge, each under its own key.
  it("numbers keys that mask to the same text, apart from a key already named like a numbered one", () => {
    expect(
      redactEvent({
        keys: { "/home/alice/a": 1, "/home/bob/a": 2, "~/a (2)": 3, "/Users/c/a": 4 },
      }),
    ).toEqual({ keys: { "~/a": 1, "~/a (2)": 2, "~/a (2) (2)": 3, "~/a (3)": 4 } });
  });

  it.each([
    ["a folder named like one inside another", "/srv/myhome/alice"],
    ["a URL with no home folder in it", "https://example.com/app/x?y#z"],
    ["an encoded project folder outside a home folder", "~/.claude/projects/-srv-app/s.jsonl"],
    // #440: /Users/ is a home folder only with its capital, as macOS writes it.
    ["/users/<name>/… in lower case", "/users/alice/x"],
    // #440: a web URL's path names a page, not a person, so the Judge reads a `gh api` or REST call whole.
    ["a GitHub API URL's /users/ path", "gh api https://api.github.com/users/octocat/repos"],
    ["a web URL's /home/ path", "https://example.com/home/index.html"],
    ["a web URL's /Users/ path, after a word", "see:https://example.com/Users/alice/x"],
    ["a web URL's path with a port", "http://localhost:3000/app/home/alice"],
    ["a JSON-escaped web URL's /home/ path", "https:\\/\\/example.com\\/home\\/alice"],
    ["a web URL's fragment", "https://x.com/#/home/alice/app"],
    ["a web URL in upper case", "HTTPS://EXAMPLE.COM/HOME/X"],
    ["a space after /home/, which no shell writes", "/home/ alice"],
    ["bash's ~+ and ~-", "cd ~+ && cd ~-"],
  ])("leaves %s as it is", (_name, text) => {
    expect(redactEvent({ cwd: text })).toEqual({ cwd: text });
  });

  // A tool's output can be megabytes with no space in it: a pattern that rescans each run from every position in it
  // would take minutes.
  it.each([
    ["a run of separators", "/\\".repeat(100_000)],
    ["a long word", "a".repeat(200_000)],
    ["a run of long-path prefixes", "\\\\?".repeat(70_000)],
    ["a run of drive-letter folders", "/c".repeat(100_000)],
    ["a run of percent-encoded separators", "%2F".repeat(70_000)],
    ["a run of \\u002F-escaped separators", "\\u002F".repeat(35_000)],
    ["a run of web URLs", "http://".repeat(30_000)],
    ["a run of URLs with a user part", "a://@".repeat(40_000)],
    ["a run of ~<name>s", "=~a".repeat(70_000)],
  ])("redacts %s 200,000 characters long in well under a second", (_name, text) => {
    const started = performance.now();
    redactEvent({ tool_response: text });
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

// #440: a URL's user part names a person (`ssh://alice@host`), so it's masked and the host is kept.
describe("redactEvent: a URL's user part", () => {
  it.each([
    ["an ssh:// URL", "ssh://alice@host/repo", "ssh://***@host/repo"],
    [
      "a web URL",
      "git clone https://alice@github.com/o/r.git",
      "git clone https://***@github.com/o/r.git",
    ],
    ["a user and password", "ftp://alice:pw@host/f", "ftp://***@host/f"],
    ["a JSON-escaped URL", "ssh:\\/\\/alice@host", "ssh:\\/\\/***@host"],
  ])("masks the user part of %s", (_name, text, redacted) => {
    expect(redactEvent({ cwd: text })).toEqual({ cwd: redacted });
  });

  it.each([
    ["an @ in a web URL's path", "https://x.com/@octocat/post", "https://x.com/@octocat/post"],
    ["an @ in a query", "https://x.com/a?to=a@b.com", "https://x.com/a?to=***"],
  ])("keeps the host before %s", (_name, text, redacted) => {
    expect(redactEvent({ cwd: text })).toEqual({ cwd: redacted });
  });
});

describe("redactEvent: the log redactor's patterns", () => {
  it.each([
    ["a Bearer token", "curl -H 'Authorization: Bearer abc.def-123'", "Bearer ***"],
    [
      "a JWT",
      join("token=", "eyJhbGciOiJIUzI1NiJ9", ".eyJzdWIiOiIxIn0", ".c2lnbmF0dXJl"),
      "token=***",
    ],
    [
      "a URL's query value",
      "curl https://api.example.com/v1?key=s3cr3t&page=2",
      "?key=***&page=***",
    ],
  ])("masks %s", (_name, text, masked) => {
    const { prompt } = redactEvent({ prompt: text });
    expect(prompt).toContain(masked);
  });

  // The home folder's name ends at ?, # and &, so a query's keys stay for the query pattern to mask.
  it.each([
    ["?", "file:///home/alice?token=s3cr3tvalue", "file:~?token=***"],
    [
      "? in a quoted command",
      "curl 'vscode://file/Users/alice?api_key=s3cr3tvalue&b=2'",
      "curl 'vscode://file~?api_key=***&b=***'",
    ],
    ["#", "file:///home/alice#top?token=s3cr3tvalue", "file:~#top?token=***"],
    ["&", "vscode://file/home/alice&token=s3cr3tvalue", "vscode://file~&token=***"],
  ])("masks a URL's query value after a home folder in its path: %s", (_name, text, redacted) => {
    expect(redactEvent({ prompt: text })).toEqual({ prompt: redacted });
  });

  it("leaves a string holding no secret and no home folder unchanged", () => {
    const fields = {
      hook_event_name: "PostToolUse",
      tool_name: "Bash",
      tool_input: { command: "pnpm test --filter @warden/server", description: "Run the tests" },
      tool_response: { stdout: "Tests: 12 passed", exit: 0, interrupted: false, extra: null },
    };
    expect(redactEvent(fields)).toEqual(fields);
  });
});

describe("redactEvent: a __proto__ key", () => {
  const body =
    '{"session_id": "s", "hook_event_name": "PostToolUse", "tool_input": {"__proto__": {"polluted": "/home/alice"}, "command": "ls"}}';

  it.each(["details", "content"] as const)(
    "stores nothing on any object's prototype at %s, and the copy's prototype is Object.prototype",
    (tier) => {
      const event = JSON.parse(body) as Record<string, unknown>;

      const redacted = redactEvent(filterToTier(event, tier));

      const toolInput = redacted.tool_input as Record<string, unknown>;
      expect(Object.getPrototypeOf(redacted)).toBe(Object.prototype);
      expect(Object.getPrototypeOf(toolInput)).toBe(Object.prototype);
      expect(toolInput.command).toBe("ls");
      expect(toolInput.polluted).toBeUndefined();
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      expect(JSON.stringify(redacted)).not.toContain("alice");
    },
  );

  it("keeps a __proto__ key at content as an ordinary key, redacted", () => {
    const event = JSON.parse(body) as Record<string, unknown>;

    const toolInput = redactEvent(filterToTier(event, "content")).tool_input as object;

    expect(Object.getOwnPropertyDescriptor(toolInput, "__proto__")?.value).toEqual({
      polluted: "~",
    });
  });
});
