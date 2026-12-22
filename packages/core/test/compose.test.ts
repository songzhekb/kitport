import { expect, test } from "bun:test";
import { composeManifest, describeApp, formatManifest, withoutCurrent } from "../src/index.ts";

test("本机的 ID 原样写，补上另一个系统的安装方式；ID 重复时加编号", () => {
  const content = composeManifest(
    [
      { source: "winget", id: "Git.Git" },
      { source: "msstore", id: "9AAAAAAAAAAA", name: "Some Notes" },
      { source: "winget", id: "Microsoft.VisualStudio.Community" },
      { source: "winget", id: "Microsoft.VisualStudio.2022.Community" },
    ],
    [{ name: "java", version: "zulu-21", label: "Java Zulu 21" }],
    [{ name: "npm:pnpm", version: "9.15.4" }],
  );
  expect(content).toEqual({
    packages: {
      git: { winget: "Git.Git", brew: "git" },
      "some-notes": { winget: "9AAAAAAAAAAA" },
      "visual-studio": { winget: "Microsoft.VisualStudio.Community" },
      "visual-studio-2": { winget: "Microsoft.VisualStudio.2022.Community" },
    },
    runtimes: { java: ["zulu-21"] },
    tools: { "npm:pnpm": "9.15.4" },
  });
  expect(() => formatManifest(content)).not.toThrow();
  expect(composeManifest([{ source: "cask", id: "zed" }], [], []).packages).toEqual({ zed: { cask: "zed", winget: "ZedIndustries.Zed" } });
});

test("没收录的软件用扫描到的名称，归入其他软件", () => {
  expect(describeApp({ source: "winget", id: "Git.Git" })).toEqual({ name: "Git", category: "dev" });
  expect(describeApp({ source: "msstore", id: "9AAAAAAAAAAA", name: "Some Notes" })).toEqual({ name: "Some Notes", category: "other" });
});

test("withoutCurrent：去掉本机已经在用的版本；版本不同或要几个并存的保留", () => {
  const from = "a";
  const env = {
    runtimes: [{ name: "node", version: "22.11.0", label: "" }, { name: "java", version: "zulu-21", label: "" }, { name: "go", version: "1.26.0", label: "" }, { name: "python", version: "3.12", actual: "3.12.10", label: "" }],
    tools: [{ name: "npm:pnpm", version: "9.15.4" }],
    warnings: [],
  };
  const left = withoutCurrent(
    {
      sources: [from],
      packages: {},
      runtimes: { node: { versions: ["22"], from }, java: { versions: ["zulu-21", "zulu-17"], from }, go: { versions: ["1.27.5"], from }, python: { versions: ["3.12.10"], from } },
      tools: { "npm:pnpm": { version: "9", from }, "npm:yarn": { version: "1", from } },
    },
    env,
  );
  expect([Object.keys(left.runtimes), Object.keys(left.tools)]).toEqual([["java", "go"], ["npm:yarn"]]);
});
