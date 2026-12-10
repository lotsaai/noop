import { expect, test } from "bun:test";
import { forgeCli, giteaState, prLinks, repoFromRemote } from "../src/forge";

test("forgeCli picks gh for o/r and gt with the instance URL for host/o/r", () => {
  expect(forgeCli("huacnlee/noop")).toEqual({ cli: "gh", R: "huacnlee/noop" });
  expect(forgeCli("code.lotsa.ai/o/r")).toEqual({ cli: "gt", R: "https://code.lotsa.ai/o/r" });
  expect(forgeCli("github.com/o/r")).toEqual({ cli: "gh", R: "github.com/o/r" }); // gh -R takes HOST/OWNER/REPO
  expect(forgeCli("work/o/r").cli).toBe("gh"); // a relative path is no Gitea key
});

test("prLinks reads GitHub and Gitea PR links, never a GitHub /pulls page or a Gitea /pull path", () => {
  expect(prLinks("see https://github.com/o/r/pull/3 and https://code.lotsa.ai/a/b.c/pulls/7#issuecomment-1")).toEqual([
    { repo: "o/r", number: 3 }, { repo: "code.lotsa.ai/a/b.c", number: 7 },
  ]);
  expect(prLinks("github.com/o/r/pull/4")).toEqual([{ repo: "o/r", number: 4 }]); // no scheme: GitHub only
  expect(prLinks("code.lotsa.ai/a/b/pulls/7")).toEqual([]);
  expect(prLinks("https://github.com/o/r/pulls/3 https://code.lotsa.ai/a/b/pull/7 https://notgithub.com/o/r/pull/1")).toEqual([]);
  expect(prLinks("https://www.github.com/o/r/pull/5")).toEqual([{ repo: "o/r", number: 5 }]);
});

test("repoFromRemote keys every github.com host as GitHub", () => {
  expect(repoFromRemote("ssh://git@ssh.github.com:443/O/R.git")).toBe("o/r");
  expect(repoFromRemote("git@code.lotsa.ai:o/r.git")).toBe("code.lotsa.ai/o/r");
  expect(repoFromRemote("git://github.com/o/r.git")).toBe("o/r");
  expect(repoFromRemote("http://github.com/o/r")).toBe("o/r");
});

test("giteaState spells Gitea states like gh", () => {
  expect(["open", "closed", "merged", undefined].map(giteaState)).toEqual(["OPEN", "CLOSED", "MERGED", ""]);
});
