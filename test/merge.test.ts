import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fromGitea, giteaUrl, repoFromRemote } from "../src/forge";
import { agentMergeRepos, mergePrompt, mergeRefusals, parsePrRef, pushCmd, type PrState } from "../src/merge";

const cfg = { gates: { agent_merge: ["huacnlee/omamail", "Huacnlee/Noop"] } };
const green: PrState = {
  state: "OPEN", isDraft: false, mergeable: "MERGEABLE", reviewDecision: null, headRefOid: "abc123def",
  statusCheckRollup: [
    { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" },
    { __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "SKIPPED" },
    { __typename: "StatusContext", context: "ci/legacy", state: "SUCCESS" },
  ],
};

describe("parsePrRef", () => {
  test("url, short form and number with repo", () => {
    expect(parsePrRef("https://github.com/huacnlee/omamail/pull/601")).toEqual({ repo: "huacnlee/omamail", number: 601 });
    expect(parsePrRef("huacnlee/noop#525")).toEqual({ repo: "huacnlee/noop", number: 525 });
    expect(parsePrRef("12", "longbridge/nsh")).toEqual({ repo: "longbridge/nsh", number: 12 });
    expect(parsePrRef("12")).toBeNull();
    expect(parsePrRef("github.com/o/r/pull/4")).toEqual({ repo: "o/r", number: 4 });
    expect(parsePrRef("http://github.com/o/r/pull/4")).toEqual({ repo: "o/r", number: 4 });
  });
  test("Gitea refs keep their host; GitHub keys stay owner/repo", () => {
    const want = { repo: "code.lotsa.ai/lotsa-deal/plumbing.lotsa.deal", number: 7 };
    expect(parsePrRef("https://code.lotsa.ai/lotsa-deal/plumbing.lotsa.deal/pulls/7")).toEqual(want);
    expect(parsePrRef("code.lotsa.ai/lotsa-deal/plumbing.lotsa.deal#7")).toEqual(want);
    expect(parsePrRef("7", "code.lotsa.ai/lotsa-deal/plumbing.lotsa.deal")).toEqual(want);
    expect(giteaUrl(want.repo)).toBe("https://code.lotsa.ai/lotsa-deal/plumbing.lotsa.deal");
    expect(giteaUrl("huacnlee/noop")).toBeNull();
  });
});

describe("fromGitea", () => {
  const pr = { state: "open", draft: false, mergeable: true, review_decision: "", head_sha: "abc123def" };
  const gitea = { gates: { agent_merge: ["code.lotsa.ai/o/r"] } };
  test("green Gitea PR passes the same refusals as GitHub", () => {
    expect(mergeRefusals(gitea, "code.lotsa.ai/o/r", fromGitea(pr, [{ name: "ci/test", state: "success" }]))).toEqual([]);
  });
  test("pending, failed, conflicting, draft and changes-requested Gitea PRs are refused", () => {
    const why = mergeRefusals(gitea, "code.lotsa.ai/o/r", fromGitea({ ...pr, draft: true, mergeable: false, review_decision: "changes_requested" },
      [{ name: "a", state: "pending" }, { name: "b", state: "failure" }]));
    expect(why).toEqual(["PR is a draft", "PR has merge conflicts", "a review requested changes", "a is still running", "b failure"]);
    expect(mergeRefusals(gitea, "code.lotsa.ai/o/r", fromGitea({ ...pr, state: "merged" }, []))).toContain("PR is MERGED");
    expect(mergeRefusals(gitea, "code.lotsa.ai/o/r", fromGitea({ ...pr, review_decision: "review_required" }, [{ name: "ci", state: "success" }])))
      .toEqual(["branch protection blocks it (a required check or review is missing)"]);
  });
});

describe("mergeRefusals", () => {
  test("listed repo with green CI is allowed, case-insensitively", () => {
    expect(mergeRefusals(cfg, "huacnlee/omamail", green)).toEqual([]);
    expect(mergeRefusals(cfg, "huacnlee/noop", green)).toEqual([]);
  });
  test("unlisted repos stay with the owner", () => {
    expect(mergeRefusals(cfg, "longbridge/nsh", green)[0]).toContain("not in [gates] agent_merge");
    expect(mergeRefusals({}, "huacnlee/omamail", green)[0]).toContain("empty");
    expect(mergeRefusals({ gates: { agent_merge: "huacnlee/omamail" } }, "huacnlee/omamail", green)).toEqual([]);
  });
  test("pending, failed or missing CI is refused", () => {
    const pending = { ...green, statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "IN_PROGRESS", conclusion: "" }] };
    expect(mergeRefusals(cfg, "huacnlee/omamail", pending)).toEqual(["test is still running"]);
    const failed = { ...green, statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE" }] };
    expect(mergeRefusals(cfg, "huacnlee/omamail", failed)).toEqual(["test failure"]);
    const status = { ...green, statusCheckRollup: [{ __typename: "StatusContext", context: "ci", state: "PENDING" }] };
    expect(mergeRefusals(cfg, "huacnlee/omamail", status)).toEqual(["ci is still running"]);
    expect(mergeRefusals(cfg, "huacnlee/omamail", { ...green, statusCheckRollup: [] })[0]).toContain("no CI checks");
    expect(mergeRefusals(cfg, "huacnlee/omamail", { ...green, mergeStateStatus: "BLOCKED" })[0]).toContain("branch protection");
  });
  test("closed, draft, conflicting or changes-requested PRs are refused", () => {
    const bad = { ...green, state: "MERGED", isDraft: true, mergeable: "CONFLICTING", reviewDecision: "CHANGES_REQUESTED" };
    expect(mergeRefusals(cfg, "huacnlee/omamail", bad)).toHaveLength(4);
  });
});

