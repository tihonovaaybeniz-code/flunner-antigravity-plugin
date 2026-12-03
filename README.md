# Flunner Workbench for Antigravity

[![CI](https://github.com/tihonovaaybeniz-code/flunner-antigravity-plugin/actions/workflows/ci.yml/badge.svg)](https://github.com/tihonovaaybeniz-code/flunner-antigravity-plugin/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/tihonovaaybeniz-code/flunner-antigravity-plugin?display_name=tag)](https://github.com/tihonovaaybeniz-code/flunner-antigravity-plugin/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

直接嵌入 **Antigravity** 的多端开发运行工作台插件（支持侧边栏 `aux_pane` 与全局页 `global`），覆盖 **Flutter / Web / Android / iOS** 的项目发现、运行与热重载、实时日志、Dart VM Service 网络抓包与解密、多渠道打包发布、Git Worktree 与提交历史管理。

> Inspired by [Ccmi/flunner](https://github.com/Ccmi/flunner).

---

## 界面预览

| 工作台首页（亮色） | 工作台首页（暗色） |
| :---: | :---: |
| ![Flunner Home Light](docs/screenshots/final-01-home-light.png) | ![Flunner Home Dark](docs/screenshots/final-02-home-dark.png) |

| 网络抓包与解密（暗色） | 多渠道打包发布（亮色） |
| :---: | :---: |
| ![Flunner Network Dark](docs/screenshots/final-03-network-dark.png) | ![Flunner Package Light](docs/screenshots/final-04-package-light.png) |

---

## 一键安装

### 方式一：复制提示词发给 Antigravity / AI Agent（推荐）

将下面这段提示词直接发送给你的 Agent，它会自动下载安装、校验并引导启用：

```text
请帮我安装并配置 Flunner Antigravity 插件：
1. 执行一键安装脚本：curl -fsSL https://raw.githubusercontent.com/tihonovaaybeniz-code/flunner-antigravity-plugin/main/install.sh | bash
2. 校验 ~/.gemini/config/plugins/flunner 目录下的 plugin.json、mcp_config.json、bin/server.mjs、ui/app.html 和 skills/flunner/SKILL.md 是否完整（若本地有 agy 命令则运行 agy plugin validate --strict ~/.gemini/config/plugins/flunner）
3. 安装完成后给我提供 [Flunner](customization://flunner) 快捷链接以便在 Antigravity 中启用。
```

### 方式二：终端一行命令安装

默认优先下载 GitHub Releases 预构建包（无需本地编译，几秒完成）；无 Release 时自动回退源码构建：

```bash
curl -fsSL https://raw.githubusercontent.com/tihonovaaybeniz-code/flunner-antigravity-plugin/main/install.sh | bash
```

常用参数：

```bash
# 安装指定版本
curl -fsSL https://raw.githubusercontent.com/tihonovaaybeniz-code/flunner-antigravity-plugin/main/install.sh | bash -s -- --version v0.1.0

# 从 main 分支源码构建安装
curl -fsSL https://raw.githubusercontent.com/tihonovaaybeniz-code/flunner-antigravity-plugin/main/install.sh | bash -s -- --from-source

# 卸载插件
curl -fsSL https://raw.githubusercontent.com/tihonovaaybeniz-code/flunner-antigravity-plugin/main/install.sh | bash -s -- --uninstall
```

### 方式三：安装 Agent 一键 Skills

本仓库内置标准 `skills/` 目录，可供支持 Agent Skills 的工具（Antigravity / Claude Code / Codex 等）一键导入：

- `skills/flunner-install/SKILL.md`：Agent 一键安装、升级、卸载与校验 Flunner 插件
- `skills/flunner/SKILL.md`（同步打包于 `plugin/skills/flunner/SKILL.md`）：驱动 Flunner 工作台的完整 MCP 工作流

```bash
# 使用 skills CLI 一键安装本仓库的 Skills
npx skills add tihonovaaybeniz-code/flunner-antigravity-plugin
```

---

## 用户常用提示词（复制即用）

启用 Flunner 插件后，可直接复制以下提示词发送给 Antigravity：

### 1. 打开工作台 & 项目设备发现
```text
打开 Flunner 工作台并列出我当前的所有项目和可用设备
```

### 2. 运行项目 & 热重载 / 热重启
```text
用 Flunner 在当前可用的 iOS 模拟器上运行这个 Flutter 项目，并在我修改代码后帮我执行热重载
```

### 3. 排查运行时报错与网络抓包
```text
用 Flunner 查看当前运行会话里最近的控制台报错和失败的 HTTP 网络请求，结合代码帮我定位根因
```

### 4. 多渠道打包与版本发布
```text
打开 Flunner 的打包面板，先检查当前项目的版本号和渠道配置，再按测试环境帮我发起构建
```

### 5. Git Worktree 与分支提交管理
```text
打开 Flunner 的 Git 面板，列出当前仓库的所有 worktree、清理已失效的 worktree，并展示最近提交历史
```

### 6. 环境维护与模拟器启动
```text
用 Flunner 对当前项目执行 clean + pub get，并帮我启动 iOS 模拟器
```

---

## 核心特性

- **项目与 Worktree 自动发现**：自动读取 `~/.gemini/config/projects/*.json`，识别嵌套的 Flutter / Web / Android / iOS 目标、Git Worktree、FVM SDK 与 `.vscode/launch.json`。
- **多端运行控制**：
  - **Flutter**：`flutter run --machine`、Hot Reload、Hot Restart、冷重启、快速停止、DevTools、`pub get` / `clean`。
  - **Web**：自动识别包管理器（`pnpm` / `npm` / `yarn` / `bun`），脚本运行与 `localhost` 预览地址识别。
  - **Android 原生**：`./gradlew installDebug`、`adb` 启动、`adb logcat --pid` 实时日志流、强停与清数据。
  - **iOS 原生**：`xcodebuild` scheme 发现、`xcrun simctl` 模拟器启动/安装、`pod install` / Xcode 快捷打开。
- **实时控制台 & Dart VM Service 网络抓包**：日志过滤/高亮/级别筛选/自动滚动，实时捕获 `ext.dart.io.getHttpProfile` 请求，支持请求体/响应体查看、解密预览、图片预览与一键复制 `cURL`。
- **多渠道打包发布**：支持自定义 `buildName` / `buildNumber`、渠道配置、多品牌 flavor 与实时构建任务追踪。
- **Git 工作流集成**：Worktree 切换与清理、分支总览与提交历史可视化。

---

## 本地开发与 CI/CD

### 本地构建与部署

```bash
npm ci
npm run typecheck
npm run build
npm run deploy      # 构建并部署到 ~/.gemini/config/plugins/flunner
npm run validate    # 使用 agy plugin validate --strict ./plugin 校验
```

### GitHub Actions 工作流

- **CI（`.github/workflows/ci.yml`）**：每次 `push` / `pull_request` 自动执行 `npm ci`、`npm run typecheck`、`npm run build`，并校验插件核心产物与 `plugin.json` / `mcp_config.json` / `SKILL.md` 完整性。
- **Release（`.github/workflows/release.yml`）**：推送 `v*` 标签（如 `git tag v0.1.0 && git push origin v0.1.0`）或在 GitHub Actions 手动触发，自动构建并打包 `flunner-plugin-<version>.tar.gz`、`flunner-plugin-<version>.zip` 与 `SHA256SUMS.txt` 发布到 GitHub Releases。

---

## License

[MIT](./LICENSE)
