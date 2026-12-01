/**
 * Compliant official `agy -p /usage --output-format json` read-only background probe.
 *
 * Strictly zero private APIs, zero Keychain access, zero CDP, zero host config mutation.
 * Protected by:
 * - AGY_HUD_NESTED=1 recursion guard
 * - AGY_CLI_DISABLE_AUTO_UPDATE=true to prevent background updater popups
 * - Exclusive O_CREAT|O_EXCL lock (`usage_probe.lock`) with stale PID reclamation
 * - Active/idle cooldown + exponential failure backoff (60s -> 10m)
 */

import { execFileSync, spawn } from 'node:child_process';
import { closeSync, existsSync, openSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { ensurePrivateDir, readJsonSafe, resolveHomeDir, resolveHudPaths, writeJsonAtomic } from './paths.mjs';
import { normalizeAgyQuotaMap, updateWeeklyQuotaLedger } from './quota.mjs';

const PROBE_LOCK_STALE_MS = 45_000;
const ACTIVE_COOLDOWN_MS = 60_000;
const IDLE_COOLDOWN_MS = 300_000;
const MAX_BACKOFF_MS = 600_000;
const LIVE_FRESH_ACTIVE_SEC = 300;
const LIVE_FRESH_IDLE_SEC = 900;
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function findAgyBinary({ env = process.env, platform = process.platform } = {}) {
  const explicit = String(env.AGY_CLI_BIN || '').trim();
  if (explicit) {
    return existsSync(explicit) ? explicit : null;
  }
  const names = platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy.bat', 'agy'] : ['agy'];
  const pathDirs = String(env.PATH || '').split(delimiter).filter(Boolean);
  const home = resolveHomeDir();
  const extraDirs = platform === 'win32'
    ? [
        join(home, 'AppData', 'Local', 'Programs', 'agy'),
        join(home, 'AppData', 'Local', 'Antigravity', 'bin'),
        join(home, '.local', 'bin')
      ]
    : [
        join(home, '.local', 'bin'),
        '/opt/homebrew/bin',
        '/usr/local/bin',
        '/usr/bin'
      ];
  const seen = new Set();
  for (const dir of [...pathDirs, ...extraDirs]) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    for (const name of names) {
      const full = join(dir, name);
      try {
        if (existsSync(full) && statSync(full).isFile()) return full;
      } catch {}
    }
  }
  return null;
}

function normalizeResetField(rawVal, nowSec, remainingFraction) {
  if (rawVal == null || rawVal === '') return null;
  if (typeof rawVal === 'number' && Number.isFinite(rawVal)) {
    const sec = rawVal > 1e12 ? Math.floor(rawVal / 1000) : Math.floor(rawVal);
    if (sec <= 86_400) return null; // epoch-0 sentinel
    if (sec <= nowSec - 60 && remainingFraction != null && remainingFraction < 0.999) return null;
    return sec;
  }
  const s = String(rawVal).trim();
  if (!s || /^0001-01-01|^1970-01-01T00:00:00/.test(s)) return null;
  const parsedMs = Date.parse(s);
  if (!Number.isFinite(parsedMs) || parsedMs <= 86_400_000) return null;
  const sec = Math.floor(parsedMs / 1000);
  if (sec <= nowSec - 60 && remainingFraction != null && remainingFraction < 0.999) return null;
  return sec;
}

