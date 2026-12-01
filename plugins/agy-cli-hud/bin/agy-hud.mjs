#!/usr/bin/env node
/**
 * agy-hud: Zero-dependency, low-latency CLI HUD for agy CLI & Solo.
 *
 * Hot path (`agy-hud statusline`) ONLY loads fs/path/paths/statusline/quota
 * so cold execution stays lightweight and never blocks the TUI prompt.
 */

import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensurePrivateDir, formatLocalDateKey, readJsonSafe, resolveHudPaths, writeJsonAtomic } from '../lib/paths.mjs';
import { formatResetCountdown, normalizeAgyQuotaMap, updateWeeklyQuotaLedger } from '../lib/quota.mjs';
import { formatTokensCompact, formatUsdCompact, formatWeeklyUsedPercent, renderStatusLine } from '../lib/statusline.mjs';

const SELF_PATH = fileURLToPath(import.meta.url);
const SYNC_LOCK_STALE_MS = 30_000;
const SYNC_LOCK_UNPARSED_GRACE_MS = 2_000;
const SYNC_LOCK_WAIT_MS = 2_000;
const LIVE_DEDUP_TTL_SEC = 15;

function readStdinBounded(defaultTimeoutMs = 120, maxBytes = 256 * 1024) {
  if (process.stdin.isTTY) return Promise.resolve('');
  const rawEnv = Number(process.env.AGY_HUD_STDIN_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(rawEnv) && rawEnv > 0
    ? Math.max(20, Math.min(1000, Math.round(rawEnv)))
    : defaultTimeoutMs;
  return new Promise((resolvePromise) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off('data', onData);
      process.stdin.off('end', onEnd);
      process.stdin.off('error', onErr);
      try { process.stdin.pause(); } catch {}
      resolvePromise(Buffer.concat(chunks).toString('utf8'));
    };
    const onData = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      if (totalBytes + buf.length > maxBytes) {
        const remain = Math.max(0, maxBytes - totalBytes);
        if (remain > 0) chunks.push(buf.subarray(0, remain));
        finish();
        return;
      }
      chunks.push(buf);
      totalBytes += buf.length;
      if (buf.includes(0x7d)) {
        const candidate = Buffer.concat(chunks).toString('utf8').trim();
        const clean = candidate.charCodeAt(0) === 0xfeff ? candidate.slice(1).trim() : candidate;
        if (clean.startsWith('{') && clean.endsWith('}')) {
          try {
            const parsed = JSON.parse(clean);
            if (parsed && typeof parsed === 'object') {
              finish();
            }
          } catch {}
        }
      }
    };
    const onEnd = () => finish();
    const onErr = () => finish();
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.stdin.on('error', onErr);
    process.stdin.resume();
  });
}

function parseFlagValue(args, name, fallback = null) {
  const idx = args.indexOf(name);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  const prefix = `${name}=`;
  const hit = args.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function isSyncLockHeld(lockPath, staleMs = SYNC_LOCK_STALE_MS, { treatSelfAsHeld = false } = {}) {
  if (!existsSync(lockPath)) return false;
  const lock = readJsonSafe(lockPath, null);
  if (!lock || typeof lock !== 'object') {
    try {
      const ageMs = Date.now() - statSync(lockPath).mtimeMs;
      return Number.isFinite(ageMs) && ageMs >= 0 && ageMs < SYNC_LOCK_UNPARSED_GRACE_MS;
    } catch {
      return false;
    }
  }
  const ageMs = Date.now() - Number(lock.ts || 0);
  if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs >= staleMs) return false;
  const pid = Number(lock.pid);
  if (pid === process.pid) return treatSelfAsHeld;
  return isPidAlive(pid);
}

function tryAcquireSyncLock(paths, staleMs = SYNC_LOCK_STALE_MS) {
  const lockPath = paths.syncLockPath;
  const reclaimPath = `${lockPath}.reclaim`;
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  try {
    ensurePrivateDir(dirname(lockPath));
  } catch {
    return { acquired: false, token: null };
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now(), token }), null, 'utf8');
      } finally {
        closeSync(fd);
      }
      return { acquired: true, token };
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        return { acquired: false, token: null };
      }
      if (isSyncLockHeld(lockPath, staleMs, { treatSelfAsHeld: true })) {
        return { acquired: false, token: null };
      }
      let reclaimAcquired = false;
      try {
        const rfd = openSync(reclaimPath, 'wx', 0o600);
        closeSync(rfd);
        reclaimAcquired = true;
        if (!isSyncLockHeld(lockPath, staleMs, { treatSelfAsHeld: true })) {
          try { unlinkSync(lockPath); } catch {}
        }
      } catch (reclaimErr) {
        if (reclaimErr?.code === 'EEXIST') {
          try {
            const reclaimAge = Date.now() - statSync(reclaimPath).mtimeMs;
            if (Number.isFinite(reclaimAge) && reclaimAge >= 5_000) {
              unlinkSync(reclaimPath);
            }
          } catch {}
        }
        return { acquired: false, token: null };
      } finally {
        if (reclaimAcquired) {
          try { unlinkSync(reclaimPath); } catch {}
        }
      }
    }
  }
  return { acquired: false, token: null };
}

async function acquireSyncLockWithWait(paths, { waitMs = 0, staleMs = SYNC_LOCK_STALE_MS } = {}) {
  const first = tryAcquireSyncLock(paths, staleMs);
  if (first.acquired || waitMs <= 0) return first;
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, Math.min(40, Math.max(10, deadline - Date.now()))));
    const retry = tryAcquireSyncLock(paths, staleMs);
    if (retry.acquired) return retry;
  }
  return { acquired: false, token: null };
}

function releaseSyncLock(paths, token = null) {
  try {
    const lock = readJsonSafe(paths.syncLockPath, null);
    if (
      lock &&
      Number(lock.pid) === process.pid &&
      (!token || lock.token === token) &&
      existsSync(paths.syncLockPath)
    ) {
      unlinkSync(paths.syncLockPath);
    }
  } catch {}
}

function newestStampAgeMs(paths) {
  const now = Date.now();
  let minAge = Infinity;
  for (const p of [paths.syncStampPath, paths.soloSyncStampPath]) {
    if (!p) continue;
    try {
      if (existsSync(p)) {
        const age = Math.max(0, now - statSync(p).mtimeMs);
        if (age < minAge) minAge = age;
      }
    } catch {}
  }
  return minAge;
}

