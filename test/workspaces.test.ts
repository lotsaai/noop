import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { workspaceNote } from "../src/runner";
import { jjWorkspaces, strayWorkspaces, taskWorkspace, workspaceBlocker, workspaceName } from "../src/workspaces";

const tmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));
const HOME0 = process.env.NOOP_HOME;
afterEach(() => { process.env.NOOP_HOME = HOME0; });

async function repoIn(dir: string): Promise<string> {
  mkdirSync(dir, { recursive: true });
  await $`git -C ${dir} init -q -b main && git -C ${dir} -c user.email=t@t -c user.name=t commit -q --no-gpg-sign --allow-empty -m init`.quiet();
  writeFileSync(join(dir, "README.md"), "x");
  await $`git -C ${dir} add README.md && git -C ${dir} -c user.email=t@t -c user.name=t commit -q --no-gpg-sign -m readme`.quiet();
  return dir;
}

/** Runs `fn` with a PATH that has git and no jj, as on a machine that never installed Jujutsu. */
async function withoutJj<T>(fn: () => Promise<T>): Promise<T> {
  const bin = tmp("noop-nojj-");
  symlinkSync(Bun.which("git")!, join(bin, "git"));
  const saved = process.env.PATH;
  process.env.PATH = bin;
  try {
    expect(Bun.which("jj", { PATH: process.env.PATH })).toBeNull();
    return await fn();
  } finally { process.env.PATH = saved; }
}

test("a repo task runs in its own worktree under the workspace root, never in the owner's checkout", () => withoutJj(async () => {
  const home = tmp("noop-ws-");
  const repo = await repoIn(join(home, "work", "nsh"));
  const cfg = { resources: { workspace_dir: join(home, ".noop", "work") } };
  const dir = join(home, ".noop", "work", "nsh-T-1");
  expect(await taskWorkspace({ id: "T-1", repo }, cfg, "/hub")).toEqual({ ok: true, cwd: dir, kind: "git" });
  expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("x");
  // the owner's checkout keeps its branch; the worktree is detached so the agent makes its own branch
  expect((await $`git -C ${repo} branch --show-current`.text()).trim()).toBe("main");
  expect((await $`git -C ${dir} branch --show-current`.text()).trim()).toBe("");
  // a resumed task finds the same worktree
  writeFileSync(join(dir, "wip.txt"), "keep");
  expect(await taskWorkspace({ id: "T-1", repo }, cfg, "/hub")).toEqual({ ok: true, cwd: dir, kind: "git" });
  expect(existsSync(join(dir, "wip.txt"))).toBe(true);
  // tasks without a repo keep the fallback (the hub)
  expect(await taskWorkspace({ id: "T-2" }, cfg, "/hub")).toEqual({ ok: true, cwd: "/hub", kind: "hub" });
}));

test("a repo given as its remote name runs in a worktree of the checkout whose origin it is; none found fails the task", () => withoutJj(async () => {
  const home = tmp("noop-ws-");
  await repoIn(join(home, "work", "acme", "other"));
  const repo = await repoIn(join(home, "work", "fork", "renamed"));
  await $`git -C ${repo} remote add origin https://git.invalid/Acme/tool.git`.quiet();
  const cfg = { resources: { work_dirs: [join(home, "work")], workspace_dir: join(home, ".noop", "work") } };
  const dir = join(home, ".noop", "work", "tool-T-6");
  expect(await taskWorkspace({ id: "T-6", repo: "git.invalid/acme/tool" }, cfg, "/hub")).toEqual({ ok: true, cwd: dir, kind: "git" });
  expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("x");
  await $`git -C ${repo} remote set-url origin https://git.invalid/acme/moved.git`.quiet(); // a resumed task keeps its workspace
  expect(await taskWorkspace({ id: "T-6", repo: "git.invalid/acme/tool" }, cfg, "/hub")).toEqual({ ok: true, cwd: dir, kind: "git" });
  const gh = await repoIn(join(home, "work", "gh"));
  await $`git -C ${gh} remote add origin https://github.com/Acme/Gh.git`.quiet();
  expect(await taskWorkspace({ id: "T-8", repo: "github.com/acme/gh" }, cfg, "/hub")).toEqual({ ok: true, cwd: join(home, ".noop", "work", "gh-T-8"), kind: "git" });
  const miss = await taskWorkspace({ id: "T-7", repo: "acme/other" }, cfg, "/hub");
  expect(miss).toEqual({ ok: false, reason: `no checkout of acme/other on this machine: no git repo whose origin is acme/other in ${join(home, "work")} or one folder below ([resources] work_dirs)` });
  expect(existsSync(join(home, ".noop", "work", "other-T-7"))).toBe(false);
}));

