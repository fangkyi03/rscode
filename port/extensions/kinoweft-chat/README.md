# KinoWeft Chat · 织序

> **Multi-model AI coding assistant inside VS Code & Open VSX-compatible editors.**  
> **编辑器内的多模型 AI 编程助手，支持跨模型对话、代码引用、差异评审、工具审批与文件回退。**

- 🌐 **Official Website / 官网**: [https://ide.kinocanvas.com](https://ide.kinocanvas.com)
- 🎁 **Free Credits / 福利**: Daily free check-in credits for all signed-in accounts / 登录即享每日签到免费积分，连续签到奖励翻倍。
- 📦 **CLI Package / 命令行工具**: [`kinoweft-cli`](https://www.npmjs.com/package/kinoweft-cli)（Rust 原生二进制，`~18MB` 内存，`<5ms` 启动）

---

## 中文介绍

**KinoWeft Chat（织序）** 是 KinoWeft 官方的 VS Code 扩展。点击编辑器右上角的消息图标，或执行「打开 AI 聊天」命令，即可在侧栏或编辑器标签页中开启会话。

### 核心功能
- **多模型自由切换**：登录后自动同步服务端模型列表（GPT / Claude 等系列）与账户积分；同一会话内可在多次提问之间随时切换模型与思考强度。
- **精准上下文引用**：在输入框输入 `@` 引用工作区文件，点击 `+` 添加文件、图片或当前选区。
- **Agent / Edits / Plan 三模式**：
  - **Agent 模式**：自动读取和搜索可信工作区，修改文件、执行命令和调用外部工具前显示审批卡片。
  - **Edits 模式**：自动接受普通文件编辑，高危操作与命令仍需确认。
  - **Plan 模式**：先生成可批注的实现计划，确认后再执行。
- **逐块 Diff 审阅与一键回退**：所有文件修改均可在编辑器的差异视图中逐块接受/拒绝，并支持随时回退本会话的修改。
- **本地会话管理**：支持会话搜索、置顶、分组、归档、未读标记与 `Cmd/Ctrl+Shift+T` 恢复最近关闭的会话标签页。
- **智能体辅助操作**：支持一键解释/审查选中代码、修复测试失败、解决 Git 合并冲突、为计划添加批注。

### 安装与自动初始化
- 本 VSIX 为**平台无关单一安装包**。
- 首次激活时会自动从 `https://ide.kinocanvas.com/api/v1/public` 下载并校验（SHA-256）当前平台的 Rust CLI（支持 macOS Apple Silicon / Intel、Windows x64），缓存在扩展全局存储目录中。
- 在未受信任工作区中，会自动进入受限模式（仅聊天，不读取项目文件或运行本地工具）。

### 配套 CLI（可选）
如果你想在终端直接使用 KinoWeft：

- **macOS (`curl`)**：
  ```sh
  curl -fsSL https://ide.kinocanvas.com/install.sh | sh
  ```
- **Windows (PowerShell)**：
  ```powershell
  irm https://ide.kinocanvas.com/install.ps1 | iex
  ```
- **npm**：
  ```sh
  npm i -g kinoweft-cli@latest
  ```

---

## English

**KinoWeft Chat** is the official AI coding extension for VS Code and Open VSX-compatible editors (Cursor, Windsurf, VSCodium, etc.). Click the chat icon in the editor title bar or run **“Open AI Chat”** to start a conversation in the sidebar or an editor tab.

### Key Features
- **Multi-Model Switching**: Sync available models (GPT, Claude, and more) and account credits from the server after sign-in. Switch models and reasoning effort freely mid-conversation.
- **Rich Context References**: Use `@` to reference workspace files, or click `+` to attach files, images, or your active editor selection.
- **Agent / Edits / Plan Modes**:
  - **Agent**: Read and search trusted workspaces; approve file edits, terminal commands, and external tool calls interactively.
  - **Edits**: Auto-accept routine file edits while keeping confirmation for commands and destructive actions.
  - **Plan**: Draft an annotated implementation plan before applying any changes.
- **Inline Diff Review & Rewind**: Review proposed edits hunk by hunk in the native diff editor and rewind session file changes anytime.
- **Local Session Management**: Search, pin, group, archive, mark unread, fork sessions, and reopen closed chat tabs with `Cmd/Ctrl+Shift+T`.
- **Editor-Native Actions**: Explain/review selected code, fix test failures, resolve Git merge conflicts, and comment directly on plans.

### Perks & Pricing
- Visit **[https://ide.kinocanvas.com](https://ide.kinocanvas.com)** to sign in with Google and claim **daily free credits** (with streak bonuses).
- Pay-as-you-go balance with transparent per-model pricing and optional concurrency packages.

### Installation & Auto-Setup
- This VSIX is a **single platform-neutral package**.
- On first activation, it automatically downloads and SHA-256 verifies the matching native Rust CLI binary (`darwin-arm64`, `darwin-x64`, `win32-x64`) from `https://ide.kinocanvas.com/api/v1/public`.
- In untrusted workspaces, the extension runs in restricted mode (chat only; no local file access or command execution).

### Companion CLI (Optional)
Use KinoWeft directly from your terminal:

- **macOS (`curl`)**:
  ```sh
  curl -fsSL https://ide.kinocanvas.com/install.sh | sh
  ```
- **Windows (PowerShell)**：
  ```powershell
  irm https://ide.kinocanvas.com/install.ps1 | iex
  ```
- **npm**:
  ```sh
  npm i -g kinoweft-cli@latest
  ```

---

## Links / 相关链接
- Website / 官网：[https://ide.kinocanvas.com](https://ide.kinocanvas.com)
- Console / 控制台：[https://ide.kinocanvas.com/dashboard](https://ide.kinocanvas.com/dashboard)
- CLI on npm：[https://www.npmjs.com/package/kinoweft-cli](https://www.npmjs.com/package/kinoweft-cli)
- License: Apache-2.0
