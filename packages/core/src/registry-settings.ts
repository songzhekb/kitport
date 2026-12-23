// 存在注册表里的软件设置（7-Zip 等）。读成 JSON 文字，这样比较、合并、还原都和设置文件用同一套做法。
// 只认当前用户的、规则里列出的几个数字项（REG_DWORD）；清单不能指定位置和名称。
import { backupStamp, joinFor } from "./common.ts";
import type { Sys } from "./sys.ts";

const MAX_DWORD = 0xffffffff;

export const isDword = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_DWORD;

/** 清单里存的内容能不能写进注册表 */
export const isDwords = (content: Record<string, unknown>): content is Record<string, number> => Object.values(content).every(isDword);

const format = (values: Record<string, number>) => `${JSON.stringify(values, null, 2)}\n`;

/** 一项都没有时为 undefined；类型不对时抛异常，不去改它 */
export async function readRegistrySettings(sys: Sys, key: string, names: string[]): Promise<string | undefined> {
  const values = await Promise.all(names.map((n) => sys.readRegistryValue(key, n)));
  const found = names.flatMap((name, i): [string, number][] => {
    const value = values[i];
    if (value === undefined) return [];
    if (!isDword(value)) throw new Error("类型不对");
    return [[name, value]];
  });
  return found.length > 0 ? format(Object.fromEntries(found)) : undefined;
}

const parse = (text: string | undefined) => JSON.parse(text ?? "{}") as Record<string, number>;

/** 从 from 改成 to：只写有变化的几项，to 里没有的删掉 */
export async function writeRegistrySettings(sys: Sys, key: string, from: string | undefined, to: string | undefined): Promise<void> {
  const [before, after] = [parse(from), parse(to)];
  for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (before[name] !== after[name]) await sys.writeRegistryDword(key, name, after[name]);
  }
}

/** 备份成 .reg 文件，双击就能换回去；原来没有、这次新加的项会删掉。返回备份的位置 */
export async function backupRegistrySettings(sys: Sys, app: string, key: string, from: string, to: string, stamp: string = backupStamp()): Promise<string> {
  const [before, after] = [parse(from), parse(to)];
  const lines = [...new Set([...Object.keys(before), ...Object.keys(after)])].map((name) => `"${name}"=${before[name] === undefined ? "-" : `dword:${before[name].toString(16).padStart(8, "0")}`}`);
  const text = ["Windows Registry Editor Version 5.00", "", `[${key.replace(/^HKCU\\/, "HKEY_CURRENT_USER\\")}]`, ...lines, ""].join("\r\n");
  const base = joinFor("windows", sys.homeDir, ".kitport", "backups", `${app}-${stamp}`);
  let path = `${base}.reg`;
  for (let n = 2; await sys.exists(path); n++) path = `${base}-${n}.reg`;
  await sys.writeFile(path, text);
  if ((await sys.readFile(path)) !== text) throw new Error("备份没有成功");
  return path;
}
