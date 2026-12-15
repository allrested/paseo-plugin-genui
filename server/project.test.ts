import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { detectGitBranches, readProjectPullRequest } from "./project";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function repo(): { dir: string; git: (...args: string[]) => void; commit: (name: string) => void } {
  const dir = mkdtempSync(join(tmpdir(), "genui-base-"));
  dirs.push(dir);
  const git = (...args: string[]) => {
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, stdio: "ignore" });
  };
  const commit = (name: string) => {
    writeFileSync(join(dir, name), name);
    git("add", name);
    git("commit", "-m", name);
  };
  git("init", "-q", "-b", "main");
  commit("root");
  return { dir, git, commit };
}

describe("detectGitBranches", () => {
  it("picks dev for a branch cut from dev, not the default branch", async () => {
    const { dir, git, commit } = repo();
    git("checkout", "-q", "-b", "dev");
    for (const n of ["d1", "d2", "d3"]) commit(n);
    git("checkout", "-q", "-b", "fix/thing");
    commit("mine");
    const info = await detectGitBranches(dir);
    expect(info.ok && info.base).toBe("dev");
  });

  it("keeps main for a branch cut from main", async () => {
    const { dir, git, commit } = repo();
    git("checkout", "-q", "-b", "dev");
    commit("d1");
    git("checkout", "-q", "main");
    git("checkout", "-q", "-b", "fix/thing");
    commit("mine");
    const info = await detectGitBranches(dir);
    expect(info.ok && info.base).toBe("main");
  });

  it("treats dev itself as on its base", async () => {
    const { dir, git, commit } = repo();
    git("checkout", "-q", "-b", "dev");
    commit("d1");
    const info = await detectGitBranches(dir);
    expect(info.ok && info.base).toBe("dev");
  });

  it("uses local dev when it is ahead of a stale origin/dev", async () => {
    const { dir, git, commit } = repo();
    git("checkout", "-q", "-b", "dev");
    git("update-ref", "refs/remotes/origin/dev", "HEAD");
    for (const n of ["d1", "d2", "d3"]) commit(n);
    git("checkout", "-q", "-b", "fix/thing");
    commit("mine");
    const info = await detectGitBranches(dir);
    expect(info.ok && info.baseRef).toBe("dev");
  });

  it("keeps main for a branch from main that is already merged into dev", async () => {
    const { dir, git, commit } = repo();
    git("checkout", "-q", "-b", "fix/thing");
    commit("mine");
    git("checkout", "-q", "-b", "dev", "main");
    commit("d1");
    git("merge", "-q", "--no-ff", "-m", "merge", "fix/thing");
    git("checkout", "-q", "fix/thing");
    const info = await detectGitBranches(dir);
    expect(info.ok && info.base).toBe("main");
  });
});

