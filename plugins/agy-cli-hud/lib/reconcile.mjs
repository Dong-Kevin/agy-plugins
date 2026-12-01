/**
 * Zero-server offline family / multi-device reconciliation for agy-cli-hud.
 *
 * Exports privacy-safe per-pool aggregates (zero conversation text, zero file paths,
 * zero session UUIDs, zero emails) and aligns 2+ reports against the same official
 * shared quota window (`resets_at` & local `day_key`).
 */

import { formatLocalDateKey } from './paths.mjs';
import { DEFAULT_WEEKLY_POOL_USD } from './snapshot.mjs';
import { formatTokensCompact, formatUsdCompact, formatWeeklyUsedPercent } from './statusline.mjs';

export const RECONCILE_SCHEMA = 'agy-hud-reconcile.v1';
const CYCLE_ALIGN_TOLERANCE_SEC = 3600;
const DEFAULT_DISAGREEMENT_PCT = 10;
const DEFAULT_DISAGREEMENT_WINDOW_SEC = 120;

function sanitizeLabel(raw, fallback = 'member') {
  const cleaned = String(raw || '')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .trim()
    .slice(0, 32);
  return cleaned || fallback;
}

function round1(n) {
  return Number(Number(n || 0).toFixed(1));
}

function round2(n) {
  return Number(Number(n || 0).toFixed(2));
}

function round4(n) {
  return Number(Number(n || 0).toFixed(4));
}

function extractWindowRecord(winObj) {
  if (!winObj || typeof winObj !== 'object') return null;
  const sr = winObj.since_reset && typeof winObj.since_reset === 'object' ? winObj.since_reset : null;
  return {
    resets_at: Number.isFinite(Number(winObj.resets_at)) ? Math.round(Number(winObj.resets_at)) : null,
    window_start_at: Number.isFinite(Number(winObj.window_start_at)) ? Math.round(Number(winObj.window_start_at)) : null,
    remaining_percent: winObj.remaining_percent != null && Number.isFinite(Number(winObj.remaining_percent))
      ? round1(Number(winObj.remaining_percent))
      : null,
    used_percent: winObj.used_percent != null && Number.isFinite(Number(winObj.used_percent))
      ? round1(Number(winObj.used_percent))
      : null,
    window_status: typeof winObj.window_status === 'string' ? winObj.window_status : null,
    local_tokens: sr ? Math.max(0, Math.round(Number(sr.tokens) || 0)) : 0,
    local_api_cost_usd: sr ? round4(Math.max(0, Number(sr.api_cost_usd) || 0)) : 0,
    local_turns: sr ? Math.max(0, Math.round(Number(sr.turns) || 0)) : 0
  };
}

/**
 * Builds a compact, strictly privacy-safe reconciliation export from a HUD snapshot.
 */