test("when no worktree can be made the task still runs under the workspace root", () => withoutJj(async () => {
  const home = tmp("noop-ws-");
  const notRepo = join(home, "work", "plain");
  mkdirSync(notRepo, { recursive: true });
  const cfg = { resources: { workspace_dir: join(home, ".noop", "work") } };
  const dir = join(home, ".noop", "work", workspaceName(notRepo, "T-3"));
  expect(await taskWorkspace({ id: "T-3", repo: notRepo }, cfg, "/hub")).toEqual({ ok: true, cwd: dir, kind: "scratch" });
  expect(existsSync(dir)).toBe(true);
}));

test("an unknown backend, or jj selected where it is missing, starts nothing; existing worktrees and no-repo tasks still run", () => withoutJj(async () => {
  const home = tmp("noop-ws-");
  process.env.NOOP_HOME = join(home, "noop");
  const repo = await repoIn(join(home, "work", "nsh"));
  const root = join(home, "noop", "work");
  const git = { resources: { workspace_dir: root } };
  const jj = { resources: { workspace_dir: root, workspace_backend: "jj" } };
  const hg = { resources: { workspace_dir: root, workspace_backend: "hg" } };
  expect(workspaceBlocker({ id: "T-4", repo }, hg)).toBe('[resources] workspace_backend = "hg" is neither "git" nor "jj"');
  expect(await taskWorkspace({ id: "T-4", repo }, hg, "/hub")).toEqual({ ok: false, reason: '[resources] workspace_backend = "hg" is neither "git" nor "jj"' });
  expect(workspaceBlocker({ id: "T-4", repo }, jj)).toBe("jj is not on PATH");
  expect(await taskWorkspace({ id: "T-4", repo }, jj, "/hub")).toEqual({ ok: false, reason: "jj is not on PATH" });
  expect(existsSync(join(root, "nsh-T-4"))).toBe(false); // no empty folder to run in
  expect(existsSync(join(home, "noop", "jj"))).toBe(false);
  // a Git worktree made before the switch resumes with Git, and a task without a repo never needs jj
  expect((await taskWorkspace({ id: "T-5", repo }, git, "/hub")).ok).toBe(true);
  expect(workspaceBlocker({ id: "T-5", repo }, jj)).toBe("");
  expect(await taskWorkspace({ id: "T-5", repo }, jj, "/hub")).toEqual({ ok: true, cwd: join(root, "nsh-T-5"), kind: "git" });
  expect(await taskWorkspace({ id: "T-6" }, jj, "/hub")).toEqual({ ok: true, cwd: "/hub", kind: "hub" });
}));

test("strayWorkspaces lists worktrees and task folders left next to or inside the owner's repos", async () => {
  const home = tmp("noop-ws-");
  const repo = await repoIn(join(home, "work", "nsh"));
  const cfg = { resources: { work_dirs: [join(home, "work")], workspace_dir: join(home, ".noop", "work"), scratch_dirs: [] } };
  await taskWorkspace({ id: "T-9", repo }, cfg, "/hub"); // managed: not stray
  await $`git -C ${repo} worktree add -q --detach ${join(home, "work", "nsh-T-11040")}`.quiet();
  await $`git -C ${repo} worktree add -q --detach ${join(repo, ".claude", "worktrees", "agent-a1")}`.quiet();
  await $`git -C ${repo} worktree add -q --detach ${join(home, "elsewhere")}`.quiet();
  const stray = await strayWorkspaces(cfg, home);
  const kinds = Object.fromEntries(stray.map((s) => [s.path, s.kind]));
  expect(kinds).toEqual({
    [join(home, "elsewhere")]: "worktree",
    [join(home, "work", "nsh-T-11040")]: "task-dir",
    [join(repo, ".claude", "worktrees", "agent-a1")]: "claude-worktree",
  });
  // listing removes nothing
  expect(existsSync(join(home, "work", "nsh-T-11040"))).toBe(true);
});

