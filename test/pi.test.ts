import { expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { piExtensions, piFailure, piHookError, piMessages, piModel, piOneShot, piRetryError, piText } from "../src/pi-output";
import { PI_GATES, cliCommand, parseResult, runAgent } from "../src/runner";
import { type Account, type PiProbe, accountEnv, allAccounts, classify, loginHint, pendingLoginIds, piUsable, reportFailure, usable } from "../src/accounts";
import { claudeDisallowed } from "../src/gates";
import { AGENT_CLIS, HOME_DIR, P, cliName } from "../src/core";
import * as notifications from "../src/notify";

const ev = (o: unknown) => JSON.stringify(o);
const START = ev({ type: "message_start", message: { role: "assistant", content: [], provider: "zai", model: "glm-5.4", stopReason: "pending" } });
const END = ev({ type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "hm" }, { type: "text", text: "OK " }, { type: "text", text: "done" }], provider: "zai", model: "glm-5.4", stopReason: "stop" } });
const FAILED = ev({ type: "message_end", message: { role: "assistant", content: [], provider: "zai", model: "glm-5.4", stopReason: "error", errorMessage: "429 Too Many Requests: rate limit exceeded" } });
const RETRY = ev({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "529 overloaded" });

test("pi json events: model, reply, failure and retry errors", () => {
  expect(piModel(JSON.parse(START))).toBe("zai/glm-5.4");
  expect(piText(JSON.parse(START))).toBeUndefined();
  expect(piText(JSON.parse(END))).toBe("OK done");
  expect(piFailure(JSON.parse(END))).toBeUndefined();
  expect(piFailure(JSON.parse(FAILED))).toBe("429 Too Many Requests: rate limit exceeded");
  expect(piFailure({ type: "auto_retry_end", success: false, attempt: 3, finalError: "fetch failed" })).toBe("fetch failed");
  expect(piFailure(JSON.parse(RETRY))).toBeUndefined();
  expect(piRetryError(JSON.parse(RETRY))).toBe("529 overloaded");
  expect(piText({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "prompt" }] } })).toBeUndefined();
  expect(piMessages(`{"type":"session"}\n${START}\n${END}\nnoise\n${FAILED}`)).toBe("OK done\n\nERROR: 429 Too Many Requests: rate limit exceeded");
});

test("pi failures: missing sign-in is auth, limits are quota, outages are neither", () => {
  for (const auth of ["ERROR: No API key for provider: zai", 'ERROR: 401 {"error":{"message":"Invalid API key"}}', '{"status":"not_ready","provider":"anthropic"}',
    "Error: provider_not_found", "ERROR: Authentication failed", "ERROR: Noop gate hook failed: boom"]) expect([auth, classify(auth)]).toEqual([auth, "auth"]);
  for (const quota of ["ERROR: 429 Too Many Requests: rate limit exceeded", 'ERROR: 429 {"error":{"type":"insufficient_quota"}}', "ERROR: billing hard limit reached",
    "ERROR: 402 Payment Required", "ERROR: credits exhausted"]) expect([quota, classify(quota)]).toEqual([quota, "quota"]);
  for (const net of ["ERROR: 503 Service Unavailable", "ERROR: fetch failed", "ERROR: read ECONNRESET", "ERROR: connect ETIMEDOUT 1.2.3.4:443", "ERROR: getaddrinfo ENOTFOUND api.z.ai"])
    expect([net, classify(net)]).toEqual([net, null]);
});

test("only an error raised inside the gate hook's tool_call handler voids a run", () => {
  const base = { type: "extension_error", extensionPath: "/noop/src/pi-gates.ts" };
  expect(piHookError({ ...base, event: "tool_call", error: "boom" })).toBe("boom");
  // a failed MCP server is reported against the extension that registered it; that is not a gate failure
  expect(piHookError({ ...base, event: "session_start", error: 'MCP server "x" failed to connect' })).toBeUndefined();
  expect(piHookError({ ...base, event: "tool_call", extensionPath: "/other/ext.ts", error: "boom" })).toBeUndefined();
});

test("pi command: print mode with JSON and the machine's own pi setup, plus the MCP built-in and the gate hook", () => {
  const cmd = cliCommand("pi", { clis: { pi: { model: "zai/glm-5.4", thinking: "high", extensions: ["/only/router"] } } } as any);
  expect(cmd).toEqual(["pi", "-p", "--mode", "json", "--no-session", "--approve", "-e", "builtin:mcp", "-e", PI_GATES, "--model", "zai/glm-5.4", "--thinking", "high"]);
  expect(PI_GATES.endsWith(join("src", "pi-gates.ts"))).toBe(true);
  expect(AGENT_CLIS).toContain("pi");
  expect(cliName("pi")).toBe("Pi");
});

