# Flunner Workbench for Antigravity

Multi-platform runtime workbench embedded directly inside **Antigravity** (macOS, Windows, and Linux; side panel `aux_pane` + full-page sidebar `global`), inspired by [Ccmi/flunner](https://github.com/Ccmi/flunner).

## Features

- **Antigravity Project & Worktree Discovery**: Automatically reads `~/.gemini/config/projects/*.json`, discovers nested Flutter / Web / Android / iOS targets, detects Git worktrees, FVM SDKs, and `.vscode/launch.json`.
- **Multi-Platform Runtime Control**:
  - **Flutter**: `flutter run --machine`, Hot Reload, Hot Restart, Full Rerun, Fast Stop, DevTools, Pub Get / Clean, and Windows/macOS/Web/Mobile device discovery.
  - **Web**: Automatic package manager detection (`pnpm`/`npm`/`yarn`/`bun`), script runner, live `localhost` preview URL detection, Node HTTP/Fetch hook & Chromium/Edge CDP network capture.
  - **Android Native**: `./gradlew` / `gradlew.bat` (`installDebug`) + `adb` launcher + `adb logcat --pid` live streaming + force-stop / clear data.
  - **iOS Native (macOS only)**: `xcodebuild` scheme discovery + `xcrun simctl` simulator boot/install/console launch + `pod install` / Xcode quick open.
- **Live Console & Dart VM Service Network Inspector**:
  - Filter / Highlight search, level pills, timestamps, auto-follow toggle, copy/export.
  - Live `ext.dart.io.getHttpProfile` HTTP capture, headers/body inspection, image preview, and one-click `cURL` copy.
- **Native AI Integration**: Send runtime errors or failed network requests directly to the current Antigravity conversation or attach them as prompt context.
