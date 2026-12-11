// ------------------------------------------------------------------ per-task workspaces
// A task with a repo used to run inside the owner's own checkout (e.g. ~/work/nsh). Agents then switched its branch,
// left package.json/node_modules in it, and made worktrees next to it (~/work/nsh-T-11040) or inside it
// (.claude/worktrees). Now every task gets its own git worktree under one Noop folder, ~/.noop/work, so the owner's
// checkouts stay untouched and all of Noop's working copies can be deleted in one go.
// A machine opted in with `[resources] workspace_backend = "jj"` gives new repo tasks a Git-colocated Jujutsu workspace
// instead. They come from one Noop-owned clone per source repo under the machine-local home (the owner's checkout is
// only read for its origin; jj never runs there), and a small record per workspace, kept next to the clones and never
// synced, is what a resumed task and the cleanup check the checkout against.

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { $ } from "bun";
import { type Cfg, homeDir } from "./core";
import { repoFromRemote } from "./forge";
import { directPushRepos } from "./merge";

const expand = (p: string, home = homedir()) => resolve(p.replace(/^~(?=$|\/)/, home));
// path.sep, not "/": on Windows resolved paths use backslashes
const within = (p: string, root: string) => p === root || p.startsWith(root + sep);

/** The one folder that holds every Noop working copy: `[resources].workspace_dir`, default ~/.noop/work. */
export const workspaceRoot = (cfg: Cfg, home = homedir()): string =>
  expand(cfg.resources?.workspace_dir ?? "~/.noop/work", home);

/** Folder name of a task's worktree: "<repo>-<task id>", e.g. nsh-T-11390. */
export const workspaceName = (repo: string, id: string): string => `${basename(expand(repo))}-${id}`;

/** The owner's checkout of `name` ("lotsaai/noop", Gitea "host/owner/repo"): a git repo one or two folders under
 *  `[resources].work_dirs` whose origin is that repo, whatever the folder is called (~/github/huacnlee/noop). A short
 *  name used to resolve against the daemon's cwd and give the task an empty folder (T-0038, 2026-12-11). */
async function findCheckout(name: string, cfg: Cfg, home = homedir()): Promise<{ path?: string; searched: string[] }> {
  const searched: string[] = (cfg.resources?.work_dirs ?? ["~/work"]).map((d: string) => expand(d, home));
  const sub = (d: string) => { try { return readdirSync(d).sort().map((e) => join(d, e)); } catch { return []; } };
  // a .git folder, not a .git file: a worktree (e.g. a stray ../nsh-T-1) has the same origin as its checkout
  const dirs = searched.flatMap((r) => sub(r).flatMap((d) => [d, ...sub(d)])).filter((d) => { try { return statSync(join(d, ".git")).isDirectory(); } catch { return false; } }); // a file throws ENOTDIR
  const origins = await Promise.all(dirs.map((d) => $`git -C ${d} remote get-url origin`.quiet().nothrow()));
  const key = name.replace(/^(?:[\w-]+\.)*github\.com\//i, "").toLowerCase(); // repoFromRemote keys GitHub as o/r
  const path = dirs.find((_, i) => origins[i].exitCode === 0 && repoFromRemote(origins[i].stdout.toString()) === key);
  return { path, searched };
}

/** Where a task runs. `hub`: no repo; `scratch`: a plain folder (the repo is not a git checkout here); `git`: a git
 *  worktree of the owner's repo; `jj`: a Jujutsu workspace of Noop's own clone. A failure starts no agent. */
export type Workspace = { ok: true; cwd: string; kind: "hub" | "scratch" | "git" | "jj" } | { ok: false; reason: string };

/** All Noop keeps about one Jujutsu workspace: the task, the source checkout and the workspace (real paths), the
 *  clone it belongs to (a folder name under `jj/clones`), its jj workspace name, and the Git commit it started from. */
export type JjRecord = { task: string; source: string; path: string; clone: string; name: string; base: string };

const jjHome = () => join(homeDir(), "jj");
const clonePath = (id: string) => join(jjHome(), "clones", id);
/** A record is written as `.pending` before `jj workspace add` and renamed once the workspace is verified, so a
 *  pending one means a creation that never finished: its folder was never handed to an agent. */
const recordPath = (dir: string, pending = false) => join(jjHome(), "workspaces", `${basename(dir)}${pending ? ".pending" : ""}.json`);

function readRecord(file: string): JjRecord | undefined {
  if (!existsSync(file)) return undefined;
  const r = JSON.parse(readFileSync(file, "utf8"));
  if (!["task", "source", "path", "clone", "name"].every((k) => typeof r?.[k] === "string" && r[k]) || !/^[0-9a-f]{40}$/.test(r.base))
    throw new Error(`the workspace record ${file} is malformed`);
  return { task: r.task, source: r.source, path: r.path, clone: r.clone, name: r.name, base: r.base };
}

function writeRecord(file: string, rec: JjRecord) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(rec));
  renameSync(`${file}.tmp`, file);
}