test("the prompt points the agent at its worktree and keeps it out of the owner's checkout", () => {
  const note = workspaceNote({ id: "T-7", repo: "~/work/nsh", workspace: "/h/.noop/work/nsh-T-7", workspace_kind: "git" }, "/h/.noop/data");
  expect(note).toContain("/h/.noop/work/nsh-T-7 — your own git worktree");
  expect(note).toContain("never switch its branch");
  expect(note).toContain("~/.noop/work");
  expect(note).toContain("git worktree add ~/.noop/work/<repo>-T-7-2");
  expect(note).not.toContain("Jujutsu");
  expect(note).not.toContain("agent-hub");
  expect(workspaceNote({ id: "T-8" }, "/h/.noop/data").startsWith("/h/.noop/data")).toBe(true);
});

test("a Jujutsu workspace gets jj instructions and a git publishing path, not git worktree ones", () => {
  const note = workspaceNote({ id: "T-7", repo: "~/work/nsh", workspace: "/h/.noop/work/nsh-T-7", workspace_kind: "jj" }, "/h/.noop/data");
  expect(note).toContain("/h/.noop/work/nsh-T-7 — your own Jujutsu workspace of ~/work/nsh, colocated with Git");
  expect(note).toContain("jj bookmark create <branch> -r @-");
  expect(note).toContain("git push origin <branch>");
  expect(note).toContain("never switch its branch");
  expect(note).toContain("jj workspace add ~/.noop/work/<repo>-T-7-2");
  expect(note).not.toContain("git worktree");
  expect(note).not.toContain("detached at");
});

// ------------------------------------------------------------------ Jujutsu workspaces (real jj, local origins)
// They need jj 0.48 and run only when asked (NOOP_TEST_JJ=1 bun test): a machine without the optional binary skips
// them visibly instead of passing them, and self-update's plain `bun test` never depends on jj.
const JJ = process.env.NOOP_TEST_JJ === "1";
if (JJ && !Bun.which("jj")) throw new Error("NOOP_TEST_JJ=1 but jj is not on PATH");
const jjTest = JJ ? test : test.skip;
if (JJ) Object.assign(process.env, { JJ_CONFIG: "/dev/null", JJ_USER: "t", JJ_EMAIL: "t@t" });

const commitFile = async (dir: string, file: string, text: string) => {
  writeFileSync(join(dir, file), text);
  await $`git -C ${dir} add ${file} && git -C ${dir} -c user.email=t@t -c user.name=t commit -q --no-gpg-sign -m ${file}`.quiet();
  return (await $`git -C ${dir} rev-parse HEAD`.text()).trim();
};

/** The owner's checkout at `src`, whose origin is a local bare repo with the default branch `develop` (not main). */
async function jjOrigin(home: string, src = join(home, "work", "app"), text = "v1") {
  const bare = `${src}-origin.git`;
  mkdirSync(src, { recursive: true });
  await $`git init -q -b develop ${src} && git init -q --bare -b develop ${bare} && git -C ${src} remote add origin ${bare}`.quiet();
  const base = await commitFile(src, "README.md", text);
  await $`git -C ${src} push -q -u origin develop`.quiet();
  return { src, bare, base };
}

