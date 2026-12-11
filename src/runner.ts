// Builds the prompt for an agent, runs Claude Code / Codex headless, parses the structured result.
import { stallCheck } from "./stall";
import { FLAGS_PER_DAY } from "./briefing";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { codexMessage, codexTurnError } from "./codex-output";
import { agyError, agyPrompt, agyResult } from "./agy-output";
import { PI_HOOK_ENV, piExtensions, piFailure, piHookError, piMcpServers, piModel, piOneShot, piRetryError, piText, piTool, piToolEnd } from "./pi-output";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type Cfg, HOME_DIR, L, P, ROOT, agentActivity, agentName, precedents, readAll, MEMORY_KEEP, readIf, unshim, readTail, recentJournal, signature,
  promptStdin,
} from "./core";
import { claudeDisallowed } from "./gates";
import { mergePrompt } from "./merge";
import { channelPrompt } from "./channels";
import { claudeMcpConfig, codexMcpLaunch, mcpServers, usableMcp, withOAuth } from "../app/mcp-servers";
import { accountEnv, claudeAuthArgs, onAccounts } from "./accounts";
import { sharedSecrets } from "./secrets";

export type Result = {
  status: "done" | "needs_decision" | "failed" | "delegated" | "waiting";
  wait_minutes?: number;
  waiting_on?: string;
  wait_check?: string;
  wait_kind?: "human" | "ci" | "event";
  wait_until?: string;
  summary: string;
  question?: string;
  options?: string[];
  recommendation?: string;
  lessons?: string[];
  attachments?: string[];
  /** Ask for a place in the owner's Briefing (src/briefing.ts); rationed per agent. */
  attention?: { reason: "risk" | "milestone" | "blocker"; why: string };
  channels?: unknown[];
  followups?: { title: string; body?: string; agent?: string; priority?: string; repo?: string; requires?: string; host?: string }[];
};

export type RunLimits = {
  totalMinutes: number;
  workMinutes: number;
  checkpointMinutes: number;
  checkpointAt: string;
  hardAt: string;
};

export function runLimits(cfg: Cfg, started = Date.now()): RunLimits {
  const totalMinutes = Math.max(1, Number(cfg.clis?.timeout_minutes) || 60);
  const configured = Number(cfg.clis?.checkpoint_minutes);
  const requested = Number.isFinite(configured) ? Math.max(0, configured) : (totalMinutes >= 30 ? 10 : 0);
  const checkpointMinutes = Math.min(Math.max(0, totalMinutes - 5), requested);
  const workMinutes = totalMinutes - checkpointMinutes;
  return {
    totalMinutes, workMinutes, checkpointMinutes,
    checkpointAt: new Date(started + workMinutes * 60_000).toISOString(),
    hardAt: new Date(started + totalMinutes * 60_000).toISOString(),
  };
}

export function deadlinePrompt(limits: RunLimits): string {
  const reserve = limits.checkpointMinutes
    ? `The final ${limits.checkpointMinutes} minutes are reserved for emergency checkpoint recovery; the process is stopped at ${limits.hardAt}.`
    : `The process is stopped at ${limits.hardAt}.`;
  return `The task has a ${limits.totalMinutes}-minute hard limit. Finish normally or return a structured result before ${limits.checkpointAt}.
If work may outlive that checkpoint deadline, save durable progress first, then return \`waiting\` with a quick read-only \`wait_check\` whose exit code changes when the wait is over. ${reserve}`;
}

