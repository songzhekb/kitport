// 打包 kp.js：发给用户的是「有官方签名的 Bun 运行时 + kp.js」（脚本方式），
// 不用 --compile 打包成单文件 exe（M0 实测：自己编译的 exe 会被公司电脑拦截）。
// kp.js 与平台无关，Windows 和 macOS 用同一份。
// 用法：bun run build
import { mkdir } from "node:fs/promises";

const OUT = "dist/kp.js";
await mkdir("dist", { recursive: true });

const started = performance.now();
const result = await Bun.build({
  entrypoints: ["packages/cli/src/main.ts"],
  target: "bun",
  minify: true,
  outdir: "dist",
  naming: "kp.js",
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  console.error("✗ 打包失败");
  process.exit(1);
}

const size = Bun.file(OUT).size / 1024;
console.log(`✓ ${OUT}  ${size.toFixed(1)} KB  ${((performance.now() - started) / 1000).toFixed(2)}s`);
