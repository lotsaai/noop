import { expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PiProcessModel } from "../src/brain";
import { medic } from "../src/medic";
import { P } from "../src/core";

/** A fake `pi` on PATH. `auth check` says ready; `--mode rpc` answers each prompt (a message containing FAIL fails like a
 *  provider quota error); `-p` prints a reply with a json block (as JSON events under `--mode json`). Every call is recorded. */
function fakePi() {
  const bin = mkdtempSync(join(tmpdir(), "noop-pi-brain-"));
  const calls = join(bin, "calls.jsonl");
  writeFileSync(join(bin, "fake.js"), `
const fs = require("node:fs");
const argv = process.argv.slice(2);
const record = (extra) => fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ argv, hook: process.env.NOOP_PI_HOOK ?? null,
  hookContent: process.env.NOOP_PI_HOOK && fs.existsSync(process.env.NOOP_PI_HOOK) ? JSON.parse(fs.readFileSync(process.env.NOOP_PI_HOOK, "utf8")) : null,
  piModelEnv: process.env.NOOP_PI_MODEL ?? null, ...extra }) + "\\n");
const say = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
if (argv[0] === "auth") { console.log(JSON.stringify({ status: "ready", provider: "zai" })); process.exit(0); }
if (argv.includes("rpc")) {
  record({});
  let buf = "", n = 0;
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (c) => {
    buf += c; const lines = buf.split("\\n"); buf = lines.pop();
    for (const l of lines) {
      const m = JSON.parse(l); n++;
      say({ id: m.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
      if (m.message.includes("FAIL")) say({ type: "message_end", message: { role: "assistant", content: [], provider: "zai", model: "glm", stopReason: "error", errorMessage: "429 Too Many Requests: rate limit exceeded" } });
      else say({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "reply " + n + ": " + m.message }], provider: "zai", model: "glm", stopReason: "stop" } });
      say({ type: "agent_settled", aborted: false });
    }
  });
} else {
  const stdin = fs.readFileSync(0, "utf8");
  record({ stdin: stdin.length });
  const text = "thinking done\\n\\u0060\\u0060\\u0060json\\n" + JSON.stringify({ ok: true, fixed: true, summary: "fine", saw: stdin.length }) + "\\n\\u0060\\u0060\\u0060";
  if (argv.includes("json")) say({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], provider: "zai", model: "glm", stopReason: "stop" } });
  else console.log(text);
}
`);
  writeFileSync(join(bin, "pi"), `#!/bin/sh\nexec "${process.execPath}" "${join(bin, "fake.js")}" "$@"\n`);
  chmodSync(join(bin, "pi"), 0o755);
  const read = () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  return { bin, calls: read };
}

/** Only the fake pi is found: a real claude, codex or pi on this machine must never run here. Bun.which does not follow
 *  changes to process.env.PATH, so it is stubbed as well. */
async function withPath<T>(bin: string, run: () => Promise<T>): Promise<T> {
  const saved = { PATH: process.env.PATH, HUB_NO_MEDIC: process.env.HUB_NO_MEDIC };
  process.env.PATH = `${bin}:/usr/bin:/bin`;
  delete process.env.HUB_NO_MEDIC;
  mkdirSync(P(), { recursive: true }); // the data folder is where one-shot calls run
  const which = spyOn(Bun, "which").mockImplementation((b: string) => (existsSync(join(bin, b)) ? join(bin, b) : null));
  try { return await run(); } finally {
    which.mockRestore();
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}

const posix = process.platform === "win32";

test.skipIf(posix)("chat on pi: one RPC process per conversation, turns in order, the account's model, no tools", async () => {
  const fake = fakePi();
  await withPath(fake.bin, async () => {
    const model = new PiProcessModel("zai/config-model", "off", 10_000, { cli: "pi", name: "glm", dir: "", model: "zai/account-model" });
    const conv = await model.open("SYSTEM PROMPT");
    expect(await conv.send("hello")).toBe("reply 1: hello");
    expect(await conv.send("again")).toBe("reply 2: again"); // the same process: it remembers the turn count
    await expect(conv.send("FAIL now")).rejects.toThrow("429 Too Many Requests");
    conv.close();
  });
  const [call] = fake.calls();
  expect(call.argv).toEqual(expect.arrayContaining(["--mode", "rpc", "--no-tools", "--no-extensions", "--no-context-files", "--thinking", "off"]));
  expect(call.argv[call.argv.indexOf("--model") + 1]).toBe("zai/account-model");
  expect(call.argv[call.argv.indexOf("--system-prompt") + 1]).toBe("SYSTEM PROMPT");
  expect(call.piModelEnv).toBeNull(); // on the command line, not in pi's environment
  expect(fake.calls()).toHaveLength(1);
});

// In its own process, like test/runner-accounts.test.ts: other files mock ../src/runner for the whole test run.
test.skipIf(posix)("router and judge run on pi when set to it: no tools, the configured model, the reply's json block", () => {
  const fake = fakePi();
  const proc = Bun.spawnSync([process.execPath, "--preload", "./test/preload.ts", "--eval", `
    import assert from "node:assert/strict";
    import { mkdirSync } from "node:fs";
    import { ask, quickAsk } from "./src/runner";
    import { P, ROOT } from "./src/core";
    mkdirSync(ROOT, { recursive: true });
    const routed = await quickAsk("route this", { router: { cli: "pi" }, clis: { pi: { model: "zai/router-1" } } }, P("logs", "runs", "route-pi.log"));
    assert.equal(routed?.ok, true);
    assert.equal(routed?.saw, "route this".length);
    const judged = await ask("judge this card", { judge: { cli: "pi", model: "zai/judge-1", thinking: "high" }, clis: { pi: { model: "zai/judge-1" } } }, P("logs", "runs", "judge-pi.log"));
    assert.equal(judged?.ok, true);
  `], { cwd: resolve(import.meta.dir, ".."), env: { ...process.env, PATH: `${fake.bin}:/usr/bin:/bin` }, stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  expect(proc.stderr.toString()).toBe("");
  expect(proc.exitCode).toBe(0);
  const [r, j] = fake.calls().filter((c) => c.argv[0] === "-p");
  expect(r.argv).toEqual(expect.arrayContaining(["--no-tools", "--no-extensions", "--no-context-files", "--thinking", "off", "--model", "zai/router-1"]));
  expect(j.argv).toEqual(expect.arrayContaining(["--no-tools", "--thinking", "high", "--model", "zai/judge-1"]));
}, 90_000);

test.skipIf(posix)("the medic runs on pi with Noop's gate hook and its own deny list, and cleans up after itself", async () => {
  const fake = fakePi();
  const res = await withPath(fake.bin, () => medic("pi-only machine broke", { clis: { pi: { model: "zai/medic-1" } } } as any));
  expect(res).toMatchObject({ fixed: true, summary: "fine" });
  const call = fake.calls().find((c) => c.argv.includes("json"));
  expect(call.argv).toEqual(expect.arrayContaining(["--model", "zai/medic-1"]));
  expect(call.argv).not.toContain("--no-extensions"); // the machine's own pi setup, as Claude's medic
  expect(call.argv.find((a: string) => a.endsWith("pi-gates.ts"))).toBeTruthy();
  expect(call.hookContent.deny).toContain("Bash(git push --force:*)");
  expect(existsSync(call.hook)).toBe(false);
});
