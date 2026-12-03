---
name: flunner-install
description: >-
  One-click installer, updater, and uninstaller for the Flunner multi-platform
  workbench plugin in Antigravity (Flutter, Web, Android, iOS). Use when the user
  asks to install, update, reinstall, or uninstall Flunner from GitHub
  (tihonovaaybeniz-code/flunner-antigravity-plugin).
---

# Flunner One-Click Install Skill

Automate installing, updating, or uninstalling the **Flunner** Antigravity plugin from GitHub (`tihonovaaybeniz-code/flunner-antigravity-plugin`).

## Prerequisites

- macOS or Linux shell with `curl` and `tar`
- Node.js `>= 20` (required to run the bundled MCP server, and for `--from-source` builds)

## Install / Update Workflow

1. **Run the official one-line installer**:
   ```bash
   curl -fsSL https://raw.githubusercontent.com/tihonovaaybeniz-code/flunner-antigravity-plugin/main/install.sh | bash
   ```
   - To install a specific release version:
     ```bash
     curl -fsSL https://raw.githubusercontent.com/tihonovaaybeniz-code/flunner-antigravity-plugin/main/install.sh | bash -s -- --version v0.1.0
     ```
   - To build directly from source (latest `main` commit):
     ```bash
     curl -fsSL https://raw.githubusercontent.com/tihonovaaybeniz-code/flunner-antigravity-plugin/main/install.sh | bash -s -- --from-source
     ```

2. **Verify installed files**:
   Confirm the following files exist under `~/.gemini/config/plugins/flunner`:
   - `plugin.json`
   - `mcp_config.json`
   - `bin/server.mjs`
   - `ui/app.html`
   - `skills/flunner/SKILL.md`

   If `agy` CLI is available, run:
   ```bash
   agy plugin validate --strict ~/.gemini/config/plugins/flunner
   ```

3. **Guide the user to enable the plugin**:
   - Do **not** hand-edit `~/.gemini/config/config.json`.
   - Give the user the direct Antigravity link `[Flunner](customization://flunner)` to enable it live in Customizations (no restart required).
   - Provide 2-3 ready-to-send prompts so the user can immediately verify the workbench:
     - `打开 Flunner 工作台并列出我当前的项目`
     - `用 Flunner 运行当前项目并查看实时日志`
     - `检查 Flunner 里最近的控制台报错和失败网络请求`

## Uninstall Workflow

```bash
curl -fsSL https://raw.githubusercontent.com/tihonovaaybeniz-code/flunner-antigravity-plugin/main/install.sh | bash -s -- --uninstall
```
