// Noop's gates for pi (`pi -e src/pi-gates.ts`): the deny list Claude Code enforces with --disallowedTools
// (src/gates.ts), checked before each `bash` or `powershell` call runs, plus the owner's shared MCP servers for the run.
// pi loads this file from the source tree on its own, so it imports only node built-ins: an import of Noop's modules
// would run their side effects inside the agent. Noop writes one private 0600 file per run and names it in NOOP_PI_HOOK:
//   { "deny": ["Bash(git push * main)", …], "mcp": { "<name>": { "command": …, "args": […], "env": {…} }, … } }
// Without a readable file, or with a rule this hook cannot check, every shell command is blocked (fail closed).

import { readFileSync } from "node:fs";

export const PI_HOOK_ENV = "NOOP_PI_HOOK";

export type PiHook = { deny: string[]; mcp: Record<string, unknown> };

/** The parts of pi's extension API this file uses. */
type Pi = {
  on(event: "tool_call", handler: (event: { toolName: string; input?: { command?: unknown } }) => unknown): void;
  registerMcpServer(name: string, config: unknown): void;
};

const AFTER = "Do not work around it. If the work needs it, finish with a needs_decision result that names the action.";

/** The rules this hook cannot check: anything but `Bash(…)`. */
export const unenforceable = (deny: string[]) => deny.filter((r) => !/^Bash\(.+\)$/s.test(r));

/** One rule as Claude Code reads it: `prefix:*` matches a subcommand that starts with prefix; a pattern with `*`
 *  matches a whole subcommand, `*` standing for any run of characters (a ` *` may also be nothing, so
 *  `git push * +main` covers `git push +main`); anything else must equal the subcommand. */
function ruleMatches(rule: string, sub: string): boolean {
  const body = rule.slice(5, -1);
  if (body.endsWith(":*")) return sub.startsWith(body.slice(0, -2));
  if (!body.includes("*")) return sub === body;
  const esc = (s: string) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  const star: Record<string, string> = { " *": "(?: .*)?", "*": ".*" };
  const re = body.split(/( ?\*)/).map((p) => star[p] ?? esc(p)).join("");
  return new RegExp(`^${re}$`, "s").test(sub);
}

/** The subcommands of a shell command, each in the forms a rule is tested against: a backslash at the end of a line
 *  continues the command on the next one; split on `&&`, `||`, `;`, `|`, `&` and newlines; leading `NAME=value`
 *  assignments and `sudo`/`env`/`nohup`/`time`/`!` wrappers dropped (both forms kept); `bash -c "…"`, `sh -c '…'`,
 *  `eval …`, `$(…)` and backticks unwrapped and split again. */
function subcommands(command: string, depth = 0): string[] {
  const out: string[] = [];
  for (const part of command.replace(/\\\r?\n/g, " ").split(/&&|\|\||[;|\n]|(?<![<>])&(?!>)/)) {
    const raw = part.trim().replace(/\s+/g, " ");
    const sub = raw.replace(/^[({\s]+|[)}\s]+$/g, "");
    if (!sub) continue;
    let bare = sub;
    for (let i = 0; i < 4; i++) {
      const next = bare
        .replace(/^(?:(?:sudo|nice|nohup|time|env|exec|command|builtin)(?: -{1,2}[\w.-]+(?: [\w.-]+)?)*|(?:then|else|do)|!) +/, "")
        .replace(/^(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|[^\s$`]*) )+/, "");
      if (next === bare) break;
      bare = next;
    }
    for (const s of new Set([sub, bare, bare.replace(/["']/g, "")])) out.push(s);
    const wrapped = bare.match(/^(?:(?:ba|z|da|k)?sh -[a-z]*c|eval) (.+)$/s)?.[1];
    if (wrapped && depth < 3) out.push(...subcommands(wrapped.replace(/^(["'])(.*)\1$/s, "$2"), depth + 1));
    if (depth < 3) for (const m of raw.matchAll(/\$\(([^()]*)\)|`([^`]*)`/g)) out.push(...subcommands(m[1] ?? m[2] ?? "", depth + 1));
  }
  return out;
}

/** The first rule that denies `command`, if any. */
export function deniedBy(command: string, deny: string[]): string | undefined {
  const subs = subcommands(command);
  return deny.find((rule) => /^Bash\(.+\)$/s.test(rule) && subs.some((s) => ruleMatches(rule, s)));
}

/** Why a shell command must not run, or undefined when it may. */
export function blockReason(command: string, hook: PiHook | { error: string }): string | undefined {
  if ("error" in hook) return `Noop gate: the gate list could not be read (${hook.error}), so every shell command is blocked. ${AFTER}`;
  const bad = unenforceable(hook.deny);
  if (bad.length) return `Noop gate: "${bad[0]}" cannot be checked on pi, so every shell command is blocked. ${AFTER}`;
  const rule = deniedBy(command, hook.deny);
  return rule ? `Noop gate: "${rule}" denies this command. ${AFTER}` : undefined;
}

/** The run's hook file, or why it cannot be used. */
export function readHook(file: string | undefined): PiHook | { error: string } {
  if (!file) return { error: `${PI_HOOK_ENV} is not set` };
  try {
    const j = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(j?.deny) || !j.deny.every((r: unknown) => typeof r === "string")) return { error: "no deny list in it" };
    const mcp = j.mcp && typeof j.mcp === "object" && !Array.isArray(j.mcp) ? j.mcp : {};
    return { deny: j.deny, mcp };
  } catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
}

export default function (pi: Pi) {
  const hook = readHook(process.env[PI_HOOK_ENV]);
  // the gate first: a server pi refuses must not leave the shell unguarded
  pi.on("tool_call", (event) => {
    if (event.toolName !== "bash" && event.toolName !== "powershell") return undefined;
    const reason = blockReason(String(event.input?.command ?? ""), hook);
    return reason ? { block: true, reason } : undefined;
  });
  if ("error" in hook) return;
  for (const [name, config] of Object.entries(hook.mcp)) {
    // Claude Code declares every MCP tool to the model. pi hides them behind its `codemode` tool by default, and
    // --no-extensions does not load that, so the owner's servers are declared directly here instead.
    const entry = config && typeof config === "object" && !Array.isArray(config) ? { exposure: "direct", ...config } : config;
    try { pi.registerMcpServer(name, entry); } catch (e) { console.error(`Noop: MCP server "${name}" was not added: ${e instanceof Error ? e.message : e}`); }
  }
}