const RESULT_SPEC = () => `Finish the work, then end your final reply with EXACTLY one fenced \`\`\`json block:
{
  "status": "done" | "needs_decision" | "failed" | "delegated" | "waiting",   // delegated = you split the work into followups and want to be woken up to consolidate when they finish; waiting = see below
  "waiting_on": "waiting only: what you wait for and how to check it, e.g. CI run https://github.com/o/r/actions/runs/123 (gh run view 123)",
  "wait_kind": "waiting only: human when it waits on a person (the owner merging, publishing, answering) — then it wakes only on an event, never on a timer; ci for machines (CI, deploys); event for days-long external events (a stable release, someone else merging) — wakes when wait_check changes, else once a day or at wait_until",
  "wait_until": "event only, optional: ISO date the event is expected (e.g. the next release day); the latest fallback wake-up",
  "wait_minutes": 15,   // waiting only: latest time to wake you to check again (5-120)
  "wait_check": "waiting only: a quick read-only shell command whose exit code changes when the wait is over, e.g. gh pr checks 123 -R o/r (exits 8 while pending); the daemon runs it every few minutes and wakes you as soon as it changes",
  "summary": "short, Markdown: what you did / found (links to PRs, commits, files). The chat renders Markdown and keeps line breaks: 1-3 sentences, or a few lines or bullets when there are several points (one per project, finding or step), inline code for identifiers; no headings. For needs_decision this is all the owner reads before choosing: say what the PR / change does and what is at stake, the facts they need to choose (not why it needs them, they know)",
  "question": "needs_decision only: one short sentence (under 30 characters) naming what to decide, e.g. Merge gpui-fast #97 now?; name PRs/issues with their full URL in summary and options",
  "options": ["A: <recommended> — consequence", "B: ... — consequence"],
  "recommendation": "A",
  "lessons": ["durable lesson for your own memory (optional)"],
  "attachments": ["/abs/path/screenshot.png", "/abs/path/recording.mp4", "/abs/path/report.md"],   // optional: shown to the owner with the message; a long report goes as a .md file the owner opens in the chat, never as "see file"
  "attention": {"reason": "risk" | "milestone" | "blocker", "why": "one sentence"},   // optional, rare: see # Briefing below
  "channels": ["existing-slug", {"name": "New topic", "goal": "what it is for"}],   // see # Channels; [] when none fits
  "followups": [{"title": "...", "body": "...", "agent": "<agent id>", "priority": "normal", "difficulty": "hard if it needs deep engineering/design work", "requires": "a capability tag only when it cannot run elsewhere: os:macos (macOS), ios (iOS simulator), android (Android emulator), os:windows|windows-vm (Windows), bench (benchmarks); omit otherwise"}]
}
Write summary, question, options in the owner's language (${L("English", "Simplified Chinese")} unless the owner writes otherwise), no emoji; question and options plain text; keep identifiers, links and code as they are.
Only use needs_decision after doing all preparation that does not depend on the answer.
A verification gap another machine can close (macOS real window, iOS/Android emulator, Windows) is not something to report to the owner: add that check as a followup with its \`requires\` tag and a definition of done. For an owner request the daemon then holds your result and wakes you to report once, verified. Name a gap in the summary only when no machine in the fleet can close it.
If this task is a followup of a task that is still open (source followup:<id>) and you find a code change is needed, do not open a parallel PR for the same change: check gh pr list --author @me for the parent's open PR, push to that branch or report the needed change in your summary; the parent may already be fixing it (T-13646: Noop #567 and #568 were the same commit from parent and followup).
Never sit idle waiting on something slow (GitHub Actions/CI, a release, a review, a deploy): if the next step needs it, return "waiting" with waiting_on, wait_minutes and wait_check. If the PR's workflow runs are held for "Approve and run" (gh run list shows status waiting / action_required, gh pr checks shows nothing; on Gitea, gt run list -c <head sha> shows status waiting), CI will never start by itself: return wait_kind "human" and say in waiting_on that the owner must approve the run, with the PR link. Once the PR this task exists for is merged, the task is done: never return waiting for extra verification and never add post-merge verification followups (screenshots, device checks, re-measurements of a merged PR); name any unverified part in the summary and return done.
The run ends as soon as your own turn ends with none of your own background tasks left: a sub-agent's background commands do not keep it alive and are killed then (T-14139 lost a whole review this way). Have sub-agents run builds and tests in the foreground and report only once they have the result, and never end a turn "waiting for" a sub-agent's background command without the json block.
Before returning "waiting", do every part of the task that does not depend on the condition (other platforms, docs, tests, screenshots, the next PR): implement and let CI verify rather than wait for a host. Waiting on another PR to merge is not a reason to stop: build on its branch or merge it locally, and note the dependency.
The machine then runs other work and wakes you later with your notes; check the condition first, then continue from where you left off.

# Briefing
The owner reads a short Briefing of conclusions in order. Tasks the owner started and decision cards enter it automatically; do not set "attention" for them. Set "attention" only when the owner must know this result even though nobody asked: "risk" (something is about to break, be lost or cost money), "milestone" (a goal the owner set is reached) or "blocker" (work is stuck on something only the owner can clear). Each agent gets ${FLAGS_PER_DAY} flags per 24 hours, routine tasks may only flag a blocker, and a flag over the allowance arrives as a normal message. The owner can mark a flag "not important", which takes one flag off your next day: flagging ordinary progress wastes the owner's attention and lowers the owner's trust in every flag you raise.`;

export function buildPrompt(meta: Record<string, string>, body: string, cfg: Cfg, resourceNote = "", limits = runLimits(cfg)): string {
  const agent = meta.agent || "lead";
  const host = meta.claimed_by || "?";
  return `You are **${agentName(agent)}**, a permanent member of ${cfg.owner?.name ?? "the owner"}'s AI agent fleet, running headless on host \`${host}\`.
The fleet coordinates through the shared hub folder at ${ROOT} (tasks/, journal/, decisions/, agents/). Read it when you need context; you do not message other agents — you leave traces (commits in project repos, journal lines, follow-up tasks) that they pick up.
The hub folder is not a git repository: files you write there (reports/, memory) are synced to the cloud by the daemon after your run. Never git add/commit them, and never report a task as failed because the hub has no git metadata.

# Your profile
${readTail(P("agents", agent, "profile.md"))}

# Your memory
${readTail(P("agents", agent, "memory.md"), 8000) || "(empty)"}

# Fleet-wide policy
${readAll(P("policies"))}

# Owner profile & principles
${readAll(P("memory"), 12000, MEMORY_KEEP)}

# Owner decision precedents (follow them; never re-ask a decided question)
${precedents(25) || "(none yet)"}

# Recent fleet journal
${recentJournal() || "(empty)"}

# Fleet roster (for follow-up routing)
${rosterLine()}

# External signature (MANDATORY)
Anything you post outside the hub — GitHub PR/issue/review comments, PR descriptions, Slack, Discord, email, OKR entries — must end with this exact line, after a blank line:
${signature(agent, host, cfg)}
Git commits you create must carry the trailer:  Agent: ${agent}
Outside the hub you are Noop: never use your agent name (${agentName(agent)}) or any other agent's name in GitHub text, commits or messages.

${mergePrompt(cfg)}${hindsightPrompt()}# Resource budget
${resourceNote}

# Run deadline
${deadlinePrompt(limits)}

${channelPrompt()}

# Task ${meta.id}: ${meta.title}
Working directory: ${workspaceNote(meta, ROOT)}   Host capabilities: ${meta.host_caps ?? ""}
Priority: ${meta.priority}   Source: ${meta.source}

${body}

${RESULT_SPEC()}`;
}

function rosterLine(): string {
  return readdirSync(P("agents"), { withFileTypes: true }).filter((d) => d.isDirectory())
    .map((d) => {
      const prof = readIf(P("agents", d.name, "profile.md"), 100000);
      const first = prof.split("\n").find((l) => l.startsWith("# ")) ?? d.name;
      return `- \`${d.name}\` ${agentName(d.name)}: ${first.replace(/^# /, "")}`;
    }).join("\n")
    + "\n- `medic` Qianli 千里眼 (system role, not routable): host self-repair — wakes when install, self-update or the daemon breaks, fixes it and opens a framework PR (src/medic.ts)";
}

