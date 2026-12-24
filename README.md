# kitport

换电脑时，把软件、开发环境和软件设置一起搬过去。支持 Windows。

## 安装

打开 PowerShell，运行：

```powershell
irm https://kitport.kelvoid.com/install.ps1 | iex
```

## 使用

```powershell
kp sync
```

- **换新电脑**：在旧电脑上运行，选「保存」，存到 GitHub；在新电脑上运行，选「还原」。
- **几台电脑保持一致**：装了软件、改了设置后运行一次，再到另一台上运行一次。

所有改动都会先列出来，确认后才执行。

### 清单存在哪里

- **GitHub 私有仓库（推荐）**：登录后自动保存和读取，不用自己传文件。保存时选「GitHub」。
- **文件**：没有 GitHub 账号时使用。把 `kitport.json` 传到另一台电脑，再运行 `kp sync`。

## 能同步什么

- **软件**：winget 和微软商店里有的
- **开发环境**：Node、Java、Python 等，以及全局命令行工具
- **软件设置**：Zed、Obsidian、Snipaste，7-Zip 的右键菜单

## 命令

| 命令 | 作用 |
|---|---|
| `kp sync` | 保存、还原和同步 |
| `kp update` | 升级 kp |
| `kp uninstall` | 卸载 kp，装过的软件默认保留 |

## 隐私

密码、密钥这类设置项不会保存。详见[隐私说明](docs/privacy.md)。