function mapBucketEntry(rawKey, rawVal, nowSec) {
  if (!rawVal || typeof rawVal !== 'object') return null;
  let frac = null;
  if (typeof rawVal.remaining_fraction === 'number' && Number.isFinite(rawVal.remaining_fraction)) {
    frac = rawVal.remaining_fraction;
  } else if (typeof rawVal.remainingFraction === 'number' && Number.isFinite(rawVal.remainingFraction)) {
    frac = rawVal.remainingFraction;
  } else if (typeof rawVal.remaining_percent === 'number' && Number.isFinite(rawVal.remaining_percent)) {
    frac = rawVal.remaining_percent / 100;
  } else if (typeof rawVal.remaining === 'number' && Number.isFinite(rawVal.remaining)) {
    frac = rawVal.remaining > 1 ? rawVal.remaining / 100 : rawVal.remaining;
  }
  if (frac == null || !Number.isFinite(frac)) return null;
  const clampedFrac = Math.max(0, Math.min(1, frac));
  const rawReset = rawVal.resets_at ?? rawVal.reset_time ?? rawVal.resetTime ?? rawVal.reset_at ?? null;
  const resetsAt = normalizeResetField(rawReset, nowSec, clampedFrac);
  const k = String(rawKey || rawVal.bucket || rawVal.name || rawVal.id || '').trim();
  if (!k) return null;
  const low = k.toLowerCase();
  const isWeekly = /week|7d|wtu/.test(low);
  const is5h = /5h|5_hour|five_hour|short/.test(low);
  const is3p = /3p|claude|anthropic|third|non[-_]?gemini|openai|gpt/.test(low);
  const isGem = /gemini|google|orchestrator|argon|carbon|neon|hydrogen/.test(low);
  let canonical = k;
  if (is3p && isWeekly) canonical = '3p-weekly';
  else if (is3p && is5h) canonical = '3p-5h';
  else if (isGem && isWeekly) canonical = 'gemini-weekly';
  else if (isGem && is5h) canonical = 'gemini-5h';
  return [canonical, { remaining_fraction: clampedFrac, resets_at: resetsAt }];
}

function extractRawQuotaObject(doc) {
  if (!doc || typeof doc !== 'object') return null;
  if (doc.quota && typeof doc.quota === 'object') return doc.quota;
  if (doc.quotas && typeof doc.quotas === 'object') return doc.quotas;
  if (doc.buckets && typeof doc.buckets === 'object') return doc.buckets;
  if (doc.usage && typeof doc.usage === 'object') {
    if (doc.usage.quota && typeof doc.usage.quota === 'object') return doc.usage.quota;
    if (doc.usage.buckets && typeof doc.usage.buckets === 'object') return doc.usage.buckets;
    return doc.usage;
  }
  return doc;
}

/**
 * Parses JSON output emitted by official `agy -p /usage --output-format json`.
 */
export function parseOfficialUsageOutput(rawText, { nowMs = Date.now() } = {}) {
  if (!rawText || typeof rawText !== 'string') return null;
  const stripped = rawText.replace(ANSI_ESCAPE_RE, '').replace(/^\uFEFF/, '').trim();
  if (!stripped) return null;

  let doc = null;
  try {
    doc = JSON.parse(stripped);
  } catch {
    const start = stripped.indexOf('{');
    const end = stripped.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        doc = JSON.parse(stripped.slice(start, end + 1));
      } catch {
        return null;
      }
    }
  }
  if (!doc || typeof doc !== 'object') return null;

  const container = extractRawQuotaObject(doc);
  if (!container) return null;

  const nowSec = Math.floor(nowMs / 1000);
  const mapped = {};
  if (Array.isArray(container)) {
    for (const item of container) {
      const pair = mapBucketEntry(item?.id || item?.bucket || item?.name, item, nowSec);
      if (pair) {
        const [k, v] = pair;
        if (!mapped[k] || v.remaining_fraction < mapped[k].remaining_fraction) {
          mapped[k] = v;
        }
      }
    }
  } else if (typeof container === 'object') {
    for (const [k, v] of Object.entries(container)) {
      if (v && typeof v === 'object') {
        const pair = mapBucketEntry(k, v, nowSec);
        if (pair) {
          const [ck, cv] = pair;
          if (!mapped[ck] || cv.remaining_fraction < mapped[ck].remaining_fraction) {
            mapped[ck] = cv;
          }
        }
      }
    }
  }

  if (Object.keys(mapped).length === 0) return null;
  const normalized = normalizeAgyQuotaMap(mapped, { source: 'agy_usage_cli', stale: false, nowMs });
  return normalized.pools.length ? normalized : null;
}