/** Managed Jujutsu workspaces, read-only (cleanup and `noop workspaces`). An unreadable record is left out, so its
 *  workspace is never removed. */
export function jjWorkspaces(): JjRecord[] {
  const dir = join(jjHome(), "workspaces");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".json") && !f.endsWith(".pending.json")).flatMap((f) => {
    try { return [readRecord(join(dir, f))!]; } catch { return []; }
  });
}

/** Clone, refresh, add and forget of one clone run one at a time (one daemon per machine; jj's operation log and
 *  git's ref locks cover a stray second process). Agent runs are not serialized. */
const cloneLocks = new Map<string, Promise<unknown>>();
function withClone<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const run = (cloneLocks.get(id) ?? Promise.resolve()).then(fn, fn);
  cloneLocks.set(id, run.catch(() => {}));
  return run;
}

/** stdout of a command that must succeed; otherwise throws its last error line. */
async function out(cmd: string[]): Promise<string> {
  const r = await $`${cmd}`.quiet().nothrow();
  if (r.exitCode !== 0) throw new Error(`${cmd[0]}: ${r.stderr.toString().trim().split("\n").pop() || `exit ${r.exitCode}`}`);
  return r.stdout.toString().trim();
}

let jjSeen: { key: string; problem: string } | undefined;
/** Why `jj` cannot be used here, "" when it can. Only the release the workspace lifecycle was tested with is accepted. */
function jjProblem(): string {
  const bin = Bun.which("jj", { PATH: process.env.PATH ?? "" }); // the PATH the jj commands below run with
  if (!bin) return "jj is not on PATH";
  const key = `${bin}:${statSync(bin, { throwIfNoEntry: false })?.mtimeMs}`;
  if (jjSeen?.key !== key) {
    const v = Bun.spawnSync([bin, "--version"]).stdout.toString().trim();
    jjSeen = { key, problem: /^jj 0\.48\./.test(v) ? "" : `${v || "jj"} is not the tested jj 0.48` };
  }
  return jjSeen.problem;
}

/** Why this machine cannot prepare `meta`'s workspace, "" when it can. No subprocess beyond a cached `jj --version`, so
 *  the claim loop asks first and leaves such a task queued for another machine. An existing jj workspace (or one whose
 *  creation was cut short) needs jj whatever the setting says; an existing Git worktree or folder does not. */
export function workspaceBlocker(meta: { id: string; repo?: string }, cfg: Cfg): string {
  if (!meta.repo) return "";
  const backend = cfg.resources?.workspace_backend ?? "git";
  if (backend !== "git" && backend !== "jj") return `[resources] workspace_backend = "${backend}" is neither "git" nor "jj"`;
  const repo = expand(meta.repo), root = workspaceRoot(cfg);
  if (within(repo, root)) return "";
  const dir = join(root, workspaceName(repo, meta.id));
  const jj = existsSync(recordPath(dir)) || existsSync(recordPath(dir, true)) || (backend === "jj" && !existsSync(dir));
  return jj ? jjProblem() : "";
}