test("router/judge/chat extensions: the chosen installed ones, as paths; missing ones are left out", () => {
  const dir = mkdtempSync(join(tmpdir(), "noop-pi-agent-"));
  for (const p of ["npm/node_modules/pi-ollama-cloud", "npm/node_modules/@me/pi-x", "git/github.com/me/ext", "local"]) mkdirSync(join(dir, p), { recursive: true });
  expect(piExtensions(["npm:pi-ollama-cloud", "npm:@me/pi-x@1.2.0", "git:github.com/me/ext@v1", join(dir, "local"), "npm:not-installed"], dir)).toEqual([
    "-e", join(dir, "npm/node_modules/pi-ollama-cloud"), "-e", join(dir, "npm/node_modules/@me/pi-x"), "-e", join(dir, "git/github.com/me/ext"), "-e", join(dir, "local")]);
  expect(piExtensions(undefined, dir)).toEqual([]);
  // a relative path is checked and passed as the same absolute path: pi runs from another directory
  const rel = relative(process.cwd(), join(dir, "local"));
  expect(piExtensions([rel], dir)).toEqual(["-e", join(dir, "local")]);
  expect(piOneShot("ollama-cloud/glm-5.4", undefined, ["-e", "/x"])).toContain("/x");
});

test("a model from an extension's provider is usable when that provider has a stored sign-in", () => {
  const auth = join(mkdtempSync(join(tmpdir(), "noop-pi-ext-auth-")), "auth.json");
  writeFileSync(auth, JSON.stringify({ "ollama-cloud": { type: "api_key" } }));
  expect(piUsable({ cli: "pi", name: "oc", dir: "", model: "ollama-cloud/ext-1" }, {}, probe("invalid", { authFile: auth }).probe)).toBe(true);
  expect(piUsable({ cli: "pi", name: "oc", dir: "", model: "other/ext-2" }, {}, probe("invalid", { authFile: auth }).probe)).toBe(false);
});

test("a custom pi command keeps the gate hook", () => {
  const custom = ["pi", "-p", "--mode", "json"];
  expect(cliCommand("pi", { clis: { pi: { command: custom } } } as any)).toEqual([...custom, "-e", PI_GATES]);
  expect(custom).toEqual(["pi", "-p", "--mode", "json"]); // the config is not changed
  const hooked = ["pi", "-p", "--extension", "/elsewhere/pi-gates.ts"];
  expect(cliCommand("pi", { clis: { pi: { command: hooked } } } as any)).toEqual(hooked);
});

/** A fake `pi` on PATH: records what it was given, then prints a canned JSON stream. */
function fakePi() {
  const bin = mkdtempSync(join(tmpdir(), "noop-pi-"));
  const report = join(bin, "report.json");
  writeFileSync(join(bin, "fake.js"), `
const fs = require("node:fs");
const stdin = fs.readFileSync(0, "utf8");
const hook = process.env.NOOP_PI_HOOK;
fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify({ argv: process.argv.slice(2), stdin: stdin.length, complete: stdin.endsWith("END-OF-PROMPT"),
  hook, mode: hook ? fs.statSync(hook).mode & 0o777 : null, content: hook ? JSON.parse(fs.readFileSync(hook, "utf8")) : null, model: process.env.NOOP_PI_MODEL ?? null }));
const out = [${JSON.stringify(START)}, ${JSON.stringify(ev({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "ls" } }))},
  ${JSON.stringify(ev({ type: "tool_execution_end", toolCallId: "c1", toolName: "bash", result: { content: [] }, isError: false }))},
  ${JSON.stringify(ev({ type: "message_end", message: { role: "assistant", provider: "zai", model: "glm-5.4", stopReason: "stop", content: [{ type: "text", text: 'done\n```json\n{"status":"done","summary":"ok"}\n```' }] } }))}];
if (process.env.FAKE_PI_HOOK_ERROR) out.push(${JSON.stringify(ev({ type: "extension_error", extensionPath: "/noop/src/pi-gates.ts", event: "tool_call", error: "boom" }))});
console.log(out.join("\\n"));
`);
  writeFileSync(join(bin, "pi"), `#!/bin/sh\nexec "${process.execPath}" "${join(bin, "fake.js")}" "$@"\n`);
  chmodSync(join(bin, "pi"), 0o755);
  return { bin, report: () => JSON.parse(readFileSync(report, "utf8")) };
}

async function withPath<T>(bin: string, env: Record<string, string>, run: () => Promise<T>): Promise<T> {
  const saved = { PATH: process.env.PATH, ...Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]])) };
  Object.assign(process.env, env, { PATH: `${bin}:${process.env.PATH}` });
  try { return await run(); } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}

