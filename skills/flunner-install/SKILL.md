---
name: flunner-install
description: >-
  One-click installer, updater, and uninstaller for the Flunner multi-platform
  workbench plugin in Antigravity (macOS, Windows, Linux; Flutter, Web, Android, iOS).
  Use when the user asks to install, update, reinstall, or uninstall Flunner from GitHub
  (tihonovaaybeniz-code/flunner-antigravity-plugin).
---

# Flunner One-Click Install Skill

Automate installing, updating, or uninstalling the **Flunner** Antigravity plugin from GitHub (`tihonovaaybeniz-code/flunner-antigravity-plugin`) on **macOS, Linux, and Windows**.

## Prerequisites

- **macOS / Linux**: shell with `curl` and `tar`
- **Windows**: PowerShell 5.1+ or PowerShell 7+
- **All platforms**: Node.js `>= 20` (required to run the bundled MCP server, and for source builds)

## Install / Update Workflow

### 1. Run the official one-line installer

- **macOS / Linux (Bash)**:
  ```bash
  curl -fsSL https://raw.githubusercontent.com/tihonovaaybeniz-code/flunner-antigravity-plugin/main/install.sh | bash
  ```
  - Specific release version:
    ```bash
    curl -fsSL https://raw.githubusercontent.com/tihonovaaybeniz-code/flunner-antigravity-plugin/main/install.sh | bash -s -- --version v0.2.0
    ```
  - Build directly from source (latest `main` commit):
    ```bash
    curl -fsSL https://raw.githubusercontent.com/tihonovaaybeniz-code/flunner-antigravity-plugin/main/install.sh | bash -s -- --from-source
    ```

- **Windows (PowerShell)**:
  ```powershell
  irm https://raw.githubusercontent.com/tihonovaaybeniz-code/flunner-antigravity-plugin/main/install.ps1 | iex
  ```
  - Specific release version:
    ```powershell
    $env:FLUNNER_VERSION="v0.2.0"; irm https://raw.githubusercontent.com/tihonovaaybeniz-code/flunner-antigravity-plugin/main/install.ps1 | iex
    ```
  - Build directly from source (latest `main` commit):
    ```powershell
    $env:FLUNNER_FROM_SOURCE="1"; irm https://raw.githubusercontent.com/tihonovaaybeniz-code/flunner-antigravity-plugin/main/install.ps1 | iex
    ```

### 2. Verify installed files

Confirm the following files exist under `~/.gemini/config/plugins/flunner` (Windows: `%USERPROFILE%\.gemini\config\plugins\flunner`):
- `plugin.json`
- `mcp_config.json`
- `bin/server.mjs`
- `ui/app.html`
- `skills/flunner/SKILL.md`

If `agy` CLI is available, run:
```bash
agy plugin validate --strict ~/.gemini/config/plugins/flunner
```
Or on Windows PowerShell:
```powershell
agy plugin validate --strict "$env:USERPROFILE\.gemini\config\plugins\flunner"
```

### 3. Guide the user to enable the plugin

- Do **not** hand-edit `~/.gemini/config/config.json`.
- Give the user the direct Antigravity link `[Flunner](customization://flunner)` to enable it live in Customizations (no restart required).
- Provide 2-3 ready-to-send prompts so the user can immediately verify the workbench:
  - `打开 Flunner 工作台并列出我当前的项目`
  - `用 Flunner 运行当前项目并查看实时日志`
  - `检查 Flunner 里最近的控制台报错和失败网络请求`

## Uninstall Workflow

- **macOS / Linux**:
  ```bash
  curl -fsSL https://raw.githubusercontent.com/tihonovaaybeniz-code/flunner-antigravity-plugin/main/install.sh | bash -s -- --uninstall
  ```
- **Windows (PowerShell)**:
  ```powershell
  $env:FLUNNER_UNINSTALL="1"; irm https://raw.githubusercontent.com/tihonovaaybeniz-code/flunner-antigravity-plugin/main/install.ps1 | iex
  ```