function tryAcquireProbeLock(lockPath, nowMs = Date.now()) {
  const token = `${process.pid}-${nowMs}-${Math.random().toString(16).slice(2, 8)}`;
  try {
    ensurePrivateDir(dirname(lockPath));
  } catch {
    return { acquired: false, token: null };
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, ts: nowMs, token }), null, 'utf8');
      } finally {
        closeSync(fd);
      }
      return { acquired: true, token };
    } catch (err) {
      if (err?.code !== 'EEXIST') return { acquired: false, token: null };
      const existing = readJsonSafe(lockPath, null);
      const ageMs = existing?.ts ? (nowMs - Number(existing.ts)) : Infinity;
      const alive = existing?.pid ? isPidAlive(Number(existing.pid)) : false;
      if (alive && Number.isFinite(ageMs) && ageMs >= 0 && ageMs < PROBE_LOCK_STALE_MS) {
        return { acquired: false, token: null };
      }
      try { unlinkSync(lockPath); } catch {}
    }
  }
  return { acquired: false, token: null };
}

function releaseProbeLock(lockPath, token) {
  try {
    const existing = readJsonSafe(lockPath, null);
    if (existing && existing.token === token && existsSync(lockPath)) {
      unlinkSync(lockPath);
    }
  } catch {}
}

export function shouldTriggerUsageProbe(
  paths = resolveHudPaths(),
  { liveQuotas = null, liveObservedAtSec = null, nowMs = Date.now(), isActive = true, force = false } = {}
) {
  if (process.env.AGY_HUD_NESTED === '1' || process.env.AGY_HUD_DISABLE_USAGE_PROBE === '1') {
    return false;
  }
  if (force) return true;

  const nowSec = Math.floor(nowMs / 1000);
  const freshLimitSec = isActive ? LIVE_FRESH_ACTIVE_SEC : LIVE_FRESH_IDLE_SEC;
  if (
    liveQuotas?.pools?.length &&
    liveObservedAtSec != null &&
    Number.isFinite(Number(liveObservedAtSec)) &&
    (nowSec - Number(liveObservedAtSec)) < freshLimitSec
  ) {
    return false;
  }

  const prev = readJsonSafe(paths.usageProbePath, null);
  if (prev && typeof prev === 'object') {
    const lastAttemptMs = Number(prev.last_attempt_ms || prev.probed_at_ms || 0);
    const elapsedMs = nowMs - lastAttemptMs;
    const failCount = Math.max(0, Math.floor(Number(prev.fail_count) || 0));
    if (failCount > 0) {
      const backoffMs = Math.min(MAX_BACKOFF_MS, ACTIVE_COOLDOWN_MS * (2 ** Math.min(failCount - 1, 4)));
      if (elapsedMs >= 0 && elapsedMs < backoffMs) return false;
    } else {
      const cooldownMs = isActive ? ACTIVE_COOLDOWN_MS : IDLE_COOLDOWN_MS;
      if (elapsedMs >= 0 && elapsedMs < cooldownMs) return false;
    }
  }
  return true;
}