/** workspace-write only covers the cwd and /tmp; agents also need project checkouts, scratch, the hub, its feed
 *  (where `noop notify` appends) and cargo's caches.
 *  `workDirs` is the owner's `[resources].work_dirs`: wherever they keep their repos, not only the default `~/work`. */
export function codexWritableDirs(home = homedir(), workDirs: string[] = [], root = ROOT): string[] {
  const configured = workDirs.map((d) => d.replace(/^~/, home));
  const dirs = [join(home, "work"), join(home, ".noop", "work"), join(home, ".agent-hub", "work"), root, join(root, "..", "feed"), join(home, ".cargo"), ...configured];
  const real = dirs.filter((d) => existsSync(d)).map((d) => realpathSync(d));
  return [...new Set(real)];
}

/** The owner's shared MCP servers (Settings → MCP) this machine can run: enabled, with every variable they name set
 *  (by the team's shared keys or this machine's environment). */
export function sharedMcp(cfg: Cfg, env: Record<string, string | undefined> = process.env) {
  return usableMcp(withOAuth(mcpServers((cfg as { mcp_servers?: unknown }).mcp_servers), env), env).use;
}

/** pi's gate hook (src/pi-gates.ts). It stays in the source tree: ROOT is the data directory, which syncs to the cloud. */
export const PI_GATES = join(import.meta.dir, "pi-gates.ts");

/** The task prompt with the CLI's `preamble` (e.g. a skill invocation such as `/pstack:poteto-mode`) in front:
 *  slash commands only expand at the very start of the prompt, and pi ends a skill name at the first space. */
export function withPreamble(cli: string, cfg: Cfg, prompt: string): string {
  const pre = String(cfg.clis?.[cli]?.preamble ?? "").trim();
  return pre ? `${pre} \n\n${prompt}` : prompt;
}

/** How to reach the owner's Hindsight memory, when this machine has it: the plugin's config names the server and
 *  the daemon's environment holds the token (never put on the command line or in the prompt). */
export function hindsightPrompt(env: Record<string, string | undefined> = process.env, home = homedir()): string {
  if (!env.HINDSIGHT_API_TOKEN) return "";
  let api = "";
  try { api = String(JSON.parse(readIf(join(home, ".hindsight", "coding-agent.json"), 100000) || "{}").apiUrl ?? ""); } catch {}
  if (!api) return "";
  // the header goes in on stdin (printf is a shell builtin), so the token never shows in curl's process arguments
  const auth = `printf 'Authorization: Bearer %s' "$HINDSIGHT_API_TOKEN" | curl -s -H @-`;
  return `# Long-term memory (Hindsight)
The owner keeps long-term memory in Hindsight: past sessions, decisions, preferences and project history, one bank per project plus one for this hub. Before you guess what the owner means, why something is the way it is, or how another project solved the same problem, look there: use the hindsight tools when your session has them, else the API. Search across projects when the task touches them.
- list banks: \`${auth} ${api}/v1/default/banks\`
- recall from a bank: \`${auth} -H 'Content-Type: application/json' -d '{"query": "..."}' ${api}/v1/default/banks/<bank>/memories/recall\`
The API needs \`$HINDSIGHT_API_TOKEN\` in your shell; where it is empty (Codex passes only allowed variables to its shell), use the hindsight tools only.

`;
}

/** `mcpArgs`: the MCP flags of this run (see `mcpLaunch`); none when left out (status views, model lookups). */
export function cliCommand(cli: string, cfg: Cfg, gateOverride = false, mcpArgs: string[] = []): string[] {
  const c = cfg.clis?.[cli] ?? {};
  if (cli === "pi" && Array.isArray(c.command)) {
    // a custom pi command still loads the gates
    const hooked = c.command.some((a: string, i: number) => (c.command[i - 1] === "-e" || c.command[i - 1] === "--extension") && String(a).endsWith("pi-gates.ts"));
    return hooked ? [...c.command] : [...c.command, "-e", PI_GATES];
  }
  if (Array.isArray(c.command)) return c.command;
  if (cli === "claude") {
    const cmd = ["claude", "-p", "--output-format", "stream-json", "--verbose", "--permission-mode", c.permission_mode ?? "bypassPermissions"];
    cmd.push("--model", c.model ?? "claude-opus-5-5");
    // the agent signature is the only attribution; drop Claude Code's own "Generated with" / co-author lines
    cmd.push("--settings", JSON.stringify({ attribution: { commit: "", pr: "" }, includeCoAuthoredBy: false }));
    const deny = claudeDisallowed(cfg, gateOverride);
    if (deny.length) cmd.push("--disallowedTools", ...deny);
    cmd.push(...mcpArgs);
    return cmd;
  }
  if (cli === "codex") {
    // non-interactive: workspace-write sandbox with network, never ask for approval
    const cmd = ["codex", "exec", "--json", "--skip-git-repo-check", "--sandbox", "workspace-write",
      "-c", 'approval_policy="never"', "-c", "sandbox_workspace_write.network_access=true"];
    for (const dir of codexWritableDirs(homedir(), [...(cfg.resources?.work_dirs ?? []), ...(cfg.resources?.workspace_dir ? [cfg.resources.workspace_dir] : [])])) cmd.push("--add-dir", dir);
    if (c.model) cmd.push("-m", c.model);
    cmd.push(...mcpArgs);
    return [...cmd, "-"];
  }
  if (cli === "agy") {
    // Antigravity: print mode, every tool call auto-approved (as Claude's bypassPermissions), the same writable dirs
    // as Codex. The prompt is appended by runAgent (`-p=…`, see agyPrompt). MCP servers come from agy's own config.
    const cmd = ["agy", "--output-format", "stream-json", "--dangerously-skip-permissions"];
    for (const dir of codexWritableDirs(homedir(), [...(cfg.resources?.work_dirs ?? []), ...(cfg.resources?.workspace_dir ? [cfg.resources.workspace_dir] : [])])) cmd.push("--add-dir", dir);
    if (c.model) cmd.push("--model", c.model);
    if (c.effort) cmd.push("--effort", String(c.effort));
    return cmd;
  }
  if (cli === "pi") {
    // pi: print mode with JSON events, the prompt on stdin, no approvals asked. The machine's own pi setup loads, as
    // Claude's and Codex's do, plus the built-in MCP support (a setup may turn it off) and Noop's gate hook, which
    // reads the run's deny list and MCP servers from the file in NOOP_PI_HOOK. --approve: the repo's own .pi config
    // loads as Claude's -p loads .claude/ (print mode cannot ask, so pi would skip it).
    const cmd = ["pi", "-p", "--mode", "json", "--no-session", "--approve", "-e", "builtin:mcp", "-e", PI_GATES];
    if (c.model) cmd.push("--model", String(c.model));
    if (c.thinking) cmd.push("--thinking", String(c.thinking));
    return cmd;
  }
  throw new Error(`unknown cli ${cli}`);
}

