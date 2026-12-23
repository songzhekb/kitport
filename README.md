# kitport
面向开发者的环境同步工具，Windows 和 macOS 通用：软件、运行环境版本、软件设置一起管。

- 个人：`kp init` 把本机的软件和开发环境记成清单，换电脑后用 `kp sync` 一条命令装好。
- 团队：新员工按团队清单一条命令装好规定版本，`kp check` 检查是否一致。

## 开始使用

```powershell
# Windows
irm https://kitport.kelvoid.com/install.ps1 | iex
```

第一台电脑运行 `kp init`，其他电脑运行 `kp sync`。清单可以存成文件（不用登录，适合换新电脑时用一次），也可以存到你的 GitHub 私有仓库（适合几台电脑经常同步）。macOS 的安装脚本已写好，还没有在真机上验证；设置同步目前支持 Zed、Obsidian、Snipaste 和 7-Zip 的右键菜单（只在 Windows 之间）；有第二块硬盘时可以选软件装到哪个盘或文件夹。日常双向同步还在开发。

不想用了，运行 `kp uninstall` 卸载；装过的软件默认保留。

`kp init` 会把从微软商店装的软件名称发给微软，用来查询安装用的 ID。

## 使用前提：依赖 GitHub

kitport 的安装、软件和运行环境的下载都依赖 GitHub，需要：

- 清单存到 GitHub 时，要有一个 GitHub 账号；存成文件时不用；
- 能稳定访问 `kitport.kelvoid.com`（安装脚本，托管在 GitHub Pages）、`github.com`、`api.github.com`、`release-assets.githubusercontent.com`（macOS 还需要 `ghcr.io`）。

kitport 每次开始前会先检查这些地址能否访问，访问不了就在改动电脑之前停止。目前不支持其他代码托管平台，也不提供国内镜像。

方案见 [docs/PLAN.md](docs/PLAN.md)；现在已经实现了什么，见 [docs/flows/new-user-status.md](docs/flows/new-user-status.md)。