const hookFiles = () => { const run = join(HOME_DIR, "run"); return existsSync(run) ? readdirSync(run).filter((f) => f.startsWith("pi-hook-")) : []; };

test.skipIf(process.platform === "win32")("runAgent runs pi with the prompt on stdin, a private gate file and the account's model", async () => {
  const fake = fakePi();
  const cfg = { clis: { pi: { model: "anthropic/claude-x" } }, gates: { extra: ["Bash(terraform destroy:*)"] },
    mcp_servers: [{ name: "docs", type: "http", url: "https://example.com/mcp", headers: { Authorization: "Bearer ${PI_TEST_TOKEN}" } }] };
  const prompt = `${"x".repeat(200_000)} END-OF-PROMPT`; // past the 128 KB single-argument limit
  const out = await withPath(fake.bin, { PI_TEST_TOKEN: "tok-123" }, () =>
    runAgent("pi", prompt, tmpdir(), cfg as any, P("logs", "runs", "T-9998-1234567890-pi.log"), false, { NOOP_PI_MODEL: "zai/glm-5.4" }));
  const r = fake.report();
  expect([r.stdin, r.complete]).toEqual([prompt.length, true]);
  expect(r.mode).toBe(0o600);
  expect(r.content.deny).toEqual(claudeDisallowed(cfg as any));
  expect(r.content.mcp).toEqual({ docs: { type: "http", url: "https://example.com/mcp", headers: { Authorization: "Bearer tok-123" } } });
  expect(r.argv.filter((a: string) => a === "--model")).toHaveLength(1);
  expect(r.argv[r.argv.indexOf("--model") + 1]).toBe("zai/glm-5.4");
  expect(r.model).toBeNull();
  expect(existsSync(r.hook)).toBe(false); // removed after the run
  expect(hookFiles()).toEqual([]);
  expect(parseResult(out)).toMatchObject({ status: "done", summary: "ok" });
});

test.skipIf(process.platform === "win32")("a failed gate hook voids the pi run: no result, an error and an exit marker", async () => {
  const fake = fakePi();
  const out = await withPath(fake.bin, { FAKE_PI_HOOK_ERROR: "1" }, () => runAgent("pi", "do it", tmpdir(), {} as any, P("logs", "runs", "T-9997-1234567890-pi.log")));
  expect(out).not.toContain('"status":"done"');
  expect(out).toContain("ERROR: Noop gate hook failed: boom");
  expect(out).toContain("[exit 1]");
  expect(parseResult(out).status).toBe("failed");
  expect(classify(out)).toBe("auth"); // parks pi on this host so the task fails over to Claude
  expect(hookFiles()).toEqual([]);
});

const probe = (status: string, over: Partial<PiProbe> = {}) => {
  const calls: string[] = [];
  return { calls, probe: { which: () => "/fake/pi", check: (m: string) => { calls.push(m); return status; }, env: {}, authFile: "/nonexistent/auth.json", ...over } as PiProbe };
};

test("pi accounts: a model is usable when pi auth check says ready, checked once per 5 minutes", () => {
  const named: Account = { cli: "pi", name: "glm", dir: "", model: "zai/ready-1" };
  const ready = probe("ready");
  expect(piUsable(named, {}, ready.probe)).toBe(true);
  expect(piUsable(named, {}, ready.probe)).toBe(true);
  expect(ready.calls).toEqual(["zai/ready-1"]);
  const later = spyOn(Date, "now").mockReturnValue(Date.now() + 6 * 60_000);
  try { piUsable(named, {}, ready.probe); } finally { later.mockRestore(); }
  expect(ready.calls).toHaveLength(2);

  expect(piUsable({ ...named, model: "zai/not-ready-1" }, {}, probe("not_ready").probe)).toBe(false);
  expect(piUsable(named, {}, probe("ready", { which: () => null }).probe)).toBe(false); // not installed
  expect(piUsable({ cli: "pi", name: "nomodel", dir: "" }, {}, probe("ready").probe)).toBe(false); // a named account is a model

  const [dflt] = allAccounts({ clis: { pi: { model: "zai/default-1" } } }, "pi");
  expect(dflt).toMatchObject({ name: "default", default: true, model: "zai/default-1" });
  expect(piUsable(dflt, {}, ready.probe)).toBe(true);
  expect(accountEnv(named)).toEqual({ NOOP_PI_MODEL: "zai/ready-1" });
  expect(accountEnv({ cli: "pi", name: "default", dir: "", default: true })).toEqual({});
  expect(loginHint("pi", "zai/glm-5.4")).toBe("pi auth login zai");
  expect(loginHint("pi")).toBe("pi auth login");
});