/** The model a CLI is started with: an explicit `--model`/`-m`, else Codex's own config default. */
export function startModel(cli: string, cmd: string[], codexHome?: string): string | undefined {
  codexHome ??= process.env.CODEX_HOME ?? join(homedir(), ".codex");
  const i = cmd.findIndex((c) => c === "--model" || c === "-m");
  if (i >= 0 && cmd[i + 1]) return cmd[i + 1];
  if (cli === "codex") return readIf(join(codexHome, "config.toml"), 100000).match(/^\s*model\s*=\s*"([^"]+)"/m)?.[1];
  return undefined;
}

/** Where the task runs and where scratch goes. Every Noop working copy lives under ~/.noop/work so the owner can
 *  delete them all at once; the owner's own checkouts (and the folders around them) are never written to. */
export function workspaceNote(meta: Record<string, string | undefined>, root = ROOT): string {
  const ws = meta.workspace || root;
  // `workspace_kind` is what taskWorkspace actually made, not the current setting: a resumed task keeps its backend
  const jj = meta.workspace_kind === "jj";
  const owner = `${meta.repo} is the owner's checkout: never switch its branch, write files in it, or create worktrees or folders inside it or next to it (no \`../<repo>-x\`).`;
  const repoLine = meta.repo && meta.workspace
    ? jj
      ? `${ws} — your own Jujutsu workspace of ${meta.repo}, colocated with Git, made by Noop for this task (its working-copy change sits on the remote's default branch). Record work with jj (\`jj commit -m ...\`); git and gh work here too. To publish, point a branch at the finished change (\`jj bookmark create <branch> -r @-\`), check that \`git log -1 <branch>\` shows it, then \`git push origin <branch>\` (\`jj git push\` is denied). ${owner}`
      : `${ws} — your own git worktree of ${meta.repo}, made by Noop for this task (detached at the remote's default branch: fetch and create your branch here). ${owner}`
    : ws;
  const more = jj
    ? `if you need a second working copy, \`jj workspace add ~/.noop/work/<repo>-${meta.id}-2\`; once its branch is pushed, \`jj workspace forget\` it and delete its folder. Noop removes the task's own workspace after the task closes only if it holds no change.`
    : `if you need a second worktree, \`git worktree add ~/.noop/work/<repo>-${meta.id}-2\`. Remove extra worktrees (\`git worktree remove\`) once their branch is pushed and you return done; Noop removes the task's own workspace after the task closes.`;
  return `${repoLine}   Scratch space (more checkouts, worktrees, logs, build targets): ~/.noop/work only — never the owner's source folders, never inside the hub folder ${root}, which syncs to the cloud. Name anything you add there after the task (e.g. ~/.noop/work/<repo>-${meta.id}, ~/.noop/work/${meta.id}-logs); ${more}`;
}

/** Running agent processes by task id (so the owner can cancel one). */
export const agentProcs = new Map<string, { kill: (sig?: number | NodeJS.Signals) => void }>();

/** One line saying what a tool call does ("gh pr checks 814 -R longbridge/nsh", "读 src/cli.ts"), for "最近在做". */
function toolStep(name: string, input: any): string {
  const i = input ?? {};
  const v = i.description || i.command || i.file_path || i.path || i.pattern || i.url || i.query || i.prompt || "";
  return `${name}${v ? ` · ${String(v).split("\n")[0].slice(0, 120)}` : ""}`;
}

/** One stream-json line as it goes into the run log: base64 images (a Read of a screenshot carries each one twice,
 * in `source.data` and `tool_use_result.file.base64`) become a short placeholder. Any other line is returned as is. */
export function stripImages(line: string): string {
  if (!line.includes('"base64"')) return line;
  let e: any;
  try { e = JSON.parse(line); } catch { return line; }
  let hit = false;
  const note = (b64: string, type: unknown) => { hit = true; return `[${type ?? "image"}, ${Math.floor(b64.length * 3 / 4)} bytes omitted]`; };
  const walk = (o: any) => {
    if (!o || typeof o !== "object") return;
    if (o.type === "base64" && typeof o.data === "string") o.data = note(o.data, o.media_type);
    if (typeof o.base64 === "string") o.base64 = note(o.base64, o.type);
    for (const v of Object.values(o)) walk(v);
  };
  walk(e);
  return hit ? JSON.stringify(e) : line;
}

/** A run that died before reaching the provider — no tokens spent, no tool ran, so it is safe to spawn again. */
const UNREACHABLE = /Can't reach the API server|workspace routing discovery failed|connection_failed|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|getaddrinfo|fetch failed/i;

/** Marker for a quiet process that should use the bounded stall-retry path. */
export const STALLED = "\n[stalled]";
/** Marker for a process stopped at its work deadline so the caller can run checkpoint recovery. */
export const RUN_LIMIT = "\n[run-limit]";