describe("readProjectPullRequest", () => {
  const savedPath = process.env.PATH;
  afterEach(() => {
    process.env.PATH = savedPath;
  });

  /** A `gh` that records its arguments and working directory, then prints `json` (or fails when null). */
  function fakeGh(json: string | null): { log: string } {
    const bin = mkdtempSync(join(tmpdir(), "genui-gh-"));
    dirs.push(bin);
    const log = join(bin, "calls.log");
    const body = json === null ? "exit 1" : `cat <<'JSON'\n${json}\nJSON`;
    writeFileSync(join(bin, "gh"), `#!/bin/sh\nprintf '%s\\n' "$PWD" "$*" >> "${log}"\n${body}\n`, { mode: 0o755 });
    process.env.PATH = `${bin}:${savedPath}`;
    return { log };
  }

  function paseoAt(cwd: string | null) {
    return { agents: { ref: () => ({ current: () => (cwd === null ? null : { cwd }), refresh: async () => null }) } } as never;
  }

  const PR_JSON = JSON.stringify({
    number: 7,
    title: "Other repo change",
    url: "https://github.com/acme/other/pull/7",
    state: "OPEN",
    isDraft: false,
    baseRefName: "main",
    headRefName: "feat/x",
  });

  it("reads a pull request of another repository without a git checkout", async () => {
    const { log } = fakeGh(PR_JSON);
    const cwd = mkdtempSync(join(tmpdir(), "genui-plain-"));
    dirs.push(cwd);
    const result = await readProjectPullRequest(paseoAt(cwd), "agent-other-repo", {
      kind: "number",
      number: 7,
      repo: "acme/other",
    });
    expect(result).toMatchObject({
      ok: true,
      branch: null,
      pullRequest: { number: 7, title: "Other repo change", baseRef: "main", headRef: "feat/x", state: "open" },
    });
    const [, args] = readFileSync(log, "utf8").trim().split("\n");
    expect(args).toMatch(/^pr view 7 --repo acme\/other --json /);
  });

  it("reads a numbered pull request of the checkout's own repository", async () => {
    const { log } = fakeGh(PR_JSON);
    const { dir } = repo();
    const result = await readProjectPullRequest(paseoAt(dir), "agent-numbered", { kind: "number", number: 7, repo: null });
    expect(result).toMatchObject({ ok: true, branch: "main", pullRequest: { number: 7 } });
    expect(readFileSync(log, "utf8").trim().split("\n")[1]).toMatch(/^pr view 7 --json /);
  });

  it("keeps reading the current branch's pull request when no target is given", async () => {
    const { log } = fakeGh(PR_JSON);
    const { dir } = repo();
    const result = await readProjectPullRequest(paseoAt(dir), "agent-branch");
    expect(result).toMatchObject({ ok: true, branch: "main", pullRequest: { number: 7 } });
    expect(readFileSync(log, "utf8").trim().split("\n")[1]).toMatch(/^pr view --json /);
  });

  it("says a named pull request couldn't be read instead of reporting none for the branch", async () => {
    fakeGh(null);
    const { dir } = repo();
    const result = await readProjectPullRequest(paseoAt(dir), "agent-missing", {
      kind: "number",
      number: 99,
      repo: "acme/other",
    });
    expect(result).toEqual({
      ok: false,
      reason: "not-found",
      message: "gh couldn't read pull request acme/other#99: it may not exist, or gh isn't signed in for it",
    });
  });

  it("reads a named repository even when the agent's folder is gone", async () => {
    const { log } = fakeGh(PR_JSON);
    const gone = join(tmpdir(), "genui-gone-folder-that-does-not-exist");
    const result = await readProjectPullRequest(paseoAt(gone), "agent-gone-folder", {
      kind: "number",
      number: 7,
      repo: "acme/other",
    });
    expect(result).toMatchObject({ ok: true, pullRequest: { number: 7 } });
    expect(readFileSync(log, "utf8").trim().split("\n")[1]).toMatch(/^pr view 7 --repo acme\/other --json /);
  });

  it("fails for a bare number when the agent has no folder, instead of showing the demo", async () => {
    fakeGh(PR_JSON);
    const result = await readProjectPullRequest(paseoAt(null), "agent-no-folder", {
      kind: "number",
      number: 7,
      repo: null,
    });
    expect(result).toEqual({
      ok: false,
      reason: "no-environment",
      message: "This agent has no workspace to read pull request #7 from; name its repository, as in \"owner/repo#7\"",
    });
  });

  it("still fails for a bare number outside a git checkout", async () => {
    fakeGh(PR_JSON);
    const cwd = mkdtempSync(join(tmpdir(), "genui-plain-"));
    dirs.push(cwd);
    const result = await readProjectPullRequest(paseoAt(cwd), "agent-not-git", { kind: "number", number: 7, repo: null });
    expect(result).toMatchObject({ ok: false, reason: "not-git" });
  });
});

