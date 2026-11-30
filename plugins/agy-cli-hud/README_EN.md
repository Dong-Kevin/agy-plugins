# AGY CLI HUD (`agy-cli-hud`)

Zero-dependency, low-latency CLI HUD & compliant Google Colab telemetry plugin built for **`agy` CLI** and **Solo**.

- **Clear product split**: `agy-context-viewer` remains dedicated to Antigravity Desktop App / IDE; `agy-cli-hud` targets terminal CLI and Solo native drawer with zero WebView, zero floating windows, and zero CDP injection.
- **Layered status bar below the prompt**: Uses `agy` CLI's official `statusLine` contract with default **2-line** (optional 3-line or 1-line) CJK display-width-aware adaptive layout (zero wrap across narrow/standard/wide terminals), bounded stdin timeout, single-instance background sync locking, and default non-blocking Solo async bypass with `agy-hud render` (immune to Solo's legacy in-process `statusline` hijacker, opt-in `--solo-sync`) to prevent `signal: killed` timeouts.
- **Restrained multi-theme palette**: Inspired by `token-tracker`, ships with **6 curated themes** (`mocha` default, `latte`, `frappe`, `macchiato`, `nord`, `dracula`) featuring calm semantic row grouping, single-hue threshold bars, and automatic 256-color fallback.
- **Incremental JSONL rollup**: Byte-offset cursor with `step_index` deduplication computes session average cache hit rate, today/month token usage, and API retail reference cost / subscription leverage in milliseconds.
- **Native dual-pool quotas, daily weekly burn & since-last-reset usage**: Reads `gemini-5h`, `gemini-weekly`, `3p-5h`, and `3p-weekly` directly from `agy` callbacks (and syncs Desktop `host_status_cache_v1.json` observations), normalized to remaining percentage, tracks per-pool **today's weekly quota usage %** via a local daily ledger (`quota_daily.v1.json`, merging pre-reset + post-reset consumption with `↻` and marking partial baselines with `+`), and surfaces per-pool **since-last-reset (5h / weekly)** official quota % + local token/cost breakdowns in `agy-hud status [--scope all]`, `usage-hud.v1.json`, and 3-line status bar Row 2 (`G重置` / `非G重置`, auto-switching by active model pool) using 10-day minute-level incremental slices (zero extra RPC).
- **Solo native drawer snapshot**: Atomically writes `~/.gemini/antigravity-cli/cache/agy-cli-hud/usage-hud.v1.json` for Solo's native right-side **Usage (`⌘U`)** drawer.
- **Compliant Google Colab monitoring**: Official OAuth 2.0 (PKCE) + `colaboratory.googleapis.com/v1beta` REST API for read-only tier, GPU RAM/VRAM/utilization/idle countdown, and manual runtime release (strictly zero CDP, zero spoofed headers to `tun/m/ccu-info`, zero auto-keepalive or GPU sniping).
- **On-demand SHA-256 auto-updater**: Run `agy-hud update [--check]` to verify and atomically upgrade from official GitHub Releases (dynamically imported only on explicit invocation; zero hot-path overhead).

## Quick Install

```bash
# macOS / Linux -- remote one-line install or hot-upgrade
curl -fsSL https://raw.githubusercontent.com/Dong-Kevin/agy-plugins/main/install.sh | bash -s -- agy-cli-hud

# Or from a local agy-plugins checkout
./install.sh agy-cli-hud
```

- Windows PowerShell: `$env:AGY_PLUGIN="agy-cli-hud"; irm https://raw.githubusercontent.com/Dong-Kevin/agy-plugins/main/install.ps1 | iex`
- You can also download `agy-cli-hud-v0.1.0.zip` from [Releases](https://github.com/Dong-Kevin/agy-plugins/releases), extract it, and run `./install.sh`.

## Usage

```bash
agy-hud install-statusline --lines 2
agy-hud status
agy-hud theme list
agy-hud theme set nord
agy-hud config set lines 3
agy-hud watch
agy-hud colab import-secret ./client_secret.json
agy-hud colab login
agy-hud update --check
agy-hud update
```