/** The MCP flags and environment of one run. Keys (shared ones from the team, or this machine's own variables) never
 *  go on the command line: Claude reads a private 0600 file that is removed when the run ends, Codex gets them in its
 *  environment through its env indirections. */
export async function mcpLaunch(cli: string, cfg: Cfg, secrets?: Record<string, string>): Promise<{ args: string[]; env: Record<string, string>; file?: string; config?: string }> {
  if (Array.isArray(cfg.clis?.[cli]?.command)) return { args: [], env: {} };
  const env = { ...process.env, ...(secrets ?? await sharedSecrets(cfg)) };
  const list = sharedMcp(cfg, env);
  if (!list.length) return { args: [], env: {} };
  if (cli === "codex") return codexMcpLaunch(list, env);
  if (cli === "agy") return { args: [], env: {} }; // agy has no per-run MCP flag; it uses `agy mcp add` on each machine
  if (cli === "pi") return { args: [], env: {}, config: claudeMcpConfig(list, env) }; // into the run's hook file (runAgent)
  const file = runFile("mcp");
  writeFileSync(file, claudeMcpConfig(list, env), { mode: 0o600 });
  return { args: ["--mcp-config", file], env: {}, file };
}

/** A private file name for one run under ~/.noop/run, which is cleared of files a dead daemon left behind. */
function runFile(kind: string): string {
  const dir = join(HOME_DIR, "run");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // a file left by a daemon that died mid-run: older than any run can last
  for (const f of readdirSync(dir)) try { const p = join(dir, f); if (Date.now() - statSync(p).mtimeMs > 86_400_000) rmSync(p, { force: true }); } catch {}
  return join(dir, `${kind}-${crypto.randomUUID()}.json`);
}

