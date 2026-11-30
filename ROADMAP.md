# agy-plugins ROADMAP

更新时间：2026-11-30 10:19（Asia/Shanghai）。

## 本次交付目标

1. 为 `agy-cli-hud` 新增合规的「自上次 5h / 周重置以来」双池使用量统计（官方已用额度 % + 近 10 天分钟级分池本机 Token / 轮次 / 缓存率 / API 等值），覆盖 `agy-hud status [--scope all] [--json]`、`usage-hud.v1.json` 与 3 行状态栏第 2 行右侧按当前模型池展示（`G重置` / `非G重置`，零新增 RPC，`<4 KB` 摘要不膨胀）。
2. 保持三插件全仓校验（`node scripts/verify.mjs --strict-git-identity`）、独立发布打包（`node scripts/package-all.mjs`）与本机热同步全部通过。

## 后置与挂起事项

- **挂起：`agy-fork` / `agy-session`（`agy` CLI 无损会话分叉插件）**：调研确认底层依赖宿主 `ForkConversation` / `UpdateConversationAnnotations` RPC（需处理 `invoke_subagent` 前轮回退），但经 boss 确认当前非刚需且预计官方原生推出，暂挂起不立项。
- **跨平台与未实测项**：Windows PowerShell 5.1 / 7（本机无 `pwsh`，`.ps1` 改动通过 JS 语法扫描但未在 Windows 实机验收）、Linux 桌面端、`Node.js 18` 最低版本。

## 近期里程碑（滚动 5 条）

