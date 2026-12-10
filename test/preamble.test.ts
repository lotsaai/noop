import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hindsightPrompt, withPreamble } from "../src/runner";

test("the CLI's preamble goes first, so a slash command expands; none leaves the prompt alone", () => {
  const cfg = { clis: { claude: { preamble: " /pstack:poteto-mode\n" }, codex: { preamble: "" } } } as any;
  expect(withPreamble("claude", cfg, "task")).toBe("/pstack:poteto-mode \n\ntask");
  expect(withPreamble("codex", cfg, "task")).toBe("task");
  expect(withPreamble("pi", cfg, "task")).toBe("task");
});

test("the Hindsight section needs both the token and the plugin's server, and never holds the token", () => {
  const home = mkdtempSync(join(tmpdir(), "hs-"));
  expect(hindsightPrompt({ HINDSIGHT_API_TOKEN: "secret" }, home)).toBe("");
  mkdirSync(join(home, ".hindsight"));
  writeFileSync(join(home, ".hindsight", "coding-agent.json"), JSON.stringify({ apiUrl: "http://mem:8888" }));
  expect(hindsightPrompt({}, home)).toBe("");
  const text = hindsightPrompt({ HINDSIGHT_API_TOKEN: "secret" }, home);
  expect(text).toContain("http://mem:8888/v1/default/banks/<bank>/memories/recall");
  expect(text).toContain(`printf 'Authorization: Bearer %s' "$HINDSIGHT_API_TOKEN" | curl -s -H @-`);
  expect(text).not.toContain("secret");
});