test("prompt names the repos only when some are listed", () => {
  expect(mergePrompt({})).toBe("");
  expect(mergePrompt(cfg)).toContain("noop pr merge");
  expect(mergePrompt(cfg)).toContain("huacnlee/noop");
});

describe("direct_push", () => {
  const docs = { gates: { agent_merge: ["huacnlee/noop"], direct_push: ["Longbridge/nsh-docs"] } };
  test("direct_push repos merge without CI, others still need it", () => {
    expect(agentMergeRepos(docs)).toEqual(["huacnlee/noop", "longbridge/nsh-docs"]);
    expect(mergeRefusals(docs, "longbridge/nsh-docs", { ...green, statusCheckRollup: [] })).toEqual([]);
    expect(mergeRefusals(docs, "huacnlee/noop", { ...green, statusCheckRollup: [] })[0]).toContain("no CI checks");
    expect(mergeRefusals(docs, "longbridge/nsh-docs", { ...green, statusCheckRollup: [], mergeable: "CONFLICTING" })).toEqual(["PR has merge conflicts"]);
  });
  test("repoFromRemote reads https and ssh urls", () => {
    expect(repoFromRemote("https://github.com/longbridge/nsh-docs.git\n")).toBe("longbridge/nsh-docs");
    expect(repoFromRemote("git@github.com:longbridge/nsh-docs.git")).toBe("longbridge/nsh-docs");
    expect(repoFromRemote("https://github.com/longbridge/nsh-docs")).toBe("longbridge/nsh-docs");
    expect(repoFromRemote("https://example.com/x/y")).toBe("example.com/x/y"); // any non-GitHub host is keyed as Gitea
    expect(repoFromRemote("git@code.lotsa.ai:Lotsa-Deal/plumbing.lotsa.deal.git")).toBe("code.lotsa.ai/lotsa-deal/plumbing.lotsa.deal");
    expect(repoFromRemote("ssh://git@code.lotsa.ai:2222/o/r.git")).toBe("code.lotsa.ai/o/r");
    // the key has no port: a web port could be another instance on the same host
    expect(repoFromRemote("https://code.lotsa.ai:3000/o/r.git")).toBeNull();
    expect(repoFromRemote("https://code.lotsa.ai:443/o/r.git")).toBe("code.lotsa.ai/o/r");
    expect(repoFromRemote("http://code.lotsa.ai:80/o/r.git")).toBeNull();
    expect(repoFromRemote("https://github.com:443/o/r.git")).toBe("o/r");
    expect(repoFromRemote("/home/me/src/repo")).toBeNull();
    expect(repoFromRemote("https://evil.example/github.com/longbridge/nsh-docs")).toBeNull();
  });
  test("noop push refuses repos outside direct_push", async () => {
    const dir = `${require("os").tmpdir()}/noop-push-${process.pid}`;
    Bun.spawnSync(["git", "init", "-q", dir]);
    Bun.spawnSync(["git", "-C", dir, "remote", "add", "origin", "https://github.com/longbridge/nsh.git"]);
    await expect(pushCmd(docs, dir, { dryRun: true })).rejects.toThrow("not in [gates] direct_push");
    Bun.spawnSync(["git", "-C", dir, "remote", "set-url", "origin", "git@github.com:longbridge/nsh-docs.git"]);
    expect(await pushCmd(docs, dir, { dryRun: true })).toContain("allowed");
    Bun.spawnSync(["git", "-C", dir, "config", "remote.origin.pushurl", "git@github.com:longbridge/nsh.git"]);
    await expect(pushCmd(docs, dir, { dryRun: true })).rejects.toThrow("not in [gates] direct_push");
    require("fs").rmSync(dir, { recursive: true, force: true });
  });
  test("prompt explains noop push for direct_push repos", () => {
    expect(mergePrompt(docs)).toContain("noop push");
    expect(mergePrompt({ gates: { direct_push: ["longbridge/nsh-docs"] } })).toContain("longbridge/nsh-docs");
  });
});

