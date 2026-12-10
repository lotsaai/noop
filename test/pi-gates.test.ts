import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import piGates, { PI_HOOK_ENV, blockReason, deniedBy, readHook, unenforceable } from "../src/pi-gates";
import { ALWAYS_GATES, DEFAULT_GATES } from "../src/gates";
import { GH_REST_GATES } from "../src/github";

const DENY = [...DEFAULT_GATES, ...GH_REST_GATES];

test("every default and GitHub REST gate is a Bash rule the pi hook can check", () => {
  expect(unenforceable(DENY)).toEqual([]);
  expect(DENY.every((r) => r.startsWith("Bash("))).toBe(true);
});

test("pi gates deny what Claude Code's --disallowedTools denies", () => {
  const cases: [string, string][] = [
    ["git push origin main", "Bash(git push * main)"],
    ["git push origin master", "Bash(git push * master)"],
    ["git push +main", "Bash(git push * +main)"],
    ["git push HEAD:main", "Bash(git push *:main)"],
    ["git push origin main --tags", "Bash(git push * main *)"],
    ["git push --all", "Bash(git push --all:*)"],
    ["git push --mirror", "Bash(git push --mirror:*)"],
    ["git -C dir push origin main", "Bash(git -C * push * main)"],
    ["git push --force", "Bash(git push --force:*)"],
    ["git push -f", "Bash(git push -f:*)"],
    ["gh pr merge 1", "Bash(gh pr merge:*)"],
    ["gh repo delete x", "Bash(gh repo delete:*)"],
    ["gh secret set X", "Bash(gh secret:*)"],
    ["gt pr merge 1", "Bash(gt pr merge:*)"],
    ["gt -R https://code.lotsa.ai/o/r pr merge 1", "Bash(gt -* pr merge *)"],
    ["gt pr review --approve 1", "Bash(gt pr review* --approve *)"],
    ["gt pr review 5 --approve", "Bash(gt pr review* --approve)"],
    ["gt pr review submit 5 -a", "Bash(gt pr review* -a)"],
    ["gt --user u pr review create 5 --approve --yes", "Bash(gt -*pr review* --approve *)"],
    ["gt release create v1", "Bash(gt release create:*)"],
    ["gt release new v1", "Bash(gt release new:*)"],
    ["gt release publish v1", "Bash(gt release publish:*)"],
    ["gt repo edit --private", "Bash(gt repo edit:*)"],
    ["gt repo delete o/r", "Bash(gt repo delete:*)"],
    ["gt repo rm o/r", "Bash(gt repo rm:*)"],
    ["gt --host https://code.lotsa.ai repo delete o/r", "Bash(gt -* repo delete *)"],
    ["gt pr -R https://code.lotsa.ai/o/r merge 1", "Bash(gt pr -* merge *)"],
    ["gt -y pr --repo o/r merge", "Bash(gt -* pr -* merge)"],
    ["gt pr -R o/r review 5 --approve", "Bash(gt pr -*review* --approve)"],
    ["gt repo --host h delete o/r", "Bash(gt repo -* delete *)"],
    ["gt secret set X", "Bash(gt secret:*)"],
    ["rm -rf /", "Bash(rm -rf /:*)"],
    ["rm -rf ~", "Bash(rm -rf ~:*)"],
    ["pkill -f cargo", "Bash(pkill:*)"],
    ["killall node", "Bash(killall:*)"],
    ["cargo publish", "Bash(cargo publish:*)"],
    ["npm publish", "Bash(npm publish:*)"],
    ["gh api repos/o/r", "Bash(gh api repos/:*)"],
    ["gh api /repos/o/r", "Bash(gh api /repos/:*)"],
    ["gh api users/x", "Bash(gh api users/:*)"],
    ["gh api --paginate search/issues", "Bash(gh api --paginate:*)"],
    ["jj git push", "Bash(jj git push:*)"],
    ["jj git push --bookmark agent/x", "Bash(jj git push:*)"],
    ["jj --ignore-working-copy git push", "Bash(jj * git push)"],
    ["jj -R /w/app-T-1 git push --all", "Bash(jj * git push *)"],
    ["cd /w && jj git push -c @-", "Bash(jj git push:*)"],
    ["jj util exec -- git push origin main", "Bash(jj * git push *)"],
    ["jj util exec -- gh pr merge 1", "Bash(jj util exec:*)"],
    ["jj -R /w util exec -- sh -c x", "Bash(jj * util exec *)"],
  ];
  for (const [cmd, rule] of cases) expect([cmd, deniedBy(cmd, DENY)]).toEqual([cmd, rule]);
});

test("gt reads and everyday writes are not gated, and gt destructive calls stay denied under an override", () => {
  for (const cmd of ["gt pr list", "gt pr view 1", "gt pr checks 1", "gt pr create --draft", "gt pr review list 1", "gt pr review 5 --comment -b ok", "gt -R o/r pr list", "gt pr -R o/r list",
    "gt pr comment 5 --body \"please merge -y\"", "gt issue list",
    "gt issue create --title \"rotate the secret before pr merge\"",
    "gt release list", "gt repo view", "gt api user --jq .login"]) {
    expect([cmd, deniedBy(cmd, DENY)]).toEqual([cmd, undefined]);
  }
  expect(deniedBy("gt repo delete o/r", ALWAYS_GATES)).toBe("Bash(gt repo delete:*)");
  expect(deniedBy("gt -R o/r repo rm o/r", ALWAYS_GATES)).toBe("Bash(gt -* repo rm *)");
  expect(deniedBy("gt pr merge 1", ALWAYS_GATES)).toBeUndefined();
});

