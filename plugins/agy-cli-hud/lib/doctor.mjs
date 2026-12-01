/**
 * Pure read-only diagnostics (`agy-hud doctor [--json]`) for agy-cli-hud.
 *
 * Redacts the user's home directory to `~/` in display paths and never exposes
 * secrets, OAuth tokens, credentials, or raw email addresses.
 */

import { existsSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJsonSafe, resolveHomeDir, resolveHudPaths } from './paths.mjs';
import { loadHudConfig } from './snapshot.mjs';
import { isSqliteAvailable, supportsSqliteImmutable } from './sqlite_timing.mjs';
import { detectColorDepth } from './themes.mjs';
import { findAgyBinary } from './usage_probe.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..');

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function redactHomePath(rawPath, homeDir = resolveHomeDir()) {
  if (!rawPath || typeof rawPath !== 'string') return rawPath || null;
  const normHome = resolve(homeDir);
  if (rawPath === normHome) return '~';
  if (rawPath.startsWith(`${normHome}/`) || rawPath.startsWith(`${normHome}\\`)) {
    return `~${rawPath.slice(normHome.length)}`;
  }
  return rawPath;
}

function inspectFileStatus(filePath, nowMs, homeDir) {
  const display = redactHomePath(filePath, homeDir);
  if (!existsSync(filePath)) {
    return { path: display, exists: false, size_bytes: 0, age_sec: null };
  }
  try {
    const st = statSync(filePath);
    return {
      path: display,
      exists: true,
      size_bytes: st.size,
      age_sec: Math.max(0, Math.round((nowMs - st.mtimeMs) / 1000))
    };
  } catch {
    return { path: display, exists: false, size_bytes: 0, age_sec: null };
  }
}

function inspectLockFile(lockPath, staleMs, nowMs, homeDir) {
  const display = redactHomePath(lockPath, homeDir);
  if (!existsSync(lockPath)) {
    return { path: display, locked: false, status: 'ok', detail: '无锁文件' };
  }
  const doc = readJsonSafe(lockPath, null);
  const ageMs = doc?.ts ? (nowMs - Number(doc.ts)) : null;
  const pid = Number(doc?.pid);
  const alive = Number.isInteger(pid) && pid > 1 ? isPidAlive(pid) : false;
  if (alive && ageMs != null && ageMs < staleMs) {
    return { path: display, locked: true, status: 'ok', detail: `活跃同步进程持有中 (age ${Math.round(ageMs / 1000)}s)` };
  }
  return {
    path: display,
    locked: true,
    status: 'warn',
    detail: `检测到陈旧锁文件（将在下次 sync 时自动回收）`
  };
}

function detectStatuslineMode(settings) {
  const sl = settings?.statusLine;
  if (!sl || typeof sl !== 'object') {
    return { configured: false, enabled: false, mode: 'unconfigured', stack_with_default: false };
  }
  const cmd = String(sl.command || '');
  const hasHud = cmd.includes('agy-hud');
  let mode = 'other';
  if (hasHud) {
    if (cmd.includes('agy-statusline-hook') && cmd.includes('bg_match')) mode = 'solo_async';
    else if (cmd.includes('agy-statusline-hook') || cmd.includes('--forward-command')) mode = 'solo_chained';
    else mode = 'direct';
  }
  return {
    configured: hasHud,
    enabled: Boolean(sl.enabled !== false && hasHud),
    mode,
    stack_with_default: Boolean(sl.stack_with_default)
  };
}

