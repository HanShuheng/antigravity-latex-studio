<div align="center">
  <img src="./assets/logo.svg" alt="Antigravity LaTeX Studio Logo" width="88" height="88" />
  <h1>Antigravity LaTeX Studio</h1>
  <p>
    适用于 <strong>Google Antigravity</strong> 的双栏 LaTeX 工作台插件：左侧多文件 <code>.tex</code> 源码编辑，右侧 <code>pdf.js</code> 实时渲染，支持 SyncTeX 双向定位与划词直接引用 / 评论到 Antigravity 对话框。
  </p>
  <p>
    <a href="./README.md">English</a> | <strong>简体中文</strong>
  </p>
  <p>
    <a href="https://github.com/HanShuheng/antigravity-latex-studio/actions/workflows/ci.yml">
      <img src="https://github.com/HanShuheng/antigravity-latex-studio/actions/workflows/ci.yml/badge.svg" alt="CI" />
    </a>
    <a href="./LICENSE">
      <img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" />
    </a>
    <img src="https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg" alt="Node.js >= 20" />
    <img src="https://img.shields.io/badge/MCP-App%20(SEP--1865)-6366f1.svg" alt="MCP App (SEP-1865)" />
  </p>
</div>

---

## 核心功能

- **可收起工作区文件树（IDEA 风格多视图）**：支持直接打开整个论文项目文件夹，并随时通过 `⌘+B` / `⌘+1`、工具栏或左侧边缘展开条收起/展开侧边栏。支持类似 IntelliJ IDEA 的 4 种显示模式切换（**工作区文件** / **精简目录**合并单层文件夹 / **文档结构**按 `\subfile` 引用树 / **全部文件**含 `.aux`/`.log`/`.gitignore`），以及一键定位当前文件、全部展开与全部折叠。
- **左侧栏 — 多文件 `.tex` 源码编辑器**：基于 CodeMirror 6，支持 LaTeX 语法高亮、行号、搜索、括号匹配与编辑停顿/`Cmd+S` 自动编译；自动递归解析主文件的 `\subfile`、`\input`、`\include` 与 `.bib` 参考文献树。
- **右侧栏 — 离线 `pdf.js` 实时渲染**：前端单文件离线打包（`dist/index.html`，零外部网络请求），支持 Retina 高清绘制、文字选择层、自适应宽度/手动缩放与重新编译后保持当前阅读滚动位置；编译出错时自动保留上一版正常 PDF，并在顶部诊断抽屉展示报错。
- **两侧划词「引用」与「评论」直连 Antigravity 对话**：
  - 在左侧 `.tex` 代码或右侧渲染 PDF 中选中文本（或双击 PDF 上的公式/图表），弹出浮窗操作条。
  - **引用**：通过 `updateModelContext()` 将选区作为带标签的引用 pill 挂载到 Antigravity 输入框，自动附带文件路径、精确行号（PDF 选区经由 SyncTeX 反查）、页码与原文片段。
  - **评论**：支持加入多条待发送引用队列，或按 `Cmd/Ctrl+Enter` 通过 `sendMessage()` 立即发送到当前对话让 Agent 修改。
- **SyncTeX 双向定位**：
  - **正向定位（源码 → PDF）**：在 `.tex` 源码中按住 `⌘/Ctrl + 左键单击`、按 `⌘+⌥+J` / `⌘+J`，或点击「⇄ 定位PDF」，右侧自动滚动并用高亮框标出对应位置。
  - **反向定位（PDF → 源码）**：在 PDF 页面中按住 `⌘/Ctrl + 左键单击`（或 Skim 风格 `⌘+⇧+左键`，或双击任意位置），左侧自动切换对应 `.tex` 子文件并跳至精确行号。