function maybeSpawnBackgroundSync(paths, syncIntervalMs = 2000) {
  if (process.env.AGY_HUD_NO_BG_SYNC === '1') return;
  try {
    if (isSyncLockHeld(paths.syncLockPath)) return;
    if (newestStampAgeMs(paths) < syncIntervalMs) return;
    ensurePrivateDir(paths.dataDir);
    writeFileSync(paths.syncStampPath, String(Date.now()), { mode: 0o600 });
    const child = spawn(process.execPath, [SELF_PATH, 'sync', '--quiet'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: process.env
    });
    child.unref();
  } catch {}
}

function isLivePayloadEquivalent(prev, next) {
  if (!prev || typeof prev !== 'object') return false;
  const scalarKeys = [
    'conversation_id',
    'agent_state',
    'plan_tier',
    'model_id',
    'model_display',
    'effort',
    'context_used_tokens',
    'context_window_size',
    'context_used_percent',
    'total_input_tokens',
    'total_output_tokens',
    'last_turn_cache_hit_percent',
    'cold_start_alert',
    'session_cost_usd'
  ];
  for (const k of scalarKeys) {
    if (prev[k] !== next[k]) return false;
  }
  return JSON.stringify(prev.raw_quota ?? null) === JSON.stringify(next.raw_quota ?? null);
}

function persistLiveStdinFast(payload, paths, nowMs = Date.now()) {
  if (!payload || typeof payload !== 'object') return;
  try {
    // Only keep lightweight scalar facts, never raw prompts or email
    const cw = payload.context_window && typeof payload.context_window === 'object' ? payload.context_window : null;
    const cu = cw?.current_usage && typeof cw.current_usage === 'object' ? cw.current_usage : null;
    const curIn = Math.max(0, Number(cu?.input_tokens || 0) || 0);
    const curCache = Math.max(0, Number(cu?.cache_read_input_tokens ?? cu?.cache_read_tokens ?? 0) || 0);
    const curCacheW = Math.max(0, Number(cu?.cache_creation_input_tokens ?? cu?.cache_write_tokens ?? 0) || 0);
    const curPrompt = curIn + curCache + curCacheW;
    const windowSize = Number(cw?.context_window_size) > 0 ? Number(cw.context_window_size) : null;
    const usedPct = typeof cw?.used_percentage === 'number' && Number.isFinite(cw.used_percentage)
      ? Number(Math.max(0, Math.min(100, cw.used_percentage)).toFixed(1))
      : (windowSize && curPrompt > 0 ? Number(Math.min(100, (curPrompt / windowSize) * 100).toFixed(1)) : null);
    const contextUsedTokens = curPrompt > 0
      ? curPrompt
      : (usedPct === 0 ? 0 : (windowSize && usedPct !== null ? Math.round((usedPct / 100) * windowSize) : null));
    const model = payload.model && typeof payload.model === 'object' ? payload.model : {};
    const rawSessionCost = payload.cost?.total_cost_usd ?? payload.cost?.total_usd;
    const nowSec = Math.floor(nowMs / 1000);
    const live = {
      observed_at: nowSec,
      observed_at_ms: nowMs,
      has_stdin_payload: true,
      conversation_id: String(payload.conversation_id || payload.session_id || '').trim() || null,
      agent_state: typeof payload.agent_state === 'string' ? payload.agent_state : null,
      plan_tier: typeof payload.plan_tier === 'string' ? payload.plan_tier : null,
      model_id: String(model.id || '').trim() || null,
      model_display: String(model.display_name || '').trim() || null,
      effort: String(model.effort || '').trim() || null,
      context_used_tokens: contextUsedTokens,
      context_window_size: windowSize,
      context_used_percent: usedPct,
      total_input_tokens: cw?.total_input_tokens != null && Number.isFinite(Number(cw.total_input_tokens)) ? Number(cw.total_input_tokens) : null,
      total_output_tokens: cw?.total_output_tokens != null && Number.isFinite(Number(cw.total_output_tokens)) ? Number(cw.total_output_tokens) : null,
      last_turn_cache_hit_percent: curPrompt > 0 ? Number(((curCache / curPrompt) * 100).toFixed(1)) : null,
      cold_start_alert: Boolean(curPrompt >= 8000 && (curCache / curPrompt) * 100 < 25),
      session_cost_usd: typeof rawSessionCost === 'number' && Number.isFinite(rawSessionCost) ? Number(rawSessionCost.toFixed(4)) : null,
      raw_quota: payload.quota && typeof payload.quota === 'object' ? payload.quota : null
    };
    const prev = readJsonSafe(paths.liveSessionPath, null);
    if (
      prev &&
      Number.isFinite(Number(prev.observed_at)) &&
      (nowSec - Number(prev.observed_at)) < LIVE_DEDUP_TTL_SEC &&
      isLivePayloadEquivalent(prev, live)
    ) {
      return;
    }
    writeJsonAtomic(paths.liveSessionPath, live, { mode: 0o600, pretty: false });
  } catch {}
}

async function handleStatuslineFast(args) {
  const paths = resolveHudPaths();
  const raw = (await readStdinBounded()).trim();
  let stdinPayload = null;
  if (raw) {
    try { stdinPayload = JSON.parse(raw); } catch {}
  }

  const nowMs = Date.now();
  const summary = readJsonSafe(paths.summaryPath, null);
  const quotaLedger = readJsonSafe(paths.quotaLedgerPath, null);
  let nextQuotaLedger = quotaLedger;
  let quotaLedgerChanged = false;
  if (stdinPayload?.quota && typeof stdinPayload.quota === 'object') {
    const livePools = normalizeAgyQuotaMap(stdinPayload.quota, { nowMs }).pools;
    if (livePools.length) {
      const updated = updateWeeklyQuotaLedger(quotaLedger, livePools, { nowMs });
      nextQuotaLedger = updated.ledger;
      quotaLedgerChanged = updated.changed;
    }
  }

  const linesArg = parseFlagValue(args, '--lines', null);
  const themeArg = parseFlagValue(args, '--theme', null);
  const noColor = args.includes('--no-color') || process.env.NO_COLOR !== undefined;
  const output = renderStatusLine(stdinPayload, summary, {
    lines: linesArg ? Number(linesArg) : undefined,
    theme: themeArg || undefined,
    color: noColor ? false : undefined,
    nowMs,
    quotaLedger: nextQuotaLedger
  });

  if (output) {
    process.stdout.write(`${output}\n`);
  }

  if (quotaLedgerChanged && nextQuotaLedger) {
    try {
      writeJsonAtomic(paths.quotaLedgerPath, nextQuotaLedger, { mode: 0o600, pretty: false });
    } catch {}
  }
  if (stdinPayload) {
    persistLiveStdinFast(stdinPayload, paths, nowMs);
  }
  const curConvId = stdinPayload && typeof stdinPayload === 'object'
    ? (String(stdinPayload.conversation_id || stdinPayload.session_id || '').trim() || null)
    : undefined;
  const baseIntervalMs = Math.max(1000, Number(summary?.sync_interval_ms) || 2000);
  const summaryAgeSec = summary?.updated_at
    ? Math.max(0, Math.floor(Date.now() / 1000) - Number(summary.updated_at))
    : Infinity;
  const needsQuickBootstrap = Boolean(
    !summary ||
    (stdinPayload && curConvId && summary.session_id !== curConvId && !summary.sessions?.[curConvId] && summaryAgeSec >= 2)
  );
  maybeSpawnBackgroundSync(paths, needsQuickBootstrap ? Math.min(1000, baseIntervalMs) : baseIntervalMs);

  process.stdout.write('', () => process.exit(0));
}