export function buildReconcileExport(snapshot, { label = null, nowMs = Date.now() } = {}) {
  const snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const effectiveNowMs = Number.isFinite(Number(nowMs)) && Number(nowMs) > 0 ? Math.round(Number(nowMs)) : Date.now();
  const dayKey = snap.quotas?.day_key || formatLocalDateKey(effectiveNowMs);
  const todayByPool = snap.rollups?.today_by_pool || {};

  const packTodayPool = (poolId) => {
    const src = todayByPool[poolId] || {};
    return {
      tokens: Math.max(0, Math.round(Number(src.tokens) || 0)),
      api_cost_usd: round4(Math.max(0, Number(src.api_cost_usd) || 0)),
      turns: Math.max(0, Math.round(Number(src.turns) || 0)),
      weekly_pool_usd_basis: Number(src.weekly_pool_usd_basis) > 0
        ? round2(Number(src.weekly_pool_usd_basis))
        : DEFAULT_WEEKLY_POOL_USD[poolId]
    };
  };

  const gToday = packTodayPool('gemini');
  const ngToday = packTodayPool('non_gemini');

  const packQuotaPool = (poolId) => {
    const q = snap.quotas?.[poolId] || {};
    const wk = q.weekly || {};
    return {
      five_hour: extractWindowRecord(q.five_hour),
      weekly: extractWindowRecord(wk),
      weekly_used_today_percent: wk.used_today_percent != null && Number.isFinite(Number(wk.used_today_percent))
        ? round1(Math.max(0, Number(wk.used_today_percent)))
        : null,
      weekly_reset_count_today: Math.max(0, Math.floor(Number(wk.reset_count_today) || 0)),
      weekly_baseline_complete: typeof wk.baseline_complete === 'boolean' ? wk.baseline_complete : null
    };
  };

  return {
    schema: RECONCILE_SCHEMA,
    exported_at: Math.floor(effectiveNowMs / 1000),
    day_key: dayKey,
    label: sanitizeLabel(label, 'member'),
    scope: snap.rollups?.scope === 'all' ? 'all' : 'cli_only',
    today_total: {
      tokens: Math.max(0, Math.round(Number(snap.rollups?.today?.tokens) || 0)),
      api_cost_usd: round4(Math.max(0, Number(snap.rollups?.today?.api_cost_usd) || 0)),
      turns: Math.max(0, Math.round(Number(snap.rollups?.today?.turns) || 0))
    },
    today_by_pool: {
      gemini: gToday,
      non_gemini: ngToday
    },
    pools: {
      gemini: packQuotaPool('gemini'),
      non_gemini: packQuotaPool('non_gemini')
    },
    pool_usd_basis: {
      gemini_weekly: gToday.weekly_pool_usd_basis,
      non_gemini_weekly: ngToday.weekly_pool_usd_basis
    }
  };
}

function validateReport(raw, idx) {
  if (!raw || typeof raw !== 'object' || raw.schema !== RECONCILE_SCHEMA) {
    throw new Error(`第 ${idx + 1} 份对账文件格式无效（缺少 schema: "${RECONCILE_SCHEMA}"）`);
  }
  return raw;
}

function detectQuotaDisagreements(reports, poolId, windowKey, thresholdPct, maxSkewSec) {
  const alerts = [];
  for (let i = 0; i < reports.length; i++) {
    for (let j = i + 1; j < reports.length; j++) {
      const a = reports[i];
      const b = reports[j];
      const wa = a.pools?.[poolId]?.[windowKey];
      const wb = b.pools?.[poolId]?.[windowKey];
      if (!wa || !wb) continue;
      if (wa.remaining_percent == null || wb.remaining_percent == null) continue;
      if (wa.resets_at == null || wb.resets_at == null) continue;
      if (Math.abs(wa.resets_at - wb.resets_at) > CYCLE_ALIGN_TOLERANCE_SEC) continue;
      const skew = Math.abs(Number(a.exported_at || 0) - Number(b.exported_at || 0));
      if (skew > maxSkewSec) continue;
      const diff = Math.abs(Number(wa.remaining_percent) - Number(wb.remaining_percent));
      if (diff > thresholdPct) {
        alerts.push({
          pool_id: poolId,
          window: windowKey,
          members: [a._label, b._label],
          remaining_percents: [wa.remaining_percent, wb.remaining_percent],
          diff_percent: round1(diff),
          export_skew_sec: skew
        });
      }
    }
  }
  return alerts;
}