/** Everything the owner's checkout holds that Noop must not change: files, index bytes, refs, HEAD, and no jj state. */
const ownerState = async (src: string) => ({
  files: readdirSync(src).sort().map((f) => [f, f === ".git" ? "" : readFileSync(join(src, f), "utf8")]),
  index: new Bun.CryptoHasher("sha1").update(readFileSync(join(src, ".git", "index"))).digest("hex"),
  refs: (await $`git -C ${src} for-each-ref --format=${"%(refname) %(objectname)"}`.text()).trim(),
  head: (await $`git -C ${src} rev-parse HEAD`.text()).trim(),
  status: (await $`git -C ${src} --no-optional-locks status --porcelain`.text()).trim(),
  gitEntries: readdirSync(join(src, ".git")).sort(),
});

const jjCfg = (home: string, backend = "jj") => ({ resources: { workspace_dir: join(home, "noop", "work"), workspace_backend: backend } });
/** The commit Git's HEAD and jj's working-copy parent point to in a workspace. */
const at = async (dir: string) => ({
  git: (await $`git -C ${dir} rev-parse HEAD`.text()).trim(),
  jj: (await $`jj -R ${dir} --ignore-working-copy log --no-graph -r @- -T commit_id`.text()).trim(),
});
const clones = (home: string) => readdirSync(join(home, "noop", "jj", "clones"));
const tasksIn = async (home: string) => (await $`jj -R ${join(home, "noop", "jj", "clones", clones(home)[0])} --ignore-working-copy workspace list -T ${'name ++ "\n"'}`.text())
  .trim().split("\n").filter((n) => n !== "default").map((n) => n.replace(/-[0-9a-f]{8}$/, "")).sort();

jjTest("simultaneous tasks start at origin's default branch in their own jj workspaces; the owner's checkout is only read", async () => {
  const home = tmp("noop-jj-");
  process.env.NOOP_HOME = join(home, "noop");
  const { src, bare, base } = await jjOrigin(home);
  const before = await ownerState(src);
  const cfg = jjCfg(home), root = join(home, "noop", "work");
  const [a, b] = await Promise.all([taskWorkspace({ id: "T-1", repo: src }, cfg, "/hub"), taskWorkspace({ id: "T-2", repo: src }, cfg, "/hub")]);
  expect(a).toEqual({ ok: true, cwd: join(root, "app-T-1"), kind: "jj" });
  expect(b).toEqual({ ok: true, cwd: join(root, "app-T-2"), kind: "jj" });
  for (const dir of ["app-T-1", "app-T-2"]) {
    expect(await at(join(root, dir))).toEqual({ git: base, jj: base });
    expect(readFileSync(join(root, dir, "README.md"), "utf8")).toBe("v1");
  }
  expect(clones(home)).toHaveLength(1); // one clone per source repo, shared by both tasks
  expect(await tasksIn(home)).toEqual(["T-1", "T-2"]);
  // origin moves on: a new task starts at the new tip, a running one stays where it was
  const pusher = join(home, "pusher");
  await $`git clone -q ${bare} ${pusher}`.quiet();
  const next = await commitFile(pusher, "README.md", "v2");
  await $`git -C ${pusher} push -q origin develop`.quiet();
  expect(await taskWorkspace({ id: "T-3", repo: src }, cfg, "/hub")).toEqual({ ok: true, cwd: join(root, "app-T-3"), kind: "jj" });
  expect(await at(join(root, "app-T-3"))).toEqual({ git: next, jj: next });
  expect(await at(join(root, "app-T-1"))).toEqual({ git: base, jj: base });
  expect(clones(home)).toHaveLength(1);
  expect(await ownerState(src)).toEqual(before);
  expect(jjWorkspaces().map((w) => [w.task, w.path, w.base]).sort()).toEqual([["T-1", join(root, "app-T-1"), base], ["T-2", join(root, "app-T-2"), base], ["T-3", join(root, "app-T-3"), next]]);
  // a restart after switching back to Git resumes the jj workspace with jj, edit included; a Git one stays Git
  writeFileSync(join(root, "app-T-1", "wip.txt"), "keep");
  expect(await taskWorkspace({ id: "T-1", repo: src }, jjCfg(home, "git"), "/hub")).toEqual({ ok: true, cwd: join(root, "app-T-1"), kind: "jj" });
  expect(readFileSync(join(root, "app-T-1", "wip.txt"), "utf8")).toBe("keep");
  expect(await taskWorkspace({ id: "T-4", repo: src }, jjCfg(home, "git"), "/hub")).toEqual({ ok: true, cwd: join(root, "app-T-4"), kind: "git" });
  expect(await taskWorkspace({ id: "T-4", repo: src }, cfg, "/hub")).toEqual({ ok: true, cwd: join(root, "app-T-4"), kind: "git" });
});

