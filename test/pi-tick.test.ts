import { expect, test } from "bun:test";
import { resolve } from "node:path";

test("a machine with only pi signed in still picks tasks; each task's own CLIs decide whether it starts", () => {
  const proc = Bun.spawnSync([process.execPath, "--preload", "./test/preload.ts", "--eval", `
    import { mock } from "bun:test";
    import assert from "node:assert/strict";
    import { mkdirSync, writeFileSync, readdirSync, readFileSync } from "node:fs";
    const core = { ...await import("./src/core") };
    const accounts = { ...await import("./src/accounts") };
    const resources = { ...await import("./src/resources") };
    const github = { ...await import("./src/github") };
    mkdirSync(core.P("journal"), { recursive: true });
    mkdirSync(core.P("tasks", "inbox"), { recursive: true });
    writeFileSync(core.P("tasks", "inbox", "T-0001.md"), "---\\nid: T-0001\\nagent: lead\\n---\\nwork");
    // only pi is installed and signed in here
    Bun.which = ((bin: string) => (bin === "pi" ? "/fake/pi" : null)) as typeof Bun.which;
    let picked = 0;
    mock.module("./src/core", () => ({ ...core, hostName: () => "worker", heartbeat: () => {}, pickTask: () => { picked++; return null; } }));
    mock.module("./src/accounts", () => ({
      ...accounts,
      pickAccount: (_cfg: unknown, clis: string[]) => (clis.includes("pi") ? { cli: "pi", name: "default", dir: "", default: true } : null),
      pendingLoginIds: () => new Set(),
      retryLogins: async () => {},
    }));
    mock.module("./src/resources", () => ({
      ...resources,
      sample: () => ({ load1: 1, cores: 16, loadRatio: 0.1, cpuBusyPct: 5, memFreePct: 60, diskFreeGB: 200, diskFreePct: 60 }),
      allowedParallel: () => 2,
      canRunHeavy: () => true,
      ensureDisk: async () => {},
    }));
    mock.module("./src/github", () => ({ ...github, githubStarved: async () => ({ starved: false }) }));
    const read = () => readdirSync(core.P("journal")).map((f) => readFileSync(core.P("journal", f), "utf8")).join("\\n");
    const { tick } = await import("./src/cli");
    await tick({ fleet: { primary: "primary" } }, false);
    // the queue was looked at instead of stopping at "no usable AI account" because Claude and Codex are absent
    assert.doesNotMatch(read(), /no usable AI account\\b(?! for)|没有可用的 AI 账户/);
    assert.ok(picked > 0, "pickTask was never reached");
  `], { cwd: resolve(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe", timeout: 90_000 });
  expect(proc.stderr.toString()).toBe("");
  expect(proc.exitCode).toBe(0);
}, 120_000); // The child imports the whole CLI; under self-update load that alone has taken over 20 s.