/** `retryEmpty` is internal: an empty completion gets exactly one rerun (see the end of the function). */
export async function runAgent(cli: string, prompt: string, cwd: string, cfg: Cfg, logFile: string, gateOverride = false,
  extraEnv: Record<string, string> = {}, retryEmpty = true): Promise<string> {
  const mcp = await mcpLaunch(cli, cfg).catch(() => ({ args: [] as string[], env: {} as Record<string, string>, file: undefined, config: undefined }));
  const cmd = cliCommand(cli, cfg, gateOverride, [...mcp.args, ...(cli === "claude" ? claudeAuthArgs(extraEnv) : [])]);
  // pi: the account's model wins over the configured one; the gate hook reads this run's rules and MCP servers
  let piHook: string | undefined;
  if (cli === "pi") {
    const model = extraEnv.NOOP_PI_MODEL, at = cmd.indexOf("--model");
    if (model && at >= 0) cmd.splice(at, 2, "--model", model);
    else if (model) cmd.push("--model", model);
    piHook = runFile("pi-hook");
    writeFileSync(piHook, JSON.stringify({ deny: claudeDisallowed(cfg, gateOverride), mcp: piMcpServers(mcp.config) }), { mode: 0o600 });
  }
  // agy takes its prompt only as an argument: point it at a private copy that lives until the run ends
  let agyFile: string | undefined;
  if (cli === "agy" && !Array.isArray(cfg.clis?.agy?.command)) {
    mkdirSync(join(HOME_DIR, "run"), { recursive: true, mode: 0o700 });
    agyFile = join(HOME_DIR, "run", `agy-prompt-${crypto.randomUUID()}.md`);
    writeFileSync(agyFile, prompt, { mode: 0o600 });
    cmd.push("--add-dir", join(HOME_DIR, "run"), `-p=${agyPrompt(agyFile)}`);
  }
  const timeoutMs = (cfg.clis?.timeout_minutes ?? 60) * 60_000;
  const stallMs = (cfg.clis?.stall_minutes ?? 20) * 60_000;
  const dir = cwd.replace(/^~/, homedir());
  // before the spawn: a throw after it would leave the agent running with no timeout, stall watch or drained pipes
  mkdirSync(P("logs", "runs"), { recursive: true });
  // Claude -p stops background subagents 10 min after the last turn; our own run limit bounds the run instead
  // NOOP_MODEL: the run's model, for signatures the agent's commands add (`noop slack reply`)
  const env: Record<string, string | undefined> = { ...process.env, CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: "0", NOOP_MODEL: startModel(cli, cmd, extraEnv.CODEX_HOME) ?? "", ...mcp.env, ...extraEnv, HUB_DATA: ROOT };
  if (piHook) { delete env.NOOP_PI_MODEL; env[PI_HOOK_ENV] = piHook; } // the model is on pi's command line already
  // a mise shim (claude, codex…) refuses to start in a checkout whose mise.toml was never `mise trust`ed
  if (existsSync(dir)) env.MISE_TRUSTED_CONFIG_PATHS = [process.env.MISE_TRUSTED_CONFIG_PATHS, dir].filter(Boolean).join(":");
  const input = promptStdin(prompt);
  const proc = Bun.spawn(unshim(cmd), { cwd: existsSync(dir) ? dir : ROOT, stdin: input.stdin, stdout: "pipe", stderr: "pipe", env });
  input.done();
  for (const f of [mcp.file, agyFile, piHook]) if (f) void proc.exited.finally(() => { try { rmSync(f, { force: true }); } catch { /* already gone */ } });
  const tid = logFile.split("/").pop()!.match(/^([A-Z]-[\w]*?\d{4})-\d{10,}/)?.[1];
  if (tid) agentProcs.set(tid, proc);
  void proc.exited.then(() => { if (tid && agentProcs.get(tid) === proc) agentProcs.delete(tid); });

  // what the agent is doing: every chunk of output is a sign of life; Claude's stream also names each step
  const codexJson = cli === "codex" && cmd.includes("--json");
  const agyJson = cli === "agy" && cmd.includes("stream-json");
  const piJson = cli === "pi" && cmd.some((c, i) => c === "--mode" && cmd[i + 1] === "json");
  const json = cmd.includes("stream-json") || codexJson || piJson;
  const act = { at: Date.now(), step: undefined as string | undefined, steps: 0, model: startModel(cli, cmd, extraEnv.CODEX_HOME) };
  const inFlight = new Map<string, string>(); // tool_use id → tool name, until its result comes back
  let resultText: string | undefined, assistantText = "", turnErrors = "", seenTurnError = "";
  // pi: provider retries count only when the run ends without a reply; a gate hook failure voids the whole run
  const piRetries: string[] = [];
  let piHookFailure: string | undefined;
  const touch = () => {
    act.at = Date.now();
    if (tid) agentActivity.set(tid, { at: new Date(act.at).toISOString(), step: act.step, steps: act.steps, model: act.model });
  };
  touch();
  const onLine = (line: string) => {
    let e: any;
    try { e = JSON.parse(line); } catch { return; }
    if (codexJson) {
      const text = codexMessage(e);
      if (text !== undefined) assistantText += text + "\n\n";
      // quota/auth walls arrive here, not as assistant text. Keep them out of assistantText so an
      // empty run can still be retried, but put them in the text classify reads.
      const failure = codexTurnError(e);
      if (failure && failure !== seenTurnError) { seenTurnError = failure; turnErrors += `ERROR: ${failure}\n`; }
      return;
    }
    if (agyJson) {
      const text = agyResult(e);
      if (text) resultText = resultText === undefined ? text : `${resultText}\n\n${text}`;
      const failure = agyError(e);
      if (failure && failure !== seenTurnError) { seenTurnError = failure; turnErrors += `ERROR: ${failure}\n`; }
      if (e?.event && e.event !== "result") { act.step = String(e.event); act.steps++; }
      return;
    }
    if (piJson) {
      const model = piModel(e);
      if (model) act.model = model;
      const tool = piTool(e);
      if (tool) { inFlight.set(tool.id, tool.name); act.step = toolStep(tool.name, tool.args); act.steps++; }
      const ended = piToolEnd(e);
      if (ended) inFlight.delete(ended);
      const text = piText(e);
      if (text) resultText = resultText === undefined ? text : `${resultText}\n\n${text}`;
      const failure = piFailure(e);
      if (failure && !turnErrors.includes(`ERROR: ${failure}\n`)) turnErrors += `ERROR: ${failure}\n`;
      const retry = piRetryError(e);
      if (retry && !piRetries.includes(retry)) piRetries.push(retry);
      piHookFailure ??= piHookError(e);
      return;
    }
    if (e.type === "system" && e.subtype === "init" && e.model) act.model = String(e.model);
    if (e.type === "assistant") {
      if (e.message?.model && !e.parent_tool_use_id) act.model = String(e.message.model);
      for (const c of e.message?.content ?? []) {
        if (c.type === "tool_use") { inFlight.set(c.id, c.name); act.step = toolStep(c.name, c.input); act.steps++; }
        else if (c.type === "text" && !e.parent_tool_use_id) assistantText += c.text;
      }
    } else if (e.type === "user") {
      for (const c of e.message?.content ?? []) if (c.type === "tool_result") inFlight.delete(c.tool_use_id);
    } else if (e.type === "result") {
      // a background task finishing starts another turn with its own result, so keep every turn's text: the real report
      // may be followed by "that notification changes nothing"
      const text = typeof e.result === "string" ? e.result : "";
      resultText = resultText === undefined ? text : `${resultText}\n\n${text}`;
    }
  };
  // the log exists from the start and grows with stdout, so a long or killed run still leaves its transcript;
  // a failed write only loses that early copy, the full log is written again at exit
  const logPart = (s: string, append = true) => {
    try { (append ? appendFileSync : writeFileSync)(logFile, s); } catch {}
  };
  logPart(`$ ${cmd.join(" ")}\n\n`, false);
  const read = async (stream: ReadableStream<Uint8Array>, lines: boolean, log = false) => {
    const dec = new TextDecoder();
    let all = "", buf = "";
    for await (const chunk of stream) {
      const t = dec.decode(chunk, { stream: true });
      all += t;
      if (lines) {
        buf += t;
        const parts = buf.split("\n");
        buf = parts.pop()!;
        parts.forEach(onLine);
        if (log && parts.length) logPart(parts.map(stripImages).join("\n") + "\n");
      } else if (log) logPart(t);
      touch();
    }
    if (lines && buf) onLine(buf);
    return all;
  };

  let stalled = false, timedOut = false;
  // A work deadline is a checkpoint signal, not a quiet-process stall: the caller gets the reserved recovery window.
  const timer = setTimeout(() => { timedOut = true; proc.kill(); }, timeoutMs);
  // a run that has gone quiet: no output at all, and nothing slow in flight (a sub-agent may work quietly for long)
  const sleepState = { lastActivity: act.at, lastTick: Date.now() };
  const watch = setInterval(() => {
    const slow = [...inFlight.values()].some((n) => (piJson ? /task|agent|subagent/i : /^(Task|Agent)$/).test(n));
    if (act.at > sleepState.lastActivity) sleepState.lastActivity = act.at;
    const quiet = stallCheck(sleepState, Date.now(), 30_000, stallMs);
    act.at = sleepState.lastActivity;
    if (!slow && quiet) { stalled = true; proc.kill(); }
  }, 30_000);
  const [raw, err] = await Promise.all([read(proc.stdout, json, true), read(proc.stderr, false)]);
  const code = await proc.exited;
  clearTimeout(timer);
  clearInterval(watch);
  if (tid) agentActivity.delete(tid);
  const logged = json ? raw.split("\n").map(stripImages).join("\n") : raw;
  writeFileSync(logFile, `$ ${cmd.join(" ")}\n(exit ${code})\n\n${logged}\n\n[stderr]\n${err}`);
  if (piJson) {
    if (code || !resultText?.trim()) for (const r of piRetries) if (!turnErrors.includes(`ERROR: ${r}\n`)) turnErrors += `ERROR: ${r}\n`;
    // the gate hook threw or did not load: nothing the run reports can be trusted, so it has no result and fails
    piHookFailure ??= err.split("\n").find((l) => l.includes("pi-gates.ts") && /error|fail/i.test(l))?.trim();
    if (piHookFailure) { resultText = undefined; turnErrors += `ERROR: Noop gate hook failed: ${piHookFailure}\n`; }
  }
  const out = json ? `${resultText ?? assistantText}${turnErrors}` : raw;
  const exit = code || (piHookFailure ? 1 : 0);
  if (timedOut) return `${out}${RUN_LIMIT} hit the ${Math.round(timeoutMs / 60_000)}-minute work limit${act.step ? `; last step: ${act.step}` : ""}`;
  if (stalled) return `${out}${STALLED} no output for ${Math.round(stallMs / 60_000)} minutes${act.step ? `; last step: ${act.step}` : ""}`;
  // A provider occasionally answers with an empty completion (no text, no tool call, exit 0) and Claude Code's own
  // "no visible output" retry gets nothing either. That is a flake of the tool chain, not the task failing: rerun the
  // same prompt once, and never hand the empty run back to the caller as the task's result.
  // Do not retry when the run already used a tool or printed visible assistant text: an empty final result can still
  // sit on top of side effects (a posted comment, a commit), and replaying the prompt would repeat them. `out` is only
  // the final/assistant text, so also require act.steps === 0 and no accumulated assistantText.
  // The same holds for a run that never reached the provider: a DNS or connection failure kills every task running at
  // that moment, and the CLI exits non-zero having burnt no tokens and touched nothing, so replaying is free of side
  // effects. The second spawn re-resolves DNS and walks the CLI's own connect retries again.
  const nothingRan = !act.steps && !assistantText.trim();
  const unreachable = nothingRan && !!code && UNREACHABLE.test(`${out}\n${err}`);
  if (retryEmpty && nothingRan && (unreachable || (!out.trim() && !code))) {
    const first = readFileSync(logFile, "utf8");
    const again = await runAgent(cli, prompt, cwd, cfg, logFile, gateOverride, extraEnv, false);
    const why = unreachable ? "an unreachable API" : "an empty response";
    writeFileSync(logFile, `${first}\n\n[retried after ${why}]\n${readFileSync(logFile, "utf8")}`); // keep both attempts
    return again;
  }
  return out + (exit ? `\n[exit ${exit}] ${err.slice(-2000)}` : "");
}

