import { expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { alertStatePath, allowedParallel, busyShare, canRunHeavy, cleanupLine, diskAlertDue, pressureOf, readAlertState, staleDerivedData, writeAlertState } from "../src/resources";

test("busyShare measures the busy fraction of a CPU tick delta", () => {
  expect(busyShare(null, { idle: 100, total: 200 })).toBeNull(); // no baseline
  expect(busyShare({ idle: 100, total: 200 }, { idle: 100, total: 200 })).toBeNull(); // no time passed
  expect(busyShare({ idle: 100, total: 200 }, { idle: 150, total: 300 })).toBe(0.5);
  expect(busyShare({ idle: 100, total: 200 }, { idle: 200, total: 300 })).toBe(0);
  expect(busyShare({ idle: 100, total: 200 }, { idle: 100, total: 300 })).toBe(1);
  expect(busyShare({ idle: 100, total: 200 }, { idle: 50, total: 100 })).toBeNull(); // counters went backwards
});

test("pressureOf prefers measured CPU utilisation and falls back to load/cores", () => {
  const mac = { cores: 8, load1: 12.4, loadRatio: 1.55, memFreePct: 29, diskFreeGB: 179, diskFreePct: 36 };
  expect(pressureOf({ ...mac, cpuBusyPct: 33 })).toBe(0.33);
  expect(pressureOf({ ...mac, cpuBusyPct: null })).toBe(1.55);
  expect(pressureOf(mac)).toBe(1.55); // absent = unknown
});

// The regression the owner reported: this Mac is two thirds idle but loadavg counts every GUI thread, so
// loadRatio ~1.5-4 pinned the fleet to one agent while host.max_parallel was 4.
test("allowedParallel honours max_parallel when the CPU is idle even if loadavg says otherwise", () => {
  const idleMac = { cores: 8, load1: 12.4, loadRatio: 1.55, cpuBusyPct: 33, memFreePct: 29, diskFreeGB: 179, diskFreePct: 36 };
  const cfg = { host: { max_parallel: 4 } } as any;
  expect(allowedParallel(idleMac, cfg, 0)).toBe(4);
  expect(allowedParallel(idleMac, cfg, 3)).toBe(4);
  // the throttle must still bite when the CPU is genuinely saturated
  expect(allowedParallel({ ...idleMac, cpuBusyPct: 95 }, cfg, 0)).toBe(1);
  expect(allowedParallel({ ...idleMac, cpuBusyPct: 95 }, cfg, 3)).toBe(3);
  expect(allowedParallel({ ...idleMac, cpuBusyPct: 80 }, cfg, 0)).toBe(2);
});

test("allowedParallel still stops on low memory/disk and falls back to cores/3", () => {
  const s = { cores: 8, load1: 1, loadRatio: 0.12, cpuBusyPct: 20, memFreePct: 29, diskFreeGB: 179, diskFreePct: 36 };
  expect(allowedParallel({ ...s, memFreePct: 8 }, { host: { max_parallel: 4 } } as any, 0)).toBe(0);
  expect(allowedParallel({ ...s, diskFreeGB: 3 }, { host: { max_parallel: 4 } } as any, 2)).toBe(1);
  expect(allowedParallel(s, {} as any, 0)).toBe(2); // max(2, floor(8/3))
});

test("canRunHeavy reads the same pressure signal", () => {
  const s = { cores: 8, load1: 12, loadRatio: 1.5, cpuBusyPct: 33, memFreePct: 40, diskFreeGB: 100, diskFreePct: 30 };
  const cfg = { resources: { heavy_max_load: 0.5 } } as any;
  expect(canRunHeavy(s, cfg, 0)).toBe(true);
  expect(canRunHeavy({ ...s, cpuBusyPct: 70 }, cfg, 0)).toBe(false);
});

const plist = (date: string) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>LastAccessedDate</key><date>${date}</date>
<key>WorkspacePath</key><string>/x/App.xcworkspace</string></dict></plist>`;

test.skipIf(process.platform !== "darwin")("staleDerivedData picks idle and orphaned project folders only", async () => {
  const root = mkdtempSync(join(tmpdir(), "dd-"));
  const now = Date.parse("2026-11-06T00:00:00Z");
  const mk = (name: string, date?: string) => {
    mkdirSync(join(root, name));
    if (date) writeFileSync(join(root, name, "info.plist"), plist(date));
  };
  mk("App-active", "2026-11-05T00:00:00Z");
  mk("App-idle", "2026-10-20T00:00:00Z");
  mk("App-orphan");
  utimesSync(join(root, "App-orphan"), new Date(now - 3 * 86400e3), new Date(now - 3 * 86400e3));
  for (const shared of ["ModuleCache.noindex", "SDKExplicitPrecompiledModules", "Files-abc"]) mk(shared);
  try {
    const got = (await staleDerivedData(root, 7, now)).map((p) => p.slice(root.length + 1)).sort();
    expect(got).toEqual(["App-idle", "App-orphan"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("diskAlertDue alerts once, then only after 6h or another 5GB drop", () => {
  const at = 1_800_000_000_000;
  expect(diskAlertDue({ at: 0, freeGB: Infinity }, at, 51)).toBe(true); // never alerted
  expect(diskAlertDue({ at, freeGB: 51 }, at + 30 * 60_000, 51)).toBe(false); // the 30-min re-alert loop
  expect(diskAlertDue({ at, freeGB: 51 }, at + 5.9 * 3600_000, 50)).toBe(false);
  expect(diskAlertDue({ at, freeGB: 51 }, at + 30 * 60_000, 46)).toBe(true); // worse by 5GB
  expect(diskAlertDue({ at, freeGB: 51 }, at + 6 * 3600_000, 51)).toBe(true); // reminder after 6h
});

test("the disk alert debounce survives a daemon restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "noop-disk-alert-"));
  const p = join(dir, "disk-alert.json");
  try {
    expect(readAlertState(p).at).toBe(0); // no file yet: never alerted
    const alerted = { at: 1_800_000_000_000, freeGB: 21 };
    writeAlertState(alerted, p);
    expect(readAlertState(p)).toEqual(alerted);
    // a fresh daemon (self-update restart) must not page again until 6h have passed
    expect(diskAlertDue(readAlertState(p), alerted.at + 30 * 60_000, 21)).toBe(false);
    expect(diskAlertDue(readAlertState(p), alerted.at + 6.1 * 3600_000, 21)).toBe(true); // the 6h reminder still fires
    writeFileSync(p, "not json");
    expect(readAlertState(p).at).toBe(0); // a corrupt file degrades to "never alerted"
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// The bug a reviewer caught on the first version of this fix: the state path was hardcoded to ~/.noop, which may
// not exist on a $NOOP_HOME or legacy ~/.agent-hub install (and two NOOP_HOMEs would share one file), so the write
// failed silently and every restart alerted again — the very bug the fix targets.
test("the disk alert state follows the machine-local home, not a hardcoded ~/.noop", () => {
  const prev = process.env.NOOP_HOME;
  const home = mkdtempSync(join(tmpdir(), "noop-home-"));
  try {
    process.env.NOOP_HOME = home;
    expect(alertStatePath()).toBe(join(home, "disk-alert.json"));
    const alerted = { at: 1_800_000_000_000, freeGB: 20 };
    writeAlertState(alerted); // no explicit path: must land under the machine-local home
    expect(existsSync(join(home, "disk-alert.json"))).toBe(true);
    expect(readAlertState()).toEqual(alerted);
  } finally {
    if (prev === undefined) delete process.env.NOOP_HOME; else process.env.NOOP_HOME = prev;
    rmSync(home, { recursive: true, force: true });
  }
});

// The grandchild of the alert bug above: a pass that frees nothing used to journal "nothing big" anyway, 26 times in
// 8h while free space fell 23GB → 10GB, so the one line that mattered was buried.
test("cleanupLine stays silent when a pass freed nothing", () => {
  expect(cleanupLine(0, [], 10)).toBeNull();
  expect(cleanupLine(80e6, [], 10)).toBeNull(); // noise floor
  expect(cleanupLine(2.5e9, ["rust incremental caches: 2.5GB"], 43)).toBe("🧹 disk cleanup freed 2.5GB → 43GB free (rust incremental caches: 2.5GB)");
});

test("taskIdsInName finds the task a scratch dir was made for", () => {
  const { taskIdsInName } = require("../src/resources");
  expect(taskIdsInName("t10829-prof")).toEqual(["T-10829"]);
  expect(taskIdsInName("gf-10648")).toEqual(["T-10648"]);
  expect(taskIdsInName("nsh-T-H0057")).toEqual(["T-H0057"]);
  expect(taskIdsInName("allsum-nsh-T10105")).toEqual(["T-10105"]);
  expect(taskIdsInName("noop")).toEqual([]);
  expect(taskIdsInName("gf178")).toEqual([]); // a PR number, not a task id
});

test("judgeScratch keeps open-task, busy, recent and unpushed dirs and removes the rest", async () => {
  const { judgeScratch } = require("../src/resources");
  const base = { open: new Set(["T-10866"]), busy: new Set<string>(), minIdleDays: 7, closedIdleDays: 1, hasWork: async () => false };
  expect(await judgeScratch("/w/noop-T-10866", { ...base, idleDays: 30 })).toBe("keep-open-task");
  expect(await judgeScratch("/w/nsh", { ...base, busy: new Set(["/w/nsh/sub"]), idleDays: 30 })).toBe("keep-busy");
  expect(await judgeScratch("/w/t10500-x", { ...base, idleDays: 0.5 })).toBe("keep-recent");
  expect(await judgeScratch("/w/t10500-x", { ...base, idleDays: 2 })).toBe("remove");
  expect(await judgeScratch("/w/nsh", { ...base, idleDays: 2 })).toBe("keep-recent"); // shared checkout idles longer
  expect(await judgeScratch("/w/nsh", { ...base, idleDays: 8 })).toBe("remove");
  expect(await judgeScratch("/w/t10500-x", { ...base, idleDays: 9, hasWork: async () => true })).toBe("keep-work");
  // loose files / uncommitted edits of a closed task go once stale; unpushed commits and unnamed dirs stay
  const files = async () => "files" as const, commits = async () => "commits" as const;
  const stale = { treeIdleDays: () => 30 };
  expect(await judgeScratch("/w/T-10500-logs", { ...base, idleDays: 2, hasWork: files })).toBe("keep-work");
  expect(await judgeScratch("/w/T-10500-logs", { ...base, idleDays: 4, hasWork: files, ...stale })).toBe("remove");
  expect(await judgeScratch("/w/T-10500-logs", { ...base, idleDays: 5, staleDays: 3, hasWork: files, ...stale })).toBe("remove");
  expect(await judgeScratch("/w/T-10500-logs", { ...base, idleDays: 9, hasWork: files, treeIdleDays: () => 0.5 })).toBe("keep-work"); // written deep inside
  expect(await judgeScratch("/w/nsh-T-10500", { ...base, idleDays: 90, hasWork: commits })).toBe("keep-work");
  expect(await judgeScratch("/w/scratch", { ...base, idleDays: 90, hasWork: files })).toBe("keep-work");
});

test("reapScratch keeps fresh plain dirs and loose files, drops stale ones, and never drops unpushed commits", async () => {
  const { reapScratch } = require("../src/resources");
  const { execSync } = require("node:child_process");
  const root = mkdtempSync(join(tmpdir(), "noop-scratch-"));
  const git = (cwd: string, cmd: string) => execSync(`git -c user.email=t@t -c user.name=t ${cmd}`, { cwd, stdio: "ignore" });
  const old = new Date(Date.now() - 30 * 86400e3);
  const age = (...ps: string[]) => ps.forEach((p) => utimesSync(p, old, old));
  try {
    git(root, "init -q --bare origin.git");
    git(root, "clone -q origin.git t10500-clone");
    git(join(root, "t10500-clone"), "commit -q --no-gpg-sign --allow-empty -m x");
    git(join(root, "t10500-clone"), "push -q origin HEAD");
    const clone = join(root, "t10500-clone");
    age(join(clone, ".git", "index"), join(clone, ".git", "HEAD"), join(clone, ".git"), clone);
    mkdirSync(join(root, "t10501-notes"));
    writeFileSync(join(root, "t10501-notes", "credentials.json"), "{}");
    age(join(root, "t10501-notes", "credentials.json"), join(root, "t10501-notes"));
    mkdirSync(join(root, "t10502-wrap"));
    git(join(root, "t10502-wrap"), "clone -q ../origin.git repo");
    writeFileSync(join(root, "t10502-wrap", "repo", "edit.txt"), "uncommitted");
    age(join(root, "t10502-wrap", "repo", "edit.txt"), join(root, "t10502-wrap", "repo"), join(root, "t10502-wrap"));
    writeFileSync(join(root, "notes.txt"), "x");
    age(join(root, "notes.txt"), join(root, "origin.git"));
    mkdirSync(join(root, "t10503-wrap"));
    git(join(root, "t10503-wrap"), "clone -q ../origin.git repo");
    git(join(root, "t10503-wrap", "repo"), "commit -q --no-gpg-sign --allow-empty -m local");
    age(join(root, "t10503-wrap"), join(root, "t10503-wrap", "repo"));
    mkdirSync(join(root, "t10504-deep", "apps"), { recursive: true });
    git(join(root, "t10504-deep", "apps"), "clone -q ../../origin.git repo");
    git(join(root, "t10504-deep", "apps", "repo"), "commit -q --no-gpg-sign --allow-empty -m local");
    for (const p of [join(root, "t10504-deep", "apps", "repo"), join(root, "t10504-deep", "apps"), join(root, "t10504-deep")]) age(p);
    // 30 days idle is under a 60-day stale threshold: plain dirs and dirty checkouts stay
    const res = await reapScratch({ resources: { scratch_dirs: [root], scratch_stale_days: 60 } }, new Set(), true);
    expect(res.removed).toBe(1);
    expect(existsSync(clone)).toBe(false); // pushed and clean: safe to reclaim
    expect(existsSync(join(root, "t10501-notes", "credentials.json"))).toBe(true);
    expect(existsSync(join(root, "t10502-wrap", "repo", "edit.txt"))).toBe(true);
    expect(existsSync(join(root, "notes.txt"))).toBe(true);
    // past the default 3 days they go, except the wrapper holding a commit no remote has
    const res2 = await reapScratch({ resources: { scratch_dirs: [root] } }, new Set(), true);
    expect(res2.removed).toBe(3);
    expect(existsSync(join(root, "notes.txt"))).toBe(false); // loose files at the root go after the stale days too
    expect(existsSync(join(root, "t10501-notes"))).toBe(false);
    expect(existsSync(join(root, "t10502-wrap"))).toBe(false);
    expect(existsSync(join(root, "t10503-wrap", "repo"))).toBe(true);
    expect(existsSync(join(root, "t10504-deep", "apps", "repo"))).toBe(true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// Jujutsu snapshots edits before any git branch points at them, so neither git nor age may decide a .jj checkout is
// disposable. Every entry is equally old and named for a closed task: only the git-only and loose ones may go.
const ageTree = (p: string, when: Date) => {
  const st = lstatSync(p);
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) for (const n of readdirSync(p)) ageTree(join(p, n), when);
  utimesSync(p, when, when);
};
function jjFixture(build: (root: string, clone: (dir: string) => void, gone: string) => void) {
  const { reapScratch } = require("../src/resources");
  const { execSync } = require("node:child_process");
  const base = mkdtempSync(join(tmpdir(), "noop-scratch-jj-")), root = join(base, "work");
  const git = (cwd: string, cmd: string) => execSync(`git -c user.email=t@t -c user.name=t ${cmd}`, { cwd, stdio: "ignore" });
  mkdirSync(root);
  git(base, "init -q --bare origin.git");
  git(base, "clone -q origin.git seed");
  git(join(base, "seed"), "commit -q --no-gpg-sign --allow-empty -m x");
  git(join(base, "seed"), "push -q origin HEAD");
  // a clean checkout with every commit on the remote: what git alone would call safe to reclaim
  const clone = (dir: string) => { mkdirSync(join(dir, ".."), { recursive: true }); git(join(dir, ".."), `clone -q ${join(base, "origin.git")} ${dir.split("/").pop()}`); };
  build(root, clone, join(base, "gone"));
  ageTree(root, new Date(Date.now() - 30 * 86400e3));
  return { base, root, reap: () => reapScratch({ resources: { scratch_dirs: [root] } }, new Set(), true) };
}

test("reapScratch never removes a Jujutsu checkout, direct, colocated, nested, dangling or unreadable", async () => {
  const kept = ["t20003-jj", "t20004-colocated", "t20005-wrap", "t20006-dangling", "t20007-broken", "t20008-locked"];
  const { base, root, reap } = jjFixture((root, clone, gone) => {
    clone(join(root, "t20001-git"));
    mkdirSync(join(root, "t20002-loose"));
    writeFileSync(join(root, "t20002-loose", "log.txt"), "loose");
    mkdirSync(join(root, "t20003-jj", ".jj", "repo"), { recursive: true });
    writeFileSync(join(root, "t20003-jj", "edit.txt"), "snapshotted, on no branch");
    clone(join(root, "t20004-colocated"));
    mkdirSync(join(root, "t20004-colocated", ".jj", "repo"), { recursive: true });
    mkdirSync(join(root, "t20005-wrap", "repo", ".jj", "repo"), { recursive: true });
    writeFileSync(join(root, "t20005-wrap", "repo", "edit.txt"), "nested jj work");
    mkdirSync(join(root, "t20006-dangling"));
    symlinkSync(join(gone, ".jj"), join(root, "t20006-dangling", ".jj"));
    writeFileSync(join(root, "t20006-dangling", "edit.txt"), "work");
    // a colocated secondary workspace whose main repo is gone: git sees a broken worktree (plain files)
    mkdirSync(join(root, "t20007-broken", ".jj"), { recursive: true });
    writeFileSync(join(root, "t20007-broken", ".git"), `gitdir: ${join(gone, ".git", "worktrees", "x")}\n`);
    writeFileSync(join(root, "t20007-broken", ".jj", "repo"), join(gone, ".jj", "repo"));
    writeFileSync(join(root, "t20007-broken", "edit.txt"), "work");
    mkdirSync(join(root, "t20008-locked", ".jj"), { recursive: true });
    writeFileSync(join(root, "t20008-locked", "edit.txt"), "work");
  });
  const locked = join(root, "t20008-locked");
  try {
    const bytes = (p: string) => parseInt(require("node:child_process").execSync(`du -sk ${p}`).toString()) * 1024;
    const freed = bytes(join(root, "t20001-git")) + bytes(join(root, "t20002-loose"));
    chmodSync(locked, 0o000); // can't look inside: keep it
    const res = await reap();
    chmodSync(locked, 0o755);
    expect(existsSync(join(root, "t20001-git"))).toBe(false); // clean and pushed, git only: still reclaimed
    expect(existsSync(join(root, "t20002-loose"))).toBe(false); // stale loose files: still reclaimed
    expect(res).toEqual({ removed: 2, bytes: freed, kept: kept.length });
    expect(readdirSync(root).sort()).toEqual(kept);
    expect(readFileSync(join(root, "t20003-jj", "edit.txt"), "utf8")).toBe("snapshotted, on no branch");
    expect(existsSync(join(root, "t20004-colocated", ".git", "HEAD"))).toBe(true);
    expect(readFileSync(join(root, "t20005-wrap", "repo", "edit.txt"), "utf8")).toBe("nested jj work");
    expect(lstatSync(join(root, "t20006-dangling", ".jj")).isSymbolicLink()).toBe(true);
    for (const d of ["t20006-dangling", "t20007-broken", "t20008-locked"]) expect(readFileSync(join(root, d, "edit.txt"), "utf8")).toBe("work");
  } finally { try { chmodSync(locked, 0o755); } catch {} rmSync(base, { recursive: true, force: true }); }
});

test.skipIf(!Bun.which("jj"))("reapScratch keeps a real colocated jj checkout next to an equally old clean git one", async () => {
  const { execSync } = require("node:child_process");
  const { base, root, reap } = jjFixture((root, clone) => {
    clone(join(root, "t20011-git"));
    clone(join(root, "t20012-jj"));
    execSync("jj git init --colocate --quiet", { cwd: join(root, "t20012-jj"), stdio: "ignore", env: { ...process.env, JJ_CONFIG: "/dev/null", JJ_USER: "t", JJ_EMAIL: "t@t" } });
    writeFileSync(join(root, "t20012-jj", "edit.txt"), "jj work");
  });
  try {
    const res = await reap();
    expect(res.removed).toBe(1);
    expect(res.kept).toBe(1);
    expect(existsSync(join(root, "t20011-git"))).toBe(false);
    expect(readFileSync(join(root, "t20012-jj", "edit.txt"), "utf8")).toBe("jj work");
    expect(existsSync(join(root, "t20012-jj", ".jj", "repo"))).toBe(true);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

// Noop's own Jujutsu workspaces (workspaces.ts) are removed only when provably untouched. Real jj 0.48, local origin;
// run with NOOP_TEST_JJ=1 so a machine without jj never counts as a verified run.
const JJ = process.env.NOOP_TEST_JJ === "1";
if (JJ && !Bun.which("jj")) throw new Error("NOOP_TEST_JJ=1 but jj is not on PATH");
const jjTest = JJ ? test : test.skip;

async function jjTasks(ids: string[]) {
  const { $ } = require("bun");
  const { realpathSync } = require("node:fs");
  const { taskWorkspace } = await import("../src/workspaces");
  Object.assign(process.env, { JJ_CONFIG: "/dev/null", JJ_USER: "t", JJ_EMAIL: "t@t" });
  const home = realpathSync(mkdtempSync(join(tmpdir(), "noop-reclaim-jj-")));
  process.env.NOOP_HOME = join(home, "noop");
  const src = join(home, "app"), root = join(home, "noop", "work");
  mkdirSync(join(src, "sub"), { recursive: true });
  writeFileSync(join(src, "README.md"), "v1");
  writeFileSync(join(src, "sub", "file.txt"), "nested");
  await $`git init -q -b develop ${src} && git init -q --bare -b develop ${src}-origin.git && git -C ${src} remote add origin ${src}-origin.git`.quiet();
  await $`git -C ${src} add . && git -C ${src} -c user.email=t@t -c user.name=t commit -q --no-gpg-sign -m v1 && git -C ${src} push -q -u origin develop`.quiet();
  const cfg = { resources: { workspace_dir: root, scratch_dirs: [root], workspace_backend: "jj" } };
  for (const id of ids) expect((await taskWorkspace({ id, repo: src }, cfg, "/hub")).ok).toBe(true);
  const clone = join(home, "noop", "jj", "clones", readdirSync(join(home, "noop", "jj", "clones"))[0]);
  const sh = (dir: string, cmd: string) => require("node:child_process").execSync(cmd, { cwd: dir, stdio: "pipe", env: process.env }).toString().trim();
  const registered = () => sh(clone, `jj --ignore-working-copy workspace list -T 'name ++ "\\n"'`).split("\n").filter((n: string) => n !== "default").map((n: string) => n.replace(/-[0-9a-f]{8}$/, "")).sort();
  const worktrees = () => sh(clone, "git worktree list --porcelain").split("\n").filter((l: string) => l.startsWith("worktree ")).map((l: string) => l.slice(9)).sort();
  const reap = () => require("../src/resources").reapScratch(cfg, new Set(), true);
  return { home, root, clone, dir: (id: string) => join(root, `app-${id}`), sh, registered, worktrees, reap };
}

jjTest("a closed task's jj workspace is reclaimed only when untouched; anything changed, broken, unregistered, open or recent stays", async () => {
  const { home, root, clone, dir, sh, registered, worktrees, reap } = await jjTasks(["T-41", "T-42", "T-43", "T-44", "T-45", "T-46", "T-47", "T-48", "T-49", "T-50", "T-51"]);
  const { writeDoc, P } = await import("../src/core");
  const { jjWorkspaces } = await import("../src/workspaces");
  const HOME0 = process.env.NOOP_HOME;
  try {
    writeFileSync(join(dir("T-42"), "notes.txt"), "untracked, never snapshotted");
    writeFileSync(join(dir("T-43"), "README.md"), "snapshotted edit");
    sh(dir("T-43"), "jj status");
    writeFileSync(join(dir("T-44"), "README.md"), "recorded");
    sh(dir("T-44"), "jj commit -m wip");
    // a conflicted working copy on the recorded start commit
    const base = sh(dir("T-45"), "jj --ignore-working-copy log --no-graph -r @- -T commit_id");
    writeFileSync(join(dir("T-45"), "README.md"), "a"); sh(dir("T-45"), "jj commit -m a");
    const a = sh(dir("T-45"), "jj --ignore-working-copy log --no-graph -r @- -T commit_id");
    sh(dir("T-45"), `jj new ${base}`); writeFileSync(join(dir("T-45"), "README.md"), "b"); sh(dir("T-45"), "jj commit -m b");
    const b = sh(dir("T-45"), "jj --ignore-working-copy log --no-graph -r @- -T commit_id");
    sh(dir("T-45"), `jj new ${a} ${b} -m merge`);
    const m = sh(dir("T-45"), "jj --ignore-working-copy log --no-graph -r @ -T commit_id");
    sh(dir("T-45"), `jj new ${base}`); sh(dir("T-45"), `jj restore --from ${m}`);
    expect(sh(dir("T-45"), "jj --ignore-working-copy log --no-graph -r @ -T 'conflict ++ \" \" ++ parents.map(|c| c.commit_id()).join(\",\")'")).toBe(`true ${base}`);
    sh(dir("T-46"), "jj describe -m notes");
    // a change put into its working-copy commit from another workspace: the files on disk, and so Git, see nothing
    const wip = sh(dir("T-44"), "jj --ignore-working-copy log --no-graph -r @- -T commit_id");
    sh(clone, `jj --ignore-working-copy restore --from ${wip} --into '"${jjWorkspaces().find((w) => w.task === "T-51")!.name}"@'`);
    expect(sh(dir("T-51"), "git status --porcelain")).toBe("");
    rmSync(join(dir("T-47"), ".jj", "repo")); // jj cannot read it any more
    const name48 = jjWorkspaces().find((w) => w.task === "T-48")!.name;
    sh(clone, `jj --ignore-working-copy workspace forget ${name48}`); // deregistered behind Noop's back
    writeDoc(P("tasks", "active", "T-49.md"), { id: "T-49", title: "still open" }, "");
    for (const id of ["T-41", "T-42", "T-43", "T-44", "T-45", "T-46", "T-47", "T-48", "T-49", "T-51"]) ageTree(dir(id), new Date(Date.now() - 30 * 86400e3)); // T-50 stays recent
    const freed = parseInt(sh(root, "du -sk app-T-41")) * 1024;
    const res = await reap();
    expect(res.removed).toBe(1);
    expect(res.bytes).toBe(freed);
    expect(readdirSync(root).sort()).toEqual(["T-42", "T-43", "T-44", "T-45", "T-46", "T-47", "T-48", "T-49", "T-50", "T-51"].map((id) => `app-${id}`));
    // the untouched one is gone from disk, jj, Git and the records; the shared clone stays
    expect(registered()).toEqual(["T-42", "T-43", "T-44", "T-45", "T-46", "T-47", "T-49", "T-50", "T-51"]);
    expect(worktrees()).not.toContain(dir("T-41"));
    expect(jjWorkspaces().map((w) => w.task).sort()).toEqual(["T-42", "T-43", "T-44", "T-45", "T-46", "T-47", "T-48", "T-49", "T-50", "T-51"]);
    expect(existsSync(join(clone, ".jj", "repo"))).toBe(true);
    // every other byte is where it was
    expect(readFileSync(join(dir("T-42"), "notes.txt"), "utf8")).toBe("untracked, never snapshotted");
    expect(readFileSync(join(dir("T-43"), "README.md"), "utf8")).toBe("snapshotted edit");
    expect(sh(dir("T-44"), "git log -1 --format=%s HEAD")).toBe("wip");
    expect(sh(dir("T-46"), "jj --ignore-working-copy log --no-graph -r @ -T description")).toBe("notes");
    for (const id of ["T-47", "T-48", "T-49", "T-50"]) expect(readFileSync(join(dir(id), "sub", "file.txt"), "utf8")).toBe("nested");
  } finally {
    rmSync(P("tasks", "active", "T-49.md"), { force: true });
    process.env.NOOP_HOME = HOME0;
    rmSync(home, { recursive: true, force: true });
  }
});

jjTest("a reclaim cut short while deleting or before deregistering is finished by the next pass", async () => {
  const { home, root, dir, registered, worktrees, reap } = await jjTasks(["T-61", "T-62"]);
  const { jjWorkspaces } = await import("../src/workspaces");
  const HOME0 = process.env.NOOP_HOME, PATH0 = process.env.PATH;
  const bin = mkdtempSync(join(tmpdir(), "noop-cut-"));
  try {
    // T-61: a jj that fails `workspace forget`; T-62: a folder that cannot be deleted all the way
    writeFileSync(join(bin, "jj"), `#!/bin/sh\ncase "$*" in *"workspace forget"*) exit 9 ;; esac\nexec "${Bun.which("jj")}" "$@"\n`);
    chmodSync(join(bin, "jj"), 0o755);
    chmodSync(join(dir("T-62"), "sub"), 0o500);
    for (const id of ["T-61", "T-62"]) ageTree(dir(id), new Date(Date.now() - 30 * 86400e3));
    process.env.PATH = `${bin}:${PATH0}`;
    expect((await reap()).removed).toBe(0);
    process.env.PATH = PATH0;
    expect(existsSync(dir("T-61"))).toBe(false); // the folder went first; its registration and record wait for the retry
    expect(existsSync(dir("T-62"))).toBe(false);
    const aside = readdirSync(root).filter((n) => n.startsWith("."));
    expect(aside).toEqual([".noop-removing-app-T-62"]); // what was left of it, set aside
    expect(registered()).toEqual(["T-61", "T-62"]);
    expect(jjWorkspaces().map((w) => w.task).sort()).toEqual(["T-61", "T-62"]);
    chmodSync(join(root, aside[0], "sub"), 0o755);
    expect((await reap()).removed).toBe(2);
    expect(readdirSync(root)).toEqual([]);
    expect(registered()).toEqual([]);
    expect(worktrees()).toHaveLength(1); // the clone itself
    expect(jjWorkspaces()).toEqual([]);
  } finally {
    process.env.PATH = PATH0;
    process.env.NOOP_HOME = HOME0;
    try { chmodSync(join(root, ".noop-removing-app-T-62", "sub"), 0o755); } catch {}
    rmSync(home, { recursive: true, force: true });
  }
});

