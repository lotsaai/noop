// pi (`pi -p --mode json`) output. Each line is one JSON event: `message_start`/`message_end` carry an assistant
// message (`provider`, `model`, `content`, `stopReason`, `errorMessage`), `tool_execution_start`/`_end` bracket a tool
// call, `auto_retry_start`/`_end` a provider retry, and `extension_error` a failure inside an extension. A failed turn
// ends with `stopReason: "error"` and its reason in `errorMessage`, which must reach classify() so the account is
// parked or the run fails over. The gate hook itself is src/pi-gates.ts.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
export { PI_HOOK_ENV, unenforceable as unenforceableOnPi } from "./pi-gates";

export const piAgentDir = () => process.env.PI_CODING_AGENT_DIR?.replace(/^~/, homedir()) || join(homedir(), ".pi", "agent");

/** `[clis.pi] extensions`: the owner's chosen pi extensions, named as `pi list` shows them (`npm:pkg`, `git:host/path`)
 *  or by path, as `-e <dir>` flags (pi's -e takes no npm:/git: source). One not installed on this machine is left out. */
export function piExtensions(list: unknown, agentDir = piAgentDir()): string[] {
  if (!Array.isArray(list)) return [];
  return list.flatMap((s) => {
    const spec = String(s);
    const path = spec.startsWith("npm:") ? join(agentDir, "npm", "node_modules", spec.slice(4).replace(/(?<=.)@[^/]*$/, ""))
      : spec.startsWith("git:") ? join(agentDir, "git", spec.slice(4).replace(/@[^/]*$/, ""))
      : spec.replace(/^~(?=\/|$)/, homedir());
    return existsSync(path) ? ["-e", resolve(path)] : []; // absolute: pi runs from another directory
  });
}

const assistant = (e: any) => (e?.type === "message_start" || e?.type === "message_end") && e.message?.role === "assistant" ? e.message : undefined;

/** `provider/model` of an assistant message. */
export function piModel(event: any): string | undefined {
  const m = assistant(event);
  return m?.provider && m?.model ? `${m.provider}/${m.model}` : undefined;
}

/** The text of a finished assistant message, undefined for any other event. */
export function piText(event: any): string | undefined {
  if (event?.type !== "message_end") return;
  const m = assistant(event);
  if (!m || !Array.isArray(m.content)) return;
  return m.content.filter((c: any) => c?.type === "text" && typeof c.text === "string").map((c: any) => c.text).join("");
}

/** Why a turn failed: an assistant message that stopped on an error or abort, or a provider retry that gave up. */
export function piFailure(event: any): string | undefined {
  const m = event?.type === "message_end" ? assistant(event) : undefined;
  if (m && (m.stopReason === "error" || m.stopReason === "aborted")) return String(m.errorMessage || `pi turn ${m.stopReason}`).trim();
  if (event?.type === "auto_retry_end" && event.success === false) return String(event.finalError || "pi gave up retrying").trim();
}

/** The error a provider retry starts on; a failure only if the run then ends without a reply. */
export function piRetryError(event: any): string | undefined {
  return event?.type === "auto_retry_start" && event.errorMessage ? String(event.errorMessage).trim() : undefined;
}

/** A tool call starting. */
export function piTool(event: any): { id: string; name: string; args: unknown } | undefined {
  if (event?.type !== "tool_execution_start") return;
  return { id: String(event.toolCallId), name: String(event.toolName), args: event.args };
}

/** The id of a tool call that finished. */
export function piToolEnd(event: any): string | undefined {
  return event?.type === "tool_execution_end" ? String(event.toolCallId) : undefined;
}

/** A failure inside Noop's gate hook's `tool_call` handler: the run's gates cannot be trusted. (An MCP server that
 *  fails is reported some other way and is not a gate failure: Claude runs go on when one of theirs is down.) */
export function piHookError(event: any): string | undefined {
  if (event?.type !== "extension_error" || event.event !== "tool_call" || !String(event.extensionPath ?? "").endsWith("pi-gates.ts")) return;
  return String(event.error || "unknown error");
}

/** Every reply and error in a whole stream, for callers that read the output after the process exits. */
export function piMessages(raw: string): string {
  return raw.split("\n").flatMap((line) => {
    try {
      const e = JSON.parse(line);
      const out: string[] = [];
      const text = piText(e);
      if (text) out.push(text);
      const err = piFailure(e);
      if (err) out.push(`ERROR: ${err}`);
      return out;
    } catch { return []; }
  }).join("\n\n");
}

/** A one-shot pi call for the router and the judge: the prompt on stdin, the final reply as plain text on stdout, no
 *  tools, and none of the machine's own pi setup (skills, prompt templates, AGENTS.md) but the chosen extensions `ext`. */
export function piOneShot(model?: string, thinking?: string, ext: string[] = []): string[] {
  return ["pi", "-p", "--no-session", "--no-extensions", ...ext, "--no-tools", "--no-skills", "--no-prompt-templates", "--no-context-files",
    ...(thinking ? ["--thinking", thinking] : []), ...(model ? ["--model", model] : [])];
}

/** The `mcpServers` entries of Claude's MCP config (app/mcp-servers.ts claudeMcpConfig) as pi registers them: pi takes
 *  the same `type`/`command`/`args`/`env` and `url`/`headers` fields. */
export function piMcpServers(claudeConfig: string | undefined): Record<string, unknown> {
  if (!claudeConfig) return {};
  const servers = JSON.parse(claudeConfig)?.mcpServers;
  return servers && typeof servers === "object" ? servers : {};
}