export function parseResult(out: string): Result {
  const blocks = [...out.matchAll(/```json\s*(\{[\s\S]*?\})\s*```/g)].map((m) => m[1]).reverse();
  for (const b of blocks) {
    for (const text of [b, repairJson(b)]) {
      const r = parsed(text);
      if (r) return r;
    }
  }
  // codex (and others) sometimes end the reply with a bare JSON object instead of a fenced block
  const bare = out.match(/\{[\s\S]*\}/);
  if (bare) {
    const r = parsed(bare[0]) ?? parsed(repairJson(bare[0]));
    if (r) return r;
  }
  return { status: "failed", summary: `agent returned no result block. tail: ${out.slice(-300)}` };
}

function parsed(text: string): Result | null {
  try {
    const r = JSON.parse(text);
    if (!r?.status) return null;
    // a model may omit the summary (e.g. a menu run that only dispatches followups); never show "undefined" to the owner
    if (typeof r.summary !== "string" || !r.summary.trim()) {
      const titles = Array.isArray(r.followups) ? r.followups.map((f: { title?: string }) => f?.title).filter(Boolean) : [];
      r.summary = titles.length ? `Dispatched ${titles.length}: ${titles.join("; ")}` : `(${r.status}, no summary)`;
    }
    return r;
  } catch { return null; }
}

/** Models occasionally put a literal line break, a bare `"` or a lone backslash inside a JSON string, or a stray word between members. Keep the text, make the block parseable.
 * A `"` inside a string is a stray quote unless the next non-space character can follow a value (`:`, `,`, `}`, `]`, end). */
