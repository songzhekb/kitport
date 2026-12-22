import { expect, test } from "bun:test";
import { createFakeSys } from "../src/fake-sys.ts";
import { isGhLoggedIn, listGhAccounts } from "../src/gh-accounts.ts";

const machine = (exitCode: number, text: string, stream: "stdout" | "stderr" = "stdout") =>
  createFakeSys({ commands: { "gh auth status --hostname github.com": { exitCode, [stream]: text } } });
const good = (name: string, active: boolean, source = "keyring") =>
  `  ✓ Logged in to github.com account ${name} (${source})\n  - Active account: ${active}\n  - Git operations protocol: https\n`;
const bad = (name: string, active: boolean) => `  X Failed to log in to github.com account ${name} (keyring)\n  - Active account: ${active}\n  - The token in keyring is invalid.\n`;

test("登录过几个账号，其中一个失效：当前账号能用就算已登录，失效的不列出来", async () => {
  const sys = machine(1, `github.com\n${good("alice", true)}\n${bad("bob", false)}`);
  expect(await isGhLoggedIn(sys)).toBe(true);
  expect(await listGhAccounts(sys)).toEqual({ logins: ["alice"], fromEnv: undefined });
  expect(await isGhLoggedIn(machine(1, `github.com\n${bad("bob", true)}\n${good("alice", false)}`))).toBe(false);
});

test("旧版本的 gh 写在 stderr；环境变量里的账号单独标出", async () => {
  const sys = machine(0, `github.com\n${good("alice", true, "GH_TOKEN")}\n${good("alice_corp", false)}`, "stderr");
  expect(await listGhAccounts(sys)).toEqual({ logins: ["alice_corp"], fromEnv: "GH_TOKEN" });
});