function buildMemberShares(entries, sharedUsedPct, basisUsd) {
  const combinedUsd = round4(entries.reduce((acc, e) => acc + e.api_cost_usd, 0));
  const combinedTokens = entries.reduce((acc, e) => acc + e.tokens, 0);

  const members = entries.map((e) => {
    let sharePct = 0;
    if (combinedUsd > 0) {
      sharePct = round1((e.api_cost_usd / combinedUsd) * 100);
    } else if (combinedTokens > 0) {
      sharePct = round1((e.tokens / combinedTokens) * 100);
    }
    const estPoolPct = basisUsd > 0 ? round1((e.api_cost_usd / basisUsd) * 100) : null;
    const imputedPoolPct = (sharedUsedPct != null && (combinedUsd > 0 || combinedTokens > 0))
      ? round1((sharedUsedPct * sharePct) / 100)
      : null;
    return {
      label: e.label,
      scope: e.scope,
      aligned: e.aligned,
      tokens: e.tokens,
      turns: e.turns,
      api_cost_usd: e.api_cost_usd,
      share_percent: sharePct,
      est_pool_percent: estPoolPct,
      imputed_pool_percent: imputedPoolPct
    };
  });

  const expectedUsd = (sharedUsedPct != null && basisUsd > 0)
    ? round2((basisUsd * sharedUsedPct) / 100)
    : null;
  const unattributedGapUsd = expectedUsd != null
    ? round2(Math.max(0, expectedUsd - combinedUsd))
    : null;
  const gapRatioPct = (expectedUsd != null && expectedUsd > 0 && unattributedGapUsd != null)
    ? round1((unattributedGapUsd / expectedUsd) * 100)
    : null;
  const notableGap = Boolean(
    unattributedGapUsd != null &&
    gapRatioPct != null &&
    unattributedGapUsd >= 5 &&
    gapRatioPct >= 30
  );

  return {
    combined_tokens: combinedTokens,
    combined_api_cost_usd: combinedUsd,
    shared_used_percent: sharedUsedPct,
    weekly_pool_usd_basis: basisUsd,
    expected_usd_at_basis: expectedUsd,
    unattributed_gap_usd: unattributedGapUsd,
    gap_ratio_percent: gapRatioPct,
    notable_gap: notableGap,
    members
  };
}

/**
 * Reconciles 2+ exported reports offline by aligning `day_key` and weekly `resets_at`.
 */