describe("readProjectPullRequest on GitLab", () => {
  const savedPath = process.env.PATH;
  afterEach(() => {
    process.env.PATH = savedPath;
  });

  function paseoAt(cwd: string | null) {
    return { agents: { ref: () => ({ current: () => (cwd === null ? null : { cwd }), refresh: async () => null }) } } as never;
  }

  /** A checkout on feature/x whose origin is `remote`. */
  function checkout(remote: string): string {
    const { dir, git, commit } = repo();
    git("remote", "add", "origin", remote);
    git("checkout", "-q", "-b", "feature/x");
    commit("mine");
    return dir;
  }

  /** A GitLab that knows merge request 30 of pr/utilities/pia-mcp, and records the hosts it was asked on. */
  function gitLab() {
    const urls: string[] = [];
    const fetchImpl = (async (input: string | URL) => {
      const url = String(input);
      urls.push(url);
      const path = url.replace(/^https:\/\/[^/]+\/api\/v4\/projects\/pr%2Futilities%2Fpia-mcp/, "");
      if (path === "/merge_requests?source_branch=feature%2Fx&order_by=updated_at&per_page=20") {
        return new Response(JSON.stringify([{ iid: 30, state: "opened" }]));
      }
      if (path === "/merge_requests/30") {
        return new Response(
          JSON.stringify({ iid: 30, title: "Self-review rule", state: "opened", source_branch: "feature/x", target_branch: "master" }),
        );
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    return { fetchImpl, urls };
  }

  /** A `gh` that fails and leaves a file behind when anything runs it. */
  function ghTrap(): string {
    const bin = mkdtempSync(join(tmpdir(), "genui-gh-"));
    dirs.push(bin);
    const ran = join(bin, "ran");
    writeFileSync(join(bin, "gh"), `#!/bin/sh\ntouch "${ran}"\nexit 1\n`, { mode: 0o755 });
    process.env.PATH = `${bin}:${savedPath}`;
    return ran;
  }

  const REMOTE = "git@git.example.com:pr/utilities/pia-mcp.git";
  const access = { token: "t0ken", host: null };

  it("reads the branch's merge request from the checkout's GitLab remote", async () => {
    const { fetchImpl, urls } = gitLab();
    const result = await readProjectPullRequest(paseoAt(checkout(REMOTE)), "agent-gl-branch", { kind: "branch" }, { access, fetchImpl });
    expect(result).toMatchObject({
      ok: true,
      branch: "feature/x",
      pullRequest: { forge: "gitlab", number: 30, title: "Self-review rule", baseRef: "master" },
    });
    expect(urls.every((u) => u.startsWith("https://git.example.com/api/v4/"))).toBe(true);
  });

  it("reads a bare number and !number as merge requests of that remote", async () => {
    const dir = checkout(REMOTE);
    for (const target of [
      { kind: "number", number: 30, repo: null },
      { kind: "mergeRequest", number: 30, project: null, host: null },
      { kind: "mergeRequest", number: 30, project: "pr/utilities/pia-mcp", host: null },
    ] as const) {
      const { fetchImpl } = gitLab();
      const result = await readProjectPullRequest(paseoAt(dir), "agent-gl-number", target, { access, fetchImpl });
      expect(result, JSON.stringify(target)).toMatchObject({ ok: true, pullRequest: { number: 30 } });
    }
  });

  it("never sends the token to a host that is neither the remote nor the configured one", async () => {
    const { fetchImpl, urls } = gitLab();
    const result = await readProjectPullRequest(
      paseoAt(checkout(REMOTE)),
      "agent-gl-foreign",
      { kind: "mergeRequest", number: 30, project: "pr/utilities/pia-mcp", host: "evil.example" },
      { access, fetchImpl },
    );
    expect(result).toEqual({
      ok: false,
      reason: "invalid",
      message:
        "evil.example is neither this workspace's git remote nor the GitLab that GITLAB_HOST or its .mcp.json names, so the GitLab token is not sent to it",
    });
    expect(urls).toEqual([]);
  });

  it("reads a named project without a workspace when GITLAB_HOST says where", async () => {
    const target = { kind: "mergeRequest", number: 30, project: "pr/utilities/pia-mcp", host: null } as const;
    const { fetchImpl, urls } = gitLab();
    const result = await readProjectPullRequest(paseoAt(null), "agent-gl-nowhere", target, {
      access: { token: "t0ken", host: "git.example.com" },
      fetchImpl,
    });
    expect(result).toMatchObject({ ok: true, branch: null, pullRequest: { number: 30 } });
    expect(urls[0]).toMatch(/^https:\/\/git\.example\.com\//);

    const lost = await readProjectPullRequest(paseoAt(null), "agent-gl-lost", target, { access, fetchImpl: gitLab().fetchImpl });
    expect(lost).toMatchObject({ ok: false, reason: "no-environment" });
  });

  it("takes the host from the workspace's .mcp.json when the workspace is a folder of checkouts", async () => {
    const root = mkdtempSync(join(tmpdir(), "genui-root-"));
    dirs.push(root);
    writeFileSync(
      join(root, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          docs: { command: "docs" },
          gitlab: { command: "sh", env: { GITLAB_API_URL: "https://Git.Example.com/api/v4" } },
        },
      }),
    );
    for (const host of ["git.example.com", null]) {
      const { fetchImpl, urls } = gitLab();
      const target = { kind: "mergeRequest", number: 30, project: "pr/utilities/pia-mcp", host } as const;
      const result = await readProjectPullRequest(paseoAt(root), "agent-gl-root", target, { access, fetchImpl });
      expect(result, String(host)).toMatchObject({ ok: true, branch: null, pullRequest: { number: 30 } });
      expect(urls[0]).toMatch(/^https:\/\/git\.example\.com\//);
    }
    const { fetchImpl, urls } = gitLab();
    const foreign = { kind: "mergeRequest", number: 30, project: "pr/utilities/pia-mcp", host: "evil.example" } as const;
    const refused = await readProjectPullRequest(paseoAt(root), "agent-gl-root-foreign", foreign, { access, fetchImpl });
    expect(refused).toMatchObject({ ok: false, reason: "invalid" });
    expect(urls).toEqual([]);
  });

  it("says a GitLab token is missing instead of asking gh", async () => {
    const ran = ghTrap();
    const result = await readProjectPullRequest(
      paseoAt(checkout(REMOTE)),
      "agent-gl-no-token",
      { kind: "mergeRequest", number: 30, project: null, host: null },
      { access: null, fetchImpl: gitLab().fetchImpl },
    );
    expect(result).toMatchObject({ ok: false, reason: "unavailable" });
    expect(!result.ok && result.message).toMatch(/^No GitLab token to read git\.example\.com: /);
    expect(existsSync(ran)).toBe(false);
  });

  it("keeps gh for a github.com remote, and for another host with no GitLab token", async () => {
    for (const [remote, held] of [
      ["git@github.com:acme/worker.git", access],
      ["git@git.example.com:acme/worker.git", null],
    ] as const) {
      const ran = ghTrap();
      const { fetchImpl, urls } = gitLab();
      const result = await readProjectPullRequest(paseoAt(checkout(remote)), "agent-gh-still", { kind: "branch" }, { access: held, fetchImpl });
      expect(result, remote).toMatchObject({ ok: true, pullRequest: null });
      expect(existsSync(ran), remote).toBe(true);
      expect(urls).toEqual([]);
    }
  });
});