jjTest("repos with the same folder name get their own clones", async () => {
  const home = tmp("noop-jj-");
  process.env.NOOP_HOME = join(home, "noop");
  const one = await jjOrigin(home, join(home, "a", "app"), "from a");
  const two = await jjOrigin(home, join(home, "b", "app"), "from b");
  const cfg = jjCfg(home), root = join(home, "noop", "work");
  expect((await taskWorkspace({ id: "T-5", repo: one.src }, cfg, "/hub")).ok).toBe(true);
  expect((await taskWorkspace({ id: "T-6", repo: two.src }, cfg, "/hub")).ok).toBe(true);
  expect(clones(home)).toHaveLength(2);
  expect(readFileSync(join(root, "app-T-5", "README.md"), "utf8")).toBe("from a");
  expect(readFileSync(join(root, "app-T-6", "README.md"), "utf8")).toBe("from b");
  expect(await at(join(root, "app-T-6"))).toEqual({ git: two.base, jj: two.base });
});

jjTest("unsupported sources, a changed origin and unknown or broken checkouts fail with a reason and keep what exists", async () => {
  const home = tmp("noop-jj-");
  process.env.NOOP_HOME = join(home, "noop");
  const cfg = jjCfg(home), root = join(home, "noop", "work");
  const plain = join(home, "work", "plain");
  mkdirSync(plain, { recursive: true });
  const local = await repoIn(join(home, "work", "local"));
  const split = await jjOrigin(home, join(home, "work", "split"));
  await $`git -C ${split.src} remote set-url --push origin ${join(home, "elsewhere.git")}`.quiet();
  const reason = async (id: string, repo: string) => { const ws = await taskWorkspace({ id, repo }, cfg, "/hub"); return ws.ok ? "" : ws.reason; };
  expect(await reason("T-10", plain)).toContain("is not a Git checkout");
  expect(await reason("T-11", local)).toContain("has no origin remote");
  expect(await reason("T-12", split.src)).toContain(`pushes to ${join(home, "elsewhere.git")}`);
  for (const d of ["plain-T-10", "local-T-11", "split-T-12"]) expect(existsSync(join(root, d))).toBe(false);
  // origin changed after Noop cloned it: new tasks stop, the clone and the existing workspace stay
  const { src } = await jjOrigin(home);
  expect((await taskWorkspace({ id: "T-13", repo: src }, cfg, "/hub")).ok).toBe(true);
  writeFileSync(join(root, "app-T-13", "wip.txt"), "keep");
  const moved = await jjOrigin(home, join(home, "other", "app"));
  await $`git -C ${src} remote set-url origin ${moved.bare}`.quiet();
  expect(await reason("T-14", src)).toContain("changed from");
  expect(existsSync(join(root, "app-T-14"))).toBe(false);
  expect(await taskWorkspace({ id: "T-13", repo: src }, cfg, "/hub")).toEqual({ ok: true, cwd: join(root, "app-T-13"), kind: "jj" });
  expect(readFileSync(join(root, "app-T-13", "wip.txt"), "utf8")).toBe("keep");
  // a jj checkout Noop has no record of, at the path a task would get, is neither reused nor replaced
  mkdirSync(join(root, "app-T-15", ".jj"), { recursive: true });
  writeFileSync(join(root, "app-T-15", "edit.txt"), "someone's work");
  expect(await reason("T-15", src)).toContain("without a Noop record");
  expect(readFileSync(join(root, "app-T-15", "edit.txt"), "utf8")).toBe("someone's work");
  // a broken checkout or a corrupt record fails the start; nothing is recreated over it
  rmSync(join(root, "app-T-13", ".jj", "repo"));
  expect(await reason("T-13", src)).toContain("app-T-13");
  expect(readFileSync(join(root, "app-T-13", "wip.txt"), "utf8")).toBe("keep");
  writeFileSync(join(home, "noop", "jj", "workspaces", "app-T-13.json"), "{oops");
  expect(await reason("T-13", src)).not.toBe("");
  expect(readFileSync(join(root, "app-T-13", "wip.txt"), "utf8")).toBe("keep");
});