function repairJson(json: string): string {
  let out = "", inString = false, escaped = false;
  for (let i = 0; i < json.length; i++) {
    const c = json[i];
    if (escaped) { out += c; escaped = false; continue; }
    if (c === "\\") {
      // a lone backslash, e.g. a Windows path like `D:\`, is not a JSON escape: keep it as a literal backslash
      if (inString && !/["\\/bfnrtu]/.test(json[i + 1] ?? "")) { out += "\\\\"; continue; }
      out += c; escaped = true; continue;
    }
    if (c === '"') {
      if (!inString) { inString = true; out += c; continue; }
      let j = i + 1;
      while (j < json.length && /\s/.test(json[j])) j++;
      const next = json[j] ?? "";
      if (next === "" || next === "," || next === ":" || next === "}" || next === "]") { inString = false; out += c; }
      else out += '\\"';
      continue;
    }
    if (!inString && /[A-Za-z_]/.test(c)) {
      // a stray bare word between members (codex wrote `"…",\n tml "channels"` in T-2208) is noise: drop it,
      // keeping the JSON literals and a number's exponent
      const word = /^[A-Za-z_]+/.exec(json.slice(i))![0];
      if (/^(true|false|null)$/.test(word) || /[\d.]$/.test(out)) out += word;
      i += word.length - 1;
      continue;
    }
    if (inString && c === "\n") out += "\\n";
    else if (inString && c === "\r") out += "\\r";
    else if (inString && c === "\t") out += "\\t";
    else out += c;
  }
  return out;
}

/** The models that route each owner message, fastest first: a choice made within seconds, not a judgement.
 * `[router] cli/model` in config.toml puts one first; the others are fallbacks when its CLI is missing or fails. */
const ROUTERS = [{ cli: "claude", model: "claude-haiku-5-5" }, { cli: "codex", model: "gpt-6-luna" }, { cli: "pi", model: "" }];

/** The model a pi account runs: the account's own (`model = "provider/id"`), else the configured one, else pi's default.
 *  It goes on pi's command line, so it is taken out of the environment pi gets. */
function piCall(env: Record<string, string>, model: string | undefined, thinking: string | undefined, cfg: Cfg): { cmd: string[]; env: Record<string, string> } {
  const { NOOP_PI_MODEL: own, ...rest } = env;
  return { cmd: piOneShot(own || model || undefined, thinking, piExtensions(cfg.clis?.pi?.extensions)), env: rest };
}

/** One quick structured call for routing (the fastest model available); null when none answered.
 * Uses `onAccounts` so shared keys (Settings → Claude) and account failover apply here just as in chat and judge. */
export async function quickAsk(prompt: string, cfg: Cfg, logFile: string): Promise<any> {
  // claude, codex or pi (agy has no one-shot mode here; an agy setting there would spawn codex under agy's account)
  const own = ["claude", "codex", "pi"].includes(cfg.router?.cli) ? [{ cli: String(cfg.router.cli), model: String(cfg.router.model ?? "") }] : [];
  let log = "";
  let result: any = null;
  for (const r of [...own, ...ROUTERS.filter((x) => x.cli !== own[0]?.cli)]) {
    if (!Bun.which(r.cli)) continue;
    const fastest: Record<string, string> = { claude: "claude-haiku-5-5", codex: "gpt-6-luna", pi: String(cfg.clis?.pi?.model ?? "") };
    const model = r.model || fastest[r.cli];
    result = await onAccounts(cfg, r.cli, async (a) => {
      const own = accountEnv(a);
      const { cmd, env } = r.cli === "pi" ? piCall(own, model, String(cfg.router?.thinking ?? "off"), cfg) // routing is a quick choice
        : { env: own, cmd: r.cli === "claude"
          ? ["claude", "-p", "--output-format", "text", "--tools", "", "--strict-mcp-config", ...(model ? ["--model", model] : []), ...claudeAuthArgs(own)]
          : ["codex", "exec", "--skip-git-repo-check", "--sandbox", "read-only", ...(model ? ["-m", model] : []), "-c", 'model_reasoning_effort="low"', "-"] };
      const input = promptStdin(prompt);
      const proc = Bun.spawn(unshim(cmd), { cwd: ROOT, stdin: input.stdin, stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });
      input.done();
      const timer = setTimeout(() => proc.kill("SIGKILL"), (cfg.router?.timeout_seconds ?? 45) * 1000);
      const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      await proc.exited;
      clearTimeout(timer);
      log += `${r.cli}/${a.name} ${model}\n${out}${err ? `\n[stderr] ${err.slice(-1000)}` : ""}\n`;
      const m = [...out.matchAll(/```json\s*(\{[\s\S]*?\})\s*```/g)].pop() ?? out.match(/(\{[\s\S]*\})/);
      try { return { result: JSON.parse(m![1]), output: out }; } catch { return { result: null, output: `${out}\n${err}` }; }
    });
    if (result) break;
  }
  mkdirSync(P("logs", "runs"), { recursive: true });
  writeFileSync(logFile, log);
  return result;
}

/** One-shot structured call (used by the judge). It runs on the CLI's usable accounts in order, like a task: the bare
 * default login stayed on a cooldown that tasks failed over from (claude/default → claude/api), so every judge call
 * returned nothing and each card reached the owner as a judge "error" (D-J0079 onward, 2026-11-27). When every account
 * of the configured CLI fails or hits quota, it falls back to another installed CLI rather than dropping the ruling. */
export async function ask(prompt: string, cfg: Cfg, logFile: string): Promise<any> {
  const primary = cfg.judge?.cli === "codex" || cfg.judge?.cli === "pi" ? cfg.judge.cli : "claude";
  const fallbacks = ["claude", "codex", "pi"].filter((c) => c !== primary && Bun.which(c));
  const clis = Bun.which(primary) || !fallbacks.length ? [primary, ...fallbacks] : fallbacks;
  let log = "";
  let result: any = null;
  for (const cli of clis) {
    result = await onAccounts(cfg, cli, async (a) => {
      const own = accountEnv(a);
      const fallbackModel: Record<string, string> = { claude: "claude-opus-5-5", codex: "claude-opus-5-5", pi: String(cfg.clis?.pi?.model ?? "") };
      const model = cli === primary && cfg.judge?.model ? String(cfg.judge.model) : fallbackModel[cli];
      const { cmd, env } = cli === "pi" ? piCall(own, model, cfg.judge?.thinking ? String(cfg.judge.thinking) : undefined, cfg)
        : { env: own, cmd: cli === "claude"
          ? ["claude", "-p", "--output-format", "text", "--model", model, "--tools", "", ...claudeAuthArgs(own)]
          : ["codex", "exec", "--skip-git-repo-check", "-"] };
      const input = promptStdin(prompt);
      const proc = Bun.spawn(unshim(cmd), { cwd: ROOT, stdin: input.stdin, stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });
      input.done();
      const timer = setTimeout(() => proc.kill("SIGKILL"), (cfg.judge?.timeout_minutes ?? 10) * 60_000); // runs inside locked()
      const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      await proc.exited;
      clearTimeout(timer);
      log += `${cli}/${a.name}\n${out}${err ? `\n[stderr] ${err.slice(-1000)}` : ""}\n`;
      const m = [...out.matchAll(/```json\s*(\{[\s\S]*?\})\s*```/g)].pop() ?? out.match(/(\{[\s\S]*\})/);
      try { return { result: JSON.parse(m![1]), output: out }; } catch { return { result: null, output: `${out}\n${err}` }; }
    });
    if (result) break;
  }
  mkdirSync(P("logs", "runs"), { recursive: true });
  writeFileSync(logFile, log);
  return result;
}