export function runUsageProbeOnce(
  paths = resolveHudPaths(),
  { nowMs = Date.now(), force = false, timeoutMs = 15_000, agyBin = null } = {}
) {
  if (process.env.AGY_HUD_NESTED === '1') {
    return { ok: false, skipped: true, reason: 'nested_guard' };
  }
  if (!force && !shouldTriggerUsageProbe(paths, { nowMs, isActive: true, force: false })) {
    return { ok: true, skipped: true, reason: 'cooldown' };
  }

  const bin = agyBin || findAgyBinary();
  if (!bin) {
    return { ok: false, skipped: true, reason: 'agy_not_found' };
  }

  const lock = tryAcquireProbeLock(paths.usageProbeLockPath, nowMs);
  if (!lock.acquired) {
    return { ok: true, skipped: true, reason: 'lock_held' };
  }

  const prev = readJsonSafe(paths.usageProbePath, null);
  const nowSec = Math.floor(nowMs / 1000);
  try {
    const raw = execFileSync(bin, ['-p', '/usage', '--output-format', 'json'], {
      encoding: 'utf8',
      timeout: Math.max(2000, Number(timeoutMs) || 15_000),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: {
        ...process.env,
        AGY_HUD_NESTED: '1',
        AGY_CLI_DISABLE_AUTO_UPDATE: 'true'
      }
    });
    const parsed = parseOfficialUsageOutput(raw, { nowMs });
    if (!parsed || !parsed.pools.length) {
      const nextFails = Math.max(0, Number(prev?.fail_count) || 0) + 1;
      const errRecord = {
        version: 1,
        ok: false,
        last_attempt_ms: nowMs,
        fail_count: nextFails,
        last_error: 'empty_or_unparseable_usage_output',
        probed_at: prev?.probed_at ?? null,
        probed_at_ms: prev?.probed_at_ms ?? null,
        pools: Array.isArray(prev?.pools) ? prev.pools : []
      };
      writeJsonAtomic(paths.usageProbePath, errRecord, { mode: 0o600, pretty: false });
      return { ok: false, error: errRecord.last_error };
    }

    const record = {
      version: 1,
      ok: true,
      source: 'agy_usage_cli',
      probed_at: nowSec,
      probed_at_ms: nowMs,
      last_attempt_ms: nowMs,
      fail_count: 0,
      last_error: null,
      pools: parsed.pools
    };
    writeJsonAtomic(paths.usageProbePath, record, { mode: 0o600, pretty: false });

    const ledger = readJsonSafe(paths.quotaLedgerPath, null);
    const updated = updateWeeklyQuotaLedger(ledger, parsed.pools, { nowMs, onlyIfNewer: true });
    if (updated.changed && updated.ledger) {
      writeJsonAtomic(paths.quotaLedgerPath, updated.ledger, { mode: 0o600, pretty: false });
    }
    return { ok: true, probed_at: nowSec, pools: parsed.pools };
  } catch (err) {
    const nextFails = Math.max(0, Number(prev?.fail_count) || 0) + 1;
    const msg = String(err?.message || err || 'probe_failed').slice(0, 200);
    const errRecord = {
      version: 1,
      ok: false,
      last_attempt_ms: nowMs,
      fail_count: nextFails,
      last_error: msg,
      probed_at: prev?.probed_at ?? null,
      probed_at_ms: prev?.probed_at_ms ?? null,
      pools: Array.isArray(prev?.pools) ? prev.pools : []
    };
    try {
      writeJsonAtomic(paths.usageProbePath, errRecord, { mode: 0o600, pretty: false });
    } catch {}
    return { ok: false, error: msg };
  } finally {
    releaseProbeLock(paths.usageProbeLockPath, lock.token);
  }
}