function parseScopeOverride(args) {
  const raw = parseFlagValue(args, '--scope', null);
  if (raw == null) return null;
  if (raw !== 'cli_only' && raw !== 'all') {
    throw new Error(`无效 --scope 参数：${raw}（可选：cli_only | all）`);
  }
  return raw;
}

async function runSync(args, { persist = true, waitForLockMs = null } = {}) {
  const paths = resolveHudPaths();
  const quiet = args.includes('--quiet');
  let lockToken = null;
  if (persist) {
    const effectiveWaitMs = waitForLockMs != null ? waitForLockMs : (quiet ? 0 : SYNC_LOCK_WAIT_MS);
    const lockRes = await acquireSyncLockWithWait(paths, { waitMs: effectiveWaitMs });
    if (!lockRes.acquired) {
      if (!quiet) {
        const cachedSnap = readJsonSafe(paths.snapshotPath, null);
        if (cachedSnap) {
          process.stdout.write(`${JSON.stringify(cachedSnap, null, 2)}\n`);
        }
        return cachedSnap;
      }
      return null;
    }
    lockToken = lockRes.token;
  }
  try {
    const [
      { buildSessionMetricsFromIncremental, runIncrementalSync, saveIncrementalState },
      { enrichSessionsWithSqliteTiming },
      { composeSnapshot, extractLiveStatuslineFacts, loadHudConfig },
      { normalizeAgyQuotaMap }
    ] = await Promise.all([
      import('../lib/incremental.mjs'),
      import('../lib/sqlite_timing.mjs'),
      import('../lib/snapshot.mjs'),
      import('../lib/quota.mjs')
    ]);

    const cfg = loadHudConfig(paths);
    const scopeArg = parseScopeOverride(args);
    const sessionId = parseFlagValue(args, '--session', null);
    const withColab = args.includes('--with-colab') || args.includes('--colab');

    const inc = runIncrementalSync({ scope: scopeArg || cfg.scope, paths });

    let liveFacts = readJsonSafe(paths.liveSessionPath, null);
    if (liveFacts && liveFacts.raw_quota && !liveFacts.quotas) {
      liveFacts = {
        ...liveFacts,
        quotas: normalizeAgyQuotaMap(liveFacts.raw_quota, { source: 'agy_statusline', stale: false })
      };
    }
    const stdinRaw = args.includes('--from-stdin') ? (await readStdinBounded(500)).trim() : '';
    if (stdinRaw) {
      try {
        const parsed = JSON.parse(stdinRaw);
        liveFacts = extractLiveStatuslineFacts(parsed);
        if (persist) {
          writeJsonAtomic(paths.liveSessionPath, liveFacts, { mode: 0o600, pretty: false });
        }
      } catch {}
    }

    const sqliteRes = await enrichSessionsWithSqliteTiming({
      incrementalResult: inc,
      paths,
      explicitSessionId: sessionId || liveFacts?.conversation_id || null
    });
    if (sqliteRes.changed && inc.state) {
      saveIncrementalState(inc.state, paths);
    }

    let colabSummary = null;
    if (withColab) {
      try {
        const { refreshColabStatus } = await import('../lib/colab.mjs');
        colabSummary = await refreshColabStatus({ paths, force: args.includes('--force-colab') });
      } catch {}
    }

    const { snapshot } = composeSnapshot({
      incrementalResult: inc,
      buildSessionFn: buildSessionMetricsFromIncremental,
      liveFacts,
      colabSummary,
      config: cfg,
      paths,
      sessionId,
      persist
    });

    if (persist) {
      try {
        ensurePrivateDir(paths.dataDir);
        writeFileSync(paths.syncStampPath, String(Date.now()), { mode: 0o600 });
      } catch {}
      try {
        const { maybeSpawnBackgroundUsageProbe } = await import('../lib/usage_probe.mjs');
        const liveAgeSec = liveFacts?.observed_at ? Math.max(0, Math.floor(Date.now() / 1000) - Number(liveFacts.observed_at)) : Infinity;
        maybeSpawnBackgroundUsageProbe(SELF_PATH, paths, {
          liveQuotas: liveFacts?.quotas || null,
          liveObservedAtSec: liveFacts?.observed_at || null,
          isActive: liveAgeSec < 300
        });
      } catch {}
    }

    if (!quiet) {
      process.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
    }
    return snapshot;
  } finally {
    if (lockToken) releaseSyncLock(paths, lockToken);
  }
}