describe.skipIf(process.platform === "win32")("prMergeCmd on Gitea", () => { // the fake gt is a sh script
  // a fake gt on PATH: view and checks answer from env, every call is logged
  // Bun.spawn ignores a PATH set in this process, so the merge runs in a child that has the fake gt first on PATH
  const merge = (checksSha: string): [string, string] => {
    const dir = mkdtempSync(join(tmpdir(), "noop-gt-")), log = join(dir, "log");
    writeFileSync(log, "");
    writeFileSync(join(dir, "gt"), `#!/bin/sh
echo "$@" >> ${log}
case "$2" in
  view) echo '{"state":"open","draft":false,"mergeable":true,"review_decision":"","head_sha":"aaa111"}';;
  checks) echo '[{"name":"ci","state":"success","sha":"${checksSha}"}]';;
esac`);
    chmodSync(join(dir, "gt"), 0o755);
    const src = join(import.meta.dir, "../src/merge.ts");
    const js = `const { prMergeCmd } = await import(${JSON.stringify(src)});
console.log(await prMergeCmd({ gates: { agent_merge: ["code.lotsa.ai/o/r"] } }, "https://code.lotsa.ai/o/r/pulls/3", {}).catch((e) => e.message));`;
    const r = Bun.spawnSync([process.execPath, "-e", js], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
    return [r.stdout.toString().trim() + r.stderr.toString(), readFileSync(log, "utf8")];
  };
  test("merges at the viewed head with --yes, as gt cannot prompt", () => {
    const [out, log] = merge("aaa111");
    expect(out).toBe("merged code.lotsa.ai/o/r#3 at aaa111 (--squash)");
    expect(log).toContain("pr merge 3 -R https://code.lotsa.ai/o/r --squash --match-head-commit aaa111 --delete-branch=false --yes");
  });
  test("refuses when the checks belong to another head", () => {
    const [out, log] = merge("bbb222");
    expect(out).toContain("moved while reading its checks");
    expect(log).not.toContain("pr merge");
  });
});
