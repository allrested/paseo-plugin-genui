import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseGitRemote, readGitLabAccess, readGitLabMergeRequest, readWorkspaceGitLabHost } from "./gitlab";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function homeWith(settings: unknown | null): string {
  const home = mkdtempSync(join(tmpdir(), "genui-home-"));
  dirs.push(home);
  if (settings !== null) {
    mkdirSync(join(home, ".claude"));
    writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify(settings));
  }
  return home;
}

describe("parseGitRemote", () => {
  it("reads the host and project of ssh and https remotes", () => {
    const want = { host: "git.example.com", path: "pr/utilities/pia-mcp" };
    for (const url of [
      "git@git.example.com:pr/utilities/pia-mcp.git",
      "ssh://git@Git.Example.com:2222/pr/utilities/pia-mcp.git",
      "https://git.example.com/pr/utilities/pia-mcp.git",
      "https://user:secret@git.example.com/pr/utilities/pia-mcp",
      "git@git.example.com:pr/utilities/pia-mcp.git\n",
    ]) {
      expect(parseGitRemote(url), url).toEqual(want);
    }
  });

  it("reads nothing from a local path", () => {
    expect(parseGitRemote("/srv/repos/thing.git")).toBeNull();
    expect(parseGitRemote("")).toBeNull();
  });
});

describe("readGitLabAccess", () => {
  it("takes the token from the environment first", () => {
    const home = homeWith({ env: { GITLAB_PERSONAL_ACCESS_TOKEN: "from-settings" } });
    expect(readGitLabAccess({ GITLAB_TOKEN: "from-env", GITLAB_HOST: "Git.Example.com" }, home)).toEqual({
      token: "from-env",
      host: "git.example.com",
    });
  });

  it("falls back to the env block of Claude's settings", () => {
    const home = homeWith({
      env: { GITLAB_PERSONAL_ACCESS_TOKEN: "from-settings", GITLAB_API_URL: "https://git.example.com/api/v4" },
    });
    expect(readGitLabAccess({}, home)).toEqual({ token: "from-settings", host: "git.example.com" });
  });

  it("reads the settings of CLAUDE_CONFIG_DIR when the daemon has one", () => {
    const home = homeWith({ env: { GITLAB_TOKEN: "home" } });
    const other = mkdtempSync(join(tmpdir(), "genui-claude-"));
    dirs.push(other);
    writeFileSync(join(other, "settings.json"), JSON.stringify({ env: { GITLAB_TOKEN: "right" } }));
    expect(readGitLabAccess({ CLAUDE_CONFIG_DIR: other }, home)).toEqual({ token: "right", host: null });
    // Nothing there: the home settings still count.
    writeFileSync(join(other, "settings.json"), JSON.stringify({ env: {} }));
    expect(readGitLabAccess({ CLAUDE_CONFIG_DIR: other }, home)).toEqual({ token: "home", host: null });
  });

  it("finds no token without one, or with unreadable settings", () => {
    expect(readGitLabAccess({}, homeWith(null))).toBeNull();
    expect(readGitLabAccess({}, homeWith({ env: {} }))).toBeNull();
    const home = homeWith(null);
    mkdirSync(join(home, ".claude"));
    writeFileSync(join(home, ".claude", "settings.json"), "{not json");
    expect(readGitLabAccess({}, home)).toBeNull();
  });
});

describe("readWorkspaceGitLabHost", () => {
  it("reads the host from the nearest .mcp.json, from a folder below it too", () => {
    const root = mkdtempSync(join(tmpdir(), "genui-ws-"));
    dirs.push(root);
    mkdirSync(join(root, "a", "b"), { recursive: true });
    writeFileSync(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { gl: { env: { GITLAB_HOST: "Git.Example.com" } } } }));
    expect(readWorkspaceGitLabHost(root)).toBe("git.example.com");
    expect(readWorkspaceGitLabHost(join(root, "a", "b"))).toBe("git.example.com");
  });

  it("reads none from a config without one, or that is not JSON", () => {
    const root = mkdtempSync(join(tmpdir(), "genui-ws-"));
    dirs.push(root);
    expect(readWorkspaceGitLabHost(root)).toBeNull();
    writeFileSync(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { a: { command: "x" }, b: null, c: { env: { GITLAB_API_URL: "nope" } } } }));
    expect(readWorkspaceGitLabHost(root)).toBeNull();
    writeFileSync(join(root, ".mcp.json"), "{not json");
    expect(readWorkspaceGitLabHost(root)).toBeNull();
  });
});