/** The directory a task runs in. A repo task gets a git worktree of that repo under the workspace root, detached at the
 *  remote's default branch (or the checkout's HEAD when there is no remote), so the agent starts clean and makes its
 *  own branch; with `workspace_backend = "jj"` it gets a Jujutsu workspace instead (jjWorkspace). A task that resumes
 *  finds the workspace it already had, with the backend it was made with. When no git worktree can be made, the task
 *  still runs under the workspace root, never in the owner's checkout; a Jujutsu workspace that cannot be made fails
 *  the start instead. Tasks without a repo keep `fallback` (the hub). */
export async function taskWorkspace(meta: { id: string; repo?: string } | Record<string, string>, cfg: Cfg, fallback: string,
  log: (line: string) => void = () => {}): Promise<Workspace> {
  if (!meta.repo) return { ok: true, cwd: fallback, kind: "hub" };
  let repo = expand(meta.repo);
  const root = workspaceRoot(cfg);
  if (within(repo, root)) return { ok: true, cwd: repo, kind: existsSync(join(repo, ".jj")) ? "jj" : existsSync(join(repo, ".git")) ? "git" : "scratch" }; // already a Noop workspace
  const blocked = workspaceBlocker({ id: meta.id, repo: meta.repo }, cfg);
  if (blocked) return { ok: false, reason: blocked };
  const dir = join(root, workspaceName(meta.repo, meta.id)); // the name workspaceBlocker checks
  try {
    const rec = readRecord(recordPath(dir));
    if (rec) {
      if (rec.task !== meta.id || !existsSync(dir) || realpathSync(dir) !== rec.path) throw new Error(`${dir} does not match its record ${recordPath(dir)}`);
      await jjState(rec, root);
      return { ok: true, cwd: dir, kind: "jj" };
    }
    const pending = readRecord(recordPath(dir, true));
    if (pending) {
      if (pending.task !== meta.id || pending.path !== join(realpathSync(root), basename(dir))) throw new Error(`${recordPath(dir, true)} does not belong to ${dir}`);
      await withClone(pending.clone, () => dropJj(pending, recordPath(dir, true)));
    }
    if (existsSync(dir)) {
      if (existsSync(join(dir, ".jj"))) throw new Error(`${dir} is a Jujutsu checkout without a Noop record; it was kept and not reused`);
      return { ok: true, cwd: dir, kind: existsSync(join(dir, ".git")) ? "git" : "scratch" };
    }
    // only a new workspace needs the source checkout; a resumed task keeps the one it has
    if (!existsSync(repo) && /^\w[\w.-]*(\/[\w.-]+){1,2}$/.test(meta.repo)) {
      const found = await findCheckout(meta.repo, cfg);
      if (!found.path) return { ok: false, reason: `no checkout of ${meta.repo} on this machine: no git repo whose origin is ${meta.repo} in ${found.searched.join(", ")} or one folder below ([resources] work_dirs)` };
      repo = found.path;
    }
    mkdirSync(root, { recursive: true });
    if (cfg.resources?.workspace_backend === "jj") {
      const ws = await jjWorkspace(repo, join(realpathSync(root), basename(dir)), meta.id, cfg, log);
      if (ws) return ws.ok ? { ...ws, cwd: dir } : ws;
    }
  } catch (e) { return { ok: false, reason: `workspace for ${meta.repo}: ${(e as Error).message}` }; }
  if (existsSync(join(repo, ".git"))) {
    await $`git -C ${repo} fetch --quiet origin`.quiet().nothrow();
    const head = await $`git -C ${repo} rev-parse --verify --quiet origin/HEAD`.quiet().nothrow();
    const base = head.exitCode === 0 ? "origin/HEAD" : "HEAD";
    const add = await $`git -C ${repo} worktree add --detach ${dir} ${base}`.quiet().nothrow();
    if (add.exitCode === 0) return { ok: true, cwd: dir, kind: "git" };
    log(`worktree add failed for ${repo}: ${add.stderr.toString().trim().split("\n").pop()}`);
  }
  mkdirSync(dir, { recursive: true });
  return { ok: true, cwd: dir, kind: "scratch" };
}