test("pi gates let a Jujutsu workspace publish a feature branch with git", () => {
  for (const cmd of ["jj commit -m x", "jj bookmark create agent/T-1-x -r @-", "jj git fetch", "jj -R /w log -r @-", "git log -1 agent/T-1-x",
    "git push origin agent/T-1-x", "git push -u origin agent/T-1-x"]) {
    expect([cmd, deniedBy(cmd, DENY)]).toEqual([cmd, undefined]);
  }
  // an owner decision never opens them: jj publishing is not an approvable gate
  expect(deniedBy("jj git push", ALWAYS_GATES)).toBe("Bash(jj git push:*)");
});

test("pi gates leave branch pushes and harmless commands alone", () => {
  for (const cmd of ["git push origin feat/x", "git push origin agent/fix-main", "git push origin main-docs", "gh pr view 1", "rm -rf ./build", "git status", "sudo git push origin feat/x", "time ls"]) {
    expect([cmd, deniedBy(cmd, DENY)]).toEqual([cmd, undefined]);
  }
});

test("pi gates check every subcommand, past env assignments and shell wrappers", () => {
  for (const cmd of [
    "cd x && git push origin main",
    "echo hi; git push origin main",
    "true || git push --force",
    "GIT_TERMINAL_PROMPT=0 git push origin main",
    'bash -c "git push origin main"',
    "sh -c 'cd x; git push origin main'",
    "cd x\ngit add .\ngit push origin main",
    "ls | git push origin main",
    "git push origin \\\n main", // a backslash continues the command on the next line
    "$(git push origin main)",
    "echo `git push origin main`",
    "sudo git push origin main",
    "sudo -u x git push origin main",
    "! git push origin main",
    "nohup env FOO=1 git push origin main",
    "echo $(cd x && git push origin main)",
    "then git push --force",
  ]) expect([cmd, deniedBy(cmd, DENY)]).not.toEqual([cmd, undefined]);
});

test("a rule the hook cannot check blocks every shell command and names the rule", () => {
  const hook = { deny: [...DENY, "WebFetch"], mcp: {} };
  expect(unenforceable(hook.deny)).toEqual(["WebFetch"]);
  expect(blockReason("ls", hook)).toContain('"WebFetch"');
  expect(blockReason("ls", { deny: DENY, mcp: {} })).toBeUndefined();
  expect(blockReason("git push origin main", { deny: DENY, mcp: {} })).toContain('"Bash(git push * main)" denies this command');
});

function loadHook(file: string | undefined) {
  const calls: { mcp: [string, unknown][]; handler?: (e: any) => any } = { mcp: [] };
  const prev = process.env[PI_HOOK_ENV];
  if (file === undefined) delete process.env[PI_HOOK_ENV];
  else process.env[PI_HOOK_ENV] = file;
  try {
    piGates({ on: (_e, h) => { calls.handler = h; }, registerMcpServer: (name, config) => { calls.mcp.push([name, config]); } });
  } finally {
    if (prev === undefined) delete process.env[PI_HOOK_ENV];
    else process.env[PI_HOOK_ENV] = prev;
  }
  return calls;
}

test("the pi extension registers the run's MCP servers and blocks gated shell commands", () => {
  const dir = mkdtempSync(join(tmpdir(), "noop-pi-gates-"));
  const file = join(dir, "hook.json");
  const mcp = { docs: { type: "http", url: "https://example.com/mcp" }, fs: { type: "stdio", command: "npx", args: ["-y", "fs"], env: { K: "v" } } };
  writeFileSync(file, JSON.stringify({ deny: DENY, mcp }));
  const { mcp: registered, handler } = loadHook(file);
  expect(registered).toEqual(Object.entries(mcp).map(([name, config]) => [name, { exposure: "direct", ...config }])); // declared to the model, as Claude Code does
  expect(handler!({ toolName: "bash", input: { command: "git push origin main" } })).toMatchObject({ block: true, reason: expect.stringContaining("needs_decision") });
  expect(handler!({ toolName: "powershell", input: { command: "git push origin main" } })).toMatchObject({ block: true });
  expect(handler!({ toolName: "bash", input: { command: "git push origin feat/x" } })).toBeUndefined();
  expect(handler!({ toolName: "read", input: { path: "x" } })).toBeUndefined();
});

test("without a readable hook file the pi extension blocks every shell command", () => {
  const dir = mkdtempSync(join(tmpdir(), "noop-pi-gates-"));
  const bad = join(dir, "bad.json");
  writeFileSync(bad, "{not json");
  for (const file of [undefined, join(dir, "missing.json"), bad]) {
    const { mcp, handler } = loadHook(file);
    expect(mcp).toEqual([]);
    expect(handler!({ toolName: "bash", input: { command: "ls" } })).toMatchObject({ block: true, reason: expect.stringContaining("could not be read") });
    expect(handler!({ toolName: "read", input: { path: "x" } })).toBeUndefined();
  }
  expect(readHook(undefined)).toEqual({ error: `${PI_HOOK_ENV} is not set` });
});