jjTest("a creation cut short before or after `jj workspace add` is finished by the next start", async () => {
  const home = tmp("noop-jj-");
  process.env.NOOP_HOME = join(home, "noop");
  const { src, base } = await jjOrigin(home);
  const cfg = jjCfg(home), root = join(home, "noop", "work");
  // a jj that dies around `workspace add`, as a crash or a killed daemon would leave it
  const bin = tmp("noop-cut-"), real = Bun.which("jj")!;
  writeFileSync(join(bin, "jj"), `#!/bin/sh\ncase "$*" in *"workspace add"*) [ "$NOOP_CUT" = before ] && exit 9; "${real}" "$@"; exit 9 ;; esac\nexec "${real}" "$@"\n`);
  chmodSync(join(bin, "jj"), 0o755);
  const saved = process.env.PATH;
  for (const [id, cut] of [["T-20", "before"], ["T-21", "after"]]) {
    process.env.PATH = `${bin}:${saved}`; process.env.NOOP_CUT = cut;
    try { expect((await taskWorkspace({ id, repo: src }, cfg, "/hub")).ok).toBe(false); } finally { process.env.PATH = saved; delete process.env.NOOP_CUT; }
    expect(existsSync(join(root, `app-${id}`))).toBe(cut === "after"); // a full checkout no agent ever saw
    expect(await taskWorkspace({ id, repo: src }, cfg, "/hub")).toEqual({ ok: true, cwd: join(root, `app-${id}`), kind: "jj" });
    expect(await at(join(root, `app-${id}`))).toEqual({ git: base, jj: base });
  }
  // the half-made registration was forgotten: one workspace per task, in jj and in Git
  expect(await tasksIn(home)).toEqual(["T-20", "T-21"]);
  expect((await $`git -C ${join(home, "noop", "jj", "clones", clones(home)[0])} worktree list --porcelain`.text()).match(/^worktree /gm)).toHaveLength(3);
});

jjTest("a [gates] direct_push repo keeps Git workspaces in jj mode, with the reason logged", async () => {
  const home = tmp("noop-jj-");
  process.env.NOOP_HOME = join(home, "noop");
  const src = await repoIn(join(home, "work", "docs"));
  await $`git -C ${src} remote add origin https://github.com/acme/docs.git`.quiet();
  const lines: string[] = [];
  const saved = process.env.GIT_ALLOW_PROTOCOL;
  process.env.GIT_ALLOW_PROTOCOL = "file"; // offline: the Git path's fetch fails at once instead of reaching GitHub
  try {
    const cfg = { ...jjCfg(home), gates: { direct_push: ["acme/docs"] } };
    expect(await taskWorkspace({ id: "T-30", repo: src }, cfg, "/hub", (l) => lines.push(l))).toEqual({ ok: true, cwd: join(home, "noop", "work", "docs-T-30"), kind: "git" });
  } finally { if (saved === undefined) delete process.env.GIT_ALLOW_PROTOCOL; else process.env.GIT_ALLOW_PROTOCOL = saved; }
  expect(lines.join("\n")).toContain("acme/docs is in [gates] direct_push");
  expect(existsSync(join(home, "noop", "jj", "clones"))).toBe(false);
});