/** A new Jujutsu workspace at `dir` (a real path that does not exist yet), started at the exact commit origin's default
 *  branch points to. V1 takes only a Git checkout whose `origin` fetches and pushes to one place; the owner's checkout
 *  is only read. Null leaves the task on Git: `noop push` (`[gates] direct_push`) was not verified on Jujutsu changes. */
async function jjWorkspace(repo: string, dir: string, id: string, cfg: Cfg, log: (line: string) => void): Promise<Workspace | null> {
  const fail = (reason: string): Workspace => ({ ok: false, reason });
  if (!existsSync(join(repo, ".git"))) return fail(`${repo} is not a Git checkout on this machine`);
  const source = realpathSync(repo);
  const [origin, pushUrl] = await Promise.all([$`git -C ${source} remote get-url origin`.quiet().nothrow(), $`git -C ${source} remote get-url --push origin`.quiet().nothrow()]);
  if (origin.exitCode !== 0) return fail(`${repo} has no origin remote`);
  const abs = (u: string) => (u.startsWith(".") ? resolve(source, u) : u); // a relative local origin, as the clone must see it
  const url = abs(origin.stdout.toString().trim()), push = abs(pushUrl.stdout.toString().trim());
  if (push !== url) return fail(`origin of ${repo} pushes to ${push} but fetches from ${url}`);
  const gh = repoFromRemote(url);
  if (gh && directPushRepos(cfg).includes(gh)) {
    log(`${gh} is in [gates] direct_push, which stays on Git: this task got a Git worktree. Remove it from direct_push to use Jujutsu there (agents then open PRs)`);
    return null;
  }
  const id8 = new Bun.CryptoHasher("sha1").update(source).digest("hex").slice(0, 12);
  const clone = clonePath(`${basename(source)}-${id8}`);
  return withClone(basename(clone), async () => {
    if (!existsSync(clone)) {
      const tmp = `${clone}.partial`; // an interrupted clone leaves this behind; only a finished one is renamed into place
      rmSync(tmp, { recursive: true, force: true });
      mkdirSync(dirname(clone), { recursive: true });
      await out(["jj", "git", "clone", "--colocate", url, tmp]);
      await out(["git", "-C", tmp, "remote", "set-head", "origin", "--auto"]); // jj does not set origin/HEAD
      renameSync(tmp, clone);
    } else {
      const has = await out(["git", "-C", clone, "remote", "get-url", "origin"]);
      if (has !== url) return fail(`origin of ${repo} changed from ${has} to ${url}; Noop's clone ${clone} and its workspaces were kept`);
      // git, not `jj git fetch` (twice the time): jj imports the moved origin refs at its next command, `workspace add`
      const fetched = await $`git -C ${clone} fetch --quiet origin`.quiet().nothrow();
      if (fetched.exitCode !== 0) log(`fetch failed for ${repo}, starting from the last fetched default branch: ${fetched.stderr.toString().trim().split("\n").pop()}`);
    }
    const rec: JjRecord = { task: id, source, path: dir, clone: basename(clone), name: `${id}-${crypto.randomUUID().slice(0, 8)}`,
      base: await out(["git", "-C", clone, "rev-parse", "--verify", "refs/remotes/origin/HEAD^{commit}"]) };
    writeRecord(recordPath(dir, true), rec);
    await out(["jj", "-R", clone, "workspace", "add", "--colocate", "--name", rec.name, "-r", rec.base, dir]);
    // Git's HEAD is jj's working-copy parent in a colocated workspace; jj's own view is read again on resume and cleanup
    if (await owned(rec, dirname(dir)) !== rec.base) return fail(`${dir} did not start at ${rec.base}; it is retried on the next start`);
    renameSync(recordPath(dir, true), recordPath(dir));
    return { ok: true, cwd: dir, kind: "jj" };
  });
}

