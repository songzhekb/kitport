import { expect, test } from "bun:test";
import { defaultsOff, planApply, type MachineState, type ResolvedManifest, type RuntimeScan } from "../src/index.ts";

const entry = (version: string) => ({ version, installed: true, active: true });
/** wanted / record：清单里的版本；mise：kitport 装了哪些；own：用户自己装的，如 ["nvm", "20.11.0"] */
function reason(options: { wanted: string[]; record?: string[]; mise?: string[]; own?: [string | undefined, string]; name?: string; platform?: "windows" | "macos"; failed?: boolean; from?: string }) {
  const { wanted, record, mise = [], own, name = "node", platform = "windows", failed, from = "kit" } = options;
  const manifest: ResolvedManifest = { sources: ["base", "kit"], packages: {}, runtimes: { [name]: { versions: wanted, from } }, tools: {} };
  const state = { platform, miseInstalled: true, miseTools: { [name]: mise.map(entry) }, wingetIds: new Set(), brewFormulas: new Set(), brewCasks: new Set(), warnings: [] } as unknown as MachineState;
  const env: RuntimeScan = { runtimes: own ? [{ name, version: own[1], origin: own[0], label: "" }] : [], tools: [], warnings: [] };
  const kit = `schema_version: 1\n${record?.length ? `runtimes:\n  ${name}: ${JSON.stringify(record)}\n` : ""}`;
  const off = defaultsOff(planApply(manifest, state), env, record && { place: "file", kit, synced: true, failed: failed ? [`runtimes:${name}`] : [] });
  return off[0]?.reason;
}

test("和上次同步的清单比：新加的、没装过的不勾；更新的、上次没成功的照勾", () => {
  expect(reason({ wanted: ["20"] })).toBeUndefined();
  expect(reason({ wanted: ["20"], record: [] })).toBe("其他电脑新加");
  expect(reason({ wanted: ["20"], record: ["20"] })).toBe("上次没有装或已经卸载");
  expect(reason({ wanted: ["20"], record: ["20"], failed: true })).toBeUndefined();
  expect(reason({ wanted: ["20.12.0"], record: ["20.11.0"], mise: ["20.11.0"] })).toBeUndefined();
  expect(reason({ wanted: ["20.12.0"], record: ["20.11.0"] })).toBe("上次没有装或已经卸载");
  // 多了一个并存的版本，也算更新；两个都记着、只卸载了一个的不勾
  expect(reason({ wanted: ["20", "22"], record: ["20"], mise: ["20.11.0"] })).toBeUndefined();
  expect(reason({ wanted: ["20", "22"], record: ["20", "22"], mise: ["20.11.0"] })).toBe("上次没有装或已经卸载");
  // 用户自己换过版本
  expect(reason({ wanted: ["20"], record: ["20"], mise: ["18.1.0"] })).toBe("本机用的是其他版本");
  // 引用的清单不在记录里，不判断
  expect(reason({ wanted: ["20"], record: [], from: "base" })).toBeUndefined();
});

test("只运行过 init、第一次同步：其他电脑存的照样勾选，本机存过又卸载的不勾", () => {
  const plan = planApply({ sources: ["kit"], packages: { jq: { winget: "jqlang.jq", from: "kit" }, zed: { winget: "ZedIndustries.Zed", from: "kit" } }, runtimes: {}, tools: {} } as unknown as ResolvedManifest, { platform: "windows", miseInstalled: true, miseTools: {}, wingetIds: new Set(), brewFormulas: new Set(), brewCasks: new Set(), warnings: [] } as unknown as MachineState);
  const text = (...lines: string[]) => `schema_version: 1\npackages:\n${lines.join("")}`;
  const [jq, zed] = ["  jq: { winget: jqlang.jq }\n", "  zed: { winget: ZedIndustries.Zed }\n"];
  const env: RuntimeScan = { runtimes: [], tools: [], warnings: [] };
  const off = (synced?: Parameters<typeof defaultsOff>[2]) => defaultsOff(plan, env, synced).map((o) => [o.step.name, o.reason]);
  expect(off({ place: "file", kit: text(jq, zed), mine: text(jq) })).toEqual([["jq", "上次没有装或已经卸载"]]);
  expect(off({ place: "file", kit: text(jq, zed) })).toEqual([]);
  expect(off({ place: "file", kit: text(jq, zed), mine: text(zed), gone: ["packages:jq"] })).toEqual([["jq", "上次没有装或已经卸载"], ["zed", "上次没有装或已经卸载"]]);
  expect(off({ place: "file", kit: text(jq), mine: text(jq), synced: true })).toEqual([["jq", "上次没有装或已经卸载"], ["zed", "其他电脑新加"]]);
});

test("本机在用自己装的其他版本：不勾；版本符合清单、由 kitport 管理、macOS 上不受影响", () => {
  expect(reason({ wanted: ["22"], own: ["nvm", "20.11.0"] })).toBe("本机在用 nvm 的 20.11.0，装了也不会生效");
  expect(reason({ wanted: ["22"], own: [undefined, "20.11.0"] })).toBe("本机在用自己装的 20.11.0，装了也不会生效");
  expect(reason({ wanted: ["21"], own: [undefined, "zulu-21"], name: "java" })).toBeUndefined();
  expect(reason({ wanted: ["22"], own: ["mise", "20.11.0"] })).toBeUndefined();
  expect(reason({ wanted: ["22"], own: ["nvm", "20.11.0"], platform: "macos" })).toBeUndefined();
});
