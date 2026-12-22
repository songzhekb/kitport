// 打包 kp.js：发给用户的是「有官方签名的 Bun 运行时 + kp.js」（脚本方式），
// 不用 --compile 打包成单文件 exe（M0 实测：自己编译的 exe 会被公司电脑拦截）。
// kp.js 与平台无关，Windows 和 macOS 用同一份。
// 用法：bun run build
import { mkdir } from "node:fs/promises";

export const KP_JS = "dist/kp.js";

/** 打包 dist/kp.js；失败时抛异常 */
export async function buildKpJs(): Promise<void> {
  await mkdir("dist", { recursive: true });
  const result = await Bun.build({
    entrypoints: ["packages/cli/src/main.ts"],
    target: "bun",
    minify: true,
    outdir: "dist",
    naming: "kp.js",
    throw: false,
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    throw new Error("打包 kp.js 失败");
  }
}

if (import.meta.main) {
  const started = performance.now();
  await buildKpJs();
  const size = Bun.file(KP_JS).size / 1024;
  console.log(`✓ ${KP_JS}  ${size.toFixed(1)} KB  ${((performance.now() - started) / 1000).toFixed(2)}s`);
}