describe("readGitLabMergeRequest", () => {
  const BASE = "https://git.example.com/api/v4/projects/pr%2Futilities%2Fpia-mcp";
  const MR = {
    iid: 30,
    title: "Add the self-review rule",
    web_url: "https://git.example.com/pr/utilities/pia-mcp/-/merge_requests/30",
    state: "opened",
    draft: false,
    source_branch: "feature/x",
    target_branch: "master",
    updated_at: "2026-12-14T01:00:00Z",
    has_conflicts: false,
    detailed_merge_status: "mergeable",
    merge_when_pipeline_succeeds: false,
    reviewers: [],
    head_pipeline: { id: 9, status: "success" },
  };

  /** A fetch that answers from `routes` (URL → JSON body or HTTP status) and records what it was asked. */
  function fakeFetch(routes: Record<string, unknown>) {
    const calls: { url: string; token: string | null }[] = [];
    const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, token: new Headers(init?.headers).get("private-token") });
      const body = routes[url];
      if (body === undefined) return new Response("{}", { status: 404 });
      if (typeof body === "number") return new Response("{}", { status: body });
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
    return { fetchImpl, calls };
  }

  const where = { host: "git.example.com", project: "pr/utilities/pia-mcp", token: "t0ken" };

  it("reads a numbered merge request with its jobs and approvals", async () => {
    const { fetchImpl, calls } = fakeFetch({
      [`${BASE}/merge_requests/30`]: MR,
      [`${BASE}/merge_requests/30/approvals`]: { approved: true, approvals_left: 0, approved_by: [{ user: {} }] },
      [`${BASE}/pipelines/9/jobs?per_page=100`]: [
        { status: "success" },
        { status: "success" },
        { status: "failed", allow_failure: true },
        { status: "manual" },
      ],
    });
    const result = await readGitLabMergeRequest({ ...where, number: 30 }, fetchImpl);
    expect(result).toEqual({
      ok: true,
      pullRequest: {
        forge: "gitlab",
        number: 30,
        title: "Add the self-review rule",
        url: MR.web_url,
        state: "open",
        baseRef: "master",
        headRef: "feature/x",
        checks: { state: "passing", passed: 3, failed: 0, pending: 0, total: 3 },
        review: { state: "approved", requests: 0 },
        mergeability: "mergeable",
        attention: "ready_to_merge",
        autoMerge: false,
        inMergeQueue: false,
        updatedAt: Date.parse("2026-12-14T01:00:00Z"),
      },
    });
    expect(calls.every((c) => c.token === "t0ken")).toBe(true);
    expect(calls.every((c) => c.url.startsWith("https://git.example.com/api/v4/"))).toBe(true);
  });

  it("reports a failed pipeline, a draft and conflicts", async () => {
    const { fetchImpl } = fakeFetch({
      [`${BASE}/merge_requests/30`]: {
        ...MR,
        draft: true,
        has_conflicts: true,
        detailed_merge_status: "conflict",
        reviewers: [{ id: 1 }],
        head_pipeline: { id: 9, status: "failed" },
      },
      [`${BASE}/merge_requests/30/approvals`]: { approved: false, approvals_left: 1, approved_by: [] },
      [`${BASE}/pipelines/9/jobs?per_page=100`]: [{ status: "failed" }, { status: "running" }, { status: "success" }],
    });
    const result = await readGitLabMergeRequest({ ...where, number: 30 }, fetchImpl);
    expect(result).toMatchObject({
      ok: true,
      pullRequest: {
        state: "draft",
        checks: { state: "failing", passed: 1, failed: 1, pending: 1, total: 3 },
        review: { state: "review_requested", requests: 1 },
        mergeability: "conflicts",
        attention: "draft",
      },
    });
  });

  it("counts the pipeline as one check when its jobs cannot be read", async () => {
    const { fetchImpl } = fakeFetch({
      [`${BASE}/merge_requests/30`]: { ...MR, head_pipeline: { id: 9, status: "running" } },
      [`${BASE}/pipelines/9/jobs?per_page=100`]: 403,
    });
    const result = await readGitLabMergeRequest({ ...where, number: 30 }, fetchImpl);
    expect(result).toMatchObject({
      ok: true,
      pullRequest: { checks: { state: "pending", passed: 0, failed: 0, pending: 1, total: 1 }, review: { state: "none" } },
    });
  });

  it("has no checks without a pipeline, and reads merged", async () => {
    const { fetchImpl } = fakeFetch({
      [`${BASE}/merge_requests/30`]: { ...MR, state: "merged", head_pipeline: null },
    });
    const result = await readGitLabMergeRequest({ ...where, number: 30 }, fetchImpl);
    expect(result).toMatchObject({
      ok: true,
      pullRequest: { state: "merged", attention: "merged", checks: { state: "no_checks", total: 0 } },
    });
  });

  it("finds a branch's merge request, the open one before a closed one", async () => {
    const list = `${BASE}/merge_requests?source_branch=feature%2Fx&order_by=updated_at&per_page=20`;
    const { fetchImpl } = fakeFetch({
      [list]: [
        { iid: 31, state: "closed" },
        { iid: 30, state: "opened" },
      ],
      [`${BASE}/merge_requests/30`]: { ...MR, head_pipeline: null },
    });
    const result = await readGitLabMergeRequest({ ...where, branch: "feature/x" }, fetchImpl);
    expect(result).toMatchObject({ ok: true, pullRequest: { number: 30 } });
  });

  it("answers null for a branch without a merge request", async () => {
    const list = `${BASE}/merge_requests?source_branch=feature%2Fx&order_by=updated_at&per_page=20`;
    const { fetchImpl } = fakeFetch({ [list]: [] });
    expect(await readGitLabMergeRequest({ ...where, branch: "feature/x" }, fetchImpl)).toEqual({
      ok: true,
      pullRequest: null,
    });
  });

  it("says which of a missing merge request, a refused token and an unreachable host it met", async () => {
    const missing = await readGitLabMergeRequest({ ...where, number: 99 }, fakeFetch({}).fetchImpl);
    expect(missing).toEqual({
      ok: false,
      reason: "not-found",
      message: "GitLab has no merge request pr/utilities/pia-mcp!99, or the token cannot see it",
    });
    const refused = await readGitLabMergeRequest(
      { ...where, number: 30 },
      fakeFetch({ [`${BASE}/merge_requests/30`]: 401 }).fetchImpl,
    );
    expect(refused).toEqual({
      ok: false,
      reason: "unavailable",
      message: "GitLab at git.example.com refused the token (HTTP 401)",
    });
    const down = await readGitLabMergeRequest({ ...where, number: 30 }, (async () => {
      throw new Error("connect ECONNREFUSED");
    }) as typeof fetch);
    expect(down).toEqual({
      ok: false,
      reason: "unavailable",
      message: "GitLab at git.example.com could not be reached",
    });
  });
});
