// GitHub (`gh`) or Gitea (`gt`, gitea.com/gitea/cli): the one place that tells the two forges apart.
// A repo key is `owner/repo` on GitHub and `host/owner/repo` on Gitea; every caller picks its CLI from the key with
// forgeCli() and reads Gitea's snake_case answers through the mappers here, so the rest of Noop sees gh's shapes.
import type { PrState } from "./merge";

export type PrRef = { repo: string; number: number };

const isGithubHost = (host: string) => /(^|\.)github\.com$/i.test(host); // github.com, www.github.com, ssh.github.com

/** The URL `gt -R` takes for a Gitea key `host/o/r` (gt picks the instance from it); null for anything else: `o/r`,
 *  `github.com/o/r` (gh takes that form itself), or a relative path such as `work/o/r` (no dot in the host). */
export function giteaUrl(repo: string): string | null {
  const host = repo.match(/^([\w-]+(?:\.[\w-]+)+)\/[\w.-]+\/[\w.-]+$/)?.[1];
  return host && !isGithubHost(host) ? `https://${repo}` : null;
}

/** The CLI for a repo key and the value its `-R` flag takes. */
export function forgeCli(repo: string): { cli: "gh" | "gt"; R: string } {
  const url = giteaUrl(repo);
  return url ? { cli: "gt", R: url } : { cli: "gh", R: repo };
}

/** Full PR links in free text: `https://github.com/o/r/pull/N` → `o/r`, `https://host/o/r/pulls/N` → `host/o/r`.
 *  A bare `github.com/...` path is not a link here (a waiting task mentioning one must not wait on it). */
export function prLinks(text: string): PrRef[] {
  const out: PrRef[] = [];
  for (const m of text.matchAll(/https:\/\/([\w.-]+)\/([\w.-]+\/[\w.-]+)\/(pulls?)\/(\d+)/gi)) {
    const [, host, path, kind, n] = m;
    if (isGithubHost(host) && kind.toLowerCase() === "pull") out.push({ repo: path, number: Number(n) });
    else if (!isGithubHost(host) && kind.toLowerCase() === "pulls") out.push({ repo: `${host}/${path}`, number: Number(n) });
  }
  return out;
}

/** The repo key of a git remote URL (https, ssh, scp-like); null for a local path. Any non-GitHub host is keyed as Gitea.
 *  A web URL with a non-default port is null too: the key has no port, so two instances on one host would share a key. */
export function repoFromRemote(url: string): string | null {
  const m = url.trim().match(/^(?:(https?:\/\/|git:\/\/)(?:[^@/]+@)?|ssh:\/\/(?:[^@/]+@)?|[\w.-]+@)([\w.-]+?)(:\d+)?[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i);
  if (!m) return null;
  const [, scheme, host, port, path] = m;
  if (isGithubHost(host)) return path.toLowerCase();
  // :443 is https's own port; any other web port (even http's :80, as Gitea calls use https) may be another instance
  return /^https?/i.test(scheme ?? "") && port && !(port === ":443" && /^https/i.test(scheme)) ? null : `${host}/${path}`.toLowerCase();
}

/** Gitea's PR state (`open`/`closed`/`merged`) in gh's spelling. */
export const giteaState = (s: unknown) => String(s ?? "").toUpperCase();

/** Gitea's PR fields mapped onto gh's, so mergeRefusals() judges both forges the same way. Pure: unit-tested. */
export function fromGitea(pr: { state: string; draft: boolean; mergeable: boolean; review_decision?: string; head_sha: string },
  checks: { name: string; state: string }[]): PrState {
  return {
    state: giteaState(pr.state), isDraft: pr.draft, mergeable: pr.mergeable ? "MERGEABLE" : "CONFLICTING",
    reviewDecision: /change/i.test(pr.review_decision ?? "") ? "CHANGES_REQUESTED" : (pr.review_decision || "").toUpperCase() || null,
    // gh reports a missing required approval as BLOCKED; Gitea only as review_required
    mergeStateStatus: /required/i.test(pr.review_decision ?? "") ? "BLOCKED" : undefined,
    headRefOid: pr.head_sha,
    // Gitea commit statuses: pending | success | failure | error | warning; StatusContext is how gh reports the same kind
    statusCheckRollup: checks.map((c) => ({ __typename: "StatusContext", context: c.name, state: c.state.toUpperCase() })),
  };
}