export function maybeSpawnBackgroundUsageProbe(selfPath, paths = resolveHudPaths(), options = {}) {
  if (process.env.AGY_HUD_NO_BG_SYNC === '1') return false;
  if (!shouldTriggerUsageProbe(paths, options)) return false;
  try {
    const child = spawn(process.execPath, [selfPath, 'usage-probe', '--quiet'], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function mergeWindowPair(aRem, aReset, aObsSec, bRem, bReset, bObsSec) {
  const aValid = aRem != null && Number.isFinite(Number(aRem));
  const bValid = bRem != null && Number.isFinite(Number(bRem));
  if (!aValid && !bValid) return { rem: null, reset: null };
  if (aValid && !bValid) return { rem: Number(aRem), reset: aReset ?? null };
  if (!aValid && bValid) return { rem: Number(bRem), reset: bReset ?? null };

  // Prefer newer reset cycle (>60s drift)
  if (aReset != null && bReset != null && Math.abs(aReset - bReset) > 60) {
    return bReset > aReset
      ? { rem: Number(bRem), reset: bReset }
      : { rem: Number(aRem), reset: aReset };
  }
  // Within same cycle: if observed within 120s of each other, take lower remaining (conservative)
  if (Math.abs((aObsSec || 0) - (bObsSec || 0)) <= 120) {
    return Number(bRem) < Number(aRem)
      ? { rem: Number(bRem), reset: bReset ?? aReset ?? null }
      : { rem: Number(aRem), reset: aReset ?? bReset ?? null };
  }
  // Otherwise prefer the fresher observation
  return (bObsSec || 0) > (aObsSec || 0)
    ? { rem: Number(bRem), reset: bReset ?? aReset ?? null }
    : { rem: Number(aRem), reset: aReset ?? bReset ?? null };
}

/**
 * Merges live stdin quotas with cached `usage_probe.v1.json` pools.
 */
export function mergeLiveAndProbeQuotas(liveQuotas, liveObsSec, probeDoc, { nowMs = Date.now() } = {}) {
  const nowSec = Math.floor(nowMs / 1000);
  const hasLive = Boolean(liveQuotas?.pools?.length);
  const probePools = Array.isArray(probeDoc?.pools) ? probeDoc.pools : [];
  const probeObsSec = Number(probeDoc?.probed_at || 0);
  const probeValid = probePools.length > 0 && probeObsSec > 0 && (nowSec - probeObsSec) <= 3600;

  if (!hasLive && !probeValid) return null;
  if (!hasLive && probeValid) {
    return {
      source: 'agy_usage_cli',
      stale: (nowSec - probeObsSec) > 300,
      observed_at: probeObsSec,
      pools: probePools
    };
  }
  if (hasLive && !probeValid) {
    return {
      source: liveQuotas.source || 'agy_statusline',
      stale: liveObsSec ? (nowSec - liveObsSec) > 300 : Boolean(liveQuotas.stale),
      observed_at: liveObsSec || nowSec,
      pools: liveQuotas.pools
    };
  }

  const byId = new Map();
  for (const p of liveQuotas.pools) {
    if (p?.id) byId.set(p.id, { live: p, probe: null });
  }
  for (const p of probePools) {
    if (!p?.id) continue;
    const entry = byId.get(p.id) || { live: null, probe: null };
    entry.probe = p;
    byId.set(p.id, entry);
  }

  const mergedPools = [];
  for (const id of ['gemini', 'non_gemini']) {
    const pair = byId.get(id);
    if (!pair) continue;
    const lp = pair.live || {};
    const pp = pair.probe || {};
    const w5 = mergeWindowPair(
      lp.five_hour_remaining_percent,
      lp.five_hour_resets_at,
      liveObsSec,
      pp.five_hour_remaining_percent,
      pp.five_hour_resets_at,
      probeObsSec
    );
    const ww = mergeWindowPair(
      lp.weekly_remaining_percent,
      lp.weekly_resets_at,
      liveObsSec,
      pp.weekly_remaining_percent,
      pp.weekly_resets_at,
      probeObsSec
    );
    mergedPools.push({
      id,
      label: lp.label || pp.label || (id === 'gemini' ? 'Gemini' : '非Gemini'),
      five_hour_remaining_percent: w5.rem,
      five_hour_resets_at: w5.reset,
      weekly_remaining_percent: ww.rem,
      weekly_resets_at: ww.reset
    });
  }

  const latestObs = Math.max(liveObsSec || 0, probeObsSec || 0);
  const probeWonFreshness = probeObsSec > (liveObsSec || 0);
  return {
    source: probeWonFreshness ? 'agy_usage_cli' : (liveQuotas.source || 'agy_statusline'),
    stale: latestObs > 0 ? (nowSec - latestObs) > 300 : false,
    observed_at: latestObs,
    pools: mergedPools
  };
}
