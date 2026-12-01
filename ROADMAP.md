# agy-plugins ROADMAP

更新时间：2026-12-01 19:12（Asia/Shanghai）。

## 本次交付目标

1. 落地 `agy-cli-hud` 第一批家庭组对账与可靠性升级：3 行状态栏第 2 行默认切换为「本机约占周」分池估算槽位（可配置 `line2_slot` 与每池周美元基准）、零服务器脱敏离线对账（`export-reconcile` / `reconcile`）、只读 `doctor` 诊断、合规官方 `agy -p /usage` 只读兜底，以及 BOM / SQLite `immutable=1` / stdin 完整 JSON 早停三处底层加固。
2. 保持三插件零外部运行时依赖、零私有接口/Keychain/CDP 合规红线，以及全仓回归校验与独立打包全部通过。

## 后置与挂起事项

- **挂起：`agy-fork` / `agy-session`（`agy` CLI 无损会话分叉插件）**：调研确认底层依赖宿主 `ForkConversation` / `UpdateConversationAnnotations` RPC（需处理 `invoke_subagent` 前轮回退），但经 boss 确认当前非刚需且预计官方原生推出，暂挂起不立项。
- **跨平台与未实测项**：Windows PowerShell 5.1 / 7（本机无 `pwsh`，`.ps1` 改动通过 JS 语法扫描但未在 Windows 实机验收）、Linux 桌面端、`Node.js 18` 最低版本。

## 近期里程碑（滚动 5 条）