export function reconcileReports(
  rawReports,
  {
    nowMs = Date.now(),
    disagreementThresholdPct = DEFAULT_DISAGREEMENT_PCT,
    disagreementWindowSec = DEFAULT_DISAGREEMENT_WINDOW_SEC
  } = {}
) {
  if (!Array.isArray(rawReports) || rawReports.length < 2) {
    throw new Error('至少需要 2 份对账报告（例如本机快照 + 1 份同事导出的 JSON）');
  }

  const usedLabels = new Map();
  const reports = rawReports.map((raw, idx) => {
    const valid = validateReport(raw, idx);
    const base = sanitizeLabel(valid.label, `member-${idx + 1}`);
    const count = (usedLabels.get(base) || 0) + 1;
    usedLabels.set(base, count);
    return {
      ...valid,
      _label: count === 1 ? base : `${base}#${count}`
    };
  });

  const dayKeys = reports.map((r) => String(r.day_key || '')).filter(Boolean).sort();
  const targetDayKey = dayKeys.length ? dayKeys[dayKeys.length - 1] : formatLocalDateKey(nowMs);
  const warnings = [];
  const disagreements = [];

  for (const r of reports) {
    if (r.day_key && r.day_key !== targetDayKey) {
      warnings.push(`${r._label} 的日期为 ${r.day_key}（主对账日 ${targetDayKey}），今日汇总已标记未对齐`);
    }
  }

  const pools = {};
  for (const poolId of ['gemini', 'non_gemini']) {
    const basisKey = poolId === 'gemini' ? 'gemini_weekly' : 'non_gemini_weekly';
    const bases = reports
      .map((r) => Number(r.pool_usd_basis?.[basisKey] || r.today_by_pool?.[poolId]?.weekly_pool_usd_basis || 0))
      .filter((v) => Number.isFinite(v) && v >= 1);
    const basisUsd = bases.length ? round2(bases[0]) : DEFAULT_WEEKLY_POOL_USD[poolId];

    disagreements.push(
      ...detectQuotaDisagreements(reports, poolId, 'five_hour', disagreementThresholdPct, disagreementWindowSec),
      ...detectQuotaDisagreements(reports, poolId, 'weekly', disagreementThresholdPct, disagreementWindowSec)
    );

    // 1) Today reconciliation (same day_key)
    const todayEntries = reports.map((r) => {
      const aligned = !r.day_key || r.day_key === targetDayKey;
      const p = r.today_by_pool?.[poolId] || {};
      return {
        label: r._label,
        scope: r.scope || 'cli_only',
        aligned,
        tokens: aligned ? Math.max(0, Math.round(Number(p.tokens) || 0)) : 0,
        turns: aligned ? Math.max(0, Math.round(Number(p.turns) || 0)) : 0,
        api_cost_usd: aligned ? round4(Math.max(0, Number(p.api_cost_usd) || 0)) : 0
      };
    });
    const todaySharedVals = reports
      .filter((r) => !r.day_key || r.day_key === targetDayKey)
      .map((r) => r.pools?.[poolId]?.weekly_used_today_percent)
      .filter((v) => v != null && Number.isFinite(Number(v)))
      .map((v) => Number(v));
    const todaySharedPct = todaySharedVals.length ? round1(Math.max(...todaySharedVals)) : null;

    // 2) Current weekly cycle reconciliation (aligned by latest weekly resets_at)
    const weeklyResetVals = reports
      .map((r) => r.pools?.[poolId]?.weekly?.resets_at)
      .filter((v) => v != null && Number.isFinite(Number(v)))
      .map((v) => Number(v));
    const targetWeeklyReset = weeklyResetVals.length ? Math.max(...weeklyResetVals) : null;

    const weeklyEntries = reports.map((r) => {
      const wk = r.pools?.[poolId]?.weekly || null;
      const aligned = targetWeeklyReset == null
        ? Boolean(wk)
        : Boolean(wk && wk.resets_at != null && Math.abs(wk.resets_at - targetWeeklyReset) <= CYCLE_ALIGN_TOLERANCE_SEC);
      return {
        label: r._label,
        scope: r.scope || 'cli_only',
        aligned,
        tokens: aligned && wk ? Math.max(0, Math.round(Number(wk.local_tokens) || 0)) : 0,
        turns: aligned && wk ? Math.max(0, Math.round(Number(wk.local_turns) || 0)) : 0,
        api_cost_usd: aligned && wk ? round4(Math.max(0, Number(wk.local_api_cost_usd) || 0)) : 0
      };
    });
    const alignedWeeklyRem = reports
      .map((r) => r.pools?.[poolId]?.weekly)
      .filter((wk) => {
        if (!wk || wk.remaining_percent == null) return false;
        if (targetWeeklyReset == null) return true;
        return wk.resets_at != null && Math.abs(wk.resets_at - targetWeeklyReset) <= CYCLE_ALIGN_TOLERANCE_SEC;
      })
      .map((wk) => Number(wk.remaining_percent));
    const weeklySharedUsedPct = alignedWeeklyRem.length
      ? round1(Math.max(0, 100 - Math.min(...alignedWeeklyRem)))
      : null;

    pools[poolId] = {
      label: poolId === 'gemini' ? 'Gemini' : '非Gemini',
      weekly_resets_at: targetWeeklyReset,
      today: buildMemberShares(todayEntries, todaySharedPct, basisUsd),
      weekly_cycle: buildMemberShares(weeklyEntries, weeklySharedUsedPct, basisUsd)
    };
  }

  return {
    schema: 'agy-hud-reconcile-report.v1',
    generated_at: Math.floor(nowMs / 1000),
    day_key: targetDayKey,
    member_count: reports.length,
    members: reports.map((r) => ({ label: r._label, scope: r.scope || 'cli_only', day_key: r.day_key || null, exported_at: r.exported_at || null })),
    disagreements,
    warnings,
    pools
  };
}