- **智能引擎识别与诊断**：自动识别 `% !TEX root = ...`、`\documentclass[...]{subfiles}` 与 `% !TEX program = ...`（检测到 `fontspec`/`xeCJK`/`ctex`/`polyglossia` 自动切换 `xelatex`），优先调用 `latexmk -norc -synctex=1` 并在缺失 TeX Live 时降级 Tectonic，结构化解析日志错误与可选 `chktex` 静态检查。
- **与 Agent 改稿实时同步**：轻量轮询文件与 PDF 时间戳，当 Antigravity 修改或重新编译论文时，工作台自动同步刷新。

---

## 环境要求

1. **Google Antigravity**（支持插件与 MCP App 侧边栏）。
2. **Node.js `>= 20`**（含 `node` 与 `npm`）。
3. **本机 TeX 发行版**（任选其一）：
   - **macOS**：MacTeX / TeX Live（`/Library/TeX/texbin`，含 `latexmk`、`xelatex`/`pdflatex`、`synctex`）。
   - **Linux / Windows**：TeX Live 或已加入 `PATH` 的 **Tectonic**。

---

## 快速开始（Quick Start）

### 方式一：一键安装脚本（推荐）

```bash
git clone https://github.com/HanShuheng/antigravity-latex-studio.git
cd antigravity-latex-studio
./scripts/install.sh
```

脚本会自动安装构建依赖、打包服务端与单文件前端，并将运行时插件文件安装到 `~/.gemini/config/plugins/latex-studio`（可通过 `ANTIGRAVITY_PLUGIN_DIR` 覆盖目标目录）。

### 方式二：直接克隆到 Antigravity 插件目录

```bash
git clone https://github.com/HanShuheng/antigravity-latex-studio.git ~/.gemini/config/plugins/latex-studio
cd ~/.gemini/config/plugins/latex-studio
npm install && npm run build
```

### 在 Antigravity 中打开

- **对话唤起**：直接对 Antigravity 说 `"打开 main_en.tex"` 或 `"Open LaTeX Studio for main.tex"`。
- **侧边栏打开**：点击右侧辅助面板右上角 **`+`**，选择 **`LaTeX Studio`**。
- **环境检查**：让 Antigravity 运行 `latex_doctor`，检查本机 TeX Live、XeLaTeX、SyncTeX、ChkTeX 与 `pdftoppm` 是否就绪。

> [!NOTE]
> 首次安装新插件目录后，如果侧边栏 `+` 菜单或插件管理页暂未刷新出条目，请刷新界面或重启一次 Antigravity 桌面端即可生效。

---

## 常用操作与快捷键

| 操作 | 触发方式 |
| --- | --- |
| 保存并编译 | `Cmd/Ctrl + S` 或点击工具栏 **编译** |
| 正向定位（`.tex` → PDF） | 在 `.tex` 中 `⌘/Ctrl + 左键单击`、`⌘+⌥+J` / `⌘+J`，或点击 **⇄ 定位PDF** |
| 反向定位（PDF → `.tex`） | 在 PDF 上 `⌘/Ctrl + 左键单击`、`⌘+⇧+左键`，或 **双击** 页面 |
| 引用到 Antigravity 输入框 | 在 `.tex` 或 PDF 划词 → 点击 **引用** |
| 写评论并立即发送给 Agent | 在 `.tex` 或 PDF 划词 → 点击 **评论** → `Cmd/Ctrl + Enter` |
| 源码内搜索 | `Cmd/Ctrl + F` |
| 关闭浮窗 / 诊断抽屉 / 视图菜单 | `Esc` |
| 收起 / 展开工作区侧边栏 | `Cmd/Ctrl + B`、`Cmd/Ctrl + 1`、工具栏 **工作区** 或左侧边缘展开条 |
| 缩放 `.tex` 字号或 PDF 预览 | 鼠标悬停对应栏按 `Cmd/Ctrl + 滚轮`，或使用 `Cmd/Ctrl + = / - / 0` |
| 调整三栏宽度占比 | 拖拽任意分界线（`目录 \| TeX \| PDF`），双击分界线恢复默认占比 |

---

## 架构概览