test("the default pi account without a model needs a stored sign-in or a provider key", () => {
  const dflt: Account = { cli: "pi", name: "default", dir: "", default: true };
  const dir = mkdtempSync(join(tmpdir(), "noop-pi-auth-"));
  const auth = join(dir, "auth.json");
  expect(piUsable(dflt, {}, probe("ready").probe)).toBe(false);
  expect(piUsable(dflt, {}, probe("ready", { env: { ZAI_API_KEY: "k" } }).probe)).toBe(true);
  writeFileSync(auth, "{}");
  expect(piUsable(dflt, {}, probe("ready", { authFile: auth }).probe)).toBe(false);
  writeFileSync(auth, JSON.stringify({ anthropic: { type: "oauth" } }));
  const p = probe("ready", { authFile: auth });
  expect(piUsable(dflt, {}, p.probe)).toBe(true);
  expect(p.calls).toEqual([]); // no model to check
});

test("a gate the pi hook cannot check keeps every pi account off and says so once", () => {
  mkdirSync(P("journal"), { recursive: true });
  const cfg = { gates: { extra: ["WebFetch"] } };
  const p = probe("ready");
  expect(piUsable({ cli: "pi", name: "glm", dir: "", model: "zai/gated-1" }, cfg, p.probe)).toBe(false);
  expect(piUsable({ cli: "pi", name: "default", dir: "", default: true }, cfg, probe("ready", { env: { ZAI_API_KEY: "k" } }).probe)).toBe(false);
  expect(p.calls).toEqual([]);
  const journal = readdirSync(P("journal")).map((f) => readFileSync(P("journal", f), "utf8")).join("");
  expect(journal.split("WebFetch").length - 1).toBe(1); // worded in the owner's language
});

test("a pi sign-in failure parks the account for an hour without a login flow", async () => {
  mkdirSync(P("journal"), { recursive: true });
  const notify = spyOn(notifications, "notify").mockResolvedValue([]);
  const spawn = spyOn(Bun, "spawn");
  const which = spyOn(Bun, "which").mockImplementation(() => null);
  try {
    const a: Account = { cli: "pi", name: "authfail", dir: "", model: "zai/glm-5.4" };
    await reportFailure(a, "auth", "ERROR: No API key for provider: zai", { clis: { preference: ["claude"] } });
    const st = JSON.parse(readFileSync(join(HOME_DIR, "accounts", "state.json"), "utf8")).accounts["pi-authfail"];
    expect(st.needs_login).toBe(false);
    expect(Math.abs(Date.parse(st.cooldown_until) - Date.now() - 3600_000)).toBeLessThan(60_000);
    expect(usable(a)).toBe(false);
    expect(spawn).not.toHaveBeenCalled();
    expect(pendingLoginIds().size).toBe(0);
    expect(String(notify.mock.calls[0]?.[0])).toContain("pi auth login zai");

    await reportFailure({ ...a, name: "hookfail" }, "auth", "ERROR: Noop gate hook failed: boom\n[exit 1] ", { clis: { preference: ["claude"] } });
    expect(String(notify.mock.calls[1]?.[0])).toContain("src/pi-gates.ts");
  } finally { notify.mockRestore(); spawn.mockRestore(); which.mockRestore(); }
});

test("an unavailable Claude account does not trigger a fleet outage while Pi is usable", async () => {
  mkdirSync(P("journal"), { recursive: true });
  const notify = spyOn(notifications, "notify").mockResolvedValue([]);
  const which = spyOn(Bun, "which").mockImplementation((cli) => `/fake/${cli}`);
  const claude: Account = { cli: "claude", name: "api", dir: "", auth: "api" };
  const cfg = { accounts: [claude], claude_accounts: { default: { enabled: false },
    "codex.default": { enabled: false }, "agy.default": { enabled: false }, "pi.default": { enabled: true } } };
  try {
    await withPath(tmpdir(), { ZAI_API_KEY: "test" }, async () => {
      await reportFailure(claude, "auth", "Unauthorized", cfg);
      expect(notify).toHaveBeenCalledTimes(1); // Claude's auth notice, not a fleet outage
      cfg.claude_accounts["pi.default"].enabled = false;
      await reportFailure(claude, "auth", "Unauthorized", cfg);
      expect(notify).toHaveBeenCalledTimes(2);
      expect(String(notify.mock.calls[1]?.[0])).toMatch(/All AI accounts on|所有 AI 账户都不可用/);
    });
  } finally { notify.mockRestore(); which.mockRestore(); }
});
