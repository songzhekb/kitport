# kitport
面向开发者的环境同步工具，Windows 和 macOS 通用：软件、运行环境版本、软件设置一起管。

- 个人：`kp init` 建好自己的清单，`kp sync` 在多台电脑之间保持一致，换电脑一条命令恢复。
- 团队：新员工按团队清单一条命令装好规定版本，`kp check` 检查是否一致。

## 使用前提：依赖 GitHub

kitport 的安装、清单保存（你自己的 GitHub 私有仓库）、软件和运行环境的下载都依赖 GitHub，需要：

- 一个 GitHub 账号；
- 能稳定访问 `kitport.kelvoid.com`（安装脚本，托管在 GitHub Pages）、`github.com`、`api.github.com`、`release-assets.githubusercontent.com`（macOS 还需要 `ghcr.io`）。

kitport 每次开始前会先检查这些地址能否访问，访问不了就在改动电脑之前停止。目前不支持其他代码托管平台，也不提供国内镜像。

方案见 [docs/PLAN.md](docs/PLAN.md)；现在已经实现了什么，见 [docs/flows/new-user-status.md](docs/flows/new-user-status.md)。