- **2026-11-30 · `agy-cli-hud` 新增「自上次 5h / 周重置以来」双池使用量统计与 3 行底栏方案 A**：在 [pricing.mjs](./plugins/agy-cli-hud/lib/pricing.mjs) 新增模型归池分类；将 [incremental.mjs](./plugins/agy-cli-hud/lib/incremental.mjs) 升级为 `STATE_VERSION = 3` 分钟级分池切片（自动保留近 10 天并保持 `step_index` 去重精确）；在 [quota.mjs](./plugins/agy-cli-hud/lib/quota.mjs) 与 [snapshot.mjs](./plugins/agy-cli-hud/lib/snapshot.mjs) 实现 5 种重置锚点状态机（`active` / `post_reset_pending_refresh` / `idle_full` / `stale_unknown` / `no_reset_anchor`），并保持 `statusline_summary.v1.json < 4 KB`；在 [statusline.mjs](./plugins/agy-cli-hud/lib/statusline.mjs) 3 行模式第 2 行右侧按当前会话模型池实时展示 `G重置` / `非G重置` 5h 与周用量（带周期锚点校验防跨重置脏读及宽度渐进降级防折行）；在 [agy-hud.mjs](./plugins/agy-cli-hud/bin/agy-hud.mjs) 对齐 1 位小数百分比精度并支持非覆写式 `--scope cli_only|all`，通过 13/13 回归与 Codex 第 1 轮 `approve`。
- **2026-11-28 · 合规加固：`agy-context-viewer` 零额度 RPC 开关与 `agy-cli-hud` Colab 高敏清理**：为 `agy-context-viewer` 增加双层硬拦截（`getHostUserStatus` + `callLanguageServerWithStatus`）、设置抽屉/菜单栏/CLI（`agy-context quota-rpc` / `zero-rpc`）及 `AGY_CV_ZERO_QUOTA_RPC=1` 强制开关；从 `agy-cli-hud` 移除仿 `colab-cli` 头 `tun/m/ccu-info` 直连、`keepalive` 自动保活与 `snipe` 抢卡循环，保留官方 OAuth/REST 只读状态、手动 `release` 及带 POSIX PID 命令行校验的 `snipe --stop` 遗留停机兼容；补齐双插件模拟回归与合规门禁并通过 Codex 2 轮审查（`approve`）。详录见 [2026-11-p4.md](./docs/log/2026-11-p4.md#2026-11-28-零额度-rpc-开关与-colab-合规清理)。
- **2026-11-27 · `v2026.11.27` 发版、全系安全自动更新接入与中英 README 同步**：为 `agy-finder` 升级至 `v0.3.0` 并补齐零依赖 `updater.mjs`（HTTPS 白名单/SHA-256/CRC-32/Zip-Slip/临时目录原子替换）、Sidecar/Standalone/macOS 抽屉热重载、顶栏/设置面板/零 CLS 浮层与 `agy-finder update`；为 `agy-cli-hud v0.1.0` 补齐按需动态加载的 `agy-hud update`；将 `context-viewer` 升级至 `v1.10.0`；全面同步根仓库与三插件共 8 份中英 README 并发布 `v2026.11.27` GitHub Release。详录见 [2026-11-p4.md](./docs/log/2026-11-p4.md#2026-11-27-全系自动更新与发版)。
- **2026-11-27 · `agy-cli-hud` 主题、防强杀、精确计时与今日周耗升级（已推送 `a425638`）**：重构 6 套克制主题与 `theme` 命令；默认启用 Solo 异步旁路 + `agy-hud render` 免疫旧版快渲染截胡并压缩 `>24h` 增量缓存；引入 `sqlite_timing.mjs` 修复 `t/s` 虚高；上线每池今日周耗账本（日内重置 `↻`、8 分钟心跳保活零点桥接、联动桌面端 `host_status_cache_v1.json` 同日早锚回填与 `+` 透明缺口标注）及 1/2/3 行 CJK 防折行矩阵。详录见 [2026-11-p4.md](./docs/log/2026-11-p4.md#2026-11-27-agy-cli-hud-体验与周耗升级)。
- **2026-11-26 · 新增 `agy-cli-hud v0.1.0` 轻量 CLI 与 Solo 遥测插件（已推送 `dd636ce`）**：新建零依赖 [plugins/agy-cli-hud](./plugins/agy-cli-hud)（`agy-hud`），实现增量 JSONL 字节游标今日/本月/7 日与会话平均缓存滚存、API 零售分段折算与订阅杠杆、Gemini/非 Gemini 双池 5h/周剩余额度、合规 OAuth 2.0 PKCE + 官方 Colab REST 算力监控（零 CDP）、原子共享快照 `usage-hud.v1.json` / `<4 KB` 摘要与 Solo 零冲突共存分层底栏，并接入总仓 `verify.mjs` / `package-all.mjs` / 统一安装器。详录见 [2026-11-p4.md](./docs/log/2026-11-p4.md#2026-11-26-新增-agy-cli-hud)。
- **已发布与归档基线**：最新 GitHub Release 为 `v2026.11.27`（`context-viewer v1.10.0`、`agy-finder v0.3.0`、`agy-cli-hud v0.1.0`）；更早 `v2026.11.21`、`v1.8.0`、`v2026.11.15.1`、`v2026.11.15` 及全部历史迭代与 14 轮复查详录见 [docs/log/INDEX.md](./docs/log/INDEX.md)。

## 最新验证基线

- **插件单测（2026-11-30 10:17）**：`node plugins/agy-cli-hud/scripts/verify.mjs` -- 13/13 全部通过（含方案 A 3 行底栏双池自动切换、宽度防折行、跨重置防脏读与 1 位小数百分比对齐回归）。
- **三插件打包（2026-11-30 10:17）**：`node scripts/package-all.mjs` -- 构建通过（`agy-cli-hud-v0.1.0.zip` `84.0 KB` / 20 文件、`agy-finder-v0.3.0.zip` `123.6 KB`、`context-viewer-v1.10.0.zip` `346.2 KB`）。
- **全仓门禁（2026-11-30 00:19）**：`node scripts/verify.mjs --strict-git-identity` -- 仓库结构/语法与清单校验通过，隐私扫描因工作区既有未追踪文件 `.smart-search/activity.sqlite3`（`2026-11-29 17:36` 生成）命中个人主目录路径规则而中断（待清理或忽略后重跑）。
- **Codex 审查（2026-11-30 10:19）**：`agy-codex review --mode diff --paths plugins/agy-cli-hud`（`gpt-6.1-sol high`）第 1 轮直接 `approve`（无 P0/P1 缺陷）。

## 关键入口

- 仓库总览：[README.md](./README.md) / [README_EN.md](./README_EN.md)
- 开发与发布约束：[AGENTS.md](./AGENTS.md)
- 历史迭代日志索引：[docs/log/INDEX.md](./docs/log/INDEX.md)（分片：[2026-11-p4.md](./docs/log/2026-11-p4.md) ~ [2026-11-p1.md](./docs/log/2026-11-p1.md)）
- 统一安装脚本：[install.sh](./install.sh) / [install.ps1](./install.ps1)
- 全仓校验与打包：[scripts/verify.mjs](./scripts/verify.mjs) / [scripts/package-all.mjs](./scripts/package-all.mjs)
- 已维护插件：[plugins/agy-finder](./plugins/agy-finder)、[plugins/agy-context-viewer](./plugins/agy-context-viewer)、[plugins/agy-cli-hud](./plugins/agy-cli-hud)