function formatLocalClockHm(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n);
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function formatLocalMonthDayHm(epochSec) {
  const n = Number(epochSec);
  if (!Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n * 1000);
  if (Number.isNaN(d.getTime())) return '';
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

function formatExactPercent1(v) {
  const num = Number(v);
  if (!Number.isFinite(num) || num < 0) return null;
  const rounded = Number(num.toFixed(1));
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`;
}

function formatSinceResetSubline(winLabel, winStatus, sr, scope, nowSec) {
  const scopeLabel = scope === 'all' ? '本机 CLI+Desktop' : '本机 CLI';
  if (winStatus === 'idle_full') {
    return `  - ${winLabel} 自上次重置: 满额未触发新周期 (已用额度 0% | ${scopeLabel} 0 tokens)`;
  }
  if (!sr) {
    if (winStatus === 'stale_unknown' || winStatus === 'no_reset_anchor') {
      return `  - ${winLabel} 自上次重置: 缺少有效重置时间锚点（将在下次 agy 对话回调时刷新）`;
    }
    return '';
  }

  const startStr = formatLocalMonthDayHm(sr.window_start_at);
  const cdStr = sr.window_status === 'active' ? formatResetCountdown(sr.resets_at, nowSec) : '';
  const timeBits = [];
  if (startStr) timeBits.push(`${startStr} 起`);
  if (sr.window_status === 'post_reset_pending_refresh') {
    timeBits.push('待新回调刷新额度');
  } else if (cdStr) {
    timeBits.push(`剩 ${cdStr}`);
  }
  const timeTag = timeBits.length ? ` (${timeBits.join(' · ')})` : '';

  const quotaPart = sr.quota_used_percent != null
    ? `已用额度 ${formatExactPercent1(sr.quota_used_percent) || `${sr.quota_used_percent}%`} | `
    : '';
  const localDetails = [];
  if (sr.turns > 0) localDetails.push(`${sr.turns} 轮`);
  if (sr.cache_hit_percent != null) localDetails.push(`缓存 ${sr.cache_hit_percent}%`);
  if (sr.api_cost_usd > 0) localDetails.push(`API 等值 ${formatUsdCompact(sr.api_cost_usd)}`);
  const detailStr = localDetails.length ? ` (${localDetails.join(', ')})` : '';

  let hint = '';
  if (sr.other_surface_suspected) {
    hint = scope === 'cli_only'
      ? '（消耗可能来自桌面端、其他设备或共享配额池，可加 --scope all 合并本机桌面端）'
      : '（消耗可能来自其他设备、网页端或共享配额池）';
  }

  return `  - ${winLabel} 自上次重置${timeTag}: ${quotaPart}${scopeLabel} ${formatTokensCompact(sr.tokens)} tokens${detailStr}${hint}`;
}

function formatReadableStatus(snap) {
  const s = snap.active_session || {};
  const today = snap.rollups?.today || {};
  const month = snap.rollups?.month || {};
  const sub = snap.rollups?.subscription || {};
  const pools = snap.quotas?.pools || [];
  const colab = snap.colab || {};
  const lines = [];

  const speedPart = s.output_tps != null
    ? ` | 速度 ${s.output_tps} t/s${s.ttft_ms != null ? ` (TTFT ${(s.ttft_ms / 1000).toFixed(1)}s)` : ''}`
    : '';
  lines.push(`=== AGY CLI HUD (${snap.rollups?.scope === 'all' ? 'CLI + Desktop' : '仅 CLI'}) ===`);
  lines.push(
    `当前会话: ${s.model_display || '--'}${s.effort ? ` (${s.effort})` : ''} | 上下文 ${s.context_used_percent ?? '--'}% (${formatTokensCompact(s.context_used_tokens)}/${formatTokensCompact(s.context_window_size)}) | 平均缓存 ${s.session_avg_cache_hit_percent ?? '--'}%${speedPart} | 折算 ${formatUsdCompact(s.session_cost_usd)}`
  );
  lines.push(
    `今日用量: ${formatTokensCompact(today.tokens)} tokens (${today.sessions || 0} 会话, 缓存 ${today.cache_hit_percent ?? '--'}%, API 等值 ${formatUsdCompact(today.api_cost_usd)}, 省 ${formatUsdCompact(today.cache_saved_usd)})`
  );
  const todayByPool = snap.rollups?.today_by_pool;
  if (todayByPool && typeof todayByPool === 'object') {
    const gT = todayByPool.gemini || {};
    const ngT = todayByPool.non_gemini || {};
    const gPctStr = gT.est_weekly_percent != null ? (formatWeeklyUsedPercent(gT.est_weekly_percent) || `${gT.est_weekly_percent}%`) : '--';
    const ngPctStr = ngT.est_weekly_percent != null ? (formatWeeklyUsedPercent(ngT.est_weekly_percent) || `${ngT.est_weekly_percent}%`) : '--';
    lines.push(
      `今日分池: Gemini ${formatTokensCompact(gT.tokens)} (${formatUsdCompact(gT.api_cost_usd)}, 本机约占周≈${gPctStr} @ $${gT.weekly_pool_usd_basis ?? 800}/周) · 非Gemini ${formatTokensCompact(ngT.tokens)} (${formatUsdCompact(ngT.api_cost_usd)}, 本机约占周≈${ngPctStr} @ $${ngT.weekly_pool_usd_basis ?? 100}/周)`
    );
  }
  lines.push(
    `本月用量: ${formatTokensCompact(month.tokens)} tokens (${month.active_days || 0} 活跃天, API 等值 ${formatUsdCompact(month.api_cost_usd)}, 省 ${formatUsdCompact(month.cache_saved_usd)}${sub.leverage_x ? `, 回本 ${sub.leverage_x}×` : ''})`
  );
  if (pools.length) {
    for (const p of pools) {
      let weeklyTodayPart = '';
      if (p.weekly_used_today_percent != null) {
        const usedStr = formatWeeklyUsedPercent(p.weekly_used_today_percent) || `${p.weekly_used_today_percent}%`;
        const isPartial = p.weekly_baseline_complete === false;
        const partialMark = isPartial ? '+' : '';
        const resetCount = Number(p.weekly_reset_count_today) || 0;
        const preUsed = Number(p.weekly_pre_reset_used_percent) || 0;
        const postUsed = p.weekly_post_reset_used_percent != null
          ? Number(p.weekly_post_reset_used_percent)
          : Math.max(0, Number(p.weekly_used_today_percent) - preUsed);
        const notes = [];
        if (isPartial) {
          const sinceHm = formatLocalClockHm(p.weekly_first_observed_at_ms);
          const gap = Number(p.weekly_unobserved_gap_percent) || 0;
          const partialParts = [];
          partialParts.push(sinceHm ? `自 ${sinceHm} 起计` : '半日增量');
          if (gap > 0) {
            partialParts.push(`隔夜未观测 ${formatWeeklyUsedPercent(gap) || `${gap}%`}`);
          }
          notes.push(partialParts.join('，'));
        }
        if (resetCount > 0 && preUsed > 0) {
          notes.push(`今日已重置：重置前 ${formatWeeklyUsedPercent(preUsed)} + 重置后 ${formatWeeklyUsedPercent(postUsed)}`);
        } else if (resetCount > 0) {
          notes.push('今日已重置');
        }
        const detailNote = notes.length ? `（${notes.join('；')}）` : '';
        weeklyTodayPart = ` | 今日周耗 ${usedStr}${partialMark}${detailNote}`;
      }
      lines.push(
        `额度 [${p.label}]: 5h 剩余 ${p.five_hour_remaining_percent ?? '--'}% | 周 剩余 ${p.weekly_remaining_percent ?? '--'}%${weeklyTodayPart}`
      );
      const snapNowSec = Number(snap.updated_at) > 0 ? Number(snap.updated_at) : Math.floor(Date.now() / 1000);
      const scope = snap.rollups?.scope || 'cli_only';
      if (p.five_hour_remaining_percent != null || p.five_hour_resets_at != null || p.five_hour_since_reset) {
        const sub5h = formatSinceResetSubline('5h', p.five_hour_window_status, p.five_hour_since_reset, scope, snapNowSec);
        if (sub5h) lines.push(sub5h);
      }
      if (p.weekly_remaining_percent != null || p.weekly_resets_at != null || p.weekly_since_reset) {
        const subWk = formatSinceResetSubline('周', p.weekly_window_status, p.weekly_since_reset, scope, snapNowSec);
        if (subWk) lines.push(subWk);
      }
    }
    lines.push('口径说明: Token / API 等值仅统计本机所选端；配额剩余与今日周耗来自服务端配额池（若开启家庭组共享，则反映共享池总消耗）。');
  } else {
    lines.push('额度: 暂无实时配额缓存（将在下次 agy 对话回调时自动同步）');
  }
  if (colab.connected) {
    const cuPart = colab.cu_balance != null
      ? `剩余 ${colab.cu_balance} CU${colab.cu_rate_hourly != null ? ` | 速率 ${colab.cu_rate_hourly} CU/h` : ''} | `
      : '';
    lines.push(
      `Colab [${colab.tier || 'ON'}]: ${cuPart}活跃实例 ${(colab.runtimes || []).length} 台`
    );
    for (const rt of colab.runtimes || []) {
      lines.push(
        `  - ${rt.accelerator} (${rt.shape}${rt.region ? `, ${rt.region}` : ''}) RAM ${rt.ram_used_gb ?? '--'}/${rt.ram_total_gb ?? '--'}G | VRAM ${rt.vram_used_gb ?? '--'}/${rt.vram_total_gb ?? '--'}G | GPU ${rt.gpu_util_percent ?? '--'}% | 闲置剩 ${rt.idle_remaining_minutes ?? '--'}m`
      );
    }
  } else {
    lines.push('Colab: 未连接（可运行 agy-hud colab import-secret <client_secret.json> && agy-hud colab login）');
  }
  return lines.join('\n');
}

async function runWatch(args) {
  const intervalMs = Math.max(500, Number(parseFlagValue(args, '--interval', '1500')) || 1500);
  const paths = resolveHudPaths();
  const renderOnce = async () => {
    await runSync(['--quiet']);
    const snap = readJsonSafe(paths.snapshotPath, null);
    if (!snap) return;
    process.stdout.write('\x1b[2J\x1b[H');
    process.stdout.write(`${formatReadableStatus(snap)}\n`);
    process.stdout.write(`\n[每 ${(intervalMs / 1000).toFixed(1)}s 增量刷新 · Ctrl+C 退出 · 在 Solo 内可按 ⌘U 打开原生右侧抽屉]\n`);
  };
  await renderOnce();
  const timer = setInterval(() => { renderOnce().catch(() => {}); }, intervalMs);
  process.on('SIGINT', () => { clearInterval(timer); process.exit(0); });
  process.on('SIGTERM', () => { clearInterval(timer); process.exit(0); });
}

async function runColabCommand(args) {
  const sub = args[0] || 'status';
  const paths = resolveHudPaths();
  const colab = await import('../lib/colab.mjs');
  const asJson = args.includes('--json');

  if (sub === 'import-secret') {
    const file = args[1];
    if (!file) throw new Error('用法：agy-hud colab import-secret <path/to/client_secret.json>');
    const saved = colab.importClientSecretFile(file, paths);
    const out = { ok: true, configured: Boolean(saved.client_id), quota_project_id: saved.quota_project_id || null };
    console.log(asJson ? JSON.stringify(out) : '[agy-hud] 已安全导入 Google OAuth Client 配置（mode 0600）。下一步运行：agy-hud colab login');
    return;
  }
  if (sub === 'login') {
    await colab.runColabOAuthLogin({ paths, openBrowser: !args.includes('--no-browser') });
    const status = await colab.refreshColabStatus({ paths, force: true });
    console.log(asJson ? JSON.stringify(status, null, 2) : `[agy-hud] Google Colab 登录成功（${status.tier || '已连接'}，活跃实例 ${(status.runtimes || []).length} 台）。`);
    return;
  }
  if (sub === 'logout') {
    colab.clearColabToken(paths);
    console.log(asJson ? JSON.stringify({ ok: true, connected: false }) : '[agy-hud] 已清除本地 Google Colab 登录凭证。');
    return;
  }
  if (sub === 'status') {
    const status = await colab.refreshColabStatus({ paths, force: args.includes('--force') || args.includes('--refresh') });
    console.log(JSON.stringify(status, null, 2));
    return;
  }
  if (sub === 'release') {
    const id = args[1];
    const status = await colab.releaseColabRuntime(id, { paths });
    console.log(JSON.stringify(status, null, 2));
    return;
  }
  if (sub === 'keepalive') {
    throw new Error('基于 Google Colab 服务条款合规要求，已移除 colab keepalive 自动保活功能。');
  }
  if (sub === 'snipe') {
    if (args.includes('--stop') || args[1] === 'stop') {
      const st = colab.stopLegacyColabSniper(paths);
      console.log(asJson ? JSON.stringify(st, null, 2) : `[agy-hud] ${st.message}`);
      return;
    }
    throw new Error('基于 Google Colab 服务条款合规要求，已移除 colab snipe 自动循环抢卡功能（如需停止升级前遗留旧进程，请运行 agy-hud colab snipe --stop）。');
  }
  throw new Error(`未知 colab 子命令：${sub}（支持：import-secret | login | logout | status | release）`);
}

async function runConfigCommand(args) {
  const paths = resolveHudPaths();
  const [{ loadHudConfig, saveHudConfig, VALID_LINE2_SLOTS }, { isValidTheme, normalizeThemeName, THEME_NAMES }] = await Promise.all([
    import('../lib/snapshot.mjs'),
    import('../lib/themes.mjs')
  ]);
  const sub = args[0] || 'show';
  if (sub === 'show') {
    console.log(JSON.stringify(loadHudConfig(paths), null, 2));
    return;
  }
  if (sub === 'set') {
    const key = args[1];
    const val = args[2];
    if (!key || val === undefined) {
      throw new Error('用法：agy-hud config set <lines|scope|color|theme|line2_slot|weekly_pool_usd_gemini|weekly_pool_usd_non_gemini|plan_tier|monthly_paid_usd> <value>');
    }
    const patch = {};
    if (key === 'lines') patch.lines = Number(val);
    else if (key === 'color') patch.color = val === 'true' || val === '1';
    else if (key === 'theme') {
      if (!isValidTheme(val)) {
        throw new Error(`未知主题：${val}（可选：${THEME_NAMES.join(', ')}）`);
      }
      patch.theme = normalizeThemeName(val);
    }
    else if (key === 'line2_slot') {
      if (!VALID_LINE2_SLOTS.includes(val)) {
        throw new Error(`未知第 2 行槽位：${val}（可选：${VALID_LINE2_SLOTS.join(', ')}）`);
      }
      patch.line2_slot = val;
    }
    else if (key === 'weekly_pool_usd_gemini' || key === 'weekly_pool_usd_non_gemini') {
      const n = Number(val);
      if (!Number.isFinite(n) || n < 1 || n > 100_000) {
        throw new Error(`无效周池基准金额：${val}（需为 1–100000 的正数美元）`);
      }
      patch[key] = n;
    }
    else if (key === 'monthly_paid_usd') patch.monthly_paid_usd = val === 'null' || val === 'auto' ? null : Number(val);
    else patch[key] = val;
    const saved = saveHudConfig(patch, paths);
    await runSync(['--quiet'], { waitForLockMs: SYNC_LOCK_WAIT_MS });
    console.log(JSON.stringify(saved, null, 2));
    return;
  }
  throw new Error(`未知 config 子命令：${sub}`);
}

function buildThemeSample(themeName, { color = true, colorDepth = null, lines = 2 } = {}) {
  const nowSec = 1764150000;
  const samplePayload = {
    conversation_id: 'sample',
    terminal_width: 120,
    context_window: {
      context_window_size: 1_000_000,
      used_percentage: 42,
      current_usage: { input_tokens: 25200, cache_read_input_tokens: 394800, cache_creation_input_tokens: 0 }
    },
    cost: { total_usd: 1.24 },
    quota: {
      'gemini-5h': { remaining_fraction: 0.78, resets_at: nowSec + 8040 },
      'gemini-weekly': { remaining_fraction: 0.64, resets_at: nowSec + 280000 },
      '3p-5h': { remaining_fraction: 0.92, resets_at: nowSec + 17460 },
      '3p-weekly': { remaining_fraction: 0.88, resets_at: nowSec + 471600 }
    }
  };
  const sampleSummary = {
    lines,
    color,
    theme: themeName,
    quota_day: formatLocalDateKey(nowSec * 1000),
    session_id: 'sample',
    avg_cache: 86,
    last_cache: 94,
    tps: 58,
    sess_cost: 1.24,
    sess_saved: 4.8,
    today_tokens: 2_420_000,
    today_cost: 6.8,
    month_tokens: 68_500_000,
    month_cost: 192.4,
    pools: [
      { id: 'gemini', weekly_remaining_percent: 64, weekly_resets_at: nowSec + 280000, weekly_used_today_percent: 14, weekly_reset_count_today: 0, weekly_pre_reset_used_percent: 0 },
      { id: 'non_gemini', weekly_remaining_percent: 88, weekly_resets_at: nowSec + 471600, weekly_used_today_percent: 3, weekly_reset_count_today: 0, weekly_pre_reset_used_percent: 0 }
    ],
    colab: { tier: 'PRO+', rt: { gpu: 'A100', ram_u: 14, ram_t: 83, vram_u: 22, vram_t: 40, idle_m: 72 } }
  };
  return renderStatusLine(samplePayload, sampleSummary, {
    lines,
    color,
    colorDepth: colorDepth || undefined,
    theme: themeName,
    nowSec
  });
}

async function runThemeCommand(args) {
  const paths = resolveHudPaths();
  const [{ loadHudConfig, saveHudConfig }, themes] = await Promise.all([
    import('../lib/snapshot.mjs'),
    import('../lib/themes.mjs')
  ]);
  const sub = args[0] && !args[0].startsWith('--') ? args[0] : 'show';
  const asJson = args.includes('--json');
  const noColor = args.includes('--no-color') || process.env.NO_COLOR !== undefined;
  const depth = themes.detectColorDepth(!noColor);
  const cfg = loadHudConfig(paths);
  const envTheme = themes.isValidTheme(process.env.AGY_HUD_THEME) ? themes.normalizeThemeName(process.env.AGY_HUD_THEME) : null;
  const active = envTheme || cfg.theme || themes.DEFAULT_THEME;
  const source = envTheme ? 'AGY_HUD_THEME' : (existsSync(paths.configPath) ? 'config' : 'default');

  if (sub === 'show') {
    if (asJson) {
      console.log(JSON.stringify({ theme: active, source, available: themes.THEME_NAMES }, null, 2));
      return;
    }
    const spec = themes.getThemeSpec(active);
    console.log(`当前主题: ${active} (${spec.note}) [来源: ${source}]`);
    console.log(`色板:     ${themes.formatThemeSwatches(active, depth)}`);
    console.log('');
    console.log(buildThemeSample(active, { color: !noColor, lines: cfg.lines }));
    return;
  }

  if (sub === 'list') {
    if (asJson) {
      console.log(JSON.stringify({
        active,
        source,
        themes: themes.THEME_NAMES.map((name) => ({
          name,
          is_light: themes.THEMES[name].isLight,
          note: themes.THEMES[name].note,
          base: themes.THEMES[name].base
        }))
      }, null, 2));
      return;
    }
    for (const name of themes.THEME_NAMES) {
      const mark = name === active ? '›' : ' ';
      const pad = name.padEnd(10, ' ');
      const swatches = themes.formatThemeSwatches(name, depth);
      console.log(`${mark} ${pad} ${swatches}  ${themes.THEMES[name].note}`);
    }
    return;
  }

  if (sub === 'preview') {
    const target = args[1] && !args[1].startsWith('--') ? args[1] : null;
    if (target && !themes.isValidTheme(target)) {
      throw new Error(`未知主题：${target}（可选：${themes.THEME_NAMES.join(', ')}）`);
    }
    const list = target ? [themes.normalizeThemeName(target)] : themes.THEME_NAMES;
    for (let i = 0; i < list.length; i += 1) {
      const name = list[i];
      if (i > 0) console.log('');
      console.log(`[${name}] ${themes.THEMES[name].note}  ${themes.formatThemeSwatches(name, depth)}`);
      console.log(buildThemeSample(name, { color: !noColor, lines: cfg.lines }));
    }
    return;
  }

  if (sub === 'set') {
    const target = args[1];
    if (!target || !themes.isValidTheme(target)) {
      throw new Error(`用法：agy-hud theme set <${themes.THEME_NAMES.join('|')}>`);
    }
    const normalized = themes.normalizeThemeName(target);
    const saved = saveHudConfig({ theme: normalized }, paths);
    await runSync(['--quiet'], { waitForLockMs: SYNC_LOCK_WAIT_MS });
    if (asJson) {
      console.log(JSON.stringify({ ok: true, theme: saved.theme }, null, 2));
      return;
    }
    console.log(`[agy-hud] 已切换主题为 ${saved.theme}（${themes.THEMES[saved.theme].note}）。`);
    console.log(buildThemeSample(saved.theme, { color: !noColor, lines: saved.lines }));
    return;
  }

  throw new Error(`未知 theme 子命令：${sub}（支持：show | list | preview [name] | set <name>）`);
}

async function runInstallStatusline(args) {
  const paths = resolveHudPaths();
  const { configureAgyStatusLine } = await import('../lib/statusline.mjs');
  const { saveHudConfig } = await import('../lib/snapshot.mjs');
  const uninstall = args.includes('--uninstall');
  const linesArg = parseFlagValue(args, '--lines', null);
  if (!uninstall && linesArg && [1, 2, 3].includes(Number(linesArg))) {
    saveHudConfig({ lines: Number(linesArg) }, paths);
  }
  const hudCmd = parseFlagValue(args, '--command', 'agy-hud render');
  const res = configureAgyStatusLine({
    hudCommand: hudCmd,
    uninstall,
    stackWithDefault: !args.includes('--replace-default'),
    soloSync: args.includes('--solo-sync'),
    paths
  });
  if (!uninstall) {
    await runSync(['--quiet'], { waitForLockMs: SYNC_LOCK_WAIT_MS });
  }
  console.log(JSON.stringify(res, null, 2));
}

function printHelp() {
  console.log(`agy-hud — 轻量低延迟 agy CLI & Solo 监控命令行

用法:
  agy-hud render [--lines 1|2|3] [--theme <name>] [--no-color]      读取 agy stdin 输出分层状态栏（默认热路径，兼容 statusline）
  agy-hud statusline [--lines 1|2|3] [--theme <name>] [--no-color]  同 render（向后兼容别名）
  agy-hud sync [--quiet] [--scope cli_only|all] [--with-colab]       执行 IncrementalJSONL 增量聚合与快照刷新
  agy-hud snapshot [--refresh] [--scope cli_only|all] [--with-colab] 输出 usage-hud.v1.json 机读快照
  agy-hud status [--json] [--scope cli_only|all] [--with-colab]      查看当前会话/今日/今日分池/本月/双池自上次重置用量/Colab 概览
  agy-hud export-reconcile [--label <name>] [--scope cli_only|all] [--out <file>] 导出纯脱敏分池 JSON 供家庭组离线对账
  agy-hud reconcile <peer.json> [...] [--label <name>] [--no-self] [--json]       合并多方脱敏对账文件，计算共享池分摊占比与未归因缺口
  agy-hud doctor [--json]                                            只读巡检运行环境、安装一致性、接线与缓存健康度（自动脱敏 ~/）
  agy-hud usage-probe [--force] [--quiet] [--json]                   通过官方 agy -p /usage 只读刷新本地配额兜底缓存
  agy-hud watch [--interval 1500]                  非 Solo 终端下的轻量实时看板
  agy-hud theme [list|preview [name]|set <name>]   查看、预览或切换配色主题（mocha/latte/frappe/macchiato/nord/dracula）
  agy-hud install-statusline [--lines 2] [--solo-sync] 安全写入 agy settings.json（Solo 下默认异步旁路防强杀）
  agy-hud install-statusline --uninstall           移除 HUD 底栏并完好保留 Solo 桥接
  agy-hud config show | set <key> <value>          配置分层行数（1/2/3）、第 2 行槽位（local_quota_pct/pool_usd/month）、周池美元基准、主题与统计范围
  agy-hud update [--check|--apply] [--json]        检查或自动更新至最新 GitHub Release（含 SHA-256 校验）
  agy-hud colab <import-secret|login|logout|status|release>
`);
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0] || 'status';
  const rest = args.slice(1);

  if (cmd === 'statusline' || cmd === 'render') {
    await handleStatuslineFast(rest);
    return;
  }
  if (cmd === '-h' || cmd === '--help' || cmd === 'help') {
    printHelp();
    return;
  }
  if (cmd === 'sync') {
    await runSync(rest);
    return;
  }
  if (cmd === 'snapshot') {
    const paths = resolveHudPaths();
    const scopeOverride = parseScopeOverride(rest);
    const syncFlags = [
      '--quiet',
      ...(scopeOverride ? ['--scope', scopeOverride] : []),
      ...(rest.includes('--with-colab') || rest.includes('--colab') ? ['--with-colab'] : [])
    ];
    let snap = null;
    if (scopeOverride) {
      const { loadHudConfig } = await import('../lib/snapshot.mjs');
      const isTempScope = scopeOverride !== loadHudConfig(paths).scope;
      snap = await runSync(syncFlags, { persist: !isTempScope, waitForLockMs: SYNC_LOCK_WAIT_MS });
    } else if (rest.includes('--refresh') || !existsSync(paths.snapshotPath)) {
      snap = await runSync(syncFlags, { waitForLockMs: SYNC_LOCK_WAIT_MS });
    }
    if (!snap) snap = readJsonSafe(paths.snapshotPath, null);
    process.stdout.write(`${JSON.stringify(snap || {}, null, 2)}\n`);
    return;
  }
  if (cmd === 'status') {
    const paths = resolveHudPaths();
    const scopeOverride = parseScopeOverride(rest);
    const syncFlags = [
      '--quiet',
      ...(scopeOverride ? ['--scope', scopeOverride] : []),
      ...(rest.includes('--with-colab') || rest.includes('--colab') ? ['--with-colab'] : [])
    ];
    let persist = true;
    if (scopeOverride) {
      const { loadHudConfig } = await import('../lib/snapshot.mjs');
      persist = scopeOverride === loadHudConfig(paths).scope;
    }
    const snap = (await runSync(syncFlags, { persist, waitForLockMs: SYNC_LOCK_WAIT_MS })) || readJsonSafe(paths.snapshotPath, null);
    if (rest.includes('--json')) {
      console.log(JSON.stringify(snap || {}, null, 2));
    } else {
      console.log(formatReadableStatus(snap || {}));
    }
    return;
  }
  if (cmd === 'export-reconcile') {
    const paths = resolveHudPaths();
    const scopeOverride = parseScopeOverride(rest);
    const label = parseFlagValue(rest, '--label', null);
    const outPath = parseFlagValue(rest, '--out', null);
    const syncFlags = [
      '--quiet',
      ...(scopeOverride ? ['--scope', scopeOverride] : [])
    ];
    let persist = true;
    if (scopeOverride) {
      const { loadHudConfig } = await import('../lib/snapshot.mjs');
      persist = scopeOverride === loadHudConfig(paths).scope;
    }
    const snap = (await runSync(syncFlags, { persist, waitForLockMs: SYNC_LOCK_WAIT_MS })) || readJsonSafe(paths.snapshotPath, null);
    const { buildReconcileExport } = await import('../lib/reconcile.mjs');
    const exported = buildReconcileExport(snap || {}, { label });
    const body = `${JSON.stringify(exported, null, 2)}\n`;
    if (outPath) {
      writeFileSync(outPath, body, { encoding: 'utf8', mode: 0o600 });
      console.log(`[agy-hud] 已导出脱敏对账文件：${outPath}（不含路径、会话内容、UUID 或邮箱）`);
    } else {
      process.stdout.write(body);
    }
    return;
  }
  if (cmd === 'reconcile') {
    const paths = resolveHudPaths();
    const asJson = rest.includes('--json');
    const noSelf = rest.includes('--no-self');
    const label = parseFlagValue(rest, '--label', '本机');
    const scopeOverride = parseScopeOverride(rest);
    const fileArgs = [];
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === '--label' || arg === '--scope') {
        i += 1;
        continue;
      }
      if (arg.startsWith('--')) continue;
      fileArgs.push(arg);
    }
    const { buildReconcileExport, formatReconcileReport, reconcileReports } = await import('../lib/reconcile.mjs');
    const reports = [];
    if (!noSelf) {
      const syncFlags = [
        '--quiet',
        ...(scopeOverride ? ['--scope', scopeOverride] : [])
      ];
      let persist = true;
      if (scopeOverride) {
        const { loadHudConfig } = await import('../lib/snapshot.mjs');
        persist = scopeOverride === loadHudConfig(paths).scope;
      }
      const snap = (await runSync(syncFlags, { persist, waitForLockMs: SYNC_LOCK_WAIT_MS })) || readJsonSafe(paths.snapshotPath, null);
      reports.push(buildReconcileExport(snap || {}, { label }));
    }
    for (const fp of fileArgs) {
      if (!existsSync(fp)) {
        throw new Error(`找不到对账文件：${fp}`);
      }
      const doc = readJsonSafe(fp, null);
      if (!doc) {
        throw new Error(`无法解析对账 JSON 文件：${fp}`);
      }
      reports.push(doc);
    }
    const result = reconcileReports(reports);
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(formatReconcileReport(result));
    }
    return;
  }
  if (cmd === 'doctor') {
    const paths = resolveHudPaths();
    const { formatDoctorReport, runDoctor } = await import('../lib/doctor.mjs');
    const report = await runDoctor({ paths, binPath: SELF_PATH });
    if (rest.includes('--json')) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatDoctorReport(report));
    }
    if (!report.ok) process.exit(1);
    return;
  }
  if (cmd === 'usage-probe') {
    const paths = resolveHudPaths();
    const { runUsageProbeOnce } = await import('../lib/usage_probe.mjs');
    const force = rest.includes('--force');
    const quiet = rest.includes('--quiet');
    const asJson = rest.includes('--json');
    const res = runUsageProbeOnce(paths, { force });
    if (res.ok && !res.skipped) {
      await runSync(['--quiet'], { waitForLockMs: SYNC_LOCK_WAIT_MS });
    }
    if (!quiet) {
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res.skipped) {
        console.log(`[agy-hud] usage-probe 已跳过（${res.reason}）`);
      } else if (res.ok) {
        console.log(`[agy-hud] 已通过官方 agy /usage 刷新 ${(res.pools || []).length} 个配额池。`);
      } else {
        throw new Error(res.error || '官方 /usage 探测失败');
      }
    }
    return;
  }
  if (cmd === 'watch') {
    await runWatch(rest);
    return;
  }
  if (cmd === 'install-statusline') {
    await runInstallStatusline(rest);
    return;
  }
  if (cmd === 'theme') {
    await runThemeCommand(rest);
    return;
  }
  if (cmd === 'config') {
    await runConfigCommand(rest);
    return;
  }
  if (cmd === 'update') {
    const paths = resolveHudPaths();
    const { checkForUpdates, performSelfUpdate } = await import('../lib/updater.mjs');
    const asJson = rest.includes('--json');
    const checkOnly = rest.includes('--check') || rest[0] === 'check';
    const force = rest.includes('--force');
    const res = checkOnly ? await checkForUpdates({ force: true, paths }) : await performSelfUpdate({ force, paths });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else if (!res.ok) {
      throw new Error(res.error || '检查或更新失败');
    } else if (checkOnly) {
      console.log(
        res.hasUpdate
          ? `[agy-hud] 发现新版本 v${res.latestVersion}（当前 v${res.currentVersion}），运行 agy-hud update 自动升级。`
          : `[agy-hud] 当前已是最新版本 v${res.currentVersion}`
      );
    } else {
      console.log(`[agy-hud] ${res.message || `已更新至 v${res.currentVersion}`}`);
    }
    if (res.ok === false) process.exit(1);
    return;
  }
  if (cmd === 'colab') {
    await runColabCommand(rest);
    return;
  }
  throw new Error(`未知命令：${cmd}（运行 agy-hud --help 查看用法）`);
}

main().catch((err) => {
  process.stderr.write(`[agy-hud] 错误：${err?.message || err}\n`);
  process.exit(1);
});