export async function runDoctor({
  paths = resolveHudPaths(),
  binPath = join(PLUGIN_ROOT, 'bin', 'agy-hud.mjs'),
  nowMs = Date.now()
} = {}) {
  const homeDir = resolveHomeDir();
  const checks = [];

  // 1. Node & SQLite
  const nodeVersion = process.versions.node;
  const nodeMajor = Number.parseInt(String(nodeVersion).split('.')[0], 10) || 0;
  const sqliteOk = await isSqliteAvailable();
  const immutableOk = supportsSqliteImmutable(nodeVersion);
  checks.push({
    id: 'node_runtime',
    status: nodeMajor >= 18 ? 'ok' : 'fail',
    summary: `Node.js v${nodeVersion} | node:sqlite ${sqliteOk ? (immutableOk ? '可用 (支持 immutable=1)' : '可用') : '不可用（回退 transcript 计时）'}`
  });

  // 2. Installed plugin path vs running binary & agy CLI
  const manifest = readJsonSafe(join(PLUGIN_ROOT, 'plugin.json'), null);
  const version = manifest?.version || 'unknown';
  const expectedPluginDir = join(homeDir, '.gemini', 'config', 'plugins', 'agy-cli-hud');
  const expectedBin = join(expectedPluginDir, 'bin', 'agy-hud.mjs');
  let runningReal = binPath;
  let installedReal = expectedBin;
  try { runningReal = realpathSync(binPath); } catch {}
  try { installedReal = existsSync(expectedBin) ? realpathSync(expectedBin) : null; } catch { installedReal = null; }
  const installMatch = installedReal ? runningReal === installedReal : null;
  checks.push({
    id: 'installation',
    status: installMatch === false ? 'warn' : 'ok',
    summary: installMatch === false
      ? `v${version} 运行副本 (${redactHomePath(runningReal, homeDir)}) 与默认插件目录 (${redactHomePath(installedReal, homeDir)}) 不一致`
      : `v${version} (${redactHomePath(runningReal, homeDir)})`,
    running_path: redactHomePath(runningReal, homeDir),
    installed_path: installedReal ? redactHomePath(installedReal, homeDir) : null
  });

  const agyBin = findAgyBinary();
  checks.push({
    id: 'agy_cli',
    status: agyBin ? 'ok' : 'warn',
    summary: agyBin
      ? `已检测到官方 agy CLI (${redactHomePath(agyBin, homeDir)})，支持 /usage 只读兜底`
      : '未在 PATH 检测到 agy 二进制（仅依赖 statusLine stdin 与桌面缓存，不影响离线统计）'
  });

  // 3. settings.json statusLine wiring
  const settings = readJsonSafe(paths.cliSettingsPath, null);
  const slInfo = detectStatuslineMode(settings);
  checks.push({
    id: 'statusline_wiring',
    status: slInfo.enabled ? 'ok' : 'warn',
    summary: slInfo.enabled
      ? `已接入 (${slInfo.mode}，stack_with_default=${slInfo.stack_with_default})`
      : '尚未在 agy settings.json 启用 agy-hud statusLine（可运行 agy-hud install-statusline）',
    detail: slInfo
  });

  // 4. Config & cache health
  const cfg = loadHudConfig(paths);
  const summarySt = inspectFileStatus(paths.summaryPath, nowMs, homeDir);
  const snapshotSt = inspectFileStatus(paths.snapshotPath, nowMs, homeDir);
  const ledgerSt = inspectFileStatus(paths.quotaLedgerPath, nowMs, homeDir);
  const probeSt = inspectFileStatus(paths.usageProbePath, nowMs, homeDir);
  const incSt = inspectFileStatus(paths.cursorStatePath, nowMs, homeDir);
  const desktopSt = inspectFileStatus(paths.desktopHostCachePath, nowMs, homeDir);
  const summaryBudgetOk = !summarySt.exists || summarySt.size_bytes <= 4096;
  checks.push({
    id: 'caches',
    status: summaryBudgetOk ? 'ok' : 'warn',
    summary: summarySt.exists
      ? `摘要 ${summarySt.size_bytes}B (${summaryBudgetOk ? '<4KB 正常' : '超 4KB 预算'}) | 快照 age ${snapshotSt.age_sec ?? '--'}s | 周耗账本 ${ledgerSt.exists ? '正常' : '未建'} | /usage 探测 ${probeSt.exists ? `age ${probeSt.age_sec}s` : '未触发'}`
      : '尚未生成快照缓存（运行 agy-hud sync 即可初始化）',
    files: {
      summary: summarySt,
      snapshot: snapshotSt,
      quota_ledger: ledgerSt,
      usage_probe: probeSt,
      incremental_state: incSt,
      desktop_host_cache: desktopSt
    }
  });

  // 5. Lock files
  const syncLock = inspectLockFile(paths.syncLockPath, 30_000, nowMs, homeDir);
  const probeLock = inspectLockFile(paths.usageProbeLockPath, 45_000, nowMs, homeDir);
  checks.push({
    id: 'locks',
    status: (syncLock.status === 'warn' || probeLock.status === 'warn') ? 'warn' : 'ok',
    summary: `sync.lock: ${syncLock.detail} | usage_probe.lock: ${probeLock.detail}`,
    sync_lock: syncLock,
    usage_probe_lock: probeLock
  });

  // 6. Display config & Colab (boolean only, zero secrets)
  const colorDepth = detectColorDepth(cfg.color);
  const locale = process.env.LC_ALL || process.env.LC_CTYPE || process.env.LANG || '';
  const utf8Ok = /utf-?8/i.test(locale) || process.platform === 'darwin';
  const colabConfigured = existsSync(paths.colabConfigPath);
  const colabTokenPresent = existsSync(paths.colabTokenPath);
  checks.push({
    id: 'config_and_env',
    status: 'ok',
    summary: `行数=${cfg.lines} · 主题=${cfg.theme} · 范围=${cfg.scope} · 第2行槽位=${cfg.line2_slot} (基准 G=$${cfg.weekly_pool_usd_gemini}/周, 非G=$${cfg.weekly_pool_usd_non_gemini}/周) | 色深=${colorDepth} · UTF-8=${utf8Ok} | Colab=${colabTokenPresent ? '已登录' : (colabConfigured ? '已配密钥未登录' : '未配置')}`
  });

  const hasFail = checks.some((c) => c.status === 'fail');
  const hasWarn = checks.some((c) => c.status === 'warn');
  return {
    schema: 'agy-hud-doctor.v1',
    ok: !hasFail,
    overall: hasFail ? 'fail' : (hasWarn ? 'warn' : 'ok'),
    version,
    checked_at: Math.floor(nowMs / 1000),
    data_dir: redactHomePath(paths.dataDir, homeDir),
    checks
  };
}

export function formatDoctorReport(report) {
  const lines = [];
  lines.push(`=== AGY CLI HUD Doctor (v${report.version} · 状态: ${report.overall.toUpperCase()}) ===`);
  lines.push(`数据目录: ${report.data_dir}`);
  for (const c of report.checks || []) {
    const tag = c.status === 'ok' ? '[OK]' : (c.status === 'warn' ? '[WARN]' : '[FAIL]');
    lines.push(`${tag} ${c.id}: ${c.summary}`);
  }
  return lines.join('\n');
}
