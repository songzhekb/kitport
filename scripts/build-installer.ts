// 生成发布用的安装脚本：dist/install.ps1、dist/install.sh。
// install.ps1：去掉整行注释；把单引号字符串里的中文转成 (D 'Base64')，运行时按 UTF-8 解码。
// 这样文件只含 ASCII，不管 irm 按什么编码解码都不会乱码。
// 用法：bun scripts/build-installer.ts
import { mkdir, readFile, writeFile } from "node:fs/promises";

export function asciiPowerShell(source: string): string {
  const out: string[] = [];
  for (const rawLine of source.replace(/\r\n/g, "\n").split("\n")) {
    if (/^\s*#/.test(rawLine)) continue; // 整行注释
    let line = "";
    let i = 0;
    while (i < rawLine.length) {
      const ch = rawLine[i]!;
      if (ch === "'") {
        // 单引号字符串：'' 表示一个单引号
        let j = i + 1;
        let text = "";
        while (j < rawLine.length) {
          if (rawLine[j] === "'" && rawLine[j + 1] === "'") {
            text += "'";
            j += 2;
          } else if (rawLine[j] === "'") break;
          else text += rawLine[j++];
        }
        if (j >= rawLine.length) throw new Error(`单引号没有闭合：${rawLine}`);
        line += /[^\x00-\x7f]/.test(text) ? `(D '${Buffer.from(text, "utf8").toString("base64")}')` : rawLine.slice(i, j + 1);
        i = j + 1;
      } else if (ch === '"') {
        // 双引号字符串：原样保留（` 是转义符）
        let j = i + 1;
        while (j < rawLine.length && rawLine[j] !== '"') j += rawLine[j] === "`" ? 2 : 1;
        line += rawLine.slice(i, j + 1);
        i = j + 1;
      } else {
        line += ch;
        i++;
      }
    }
    out.push(line);
  }
  const result = out.join("\r\n");
  const bad = result.split("\r\n").findIndex((l) => /[^\x00-\x7f]/.test(l));
  if (bad >= 0) throw new Error(`install.ps1 第 ${bad + 1} 行还有非 ASCII 字符（中文只能写在单引号字符串里）：${out[bad]}`);
  return result;
}

/** 把发布用的安装脚本写到指定目录 */
export async function writeInstallers(outDir: string): Promise<{ ps1: string; sh: string }> {
  await mkdir(outDir, { recursive: true });
  const ps1 = asciiPowerShell(await readFile("install/install.ps1", "utf8"));
  const uninstall = asciiPowerShell(await readFile("install/uninstall.ps1", "utf8"));
  const sh = (await readFile("install/install.sh", "utf8")).replace(/\r\n/g, "\n");
  await writeFile(`${outDir}/install.ps1`, ps1, "ascii");
  await writeFile(`${outDir}/uninstall.ps1`, uninstall, "ascii");
  await writeFile(`${outDir}/install.sh`, sh, "utf8");
  return { ps1, sh };
}

if (import.meta.main) {
  const { ps1, sh } = await writeInstallers("dist");
  console.log(`✓ dist/install.ps1  ${(ps1.length / 1024).toFixed(1)} KB`);
  console.log(`✓ dist/install.sh  ${(sh.length / 1024).toFixed(1)} KB`);
}
