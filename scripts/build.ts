// 打包 kp 单文件可执行程序：在任意系统上交叉编译出全部平台。
// 用法：bun run build            （全部平台）
//       bun run build windows-x64（只打一个）
import { mkdir } from "node:fs/promises";

const TARGETS = {
  "windows-x64": { target: "bun-windows-x64", out: "dist/kp-windows-x64.exe" },
  "darwin-arm64": { target: "bun-darwin-arm64", out: "dist/kp-darwin-arm64" },
  "darwin-x64": { target: "bun-darwin-x64", out: "dist/kp-darwin-x64" },
} as const;

type Name = keyof typeof TARGETS;
const wanted = (process.argv.slice(2) as Name[]).filter((n) => n in TARGETS);
const names = wanted.length ? wanted : (Object.keys(TARGETS) as Name[]);

await mkdir("dist", { recursive: true });
for (const name of names) {
  const { target, out } = TARGETS[name];
  const started = performance.now();
  const proc = Bun.spawnSync([
    process.execPath, "build", "packages/cli/src/main.ts",
    "--compile", "--minify", `--target=${target}`, `--outfile=${out}`,
  ], { stdout: "inherit", stderr: "inherit" });
  if (proc.exitCode !== 0) {
    console.error(`✗ ${name} 打包失败`);
    process.exit(1);
  }
  const size = Bun.file(out).size / 1024 / 1024;
  console.log(`✓ ${name}  ${out}  ${size.toFixed(1)} MB  ${((performance.now() - started) / 1000).toFixed(1)}s`);
}