type JjState = { head: string; parents: string; empty: boolean; conflict: boolean; described: boolean };
const STATE_T = 'empty ++ " " ++ conflict ++ " " ++ (description != "") ++ " " ++ parents.map(|c| c.commit_id()).join(",")';

/** jj's last snapshot of the working-copy commit `rev` (never a new snapshot); null when `rev` names no workspace. */
async function jjLog(repo: string, rev: string): Promise<Omit<JjState, "head"> | null> {
  const r = await $`jj -R ${repo} --ignore-working-copy log --no-graph -r ${rev} -T ${STATE_T}`.quiet().nothrow();
  if (r.exitCode !== 0) {
    if (/doesn't have a working-copy commit/.test(r.stderr.toString())) return null;
    throw new Error(`jj could not read ${repo}: ${r.stderr.toString().trim().split("\n").pop()}`);
  }
  const [empty, conflict, described, parents] = r.stdout.toString().trim().split(" ");
  return parents ? { empty: empty === "true", conflict: conflict === "true", described: described === "true", parents } : null;
}

/** Git's HEAD in `rec.path`, once proven a folder of `root` (real paths, so a symlink or a moved folder fails) whose jj
 *  repo and Git common dir are Noop's clone `rec.clone`. Throws otherwise. */
async function owned(rec: JjRecord, root: string): Promise<string> {
  const clone = realpathSync(clonePath(rec.clone));
  if (realpathSync(rec.path) !== rec.path || dirname(rec.path) !== realpathSync(root)) throw new Error(`${rec.path} is not a folder of ${root}`);
  const repo = realpathSync(resolve(rec.path, ".jj", readFileSync(join(rec.path, ".jj", "repo"), "utf8").trim()));
  if (repo !== join(clone, ".jj", "repo")) throw new Error(`${rec.path} belongs to ${repo}, not Noop's clone ${clone}`);
  const [common, head] = (await out(["git", "-C", rec.path, "rev-parse", "--path-format=absolute", "--git-common-dir", "HEAD"])).split("\n");
  if (realpathSync(common) !== join(clone, ".git")) throw new Error(`${rec.path} is not a Git worktree of ${clone}`);
  return head;
}

/** The workspace's state as Git and jj see it, once `owned` and still the registered jj workspace `rec.name`. */
async function jjState(rec: JjRecord, root: string): Promise<JjState> {
  const head = await owned(rec, root);
  const st = await jjLog(rec.path, `${JSON.stringify(rec.name)}@ & @`);
  if (!st) throw new Error(`${rec.path} is not the registered Jujutsu workspace ${rec.name}`);
  return { head, ...st };
}

/** Deletes a workspace already proven disposable, then its registration, then its record: the folder is renamed aside
 *  first so an interrupted delete is finished next time, and the registration goes only once the folder is gone and
 *  the clone still shows the untouched change Noop made. Safe to run again from any point. */
async function dropJj(rec: JjRecord, file: string) {
  const aside = join(dirname(rec.path), `.noop-removing-${basename(rec.path)}`); // dot: the scratch reaper skips it
  if (lstatSync(rec.path, { throwIfNoEntry: false })) renameSync(rec.path, aside);
  rmSync(aside, { recursive: true, force: true });
  if (lstatSync(rec.path, { throwIfNoEntry: false }) || lstatSync(aside, { throwIfNoEntry: false })) throw new Error(`${rec.path} could not be removed`);
  const clone = clonePath(rec.clone);
  const st = existsSync(clone) ? await jjLog(clone, `${JSON.stringify(rec.name)}@`) : null;
  if (st && (st.parents !== rec.base || !st.empty || st.conflict || st.described)) throw new Error(`${rec.name} changed in ${clone}; its registration was kept`);
  if (st) await out(["jj", "-R", clone, "--ignore-working-copy", "workspace", "forget", rec.name]);
  if (existsSync(clone)) await out(["git", "-C", clone, "worktree", "prune"]); // jj leaves the Git registration of a folder already gone
  rmSync(file, { force: true });
}

/** Removes a closed task's Jujutsu workspace only when it is provably unchanged since Noop made it: still its own
 *  registered workspace, Git HEAD and the working-copy parent still the recorded start commit, the working-copy change
 *  empty, undescribed and conflict-free in jj's last snapshot, and Git (reading the files on disk, not that snapshot)
 *  showing no change or untracked file. Ignored files (build outputs) do not count, as for Git worktrees. The shared
 *  clone is never removed. Returns "" when removed, else why it was kept. */
export function reclaimJj(rec: JjRecord, cfg: Cfg): Promise<string> {
  return withClone(rec.clone, async () => {
    try {
      if (dirname(rec.path) !== realpathSync(workspaceRoot(cfg))) return `${rec.path} is not a folder of the workspace root`;
      if (existsSync(rec.path)) { // gone already: an earlier removal stopped before deregistering
        const st = await jjState(rec, workspaceRoot(cfg));
        if (st.head !== rec.base || st.parents !== rec.base) return "it has commits";
        if (!st.empty || st.conflict || st.described) return "its working-copy change is not empty";
        if (await out(["git", "-C", rec.path, "status", "--porcelain", "--untracked-files=all"])) return "it has changed or untracked files";
      }
      await dropJj(rec, recordPath(rec.path));
      return "";
    } catch (e) { return (e as Error).message; }
  });
}

export type Stray = { path: string; kind: "worktree" | "claude-worktree" | "task-dir"; repo?: string };

/** Working copies Noop left outside the workspace root: linked worktrees of the owner's repos that live elsewhere,
 *  Claude Code's `.claude/worktrees` inside a repo, and task-named folders next to the repos (e.g. ~/work/nsh-T-11040).
 *  Read-only: it lists them for the owner to confirm; nothing is removed. */
export async function strayWorkspaces(cfg: Cfg, home = homedir()): Promise<Stray[]> {
  const keep = [workspaceRoot(cfg, home), ...(cfg.resources?.scratch_dirs ?? ["~/.agent-hub/work"]).map((d: string) => expand(d, home))];
  const managed = (p: string) => keep.some((k) => within(p, k));
  const roots: string[] = (cfg.resources?.work_dirs ?? ["~/work"]).map((d: string) => expand(d, home)).filter(existsSync);
  const out = new Map<string, Stray>();
  const dirs = roots.flatMap((root) => readdirSync(root).map((name) => ({ name, dir: join(root, name) })))
    .filter(({ dir }) => existsSync(join(dir, ".git")));
  // task-named linked worktrees next to the repos first, so the repo pass below does not relabel them
  for (const { name, dir } of dirs)
    if (!lstatSync(join(dir, ".git")).isDirectory() && /(^|[-_])t-?[a-z]?\d{3,}|agent/i.test(name)) out.set(dir, { path: dir, kind: "task-dir" });
  for (const { dir } of dirs) {
    if (!lstatSync(join(dir, ".git")).isDirectory()) continue;
    const list = await $`git -C ${dir} worktree list --porcelain`.quiet().nothrow();
    const paths = list.stdout.toString().split("\n").filter((l) => l.startsWith("worktree ")).map((l) => resolve(l.slice(9).trim())); // git prints C:/... on Windows
    for (const p of paths.slice(1)) if (!managed(p) && !out.has(p) && existsSync(p))
      out.set(p, { path: p, kind: p.includes(join(sep, ".claude", "worktrees", sep)) ? "claude-worktree" : "worktree", repo: dir });
    const cw = join(dir, ".claude", "worktrees");
    if (existsSync(cw)) for (const w of readdirSync(cw)) {
      const p = join(cw, w);
      if (!out.has(p)) out.set(p, { path: p, kind: "claude-worktree", repo: dir });
    }
  }
  return [...out.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