```mermaid
flowchart LR
    Host["Antigravity 宿主<br/>(对话与侧边栏)"] <-->|"stdio JSON-RPC (MCP)"| Server["dist/server.mjs<br/>(MCP Server + TeX/SyncTeX)"]
    Host <-->|"postMessage (SEP-1865)<br/>updateModelContext / sendMessage"| UI["dist/index.html<br/>(CodeMirror 6 + pdf.js)"]
    UI <-->|"app-only tools/call"| Server
    Server -->|"latexmk -norc / tectonic"| TeX["本机 TeX 工具链"]
    Server <-->|"synctex view / edit"| SyncTeX["SyncTeX CLI"]
```

- **严格沙箱隔离**：`dist/index.html` 运行在 Antigravity 受限 iframe 中，遵循默认 MCP App CSP（`default-src 'none'`），全部依赖与 `pdf.js` Worker 均已内联打包，无任何外网请求。
- **分块读取 PDF**：通过仅限前端调用的 `app_get_pdf` 工具按 base64 分块拉取 PDF 二进制，绕开单次工具结果 1 MiB 轨迹限制，大型论文也能流畅渲染。

---

## MCP 工具与内置 Skill

### MCP Server (`latex-studio_studio`)

| 工具名 | 可见范围 | 说明 |
| --- | --- | --- |
| `open_latex_studio` | 模型 + `aux_pane` | 打开或刷新双栏工作台（`tex_file` 可传 `.tex` 文件或文件夹、`workspace_dir`、`active_file`、`line`、`compile`、`engine` 均可选） |
| `latex_compile` | 模型 | 编译根文档或子文件，返回结构化报错/警告及可选 `chktex` 检查结果 |
| `latex_doctor` | 模型 | 检测本机 TeX Live / MacTeX / Tectonic / SyncTeX / ChkTeX / `pdftoppm` 并跑冒烟编译 |
| `app_*`（共 10 个） | 仅 `["app"]` | 前端专用读写、编译、分块拉取 PDF、SyncTeX 正反查、轮询同步、项目切换、目录树视图与引用持久化 |

### 内置 Skills

- `latex-studio`（[skills/latex-studio/SKILL.md](./skills/latex-studio/SKILL.md)）：规范 Agent 在改稿后刷新预览、处理来自工作台的 `[LaTeX Studio 引用]` / `[LaTeX Studio 评论]`，并支持按需转图核查排版。
- `latex-doctor`（[skills/latex-doctor/SKILL.md](./skills/latex-doctor/SKILL.md)）：诊断本机 LaTeX 编译链状态。

---

## 本地开发与测试

```bash
npm install
npm run typecheck
npm run build
npm run test:smoke
```

开发 UI 时，可在 `mcp_config.json` 中设置环境变量 `LATEX_STUDIO_APP_HTML` 指向你的 `dist/index.html`，修改前端后只需运行 `npm run build:app` 并重新打开侧边栏即可热更新界面。

---

## 常见问题

- **提示 `No usable TeX compiler found`**：让 Agent 运行 `latex_doctor`，确认 MacTeX（`/Library/TeX/texbin`）、TeX Live 或 `tectonic` 已安装且可执行。
- **引擎选错（如需要 `xelatex` 却用了 `pdflatex`）**：在主 `.tex` 文件顶部添加 `% !TEX program = xelatex`，或在工具栏手动切换为 `XeLaTeX`。
- **PDF 双击无法跳转源码**：需先在 LaTeX Studio 中编译一次以生成同目录的 `.synctex.gz` 文件。
- **浮窗看不到引用/评论按钮**：仅在关联了会话的侧边栏（`aux_pane`）视图中宿主才会暴露 `updateModelContext` 与 `sendMessage` 能力。

---

## 参与贡献与安全说明

- 欢迎提交 Issue 与 Pull Request，请阅读 [CONTRIBUTING.md](./CONTRIBUTING.md) 与 [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md)。
- 本地安全机制与漏洞反馈方式见 [SECURITY.md](./SECURITY.md)。
- 版本变更记录见 [CHANGELOG.md](./CHANGELOG.md)。

## 开源协议

[MIT](./LICENSE) © 2026 Shuheng Han
