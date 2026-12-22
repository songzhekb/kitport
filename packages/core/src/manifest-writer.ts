// 把选好的内容写成清单文字（格式见 docs/manifest.md）。
// 名称按字母排序：同样的内容总是写出同样的文字，多台电脑之间比对时不会出现无意义的改动。
import { formatError, parseManifest, SCHEMA_VERSION, type PackageSpec } from "./manifest.ts";

export interface ManifestContent {
  extends?: string;
  packages: Record<string, PackageSpec>;
  runtimes: Record<string, string[]>;
  tools: Record<string, string>;
}

/** 以字母开头的普通文字不加引号，其余一律加（避免被 YAML 读成数字、true、null 等） */
function scalar(text: string): string {
  const plain = /^[A-Za-z][A-Za-z0-9._\/@+-]*$/.test(text) && !/^(true|false|null|yes|no|on|off|y|n)$/i.test(text);
  return plain ? text : JSON.stringify(text);
}

function sorted<T>(record: Record<string, T>): [string, T][] {
  return Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

function packageLine(spec: PackageSpec): string {
  const fields = (["winget", "brew", "cask"] as const).flatMap((k) => (spec[k] ? [`${k}: ${scalar(spec[k])}`] : []));
  return `{ ${fields.join(", ")} }`;
}

/** 写成清单文字。内容不符合清单规则时（如版本写成 lts）抛出异常，不会写出读不回来的清单 */
export function formatManifest(content: ManifestContent): string {
  const quote = (v: string) => JSON.stringify(v);
  const sections: [string, string[]][] = [
    ["packages", sorted(content.packages).map(([id, spec]) => `${scalar(id)}: ${packageLine(spec)}`)],
    [
      "runtimes",
      sorted(content.runtimes).map(([name, v]) => `${scalar(name)}: ${v.length === 1 ? quote(v[0]!) : `[${v.map(quote).join(", ")}]`}`),
    ],
    ["tools", sorted(content.tools).map(([name, version]) => `${quote(name)}: ${quote(version)}`)],
  ];

  let text = `schema_version: ${SCHEMA_VERSION}\n`;
  if (content.extends !== undefined) text += `extends: ${quote(content.extends)}\n`;
  for (const [title, lines] of sections) {
    if (lines.length > 0) text += `\n${title}:\n${lines.map((l) => `  ${l}\n`).join("")}`;
  }

  const { errors } = parseManifest(text, "清单");
  if (errors.length > 0) throw new Error(`清单内容有问题：${errors.map(formatError).join("；")}`);
  return text;
}
