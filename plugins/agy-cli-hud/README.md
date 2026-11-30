# AGY CLI HUD (`agy-cli-hud`)

专为 **`agy` CLI** 与 **Solo** 打造的零依赖、低延迟终端监控与 Google Colab 算力插件。

- **定位分工清晰**：`agy-context-viewer` 专注 Antigravity Desktop App / IDE 的重度 WebView 分析；本插件专注 **CLI 与 Solo 原生体验**，零 WebView、零独立浮窗、零 CDP 注入。
- **输入栏下方分层实时状态栏**：利用 `agy` CLI 官方 `statusLine` 契约，默认 **2 行分层**（可选 3 行或 1 行），按终端宽度自适应防折行，热路径零网络请求、零全盘扫描。
- **克制多主题配色**：借鉴 `token-tracker` 视觉体系，内置 **6 套低饱和主题**（Catppuccin `mocha` 默认 / `latte` / `frappe` / `macchiato`、`nord`、`dracula`），采用同行语义统一着色与单色阈值进度条，TrueColor 精确渲染并自动降级 256 色。
- **字节偏移增量引擎**：借鉴 `token-tracker` 的 `IncrementalJSONL` 游标思路，只解析新增字节，并按 `step_index` 去重防复算，毫秒级汇总 **当前会话平均缓存**、**今日使用量**、**本月使用量** 与 **API 等值参考 / 订阅回本**。
- **原生双池额度、今日周耗与自上次重置用量**：直读 `agy` 回调中的 `gemini-5h`、`gemini-weekly`、`3p-5h`、`3p-weekly` 四桶并统一为 **「剩余 %」** 口径；通过本地日账本（`quota_daily.v1.json`）并联动桌面端 `host_status_cache_v1.json` 逐池累计 **今日周额度消耗 %**（`今用X%`），当天发生周额度重置时自动按 **重置前已用 + 重置后新周期已用** 合并累计并标注 `↻`，首日冷启动或隔夜存在未观测缺口时透明标注 `+`（`今用X%+`）；同时基于近 10 天分钟级分池增量切片与官方 `resets_at` 锚点，在 `agy-hud status`（支持 `--scope all` 临时合并桌面端）与 `usage-hud.v1.json` 中输出各池 5h / 周 **自上次重置以来的已用额度 % 与本机 Token / 费用明细**。
- **Solo 原生联动**：输出原子只读快照 `~/.gemini/antigravity-cli/cache/agy-cli-hud/usage-hud.v1.json`，无缝供给 Solo 右侧原生第 4 页签 **「用量」(`⌘U`)**；安装器默认采用**非阻塞 Solo 异步旁路 + `agy-hud render` 热路径入口**（后台异步喂给 Solo、前台直跑 `agy-hud` 仅 ~65 ms / 旁路 ~103 ms 防 `signal: killed` 超时强杀，且即使被 Solo Hook 巡检切回同步转发也不会被旧版内置快渲染截胡退化为白绿，可选 `--solo-sync`），绝不互覆配置。
- **合规 Google Colab 监控**：纯官方 Google OAuth 2.0 (PKCE) + `colaboratory.googleapis.com/v1beta` REST API，只读查看订阅等级、活跃 GPU 的 RAM/VRAM/负载/闲置倒计时，并支持手动释放实例（零 CDP、零伪造客户端头直连 `tun/m/ccu-info`、零自动保活/循环抢卡）。
- **一键安全自动更新**：提供按需加载的 `agy-hud update [--check]` 命令（热路径零引入、零网络请求），基于 GitHub Releases、HTTPS 白名单、`.sha256` 与 CRC-32 校验原子热更新。

## 快速安装

```bash
# macOS / Linux -- 远程一键安装或热更新
curl -fsSL https://raw.githubusercontent.com/Dong-Kevin/agy-plugins/main/install.sh | bash -s -- agy-cli-hud

# 或在 agy-plugins 仓库根目录安装
./install.sh agy-cli-hud
```

- Windows PowerShell 运行：`$env:AGY_PLUGIN="agy-cli-hud"; irm https://raw.githubusercontent.com/Dong-Kevin/agy-plugins/main/install.ps1 | iex`。
- 也可从 [Releases](https://github.com/Dong-Kevin/agy-plugins/releases) 下载 `agy-cli-hud-v0.1.0.zip` 解压后运行 `./install.sh`。安装完成后会自动链接 `~/.local/bin/agy-hud`。

## 快速使用

```bash
# 1. 启用输入栏下方 2 行分层状态栏（自动保留 Solo 既有桥接）
agy-hud install-statusline --lines 2

# 2. 查看全量指标概览（含双池 5h / 周自上次重置用量；可选 --scope all 合并桌面端或 --json）
agy-hud status
agy-hud status --scope all

# 3. 切换为 3 行分层（独立展示今日/本月与完整双池额度行；连接 Colab 时第 3 行展示硬件与闲置倒计时）
agy-hud config set lines 3

# 4. 查看、预览或切换配色主题（支持 mocha/latte/frappe/macchiato/nord/dracula）
agy-hud theme list
agy-hud theme preview nord
agy-hud theme set nord

# 5. 在非 Solo 终端下使用轻量实时看板
agy-hud watch

# 6. 连接 Google Colab（使用你自己的 Google Cloud OAuth 桌面凭据）
agy-hud colab import-secret ./client_secret.json
agy-hud colab login
agy-hud colab status

# 7. 检查或自动更新至最新 GitHub Release（含 SHA-256 校验）
agy-hud update --check
agy-hud update
```

## 默认 2 行 / 3 行状态栏示例

```text
# 2 行模式（默认）
Ctx ████░░░░ 42% (420K/1.0M) · 缓存均值 86% (本轮 94%) · 58 t/s · 本会话 $1.24 · 今日 2.42M ($6.80)
Gemini 5h 余78% (2h14m) · 周 余64% (今用14%) │ 非Gemini 5h 余92% (4h51m) · 周 余88% (今用3%) │ Colab A100

# 3 行模式（agy-hud config set lines 3；未连 Colab 时第 2 行右侧自动按当前模型池展示自上次 5h/周重置用量）
Ctx ████████░░ 42% (420K/1.0M) · 缓存均值 86% (本轮 94%) · 58 t/s · 本会话 $1.24 (省 $4.80)
今日 2.42M ($6.80) · 本月 68.5M ($192) │ G重置 5h 1.85M ($4.90) · 周 42.6M ($118)
Gemini 5h 余78% (2h14m) · 周 余64% (今用14%) │ 非Gemini 5h 余92% (4h51m) · 周 余88% (今用3%)
```

> 当天若触发周额度重置，状态栏会自动汇总重置前后消耗并显示 `↻`（如 `周 余82% (今用41%↻)`）；若当日为首次建账或隔夜存在未观测消耗，会显示 `+`（如 `今用0.9%+`），运行 `agy-hud status` 可查看起计时刻、未观测差值及「重置前 + 重置后」明细。

## 卸载

```bash
agy-hud install-statusline --uninstall
./install.sh --uninstall agy-cli-hud
```