test("gitWork treats broken worktrees as files and merged or closed PR branches as pushed", async () => {
  const { gitWork, brokenWorktree } = require("../src/resources");
  const { $ } = require("bun");
  const root = mkdtempSync(join(tmpdir(), "noop-gitwork-"));
  try {
    const remote = join(root, "remote.git"), clone = join(root, "clone");
    await $`git init -q --bare ${remote}`.quiet();
    await $`git clone -q ${remote} ${clone}`.quiet();
    const git = (...a: string[]) => $`git -C ${clone} -c user.name=t -c user.email=t@t ${a}`.quiet();
    await git("commit", "-q", "--allow-empty", "-m", "base");
    await git("push", "-q", "origin", "HEAD:main");
    await git("fetch", "-q");
    expect(await gitWork(clone, async () => [])).toBe(false);
    await git("checkout", "-q", "-b", "agent/T-1-x");
    await git("commit", "-q", "--allow-empty", "-m", "work");
    const tip = (await git("rev-parse", "HEAD")).stdout.toString().trim();
    expect(await gitWork(clone, async () => [])).toBe("commits"); // no PR
    expect(await gitWork(clone, async (_d: string, b: string) => b === "agent/T-1-x" ? [["MERGED", tip]] : [])).toBe(false);
    expect(await gitWork(clone, async () => [["CLOSED", tip]])).toBe(false);
    expect(await gitWork(clone, async () => [["MERGED", "f".repeat(40)]])).toBe("commits"); // another PR's head
    await git("commit", "-q", "--allow-empty", "-m", "after merge");
    expect(await gitWork(clone, async () => [["MERGED", tip]])).toBe("commits"); // commits made after the PR closed
    await git("reset", "-q", "--hard", tip);
    writeFileSync(join(clone, "edit.txt"), "x");
    expect(await gitWork(clone, async () => [["MERGED", tip]])).toBe("files"); // uncommitted edits still count
    await git("checkout", "-q", "--detach");
    rmSync(join(clone, "edit.txt"));
    expect(await gitWork(clone, async () => [["MERGED", tip]])).toBe("commits"); // detached HEAD has no PR to ask about

    const orphan = join(root, "orphan");
    mkdirSync(orphan);
    writeFileSync(join(orphan, ".git"), `gitdir: ${join(root, "gone", ".git", "worktrees", "orphan")}\n`);
    expect(brokenWorktree(orphan)).toBe(true);
    expect(brokenWorktree(clone)).toBe(false);
    expect(await gitWork(orphan, async () => [])).toBe("files");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("gitWork never trusts a cached Gitea PR head (a reopened PR can move refs/pull/N/head)", async () => {
  const { gitWork } = require("../src/resources");
  const { $ } = require("bun");
  const root = mkdtempSync(join(tmpdir(), "noop-gitea-cache-"));
  const HOME0 = process.env.NOOP_HOME, PATH0 = process.env.PATH;
  try {
    const clone = join(root, "clone"), bin = join(root, "bin"), url = "https://code.lotsa.ai/o/r.git";
    mkdirSync(bin);
    // the PR was reopened: gt reports it open, so there is no fresh finished-PR evidence
    writeFileSync(join(bin, "gt"), `#!/bin/sh\necho '[{"state":"open","number":1}]'\n`);
    chmodSync(join(bin, "gt"), 0o755);
    await $`git init -q ${clone}`.quiet();
    const git = (...a: string[]) => $`git -C ${clone} -c user.name=t -c user.email=t@t ${a}`.quiet();
    await git("checkout", "-q", "-b", "agent/T-1-x");
    await git("commit", "-q", "--allow-empty", "-m", "work");
    await git("remote", "add", "origin", url);
    const tip = (await git("rev-parse", "HEAD")).stdout.toString().trim();
    process.env.NOOP_HOME = root;
    writeFileSync(join(root, "scratch-pr-heads.json"), JSON.stringify({ [`${url}#agent/T-1-x`]: [["CLOSED", tip]] }));
    process.env.PATH = `${bin}:${PATH0}`;
    expect(await gitWork(clone)).toBe("commits");
  } finally {
    process.env.PATH = PATH0;
    process.env.NOOP_HOME = HOME0;
    rmSync(root, { recursive: true, force: true });
  }
});