- **2026-12-01 · `agy-cli-hud` 家庭组离线对账、第 2 行「本机约占周」槽位、`doctor` 与官方 `/usage` 兜底**：在 [snapshot.mjs](./plugins/agy-cli-hud/lib/snapshot.mjs) 与 [statusline.mjs](./plugins/agy-cli-hud/lib/statusline.mjs) 将 3 行状态栏第 2 行「本月」默认替换为 `本机约占周` 分池周耗估算（支持 `local_quota_pct` / `pool_usd` / `month` 切换与 `weekly_pool_usd_gemini` / `weekly_pool_usd_non_gemini` 校准，窄屏降级 `约占周` 防折行）；新增按需懒加载三模块 [reconcile.mjs](./plugins/agy-cli-hud/lib/reconcile.mjs)（`export-reconcile` / `reconcile` 零服务器脱敏对账）、[usage_probe.mjs](./plugins/agy-cli-hud/lib/usage_probe.mjs)（合规官方 `agy -p /usage --output-format json` 后台只读兜底与防递归退避）和 [doctor.mjs](./plugins/agy-cli-hud/lib/doctor.mjs)（只读脱敏自检）；落地 [paths.mjs](./plugins/agy-cli-hud/lib/paths.mjs) UTF-8 BOM 剥离、[sqlite_timing.mjs](./plugins/agy-cli-hud/lib/sqlite_timing.mjs) 无 `-wal` `immutable=1` 只读打开与 [agy-hud.mjs](./plugins/agy-cli-hud/bin/agy-hud.mjs) stdin 完整 JSON 早停，并补齐 15/15 回归与安装打包同步。
- **2026-12-01 · `agy-cli-hud` 周耗重置水位线修复、状态栏本机/配额池分层与三插件鲁棒性加固（已推送 `e80aaf6`）**：在 [quota.mjs](./plugins/agy-cli-hud/lib/quota.mjs) 为周配额账本引入向后兼容的单调水位线 `min_resets_at` 与已过期重置时间守卫，堵住空桶重置后并发旧快照穿透导致的幽灵周耗与二次计重置；在 [statusline.mjs](./plugins/agy-cli-hud/lib/statusline.mjs) 与 [agy-hud.mjs](./plugins/agy-cli-hud/bin/agy-hud.mjs) 补齐宽屏「`本机今日` vs `配额池`」分层标识（窄屏平滑降级）与共享配额池口径说明；同步落地三插件 `updater.mjs` 写入失败原子回滚，以及 `agy-cli-hud` `>64 KiB` JSONL 断点游标、排他 `sync.lock`、Colab 登出不回落旧令牌与 Windows 卸载 PID 命令行校验并补齐 14/14 回归。
- **2026-11-30 · `agy-cli-hud` 新增「自上次 5h / 周重置以来」双池使用量统计与 3 行底栏方案 A**：在 [pricing.mjs](./plugins/agy-cli-hud/lib/pricing.mjs) 新增模型归池分类；将 [incremental.mjs](./plugins/agy-cli-hud/lib/incremental.mjs) 升级为 `STATE_VERSION = 3` 分钟级分池切片（自动保留近 10 天并保持 `step_index` 去重精确）；在 [quota.mjs](./plugins/agy-cli-hud/lib/quota.mjs) 与 [snapshot.mjs](./plugins/agy-cli-hud/lib/snapshot.mjs) 实现 5 种重置锚点状态机（`active` / `post_reset_pending_refresh` / `idle_full` / `stale_unknown` / `no_reset_anchor`），并保持 `statusline_summary.v1.json < 4 KB`；在 [statusline.mjs](./plugins/agy-cli-hud/lib/statusline.mjs) 3 行模式第 2 行右侧按当前会话模型池实时展示 `G重置` / `非G重置` 5h 与周用量（带周期锚点校验防跨重置脏读及宽度渐进降级防折行）；在 [agy-hud.mjs](./plugins/agy-cli-hud/bin/agy-hud.mjs) 对齐 1 位小数百分比精度并支持非覆写式 `--scope cli_only|all`，通过 13/13 回归与 Codex 第 1 轮 `approve`。
- **2026-11-28 · 合规加固：`agy-context-viewer` 零额度 RPC 开关与 `agy-cli-hud` Colab 高敏清理**：为 `agy-context-viewer` 增加双层硬拦截（`getHostUserStatus` + `callLanguageServerWithStatus`）、设置抽屉/菜单栏/CLI（`agy-context quota-rpc` / `zero-rpc`）及 `AGY_CV_ZERO_QUOTA_RPC=1` 强制开关；从 `agy-cli-hud` 移除仿 `colab-cli` 头 `tun/m/ccu-info` 直连、`keepalive` 自动保活与 `snipe` 抢卡循环，保留官方 OAuth/REST 只读状态、手动 `release` 及带 POSIX PID 命令行校验的 `snipe --stop` 遗留停机兼容；补齐双插件模拟回归与合规门禁并通过 Codex 2 轮审查（`approve`）。详录见 [2026-11-p4.md](./docs/log/2026-11-p4.md#2026-11-28-零额度-rpc-开关与-colab-合规清理)。
- **2026-11-27 · `v2026.11.27` 发版、全系安全自动更新接入与中英 README 同步**：为 `agy-finder` 升级至 `v0.3.0` 并补齐零依赖 `updater.mjs`（HTTPS 白名单/SHA-256/CRC-32/Zip-Slip/临时目录原子替换）、Sidecar/Standalone/macOS 抽屉热重载、顶栏/设置面板/零 CLS 浮层与 `agy-finder update`；为 `agy-cli-hud v0.1.0` 补齐按需动态加载的 `agy-hud update`；将 `context-viewer` 升级至 `v1.10.0`；全面同步根仓库与三插件共 8 份中英 README 并发布 `v2026.11.27` GitHub Release。详录见 [2026-11-p4.md](./docs/log/2026-11-p4.md#2026-11-27-全系自动更新与发版)。
- **已发布与归档基线**：最新 GitHub Release 为 `v2026.11.27`（`context-viewer v1.10.0`、`agy-finder v0.3.0`、`agy-cli-hud v0.1.0`）；更早 `2026-11-27` 体验升级（`a425638`）、`v2026.11.26`（新增 `agy-cli-hud`）、`v2026.11.21`、`v1.8.0`、`v2026.11.15.1`、`v2026.11.15` 及全部历史迭代与 14 轮复查详录见 [docs/log/INDEX.md](./docs/log/INDEX.md)。

## 最新验证基线

- **插件单测（2026-12-01 19:06）**：`node plugins/agy-cli-hud/scripts/verify.mjs` -- 15/15 全部通过（含第 15 项 BOM / `immutable=1` / stdin 早停、第 2 行 `本机约占周` 与槽位切换、家庭组离线对账、官方 `/usage` 只读探测与 `doctor` 脱敏回归）。
- **三插件打包（2026-12-01 19:06）**：`node scripts/package-all.mjs` -- 构建通过（`agy-cli-hud-v0.1.0.zip` `103.8 KB` / 23 文件、`agy-finder-v0.3.0.zip`、`context-viewer-v1.10.0.zip`）。
- **全仓门禁（2026-12-01 19:11）**：`node scripts/verify.mjs --strict-git-identity` -- 全部通过（含结构/语法、清单规范、全仓隐私与 PNG/Git noreply 身份门禁、三插件全套回归与事务回滚校验、统一安装器与跨插件守护校验）。
- **Codex 审查（2026-12-01 18:45）**：`agy-codex review` 因远端执行报错（`exit=1, reason=codex_exec_failed`）未完成，已按规跳过且未降级裸调。

## 关键入口

- 仓库总览：[README.md](./README.md) / [README_EN.md](./README_EN.md)
- 开发与发布约束：[AGENTS.md](./AGENTS.md)
- 历史迭代日志索引：[docs/log/INDEX.md](./docs/log/INDEX.md)（分片：[2026-11-p4.md](./docs/log/2026-11-p4.md) ~ [2026-11-p1.md](./docs/log/2026-11-p1.md)）
- 统一安装脚本：[install.sh](./install.sh) / [install.ps1](./install.ps1)
- 全仓校验与打包：[scripts/verify.mjs](./scripts/verify.mjs) / [scripts/package-all.mjs](./scripts/package-all.mjs)
- 已维护插件：[plugins/agy-finder](./plugins/agy-finder)、[plugins/agy-context-viewer](./plugins/agy-context-viewer)、[plugins/agy-cli-hud](./plugins/agy-cli-hud)