export function formatReconcileReport(report) {
  const lines = [];
  lines.push(`=== AGY CLI HUD 离线共享池对账 (${report.day_key} · ${report.member_count} 位成员) ===`);
  if (report.disagreements?.length) {
    for (const d of report.disagreements) {
      lines.push(
        `[WARN] 共享读数冲突 [${d.pool_id}/${d.window}]: ${d.members[0]} (${d.remaining_percents[0]}%) vs ${d.members[1]} (${d.remaining_percents[1]}%)，差值 ${d.diff_percent}%（相差 ${d.export_skew_sec}s）`
      );
    }
  }
  for (const w of report.warnings || []) {
    lines.push(`[WARN] ${w}`);
  }

  for (const poolId of ['gemini', 'non_gemini']) {
    const p = report.pools?.[poolId];
    if (!p) continue;
    const t = p.today;
    const sharedTodayStr = t.shared_used_percent != null
      ? `共享池今日周耗 ${formatWeeklyUsedPercent(t.shared_used_percent)}`
      : '共享池今日周耗未知';
    const gapTodayStr = t.notable_gap
      ? ` | 未归因缺口约 ${formatUsdCompact(t.unattributed_gap_usd)} (${t.gap_ratio_percent}%，可能含桌面端/其他设备/未纳入成员)`
      : (t.unattributed_gap_usd != null && t.unattributed_gap_usd > 0
          ? ` | 参考差额 ${formatUsdCompact(t.unattributed_gap_usd)}`
          : '');
    lines.push(`\n[${p.label} · 今日对账] ${sharedTodayStr} | 合计 ${formatTokensCompact(t.combined_tokens)} (${formatUsdCompact(t.combined_api_cost_usd)})${gapTodayStr}`);
    for (const m of t.members) {
      const imputed = m.imputed_pool_percent != null ? ` | 按占比分摊约 ${formatWeeklyUsedPercent(m.imputed_pool_percent)}` : '';
      const est = m.est_pool_percent != null ? ` (按 $${t.weekly_pool_usd_basis}/周估 ${formatWeeklyUsedPercent(m.est_pool_percent)})` : '';
      const scopeTag = m.scope === 'all' ? 'CLI+Desktop' : '仅CLI';
      const misTag = m.aligned ? '' : ' [日期未对齐]';
      lines.push(`  - ${m.label} (${scopeTag})${misTag}: ${formatTokensCompact(m.tokens)} · ${formatUsdCompact(m.api_cost_usd)} · 占比 ${m.share_percent}%${imputed}${est}`);
    }

    const wk = p.weekly_cycle;
    const sharedWkStr = wk.shared_used_percent != null
      ? `共享池本周期已用 ${formatWeeklyUsedPercent(wk.shared_used_percent)}`
      : '共享池本周期未知';
    const gapWkStr = wk.notable_gap
      ? ` | 未归因缺口约 ${formatUsdCompact(wk.unattributed_gap_usd)} (${wk.gap_ratio_percent}%)`
      : '';
    lines.push(`[${p.label} · 本周重置周期对账] ${sharedWkStr} | 合计 ${formatTokensCompact(wk.combined_tokens)} (${formatUsdCompact(wk.combined_api_cost_usd)})${gapWkStr}`);
    for (const m of wk.members) {
      const imputed = m.imputed_pool_percent != null ? ` | 按占比分摊约 ${formatWeeklyUsedPercent(m.imputed_pool_percent)}` : '';
      const misTag = m.aligned ? '' : ' [重置周期未对齐]';
      lines.push(`  - ${m.label}${misTag}: ${formatTokensCompact(m.tokens)} · ${formatUsdCompact(m.api_cost_usd)} · 占比 ${m.share_percent}%${imputed}`);
    }
  }

  lines.push('\n说明: 分摊占比按各方本地 API 等效美元精确计算；整池基准美元仅作缺口参考，官方扣费权重可能随模型与档位变化。');
  return lines.join('\n');
}
