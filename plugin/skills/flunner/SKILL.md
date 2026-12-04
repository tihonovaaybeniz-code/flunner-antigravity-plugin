---
name: flunner
description: >-
  Open and drive the Flunner multi-platform workbench (Flutter, Web, Android, iOS)
  inside Antigravity. Use when the user asks to open Flunner, list current projects,
  run or hot reload/restart an app, launch simulators/emulators, inspect live console
  logs, inspect Dart VM Service HTTP network requests, build release packages, or
  manage Git worktrees and commit history.
---

# Flunner Multi-Platform Workbench

Use the `flunner_workbench` MCP tools to open the interactive workbench UI and control running Flutter, Web, Android, and iOS projects inside Antigravity.

## Quick Tool Reference

| Scenario | Primary MCP Tools |
| :--- | :--- |
| Open Workbench UI | `open_workbench` |
| Projects & Devices | `list_projects`, `list_devices`, `list_sessions` |
| Run & Lifecycle | `run_project`, `hot_reload`, `hot_restart`, `rerun_session`, `stop_session` |
| Logs & Network Debug | `get_logs`, `list_network_requests`, `get_network_request`, `attach_vm_service`, `detach_vm_service`, `configure_network_capture` |
| Package & Release | `inspect_package_profile`, `start_package_build`, `list_package_jobs`, `stop_package_build` |
| Git & Worktrees | `list_worktrees`, `prune_worktrees`, `get_git_overview`, `get_git_history` |
| Maintenance & Simulators | `run_maintenance_task` |

> **Platform note**: Runs on macOS, Windows, and Linux. iOS / Xcode / iOS Simulator actions require macOS; Windows supports Flutter (Android/Web/Windows Desktop), Web, Android (`gradlew.bat` + `adb`), CDP browser capture, Windows system proxy, and Git worktrees.

## Workflows

1. **Open the workbench focused on the active workspace**:
   - Call `open_workbench` with `projectPath` set to the current workspace root (if known) so the side panel opens directly on the active project.
   - Pass `tab` (`console`, `network`, `devices`, `package`, `git`) when the user asks for a specific view.
   - If there is no active workspace, call `open_workbench` with `{}` to show all Antigravity projects.

2. **Run, Switch Worktrees/Branches, and Inspect Git History**:
   - Call `list_projects`, `list_worktrees`, `get_git_overview`, `get_git_history`, and `list_devices` to inspect available targets, Git worktrees, branches, commit history, and devices.
   - Use `run_project` (with optional `worktreePath`) to launch a Flutter, Web, Android, or iOS target in a specific Git worktree; use `prune_worktrees` to clean stale/deleted worktrees.
   - For Flutter sessions, use `hot_reload` for fast UI updates, `hot_restart` for state resets, and `rerun_session` for full cold rebuilds.

3. **Debug Errors & Network Issues**:
   - Use `get_logs` (with `level: "error"` or `search`) to inspect runtime exceptions.
   - Use `list_network_requests` and `get_network_request` to inspect Dart VM Service HTTP traffic, headers, status codes, and response bodies.

4. **Package & Release with Custom Version**:
   - Call `inspect_package_profile` to inspect the active project's current version (`pubspec.yaml` / `package.json` / Gradle / Xcode), store channels (`config/channels.json`), brand flavors (`config/brands.json`), and hardening script support.
   - Call `start_package_build` with `buildName` / `buildNumber`, optional per-channel `channelVersions`, `channels`, `env` (`prod`/`dev`/`test`), `flavor`, `hardenChannels`, and `skipClean`.
   - Use `list_package_jobs` to inspect build status and artifact paths, or `stop_package_build` to cancel.

5. **Maintenance & Emulators**:
   - Use `run_maintenance_task` for `pub_get`, `clean_pub_get`, `flutter_doctor`, `npm_install`, `npm_build`, `gradle_clean`, `pod_install`, `open_ios_simulator`, or `launch_emulator`.
