# Feishu Sync Hub

[English](#english) | [中文](#中文)

---

## English

**Feishu Sync Hub** is a zero-dependency Obsidian desktop plugin for syncing Feishu Wiki spaces with your local Obsidian vault. It features **one-click QR code login (no manual Feishu Developer Console setup)**, **multi-account management**, **per-account read-only / read-write safety locks**, **incremental download sync**, and **folder-level batch push to Feishu**.

### Features
- **Zero-Config QR Login**: Automatically creates a personal Feishu app with minimal scopes and signs in via OAuth 2.0 Device Flow—no manual App ID/Secret copying, no local callback port, and no need to add bots to every wiki space.
- **Multi-Account & Safety Locks**: Stay signed in to multiple Feishu accounts simultaneously with isolated sync records and encrypted credential storage via Obsidian `SecretStorage`. Choose **Read-Only** or **Read-Write** per account; write-enabled accounts are locked by default and auto-relock on restart.
- **Incremental Download (Feishu → Obsidian)**: Skips unchanged docs/files by edit time, auto-restores missing `_assets`, supports 3-way concurrency with automatic QPS (`99991400`) backoff, local-edit protection, and interactive conflict resolution (`Keep Local` / `Use Remote` / `Keep Both`).
- **Rich Content Support**: New-gen Feishu docs, YAML Frontmatter normalization, inline & display LaTeX math, lists, todos, callouts, syntax-highlighted code blocks, regular & embedded spreadsheets, Feishu whiteboards (auto-trimmed PNG + dark-mode adaptation), in-vault `@doc` → `[[wikilink]]`, and file nodes/attachments.
- **Upload & Batch Migration (Obsidian → Feishu)**: Create new wiki spaces directly, push single notes or entire folders while preserving directory hierarchy (including Folder Notes), with centered display math, native tables, local `_assets` image upload, and crash-safe resume.

### Installation
1. Download `main.js`, `manifest.json`, and `styles.css` from the latest [GitHub Release](https://github.com/mio0721/feishu-sync-hub/releases) (or unzip `feishu-sync-hub-*.zip`).
2. Place them in `<YourVault>/.obsidian/plugins/feishu-sync-hub/`.
3. Restart Obsidian and enable **Feishu Sync Hub** in **Settings → Community plugins**.

### Quick Start
1. Open **Settings → Feishu Sync Hub** and click **扫码连接 (QR Connect)**.
2. Choose **Read-Only** (for source accounts) or **Read-Write** (for upload targets), then complete the two-step QR confirmation.
3. Click the refresh icon to fetch your wiki spaces, toggle the spaces you want to sync, and click **只读预检 (Dry-Run)** or **立即同步 (Sync Now)**.
4. To push local notes to a Read-Write account, unlock its write lock (`🔓`), then use **批量推送 (Batch Push)** or run `Push active note to Feishu` from the Command Palette.

### Development & Testing
```bash
node test.js
```

---

## 中文

**Feishu Sync Hub** 是一款零外部依赖的 Obsidian 桌面端插件，用于将飞书知识库与 Obsidian 本地仓库同步。支持 **免配置扫码登录**、**多账号同时在线**、**账号级只读/可读写双层保护锁**、**受控并发增量下载** 以及 **整库批量推送到飞书**。

### 核心特性
- **免配置扫码连接**：内置本地二维码，两步扫码自动创建最小权限个人应用并完成 OAuth Device Flow 授权，无需进入飞书开放平台、无需本地回调端口、无需逐个将机器人加入知识库。
- **多账号与双层安全锁**：支持同时登录多个飞书账号，所有敏感凭据均存于 Obsidian 加密 `SecretStorage`（不落明文 `data.json`），不同账号的同步记录严格隔离。支持为每个账号单独选择「仅只读」或「可读写」，可读写账号默认上锁且重启后自动恢复锁定。
- **并发增量下载（飞书 → Obsidian）**：3 并发拉取文档并内置飞书 `99991400` 频控自动退避重试；按修改时间跳过未变动文档，缺失 `_assets` 自动补拉；默认保护本地修改，冲突可在弹窗内逐条选择「保留本地 / 使用云端 / 两者都保留」。
- **丰富内容支持**：新版文档、YAML Frontmatter 自动整理、行内/独立 LaTeX 公式、列表与待办、引用、代码高亮、普通表格与嵌入电子表格、飞书画板导出（自动裁边与暗色适配）、站内 `@文档` 自动转 Obsidian 双链 `[[...]]`，以及目录树文件节点与正文附件。
- **单篇推送与整库迁移（Obsidian → 飞书）**：支持在已解锁的可读写账号下直接新建知识库、单篇或整库批量推送（自动保留目录层级与 Folder Notes），支持居中公式块、原生表格（4 并发写入）、本地 `_assets` 图片上传与断点续传/缺图补传。

### 安装与升级
1. 从 [GitHub Releases](https://github.com/mio0721/feishu-sync-hub/releases) 下载 `main.js`、`manifest.json` 和 `styles.css`（或解压 `feishu-sync-hub-*.zip`）。
2. 放入 `<你的仓库>/.obsidian/plugins/feishu-sync-hub/`（升级时保留 `data.json` 和原密钥）。
3. 重启 Obsidian，在 **设置 → 第三方插件** 中启用 **Feishu Sync Hub**。

### 快速上手
1. 打开 **设置 → Feishu Sync Hub**，点击 **「扫码连接」**。
2. 选择权限模式（来源账号建议保持 **「仅只读」**，需要上传的账号选择 **「可读写」**），按弹窗提示完成两步扫码。
3. 点击刷新图标获取知识库列表，开启需要同步的知识库开关并设置本地目录，点击 **「只读预检」** 或 **「立即同步」**。
4. 如需将本地目录推送到飞书，先解锁目标可读写账号的写入保护锁（`🔓 允许写入`），再点击知识库栏的 **「批量推送」**（或在命令面板运行单篇推送）。

### 离线测试
```bash
node test.js
```

## License
[MIT](./LICENSE)
