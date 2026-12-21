import { VERSION } from "@kitport/core";

const HELP = `kitport ${VERSION}

用法：
  kp init     在这台电脑上建立你的清单（第一次使用）
  kp sync     按清单安装，或在多台电脑之间保持一致

团队场景：
  kp apply <地址>   按团队清单安装
  kp check          检查本机是否与清单一致

（M0 骨架：以上命令尚未实现）`;

function main(argv: string[]): number {
  const [cmd] = argv;
  switch (cmd) {
    case "--version":
    case "-v":
      console.log(VERSION);
      return 0;
    case undefined:
    case "help":
    case "--help":
    case "-h":
      console.log(HELP);
      return 0;
    default:
      console.error(`未知命令：${cmd}\n运行 kp help 查看用法。`);
      return 1;
  }
}

process.exit(main(process.argv.slice(2)));
