// GitLab merge requests for the PullRequest component. gh covers GitHub; GitLab
// has no CLI on the daemon's hosts, so this calls its REST API with a token the
// machine already holds.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ProjectFailure, PullRequestInfo } from "../shared/core/project";

/** The host and project path of a git remote URL; null for a local path. */
export function parseGitRemote(url: string): { host: string; path: string } | null {
  const written = url.trim();
  const match =
    /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(written) ??
    /^(?:[^@/]+@)?([^/:]+):(.+)$/.exec(written);
  if (!match) return null;
  const path = match[2]!.replace(/\/+$/, "").replace(/\.git$/, "");
  return path === "" ? null : { host: match[1]!.toLowerCase(), path };
}

export interface GitLabAccess {
  readonly token: string;
  /** The GitLab host the machine is configured for (GITLAB_HOST or GITLAB_API_URL); null when it names none. */
  readonly host: string | null;
}

type Env = Readonly<Record<string, string | undefined>>;

/** The GitLab host an env block names: GITLAB_HOST, or the host of GITLAB_API_URL. */
function hostFrom(env: Env): string | null {
  const host = typeof env.GITLAB_HOST === "string" ? env.GITLAB_HOST.trim().toLowerCase() : "";
  if (host !== "") return host;
  if (typeof env.GITLAB_API_URL !== "string") return null;
  try {
    return new URL(env.GITLAB_API_URL).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

function accessFrom(env: Env): GitLabAccess | null {
  const token = env.GITLAB_TOKEN?.trim() || env.GITLAB_PERSONAL_ACCESS_TOKEN?.trim();
  if (!token) return null;
  return { token, host: hostFrom(env) };
}

/**
 * The GitLab host the workspace's MCP setup talks to: the first server in the
 * nearest `.mcp.json`, from `cwd` upwards, whose env names one. A workspace that
 * is a folder of checkouts has no git remote of its own, and this is where its
 * GitLab is written down.
 */
export function readWorkspaceGitLabHost(cwd: string): string | null {
  for (let dir = cwd; ; dir = dirname(dir)) {
    try {
      const config = JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf8")) as { mcpServers?: unknown };
      const servers = typeof config.mcpServers === "object" && config.mcpServers !== null ? config.mcpServers : {};
      for (const server of Object.values(servers) as { env?: unknown }[]) {
        const host = typeof server?.env === "object" && server.env !== null ? hostFrom(server.env as Env) : null;
        if (host !== null) return host;
      }
    } catch {
      // No .mcp.json here, or not JSON: look further up.
    }
    if (dirname(dir) === dir) return null;
  }
}

/**
 * The GitLab token this machine already holds: the daemon's environment, then
 * the `env` block of Claude's settings.json, where the GitLab MCP server keeps it.
 */
export function readGitLabAccess(env: Env = process.env, home: string = homedir()): GitLabAccess | null {
  const fromEnv = accessFrom(env);
  if (fromEnv) return fromEnv;
  // The daemon may run with another account's CLAUDE_CONFIG_DIR; the home one is where the MCP setup writes.
  for (const dir of new Set([env.CLAUDE_CONFIG_DIR?.trim() || null, join(home, ".claude")])) {
    if (dir === null) continue;
    try {
      const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")) as { env?: unknown };
      const found = typeof settings.env === "object" && settings.env !== null ? accessFrom(settings.env as Env) : null;
      if (found) return found;
    } catch {
      // No settings there, or not JSON: try the next.
    }
  }
  return null;
}

/** What the pull request waits for now; shared by the GitHub and GitLab readers. */
export function pullRequestAttention(
  pr: Pick<PullRequestInfo, "state" | "mergeability"> & {
    readonly checks: PullRequestInfo["checks"]["state"];
    readonly review: PullRequestInfo["review"]["state"];
  },
): PullRequestInfo["attention"] {
  if (pr.state === "merged") return "merged";
  if (pr.state === "closed") return "closed";
  if (pr.state === "draft") return "draft";
  if (pr.mergeability === "conflicts") return "conflicts";
  if (pr.checks === "failing") return "checks_failed";
  if (pr.review === "changes_requested") return "changes_requested";
  if (pr.review === "approved" && pr.checks === "passing") return "ready_to_merge";
  return "review_requested";
}

export type GitLabMergeRequestResult =
  /** Null: the branch has no merge request. */
  { readonly ok: true; readonly pullRequest: PullRequestInfo | null } | ProjectFailure;

type Json = Record<string, unknown>;

class GitLabError extends Error {
  readonly status: number | null;
  constructor(status: number | null) {
    super(status === null ? "unreachable" : `HTTP ${status}`);
    this.status = status;
  }
}

/** A job or pipeline status as a check: null for one nobody started (a manual job). */
function checkOutcome(status: unknown, allowFailure: unknown): "passed" | "failed" | "pending" | null {
  if (status === "manual") return null;
  if (status === "success" || status === "skipped") return "passed";
  if (status === "failed") return allowFailure === true ? "passed" : "failed";
  if (status === "canceled") return "failed";
  return "pending";
}

/**
 * Reads one merge request, by number or by its source branch. The token goes to
 * `host` only: the caller decides that the host may have it.
 */
export async function readGitLabMergeRequest(
  where: { readonly host: string; readonly project: string; readonly token: string } & (
    | { readonly number: number }
    | { readonly branch: string }
  ),
  fetchImpl: typeof fetch = fetch,
): Promise<GitLabMergeRequestResult> {
  const base = `https://${where.host}/api/v4/projects/${encodeURIComponent(where.project)}`;
  const get = async (path: string): Promise<unknown> => {
    let response: Response;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 10_000);
    try {
      response = await fetchImpl(`${base}${path}`, {
        headers: { "PRIVATE-TOKEN": where.token },
        signal: abort.signal,
      });
    } catch {
      throw new GitLabError(null);
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) throw new GitLabError(response.status);
    return response.json();
  };
  const optional = (path: string): Promise<unknown> => get(path).catch(() => null);

  try {
    let number: number;
    if ("number" in where) {
      number = where.number;
    } else {
      const list = await get(
        `/merge_requests?source_branch=${encodeURIComponent(where.branch)}&order_by=updated_at&per_page=20`,
      );
      const found = (Array.isArray(list) ? list : []) as Json[];
      const pick = found.find((mr) => mr.state === "opened") ?? found[0];
      if (!pick) return { ok: true, pullRequest: null };
      number = Number(pick.iid);
    }

    const mr = (await get(`/merge_requests/${number}`)) as Json;
    const pipeline = (mr.head_pipeline ?? null) as Json | null;
    const [approvals, jobs] = await Promise.all([
      optional(`/merge_requests/${number}/approvals`) as Promise<Json | null>,
      pipeline ? optional(`/pipelines/${Number(pipeline.id)}/jobs?per_page=100`) : null,
    ]);

    const state: PullRequestInfo["state"] =
      mr.state === "merged"
        ? "merged"
        : mr.state === "closed"
          ? "closed"
          : mr.draft === true || mr.work_in_progress === true
            ? "draft"
            : "open";

    const counts = { passed: 0, failed: 0, pending: 0 };
    for (const job of Array.isArray(jobs) ? (jobs as Json[]) : []) {
      const outcome = checkOutcome(job.status, job.allow_failure);
      if (outcome) counts[outcome]++;
    }
    // No readable jobs: the pipeline itself is the one check.
    if (pipeline && counts.passed + counts.failed + counts.pending === 0) {
      const outcome = checkOutcome(pipeline.status, false);
      if (outcome) counts[outcome]++;
    }
    const total = counts.passed + counts.failed + counts.pending;
    const checksState: PullRequestInfo["checks"]["state"] =
      total === 0 ? "no_checks" : counts.failed > 0 ? "failing" : counts.pending > 0 ? "pending" : "passing";

    const requests = Array.isArray(mr.reviewers) ? mr.reviewers.length : 0;
    const approvedBy = Array.isArray(approvals?.approved_by) ? approvals.approved_by.length : 0;
    const merge = String(mr.detailed_merge_status ?? "");
    const reviewState: PullRequestInfo["review"]["state"] =
      merge === "requested_changes"
        ? "changes_requested"
        : approvals?.approved === true && approvedBy > 0
          ? "approved"
          : requests > 0
            ? "review_requested"
            : Number(approvals?.approvals_left ?? 0) > 0
              ? "review_required"
              : "none";

    const mergeability: PullRequestInfo["mergeability"] =
      mr.has_conflicts === true
        ? "conflicts"
        : merge === "mergeable" || (merge === "" && mr.merge_status === "can_be_merged")
          ? "mergeable"
          : merge === "" || merge === "checking" || merge === "unchecked" || merge === "preparing"
            ? "unknown"
            : "blocked";

    return {
      ok: true,
      pullRequest: {
        forge: "gitlab",
        number: Number(mr.iid) || number,
        title: String(mr.title ?? ""),
        url: String(mr.web_url ?? ""),
        state,
        baseRef: String(mr.target_branch ?? ""),
        headRef: String(mr.source_branch ?? ""),
        checks: { state: checksState, ...counts, total },
        review: { state: reviewState, requests },
        mergeability,
        attention: pullRequestAttention({ state, mergeability, checks: checksState, review: reviewState }),
        autoMerge: mr.merge_when_pipeline_succeeds === true,
        inMergeQueue: false,
        updatedAt: typeof mr.updated_at === "string" ? Date.parse(mr.updated_at) : null,
      },
    };
  } catch (cause) {
    const status = cause instanceof GitLabError ? cause.status : null;
    if (status === 404) {
      const name = "number" in where ? `merge request ${where.project}!${where.number}` : `project ${where.project}`;
      return { ok: false, reason: "not-found", message: `GitLab has no ${name}, or the token cannot see it` };
    }
    if (status === 401 || status === 403) {
      return {
        ok: false,
        reason: "unavailable",
        message: `GitLab at ${where.host} refused the token (HTTP ${status})`,
      };
    }
    return {
      ok: false,
      reason: "unavailable",
      message:
        status === null
          ? `GitLab at ${where.host} could not be reached`
          : `GitLab at ${where.host} answered HTTP ${status}`,
    };
  }
}
