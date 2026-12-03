import { describe, expect, it } from "vitest";
import { parsePullRequestTarget } from "./core/project";

describe("parsePullRequestTarget", () => {
  it("reads an omitted or blank target as the current branch", () => {
    for (const value of [undefined, null, "", "  "]) {
      expect(parsePullRequestTarget(value)).toEqual({ ok: true, value: { kind: "branch" } });
    }
  });

  it("reads a bare number as a pull request of the checkout's repository", () => {
    for (const value of [12, "12", "#12", " 12 "]) {
      expect(parsePullRequestTarget(value)).toEqual({ ok: true, value: { kind: "number", number: 12, repo: null } });
    }
  });

  it("reads owner/repo#number", () => {
    expect(parsePullRequestTarget("anh-chu/paseo-plugin-genui#12")).toEqual({
      ok: true,
      value: { kind: "number", number: 12, repo: "anh-chu/paseo-plugin-genui" },
    });
  });

  it("reads a github.com pull request URL, with or without a trailing page", () => {
    for (const value of [
      "https://github.com/acme/worker/pull/142",
      "https://github.com/acme/worker/pull/142/files",
      "https://github.com/acme/worker/pull/142#issuecomment-1",
    ]) {
      expect(parsePullRequestTarget(value)).toEqual({
        ok: true,
        value: { kind: "number", number: 142, repo: "acme/worker" },
      });
    }
  });

  it("keeps the host of a GitHub Enterprise URL", () => {
    expect(parsePullRequestTarget("https://git.example.com/acme/worker/pull/3")).toEqual({
      ok: true,
      value: { kind: "number", number: 3, repo: "git.example.com/acme/worker" },
    });
  });

  it("refuses anything else, so nothing but a number and a repository name reaches gh", () => {
    for (const value of [
      0,
      1.5,
      "feat/branch",
      "--web",
      "acme/worker",
      "acme/worker#0",
      "http://github.com/acme/worker/pull/1",
      "https://github.com/acme/worker/issues/1",
      "https://github.com/acme/worker/pull/1 --web",
      ["12"],
    ]) {
      const parsed = parsePullRequestTarget(value);
      expect(parsed.ok, JSON.stringify(value)).toBe(false);
    }
  });
});
