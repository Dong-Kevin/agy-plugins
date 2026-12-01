#!/usr/bin/env node
/**
 * Self-contained verification suite for plugins/agy-cli-hud.
 * Covers incremental JSONL rollup, step deduplication, dual-pool quotas,
 * 1/2/3-line statusLine rendering, Solo bridge chaining, mock Colab API,
 * compliance (zero CDP), and isolated install/uninstall.
 */

import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

import {
  clearColabToken,
  getValidColabAccessToken,
  importClientSecretFile,
  refreshColabStatus,
  releaseColabRuntime,
  saveColabToken
} from '../lib/colab.mjs';
import {
  aggregateUsageSince,
  buildSessionMetricsFromIncremental,
  runIncrementalSync,
  scanTranscriptFileIncremental
} from '../lib/incremental.mjs';
import { readJsonSafe, resolveHudPaths } from '../lib/paths.mjs';
import { classifyModelQuotaPool } from '../lib/pricing.mjs';
import {
  applyWeeklyPoolObservation,
  extractHostCacheObservations,
  FIVE_HOUR_WINDOW_SEC,
  normalizeAgyQuotaMap,
  normalizeHostCacheQuotas,
  resolveQuotaWindowAnchor,
  updateWeeklyQuotaLedger,
  WEEKLY_WINDOW_SEC
} from '../lib/quota.mjs';
import { buildReconcileExport, formatReconcileReport, RECONCILE_SCHEMA, reconcileReports } from '../lib/reconcile.mjs';
import { composeSnapshot, loadHudConfig, saveHudConfig } from '../lib/snapshot.mjs';
import {
  decodeGenMetadataTimingRow,
  enrichSessionsWithSqliteTiming,
  isSqliteAvailable,
  supportsSqliteImmutable
} from '../lib/sqlite_timing.mjs';
import { configureAgyStatusLine, measureDisplayWidth, renderStatusLine } from '../lib/statusline.mjs';
import { hexToAnsi256, hexToAnsiFg, THEME_NAMES, THEMES } from '../lib/themes.mjs';
import { compareSemver, extractZipBuffer, parseSemver } from '../lib/updater.mjs';
import {
  mergeLiveAndProbeQuotas,
  parseOfficialUsageOutput,
  runUsageProbeOnce,
  shouldTriggerUsageProbe
} from '../lib/usage_probe.mjs';
import { formatDoctorReport, redactHomePath, runDoctor } from '../lib/doctor.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..');
const BIN_PATH = join(PLUGIN_ROOT, 'bin', 'agy-hud.mjs');

// Ensure isolated AGY_HUD_HOME tests never leak into host-injected CLI/Desktop home env vars
delete process.env.CLI_AGENTS_AGY_HOME;
delete process.env.AGY_CLI_HOME;
delete process.env.AGY_DESKTOP_HOME;
delete process.env.AGY_HUD_DATA_DIR;

function pass(msg) {
  console.log(`[PASS] ${msg}`);
}

function stripAnsi(s) {
  return String(s).replace(/\x1b\[[0-9;]*m/g, '');
}

function testZeroCdpCompliance() {
  for (const rel of [
    'bin/agy-hud.mjs',
    'lib/paths.mjs',
    'lib/pricing.mjs',
    'lib/quota.mjs',
    'lib/incremental.mjs',
    'lib/sqlite_timing.mjs',
    'lib/colab.mjs',
    'lib/snapshot.mjs',
    'lib/themes.mjs',
    'lib/statusline.mjs',
    'lib/updater.mjs',
    'lib/reconcile.mjs',
    'lib/usage_probe.mjs',
    'lib/doctor.mjs'
  ]) {
    const src = readFileSync(join(PLUGIN_ROOT, rel), 'utf8');
    assert.ok(!/DevToolsActivePort/i.test(src), `${rel} must never touch DevToolsActivePort / CDP`);
    assert.ok(!/app\.asar/i.test(src), `${rel} must never touch app.asar`);
    assert.ok(!/config\/config\.json/i.test(src), `${rel} must never modify host config.json`);
    assert.ok(!/X-Colab-Client-Agent/i.test(src), `${rel} must never spoof X-Colab-Client-Agent`);
    assert.ok(!/X-Colab-Tunnel/i.test(src), `${rel} must never spoof X-Colab-Tunnel`);
    assert.ok(!/tun\/m\/ccu-info/i.test(src), `${rel} must never call private tun/m/ccu-info endpoint`);
    assert.ok(!/keepAliveColabRuntime|tryAcquireColabRuntimeOnce/i.test(src), `${rel} must not contain auto-keepalive or GPU acquisition logic`);
    assert.ok(!/POST['"],\s*['"]\/v1beta\/runtimes/i.test(src), `${rel} must not POST /v1beta/runtimes for GPU sniping`);
    assert.ok(!/daily-cloudcode-pa\.googleapis\.com/i.test(src), `${rel} must never call unofficial cloudcode internal endpoint`);
    assert.ok(!/\/usr\/bin\/security\b|cmdkey\b|secret-tool\b/i.test(src), `${rel} must never access OS Keychain / Credential Manager`);
  }
  const binSrc = readFileSync(BIN_PATH, 'utf8');
  for (const lazyMod of ['reconcile.mjs', 'usage_probe.mjs', 'doctor.mjs']) {
    assert.ok(
      !new RegExp(`^import\\s+.*${lazyMod.replace('.', '\\.')}`, 'm').test(binSrc),
      `bin/agy-hud.mjs must dynamically import ${lazyMod} so hot path stays minimal`
    );
  }
  pass('Compliance gate: zero CDP, zero host config mutation, zero app.asar access & zero high-risk Colab logic');
}

function testIncrementalJsonlAndRollup() {
  const work = mkdtempSync(join(tmpdir(), 'agy-hud-inc-'));
  const prevHome = process.env.AGY_HUD_HOME;
  process.env.AGY_HUD_HOME = work;
  try {
    const paths = resolveHudPaths();
    const convA = '11111111-2222-3333-4444-555555555555';
    const txDir = join(paths.cliBrainDir, convA, '.system_generated', 'logs');
    mkdirSync(txDir, { recursive: true });
    const txFile = join(txDir, 'transcript.jsonl');

    const now = new Date('2026-11-26T10:10:00Z');
    const lines1 = [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: '2026-11-26T10:00:00Z', content: 'hi' }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'RUNNING',
        created_at: '2026-11-26T10:00:05Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 10000,
        cache_read_tokens: 40000,
        output_tokens: 500
      }),
      // Same step_index=2 finalized -> must replace, never double count!
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-26T10:00:10Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 10000,
        cache_read_tokens: 90000,
        output_tokens: 1000
      })
    ];
    writeFileSync(txFile, `${lines1.join('\n')}\n`, 'utf8');

    const res1 = runIncrementalSync({ scope: 'cli_only', paths, now });
    assert.equal(res1.changed, true);
    assert.equal(res1.rollups.today.tokens, 101000);
    assert.equal(res1.rollups.today.turns, 1);
    assert.equal(res1.rollups.today.cache_hit_percent, 90.0);
    assert.equal(res1.rollups.today.sessions, 1);
    assert.equal(res1.rollups.month.active_days, 1);
    assert.equal(res1.rollups.month.last_7d_tokens.length, 7);
    assert.equal(res1.rollups.month.last_7d_tokens[6], 101000);

    // Second run with no changes must skip reading
    const resNoop = runIncrementalSync({ scope: 'cli_only', paths, now });
    assert.equal(resNoop.changed, false);

    // Append second turn incrementally
    appendFileSync(
      txFile,
      `${JSON.stringify({
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-26T10:00:30Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 20000,
        cache_read_tokens: 80000,
        output_tokens: 2000
      })}\n`,
      'utf8'
    );
    const res2 = runIncrementalSync({ scope: 'cli_only', paths, now });
    assert.equal(res2.changed, true);
    assert.equal(res2.rollups.today.turns, 2);
    assert.equal(res2.rollups.today.tokens, 203000);
    assert.equal(res2.rollups.today.cache_hit_percent, 85.0);
    assert.ok(res2.rollups.today.api_cost_usd > 0);
    assert.ok(res2.rollups.today.cache_saved_usd > 0);

    const sessMetrics = buildSessionMetricsFromIncremental(res2.sessionsById.get(convA));
    assert.equal(sessMetrics.session_avg_cache_hit_percent, 85.0);
    assert.equal(sessMetrics.last_turn_cache_hit_percent, 80.0);
    assert.equal(sessMetrics.effort, 'xhigh');
    assert.equal(sessMetrics.model_display, 'Gemini 4 Neon');

    pass('IncrementalJSONL byte-cursor, step_index dedup, session avg cache & daily/monthly rollups');
  } finally {
    if (prevHome === undefined) delete process.env.AGY_HUD_HOME;
    else process.env.AGY_HUD_HOME = prevHome;
    rmSync(work, { recursive: true, force: true });
  }
}

function testDualPoolQuotaAndLayeredStatusline() {
  const nowSec = 1764150000;
  const rawQuota = {
    'gemini-5h': { remaining_fraction: 0.78, resets_at: nowSec + 8040 },
    'gemini-weekly': { remaining_fraction: 0.64, resets_at: nowSec + 280000 },
    '3p-5h': { remaining_fraction: 0.92, resets_at: nowSec + 17460 },
    '3p-weekly': { remaining_fraction: 0.88, resets_at: nowSec + 471600 }
  };
  const q = normalizeAgyQuotaMap(rawQuota);
  assert.equal(q.pools.length, 2);
  assert.equal(q.pools[0].id, 'gemini');
  assert.equal(q.pools[0].five_hour_remaining_percent, 78);
  assert.equal(q.pools[0].weekly_remaining_percent, 64);
  assert.equal(q.pools[1].id, 'non_gemini');
  assert.equal(q.pools[1].five_hour_remaining_percent, 92);
  assert.equal(q.pools[1].weekly_remaining_percent, 88);

  const stdinPayload = {
    conversation_id: '11111111-2222-3333-4444-555555555555',
    terminal_width: 120,
    context_window: {
      context_window_size: 1_000_000,
      used_percentage: 42,
      current_usage: { input_tokens: 25200, cache_read_input_tokens: 394800, cache_creation_input_tokens: 0 }
    },
    cost: { total_usd: 1.24 },
    quota: rawQuota
  };
  const summary = {
    lines: 2,
    color: false,
    session_id: '11111111-2222-3333-4444-555555555555',
    avg_cache: 86.4,
    last_cache: 94.0,
    tps: 58.2,
    sess_cost: 1.24,
    sess_saved: 4.8,
    today_tokens: 2_420_000,
    today_cost: 6.8,
    month_tokens: 68_500_000,
    month_cost: 192.4,
    pools: q.pools,
    colab: {
      tier: 'PRO+',
      cu: 84.2,
      rate: 13.1,
      hrs: 6.4,
      rt: { gpu: 'A100-40G', ram_u: 14, ram_t: 83, vram_u: 22, vram_t: 40, idle_m: 72 }
    }
  };

  const out2 = stripAnsi(renderStatusLine(stdinPayload, summary, { lines: 2, color: false, nowSec }));
  const rows2 = out2.split('\n');
  assert.equal(rows2.length, 2, `2-line mode must produce 2 lines:\n${out2}`);
  assert.ok(rows2[0].includes('42%') && rows2[0].includes('缓存均值 86%') && rows2[0].includes('今日 2.42M'));
  assert.ok(rows2[1].includes('Gemini 5h 余78%') && rows2[1].includes('非Gemini 5h 余92%') && rows2[1].includes('84.2 CU'));

  const out3 = stripAnsi(renderStatusLine(stdinPayload, summary, { lines: 3, color: false, nowSec }));
  const rows3 = out3.split('\n');
  assert.equal(rows3.length, 3, `3-line mode with Colab must produce 3 lines:\n${out3}`);
  assert.ok(rows3[2].includes('Colab [PRO+]') && rows3[2].includes('RAM 14/83G') && rows3[2].includes('VRAM 22/40G'));

  const outNarrow = stripAnsi(renderStatusLine({ ...stdinPayload, terminal_width: 68 }, summary, { lines: 2, color: false, nowSec }));
  assert.equal(outNarrow.split('\n').length, 2);
  assert.ok(outNarrow.split('\n')[0].length < 68, `Narrow L1 should stay concise: ${outNarrow}`);

  // Restrained Catppuccin/Nord/Dracula semantic theme checks (zero per-character rainbow, single-hue bar, 256 fallback & --no-color)
  const outMocha = renderStatusLine(stdinPayload, summary, { lines: 2, color: true, colorDepth: 'truecolor', theme: 'mocha', nowSec });
  const mochaMatches = new Set(outMocha.match(/\x1b\[38;2;\d+;\d+;\d+m/g) || []);
  assert.ok(mochaMatches.size >= 4 && mochaMatches.size <= 8, `Restrained mocha theme must emit 4..8 distinct RGB colors, got ${mochaMatches.size}`);
  assert.ok(outMocha.includes(`${hexToAnsiFg(THEMES.mocha.base.pink, 'truecolor')}Ctx\x1b[0m`), 'Ctx label must be a single flat color (no per-character gradient)');
  assert.ok(outMocha.includes(`${hexToAnsiFg(THEMES.mocha.base.blue, 'truecolor')}Gemini\x1b[0m`), 'Gemini header must be a single flat color (no per-character gradient)');
  assert.ok(outMocha.includes(`${hexToAnsiFg(THEMES.mocha.base.green, 'truecolor')}███░░░░░\x1b[0m`), 'Healthy 42% bar must render filled and empty cells in single barOk hue');
  assert.equal(stripAnsi(outMocha), out2, 'TrueColor stripped output must match plain output exactly');

  // Threshold bar colors: 0% muted, 65% warn (yellow), 88% danger (red)
  const outZero = renderStatusLine({ ...stdinPayload, context_window: { context_window_size: 1_000_000, used_percentage: 0 } }, summary, { lines: 2, color: true, colorDepth: 'truecolor', theme: 'mocha', nowSec });
  assert.ok(outZero.includes(`${hexToAnsiFg(THEMES.mocha.base.overlay0, 'truecolor')}░░░░░░░░\x1b[0m`), '0% bar must use muted overlay0');
  const outWarn = renderStatusLine({ ...stdinPayload, context_window: { context_window_size: 1_000_000, used_percentage: 65 } }, summary, { lines: 2, color: true, colorDepth: 'truecolor', theme: 'mocha', nowSec });
  assert.ok(outWarn.includes(`${hexToAnsiFg(THEMES.mocha.base.yellow, 'truecolor')}█████░░░\x1b[0m`), '65% bar must use single barWarn yellow');
  const outCrit = renderStatusLine({ ...stdinPayload, context_window: { context_window_size: 1_000_000, used_percentage: 88 } }, summary, { lines: 2, color: true, colorDepth: 'truecolor', theme: 'mocha', nowSec });
  assert.ok(outCrit.includes(`${hexToAnsiFg(THEMES.mocha.base.red, 'truecolor')}███████░\x1b[0m`), '88% bar must use single barDanger red');

  // All 6 curated themes render exact theme colors in TrueColor & 256-color fallback
  for (const name of THEME_NAMES) {
    const tTrue = renderStatusLine(stdinPayload, summary, { lines: 2, color: true, colorDepth: 'truecolor', theme: name, nowSec });
    assert.ok(tTrue.includes(hexToAnsiFg(THEMES[name].base.pink, 'truecolor')), `Theme ${name} must emit its exact label truecolor`);
    assert.equal(stripAnsi(tTrue), out2, `Theme ${name} stripped truecolor output must match plain output`);

    const t256 = renderStatusLine(stdinPayload, summary, { lines: 2, color: true, colorDepth: '256', theme: name, nowSec });
    assert.ok(t256.includes(`\x1b[38;5;${hexToAnsi256(THEMES[name].base.pink)}m`), `Theme ${name} must emit 256-color fallback`);
    assert.equal(stripAnsi(t256), out2, `Theme ${name} stripped 256 output must match plain output`);
  }
  assert.ok(!/\x1b\[/.test(renderStatusLine(stdinPayload, summary, { lines: 2, color: false, nowSec })), 'color=false must emit zero ANSI escapes');

  // Fresh startup session isolation: blank conversation_id MUST NOT inherit prior session cache/tps/cost
  const freshStartupPayload = {
    conversation_id: '',
    session_id: '',
    terminal_width: 120,
    context_window: { context_window_size: 1_000_000, used_percentage: 0, current_usage: null },
    cost: { total_cost_usd: 0 },
    quota: rawQuota
  };
  const outFresh = stripAnsi(renderStatusLine(freshStartupPayload, summary, { lines: 2, color: false, nowSec }));
  const freshRows = outFresh.split('\n');
  assert.equal(freshRows.length, 2);
  assert.ok(freshRows[0].includes('0%') && freshRows[0].includes('今日 2.42M'), `Fresh startup must keep 0% Ctx & global today rollup: ${freshRows[0]}`);
  assert.ok(!freshRows[0].includes('缓存均值') && !freshRows[0].includes('t/s') && !freshRows[0].includes('本会话'), `Fresh startup must NEVER leak prior session cache/tps/cost: ${freshRows[0]}`);
  assert.ok(freshRows[1].includes('Gemini 5h 余78%') && freshRows[1].includes('非Gemini 5h 余92%'), `Fresh startup must keep live dual-pool quotas: ${freshRows[1]}`);

  // Brand-new conversation_id not present in summary MUST NOT inherit prior session metrics
  const brandNewConvPayload = { ...freshStartupPayload, conversation_id: '00000000-0000-4000-8000-000000000099', session_id: '00000000-0000-4000-8000-000000000099' };
  const outNewConv = stripAnsi(renderStatusLine(brandNewConvPayload, summary, { lines: 2, color: false, nowSec }));
  assert.ok(!outNewConv.includes('缓存均值') && !outNewConv.includes('58.2') && !outNewConv.includes('$1.24'), `Brand-new convId must not leak prior session stats: ${outNewConv}`);

  pass('Dual-pool quota normalization, 6-theme restrained palette & fresh-session isolation statusLine renderer');
}

function testThemeCliAndPrecedence() {
  const work = mkdtempSync(join(tmpdir(), 'agy-hud-theme-'));
  const baseEnv = {
    ...process.env,
    AGY_HUD_HOME: work,
    AGY_HUD_NO_BG_SYNC: '1',
    COLORTERM: 'truecolor'
  };
  delete baseEnv.AGY_HUD_THEME;
  delete baseEnv.NO_COLOR;
  try {
    const listJson = JSON.parse(execFileSync(process.execPath, [BIN_PATH, 'theme', 'list', '--json'], {
      env: baseEnv,
      encoding: 'utf8'
    }));
    assert.equal(listJson.active, 'mocha');
    assert.deepEqual(listJson.themes.map((t) => t.name), [...THEME_NAMES]);

    const setRes = JSON.parse(execFileSync(process.execPath, [BIN_PATH, 'theme', 'set', 'nord', '--json'], {
      env: baseEnv,
      encoding: 'utf8'
    }));
    assert.equal(setRes.ok, true);
    assert.equal(setRes.theme, 'nord');

    const previewOut = execFileSync(process.execPath, [BIN_PATH, 'theme', 'preview', 'nord'], {
      env: baseEnv,
      encoding: 'utf8'
    });
    assert.ok(previewOut.includes('[nord]') && previewOut.includes(hexToAnsiFg(THEMES.nord.base.blue, 'truecolor')));

    const samplePayload = JSON.stringify({
      conversation_id: '11111111-2222-3333-4444-555555555555',
      terminal_width: 120,
      context_window: { context_window_size: 1_000_000, used_percentage: 35 }
    });

    // Persisted config theme (nord) applies automatically via summary
    const nordSl = execFileSync(process.execPath, [BIN_PATH, 'statusline'], {
      env: baseEnv,
      input: samplePayload,
      encoding: 'utf8'
    });
    assert.ok(nordSl.includes(hexToAnsiFg(THEMES.nord.base.pink, 'truecolor')), 'Persisted nord theme must flow through summary to statusline');

    // AGY_HUD_THEME overrides config
    const latteSl = execFileSync(process.execPath, [BIN_PATH, 'statusline'], {
      env: { ...baseEnv, AGY_HUD_THEME: 'latte' },
      input: samplePayload,
      encoding: 'utf8'
    });
    assert.ok(latteSl.includes(hexToAnsiFg(THEMES.latte.base.pink, 'truecolor')), 'AGY_HUD_THEME must override config theme');

    // Explicit --theme flag overrides AGY_HUD_THEME
    const draculaSl = execFileSync(process.execPath, [BIN_PATH, 'statusline', '--theme', 'dracula'], {
      env: { ...baseEnv, AGY_HUD_THEME: 'latte' },
      input: samplePayload,
      encoding: 'utf8'
    });
    assert.ok(draculaSl.includes(hexToAnsiFg(THEMES.dracula.base.pink, 'truecolor')), '--theme flag must override AGY_HUD_THEME');

    pass('CLI theme list/preview/set persistence & precedence (--theme > AGY_HUD_THEME > config > mocha)');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function testCrossSessionSnapshotIsolation() {
  const work = mkdtempSync(join(tmpdir(), 'agy-hud-iso-'));
  const prevHome = process.env.AGY_HUD_HOME;
  process.env.AGY_HUD_HOME = work;
  try {
    const paths = resolveHudPaths();
    const convA = '00000000-0000-4000-8000-00000000000a';
    const convB = '00000000-0000-4000-8000-00000000000b';
    const convNew = '00000000-0000-4000-8000-00000000000c';

    const dirA = join(paths.cliBrainDir, convA, '.system_generated', 'logs');
    const dirB = join(paths.cliBrainDir, convB, '.system_generated', 'logs');
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });

    writeFileSync(
      join(dirA, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: '2026-11-26T10:00:00Z' }),
        JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-26T10:00:00Z', model: 'gemini-4-neon-xhigh', input_tokens: 60000, cache_read_tokens: 40000, output_tokens: 1428 }),
        JSON.stringify({ step_index: 3, type: 'GENERIC', status: 'DONE', created_at: '2026-11-26T10:00:10Z' })
      ].join('\n') + '\n',
      'utf8'
    );
    writeFileSync(
      join(dirB, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: '2026-11-26T10:05:00Z' }),
        JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-26T10:05:00Z', model: 'gemini-4-neon-xhigh', input_tokens: 10000, cache_read_tokens: 90000, output_tokens: 1000 }),
        JSON.stringify({ step_index: 3, type: 'GENERIC', status: 'DONE', created_at: '2026-11-26T10:05:20Z' })
      ].join('\n') + '\n',
      'utf8'
    );

    const now = new Date('2026-11-26T10:06:00Z');
    const inc = runIncrementalSync({ scope: 'cli_only', paths, now });
    const nowSec = Math.floor(Date.now() / 1000);

    // 1) Fresh uninitialized CLI session (blank conversation_id) must NOT pull convA/convB into active_session
    const { snapshot: snapBlank, summary: sumBlank } = composeSnapshot({
      incrementalResult: inc,
      buildSessionFn: buildSessionMetricsFromIncremental,
      liveFacts: {
        observed_at: nowSec,
        has_stdin_payload: true,
        conversation_id: null,
        context_used_tokens: 0,
        context_window_size: 1_000_000,
        context_used_percent: 0,
        last_turn_cache_hit_percent: null,
        session_cost_usd: 0
      },
      paths
    });
    assert.equal(snapBlank.active_session.conversation_id, null);
    assert.equal(snapBlank.active_session.session_avg_cache_hit_percent, null);
    assert.equal(snapBlank.active_session.output_tps, null);
    assert.equal(snapBlank.active_session.session_cost_usd, 0);
    assert.equal(sumBlank.avg_cache, null);
    assert.equal(sumBlank.tps, null);
    assert.equal(sumBlank.sess_cost, 0);
    assert.ok(statSync(paths.summaryPath).size < 4096, 'summary with multi-session map must stay < 4KB');

    // 2) Brand-new conversation_id before first transcript turn must NOT fall back to latestSessionState
    const { snapshot: snapNew, summary: sumNew } = composeSnapshot({
      incrementalResult: inc,
      buildSessionFn: buildSessionMetricsFromIncremental,
      liveFacts: {
        observed_at: nowSec,
        has_stdin_payload: true,
        conversation_id: convNew,
        context_used_tokens: 0,
        context_window_size: 1_000_000,
        context_used_percent: 0,
        last_turn_cache_hit_percent: null,
        session_cost_usd: 0
      },
      paths
    });
    assert.equal(snapNew.active_session.conversation_id, convNew);
    assert.equal(snapNew.active_session.session_avg_cache_hit_percent, null);
    assert.equal(snapNew.active_session.output_tps, null);
    assert.equal(snapNew.active_session.session_cost_usd, 0);

    // 3) Concurrent multi-session lookup: both convA and convB resolve their OWN stats from sumNew.sessions
    const outA = stripAnsi(renderStatusLine({ conversation_id: convA, terminal_width: 120, context_window: { context_window_size: 1_000_000, used_percentage: 10 } }, sumNew, { lines: 2, color: false }));
    const outB = stripAnsi(renderStatusLine({ conversation_id: convB, terminal_width: 120, context_window: { context_window_size: 1_000_000, used_percentage: 10 } }, sumNew, { lines: 2, color: false }));
    const outC = stripAnsi(renderStatusLine({ conversation_id: convNew, terminal_width: 120, context_window: { context_window_size: 1_000_000, used_percentage: 0 } }, sumNew, { lines: 2, color: false }));
    assert.ok(outA.includes('缓存均值 40%') && outA.includes('142.8 t/s'), `convA must resolve its own 40% cache & 142.8 t/s: ${outA}`);
    assert.ok(outB.includes('缓存均值 90%') && outB.includes('50 t/s'), `convB must resolve its own 90% cache & 50 t/s: ${outB}`);
    assert.ok(!outC.includes('缓存均值') && !outC.includes('t/s') && !outC.includes('本会话'), `convNew must stay clean before first turn: ${outC}`);

    pass('Cross-session snapshot isolation (blank convId, brand-new convId & concurrent multi-tab lookup)');
  } finally {
    if (prevHome === undefined) delete process.env.AGY_HUD_HOME;
    else process.env.AGY_HUD_HOME = prevHome;
    rmSync(work, { recursive: true, force: true });
  }
}

function assertShellSyntaxValid(command) {
  if (process.platform === 'win32') return;
  execFileSync('/bin/sh', ['-n', '-c', command], { stdio: 'pipe' });
}

function testSoloBridgeChaining() {
  const work = mkdtempSync(join(tmpdir(), 'agy-hud-solo-chain-'));
  const prevHome = process.env.AGY_HUD_HOME;
  process.env.AGY_HUD_HOME = work;
  const soloBgMatchRe =
    /^payload=\$\(cat\);\s*if\s+\[\s+-n\s+"\$CLI_AGENTS_SURFACE_ID"\s+\]\s+&&\s+\[\s+-x\s+"\$CLI_AGENTS_HOOK_CLI"\s+\];\s*then\s+\(printf\s+"%s"\s+"\$payload"\s+\|\s+"\$CLI_AGENTS_HOOK_CLI"\s+agent\s+hook\s+agy-statusline(?:\s+--forward-command\s+true)?\s*>\/dev\/null\s+2>&1\s*&\);\s*fi;\s*printf\s+"%s"\s+"\$payload"\s+\|\s+(.+)$/;
  try {
    const paths = resolveHudPaths();
    mkdirSync(dirname(paths.cliSettingsPath), { recursive: true });

    // 1) Legacy direct binary Solo bridge command (default async bypass + opt-in soloSync)
    const soloDirectCmd = '"/Applications/Solo.app/Contents/Resources/CoreRuntime/bin/cli-agents-hook" agent hook agy-statusline';
    writeFileSync(
      paths.cliSettingsPath,
      JSON.stringify({ statusLine: { type: 'command', command: soloDirectCmd, enabled: true, stack_with_default: true } }, null, 2)
    );
    const installedDirectAsync = configureAgyStatusLine({ hudCommand: 'agy-hud statusline', paths });
    assert.equal(installedDirectAsync.mode, 'solo_async');
    assert.ok(installedDirectAsync.command.includes(soloDirectCmd) && installedDirectAsync.command.includes('>/dev/null 2>&1 &'));
    assert.ok(installedDirectAsync.command.endsWith('| agy-hud statusline'));
    assertShellSyntaxValid(installedDirectAsync.command);
    const uninstalledDirectAsync = configureAgyStatusLine({ uninstall: true, paths });
    assert.equal(uninstalledDirectAsync.mode, 'solo_preserved');
    assert.equal(uninstalledDirectAsync.command, soloDirectCmd, 'Uninstall from direct async must restore exact direct Solo bridge');

    const installedDirectSync = configureAgyStatusLine({ hudCommand: 'agy-hud statusline', soloSync: true, paths });
    assert.equal(installedDirectSync.mode, 'solo_chained');
    assert.ok(installedDirectSync.command.startsWith(soloDirectCmd), 'soloSync must preserve direct Solo prefix');
    assert.ok(installedDirectSync.command.includes('--forward-command') && installedDirectSync.command.includes('agy-hud statusline'));
    assertShellSyntaxValid(installedDirectSync.command);
    const uninstalledDirectSync = configureAgyStatusLine({ uninstall: true, paths });
    assert.equal(uninstalledDirectSync.mode, 'solo_preserved');
    assert.equal(uninstalledDirectSync.command, soloDirectCmd, 'Uninstall from direct sync must restore exact direct Solo bridge');

    // 2) Canonical Solo `if ...; then ...; fi` surface wrapper -> default non-blocking async bypass
    const canonicalNoForward =
      'if [ -n "$CLI_AGENTS_SURFACE_ID" ] && [ -x "$CLI_AGENTS_HOOK_CLI" ]; then "$CLI_AGENTS_HOOK_CLI" agent hook agy-statusline; fi';
    const canonicalSyncWithHud =
      'if [ -n "$CLI_AGENTS_SURFACE_ID" ] && [ -x "$CLI_AGENTS_HOOK_CLI" ]; then "$CLI_AGENTS_HOOK_CLI" agent hook agy-statusline --forward-command \'agy-hud statusline\'; else /bin/sh -c \'agy-hud statusline\'; fi';
    const canonicalAsyncWithHud =
      'payload=$(cat); if [ -n "$CLI_AGENTS_SURFACE_ID" ] && [ -x "$CLI_AGENTS_HOOK_CLI" ]; then (printf "%s" "$payload" | "$CLI_AGENTS_HOOK_CLI" agent hook agy-statusline >/dev/null 2>&1 &); fi; printf "%s" "$payload" | agy-hud statusline';
    writeFileSync(
      paths.cliSettingsPath,
      JSON.stringify({ statusLine: { type: 'command', command: canonicalNoForward, enabled: true, stack_with_default: true } }, null, 2)
    );
    const installedAsync = configureAgyStatusLine({ hudCommand: 'agy-hud statusline', paths });
    assert.equal(installedAsync.mode, 'solo_async');
    assert.equal(installedAsync.command, canonicalAsyncWithHud, 'Default Solo install must use non-blocking async bypass');
    assert.ok(soloBgMatchRe.test(installedAsync.command), 'Async bypass must match Solo hook_configuration.py bg_match verbatim');
    assertShellSyntaxValid(installedAsync.command);

    // Re-running install on existing solo_async must stay idempotent
    const reinstalledAsync = configureAgyStatusLine({ hudCommand: 'agy-hud statusline', paths });
    assert.equal(reinstalledAsync.mode, 'solo_async');
    assert.equal(reinstalledAsync.command, canonicalAsyncWithHud);

    // Opt-in --solo-sync switches cleanly to canonical synchronous wrapper
    const installedSync = configureAgyStatusLine({ hudCommand: 'agy-hud statusline', soloSync: true, paths });
    assert.equal(installedSync.mode, 'solo_chained');
    assert.equal(installedSync.command, canonicalSyncWithHud, 'soloSync must match surface_hook_command("agy", forward)');
    assertShellSyntaxValid(installedSync.command);

    // Uninstall from either async or sync restores canonical Solo wrapper
    const uninstalledCanon = configureAgyStatusLine({ uninstall: true, paths });
    assert.equal(uninstalledCanon.mode, 'solo_preserved');
    assert.equal(uninstalledCanon.command, canonicalNoForward, 'Uninstall must restore canonical Solo wrapper ending with ; fi');
    assertShellSyntaxValid(uninstalledCanon.command);

    // 3) Canonical Solo wrapper with another existing --forward-command upgrades cleanly to solo_async
    const canonicalOtherForward =
      'if [ -n "$CLI_AGENTS_SURFACE_ID" ] && [ -x "$CLI_AGENTS_HOOK_CLI" ]; then "$CLI_AGENTS_HOOK_CLI" agent hook agy-statusline --forward-command \'agy-context statusline\'; else /bin/sh -c \'agy-context statusline\'; fi';
    writeFileSync(
      paths.cliSettingsPath,
      JSON.stringify({ statusLine: { type: 'command', command: canonicalOtherForward, enabled: true, stack_with_default: true } }, null, 2)
    );
    const replacedForward = configureAgyStatusLine({ hudCommand: 'agy-hud statusline', paths });
    assert.equal(replacedForward.mode, 'solo_async');
    assert.equal(replacedForward.command, canonicalAsyncWithHud);
    assertShellSyntaxValid(replacedForward.command);

    // 4) Self-heal truncated/broken Solo wrapper missing `; else ...; fi`
    const brokenTruncated =
      'if [ -n "$CLI_AGENTS_SURFACE_ID" ] && [ -x "$CLI_AGENTS_HOOK_CLI" ]; then "$CLI_AGENTS_HOOK_CLI" agent hook agy-statusline --forward-command \'agy-hud statusline\'';
    writeFileSync(
      paths.cliSettingsPath,
      JSON.stringify({ statusLine: { type: 'command', command: brokenTruncated, enabled: true, stack_with_default: true } }, null, 2)
    );
    const healedInstall = configureAgyStatusLine({ hudCommand: 'agy-hud statusline', paths });
    assert.equal(healedInstall.mode, 'solo_async');
    assert.equal(healedInstall.command, canonicalAsyncWithHud, 'Install must self-heal truncated Solo wrapper');
    assertShellSyntaxValid(healedInstall.command);

    writeFileSync(
      paths.cliSettingsPath,
      JSON.stringify({ statusLine: { type: 'command', command: brokenTruncated, enabled: true, stack_with_default: true } }, null, 2)
    );
    const healedUninstall = configureAgyStatusLine({ uninstall: true, paths });
    assert.equal(healedUninstall.mode, 'solo_preserved');
    assert.equal(healedUninstall.command, canonicalNoForward, 'Uninstall must self-heal truncated Solo wrapper');
    assertShellSyntaxValid(healedUninstall.command);

    // 4b) Default configureAgyStatusLine emits `agy-hud render` (immune to Solo's legacy `statusline` hijacker)
    writeFileSync(
      paths.cliSettingsPath,
      JSON.stringify({ statusLine: { type: 'command', command: canonicalNoForward, enabled: true, stack_with_default: true } }, null, 2)
    );
    const defaultAsyncRender = configureAgyStatusLine({ paths });
    assert.equal(defaultAsyncRender.mode, 'solo_async');
    assert.ok(defaultAsyncRender.command.endsWith('| agy-hud render'), `Default Solo async must use agy-hud render: ${defaultAsyncRender.command}`);
    assert.ok(soloBgMatchRe.test(defaultAsyncRender.command), 'Default agy-hud render async bypass must satisfy Solo bg_match');
    assertShellSyntaxValid(defaultAsyncRender.command);
    const defaultSyncRender = configureAgyStatusLine({ soloSync: true, paths });
    assert.equal(defaultSyncRender.mode, 'solo_chained');
    assert.ok(defaultSyncRender.command.includes("--forward-command 'agy-hud render'"), 'Default soloSync must forward to agy-hud render');
    assert.ok(!defaultSyncRender.command.includes("'agy-hud statusline'"), 'Default soloSync must not trigger Solo legacy statusline hijacker');
    assertShellSyntaxValid(defaultSyncRender.command);
    const uninstalledDefaultRender = configureAgyStatusLine({ uninstall: true, paths });
    assert.equal(uninstalledDefaultRender.mode, 'solo_preserved');
    assert.equal(uninstalledDefaultRender.command, canonicalNoForward);

    // 4c) CLI `agy-hud render` alias must produce identical output to `agy-hud statusline`
    const aliasInput = JSON.stringify({
      conversation_id: '11111111-2222-3333-4444-555555555555',
      terminal_width: 120,
      context_window: { context_window_size: 1_000_000, used_percentage: 33 }
    });
    const outStatuslineAlias = execFileSync(process.execPath, [BIN_PATH, 'statusline', '--no-color'], {
      env: { ...process.env, AGY_HUD_HOME: work, AGY_HUD_NO_BG_SYNC: '1' },
      input: aliasInput,
      encoding: 'utf8'
    });
    const outRenderAlias = execFileSync(process.execPath, [BIN_PATH, 'render', '--no-color'], {
      env: { ...process.env, AGY_HUD_HOME: work, AGY_HUD_NO_BG_SYNC: '1' },
      input: aliasInput,
      encoding: 'utf8'
    });
    assert.equal(outRenderAlias, outStatuslineAlias, 'agy-hud render alias must match agy-hud statusline byte-for-byte');

    // 5) Real POSIX shell execution with a 2000ms slow Solo hook must finish non-blocking (<600ms)
    if (process.platform !== 'win32') {
      const slowHook = join(work, 'slow-solo-hook.sh');
      writeFileSync(slowHook, '#!/bin/sh\ncat >/dev/null\nsleep 2\n', 'utf8');
      chmodSync(slowHook, 0o755);
      const liveHudCmd = `'${process.execPath.replace(/'/g, "'\"'\"'")}' '${BIN_PATH.replace(/'/g, "'\"'\"'")}' statusline --no-color`;
      writeFileSync(
        paths.cliSettingsPath,
        JSON.stringify({ statusLine: { type: 'command', command: canonicalNoForward, enabled: true, stack_with_default: true } }, null, 2)
      );
      const liveAsync = configureAgyStatusLine({ hudCommand: liveHudCmd, paths });
      assert.ok(soloBgMatchRe.test(liveAsync.command), 'Live async command must satisfy bg_match');
      const t0 = Date.now();
      const out = execFileSync('/bin/sh', ['-c', liveAsync.command], {
        input: JSON.stringify({ conversation_id: '', terminal_width: 120, context_window: { context_window_size: 1_000_000, used_percentage: 12 } }),
        encoding: 'utf8',
        env: {
          ...process.env,
          AGY_HUD_HOME: work,
          AGY_HUD_NO_BG_SYNC: '1',
          CLI_AGENTS_SURFACE_ID: 'verify-surface',
          CLI_AGENTS_HOOK_CLI: slowHook
        },
        timeout: 1500
      });
      const elapsedMs = Date.now() - t0;
      assert.ok(out.includes('12%'), `Async bypass must render live agy-hud output: ${out}`);
      assert.ok(elapsedMs < 800, `Async bypass must not block on 2000ms slow Solo hook (took ${elapsedMs}ms)`);
    }

    pass('Solo agy-statusline async bypass (bg_match + non-blocking 2s hook), --solo-sync & clean uninstall');
  } finally {
    if (prevHome === undefined) delete process.env.AGY_HUD_HOME;
    else process.env.AGY_HUD_HOME = prevHome;
    rmSync(work, { recursive: true, force: true });
  }
}

async function testStatuslineAntiKillHardening() {
  const work = mkdtempSync(join(tmpdir(), 'agy-hud-harden-'));
  const prevHome = process.env.AGY_HUD_HOME;
  process.env.AGY_HUD_HOME = work;
  try {
    const paths = resolveHudPaths();
    mkdirSync(paths.dataDir, { recursive: true });
    writeFileSync(
      paths.summaryPath,
      JSON.stringify({
        v: 1,
        updated_at: Math.floor(Date.now() / 1000),
        sync_interval_ms: 2500,
        lines: 2,
        color: false,
        session_id: '11111111-2222-3333-4444-555555555555',
        ctx_pct: 33,
        ctx_used: 330_000,
        ctx_size: 1_000_000,
        today_tokens: 123_000,
        today_cost: 0.45
      }),
      'utf8'
    );

    // 1) Hanging stdin pipe must hit bounded timeout and exit 0 cleanly with summary fallback
    const hangStart = Date.now();
    const hangResult = await new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(process.execPath, [BIN_PATH, 'statusline', '--no-color'], {
        env: {
          ...process.env,
          AGY_HUD_HOME: work,
          AGY_HUD_NO_BG_SYNC: '1',
          AGY_HUD_STDIN_TIMEOUT_MS: '80'
        },
        stdio: ['pipe', 'pipe', 'pipe']
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
      child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
      child.on('error', rejectPromise);
      child.on('close', (code, signal) => resolvePromise({ code, signal, stdout, stderr }));
      // Intentionally keep child.stdin open without ending it!
    });
    const hangElapsed = Date.now() - hangStart;
    assert.equal(hangResult.code, 0, `Hanging stdin must exit 0 (got code=${hangResult.code} signal=${hangResult.signal} err=${hangResult.stderr})`);
    assert.ok(hangResult.stdout.includes('33%'), `Hanging stdin must render cached summary fallback: ${hangResult.stdout}`);
    assert.ok(hangElapsed < 1200, `Bounded stdin timeout must exit quickly (took ${hangElapsed}ms)`);

    // 2) Live-session write deduplication: identical payload within 15s must not rewrite live_statusline.v1.json
    const payloadStr = JSON.stringify({
      conversation_id: '11111111-2222-3333-4444-555555555555',
      terminal_width: 120,
      context_window: { context_window_size: 1_000_000, used_percentage: 44 }
    });
    execFileSync(process.execPath, [BIN_PATH, 'statusline', '--no-color'], {
      env: { ...process.env, AGY_HUD_HOME: work, AGY_HUD_NO_BG_SYNC: '1' },
      input: payloadStr,
      encoding: 'utf8'
    });
    const st1 = statSync(paths.liveSessionPath);
    await new Promise((r) => setTimeout(r, 30));
    execFileSync(process.execPath, [BIN_PATH, 'statusline', '--no-color'], {
      env: { ...process.env, AGY_HUD_HOME: work, AGY_HUD_NO_BG_SYNC: '1' },
      input: payloadStr,
      encoding: 'utf8'
    });
    const st2 = statSync(paths.liveSessionPath);
    assert.equal(st2.ino, st1.ino, 'Identical payload within 15s must skip redundant atomic rewrite');
    assert.equal(st2.mtimeMs, st1.mtimeMs, 'Identical payload must keep mtime unchanged');

    // Changed payload must rewrite immediately
    execFileSync(process.execPath, [BIN_PATH, 'statusline', '--no-color'], {
      env: { ...process.env, AGY_HUD_HOME: work, AGY_HUD_NO_BG_SYNC: '1' },
      input: JSON.stringify({
        conversation_id: '11111111-2222-3333-4444-555555555555',
        terminal_width: 120,
        context_window: { context_window_size: 1_000_000, used_percentage: 48 }
      }),
      encoding: 'utf8'
    });
    const liveAfter = JSON.parse(readFileSync(paths.liveSessionPath, 'utf8'));
    assert.equal(liveAfter.context_used_percent, 48, 'Changed payload must persist immediately');

    // 3) Single-instance sync.lock prevents background sync spawn when another live PID holds lock
    writeFileSync(paths.syncLockPath, JSON.stringify({ pid: process.pid, ts: Date.now() }), 'utf8');
    writeFileSync(paths.syncStampPath, '1000', 'utf8');
    const oldDate = new Date(Date.now() - 60_000);
    utimesSync(paths.syncStampPath, oldDate, oldDate);
    execFileSync(process.execPath, [BIN_PATH, 'statusline', '--no-color'], {
      env: { ...process.env, AGY_HUD_HOME: work, AGY_HUD_NO_BG_SYNC: '0' },
      input: JSON.stringify({ conversation_id: '', terminal_width: 120 }),
      encoding: 'utf8'
    });
    assert.equal(readFileSync(paths.syncStampPath, 'utf8'), '1000', 'Active sync.lock must block overlapping background sync spawn');
    rmSync(paths.syncLockPath, { force: true });

    // 4) Incremental seenSteps pruning for inactive >24h sessions keeps totals intact while retaining active <24h sessions
    const oldConv = '00000000-0000-4000-8000-00000000007d';
    const recentConv = '00000000-0000-4000-8000-00000000002a';
    const txDir = join(paths.cliBrainDir, oldConv, '.system_generated', 'logs');
    const recentDir = join(paths.cliBrainDir, recentConv, '.system_generated', 'logs');
    mkdirSync(txDir, { recursive: true });
    mkdirSync(recentDir, { recursive: true });
    const txFile = join(txDir, 'transcript.jsonl');
    const recentFile = join(recentDir, 'transcript.jsonl');
    writeFileSync(
      txFile,
      `${JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-10T10:00:00Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 10000,
        cache_read_tokens: 40000,
        output_tokens: 1000
      })}\n`,
      'utf8'
    );
    writeFileSync(
      recentFile,
      `${JSON.stringify({
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(Date.now() - 2 * 3_600_000).toISOString(),
        model: 'gemini-4-neon-xhigh',
        input_tokens: 5000,
        cache_read_tokens: 20000,
        output_tokens: 500
      })}\n`,
      'utf8'
    );
    const thirtyHoursAgo = new Date(Date.now() - 30 * 3_600_000);
    const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000);
    utimesSync(txFile, thirtyHoursAgo, thirtyHoursAgo);
    utimesSync(recentFile, twoHoursAgo, twoHoursAgo);
    const inc = runIncrementalSync({ scope: 'cli_only', paths, now: new Date() });
    const savedState = JSON.parse(readFileSync(paths.cursorStatePath, 'utf8'));
    assert.deepEqual(savedState.files[txFile].seenSteps, {}, 'Inactive >24h file must prune seenSteps');
    assert.equal(savedState.files[txFile].session.turns, 1, 'Pruned file must retain session turns');
    assert.equal(savedState.files[txFile].session.inputTokens, 10000, 'Pruned file must retain token totals');
    assert.ok(Object.keys(savedState.files[recentFile].seenSteps).length === 1, 'Recent <24h active file must retain seenSteps');
    const { summary: composedSum } = composeSnapshot({
      incrementalResult: inc,
      buildSessionFn: buildSessionMetricsFromIncremental,
      paths
    });
    assert.equal(composedSum.sync_interval_ms, 2000, 'Composed summary must expose sync_interval_ms');

    pass('Statusline anti-kill hardening (bounded stdin, write dedup, sync.lock & >24h seenSteps pruning)');
  } finally {
    if (prevHome === undefined) delete process.env.AGY_HUD_HOME;
    else process.env.AGY_HUD_HOME = prevHome;
    rmSync(work, { recursive: true, force: true });
  }
}

async function testMockColabApiAndPermissions() {
  const work = mkdtempSync(join(tmpdir(), 'agy-hud-colab-'));
  const prevHome = process.env.AGY_HUD_HOME;
  process.env.AGY_HUD_HOME = work;

  let released = false;
  const mockJsonRes = (body, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    json: async () => (typeof body === 'string' ? JSON.parse(body) : body)
  });

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    const method = String(init.method || 'GET').toUpperCase();
    const hdrKeys = Object.keys(init.headers || {}).map((k) => k.toLowerCase());
    assert.ok(!hdrKeys.includes('x-colab-client-agent'), 'Must never send spoofed X-Colab-Client-Agent header');
    assert.ok(!hdrKeys.includes('x-colab-tunnel'), 'Must never send spoofed X-Colab-Tunnel header');
    assert.ok(!u.includes('ccu-info'), 'Must never call private tun/m/ccu-info endpoint');
    assert.ok(!u.includes('/api/kernels'), 'Must never call /api/kernels keepalive endpoint');
    assert.ok(!(u.endsWith('/v1beta/runtimes') && method === 'POST'), 'Must never auto-acquire/snipe runtimes via POST');

    if (u.endsWith('/v1beta/subscription')) {
      return mockJsonRes({ tier: 'SUBSCRIPTION_TIER_PRO_PLUS' });
    }
    if (u.endsWith('/v1beta/runtimes') && method === 'GET') {
      return mockJsonRes({
        runtimes: released ? [] : [
          {
            name: 'runtimes/rt-mock-1',
            runtimeSpec: { variant: 'GPU', accelerator: 'A100', shape: 'HIGHMEM' },
            connectionInfo: { url: 'https://mock-proxy.example.com/proxy/us-central1', token: 'mock-proxy-tok' }
          }
        ]
      });
    }
    if (u.endsWith('/v1beta/runtimes/rt-mock-1') && method === 'DELETE') {
      released = true;
      return mockJsonRes({ done: true });
    }
    if (u.endsWith('/api/status')) {
      return mockJsonRes({
        started: new Date(Date.now() - 40 * 60_000).toISOString(),
        last_activity: new Date(Date.now() - 18 * 60_000).toISOString(),
        kernels: 1,
        connections: 1
      });
    }
    if (u.endsWith('/api/colab/resources')) {
      return mockJsonRes(`)]}'\n${JSON.stringify({
        memory: { totalBytes: 83.5 * 1024 ** 3, freeBytes: 69.3 * 1024 ** 3 },
        gpus: [{ name: 'NVIDIA A100-SXM4-40GB', memoryTotalBytes: 40 * 1024 ** 3, memoryUsedBytes: 22 * 1024 ** 3, gpuUtilization: 0.62 }]
      })}`);
    }
    return mockJsonRes({}, 404);
  };

  try {
    const paths = resolveHudPaths();
    const secretFile = join(work, 'secret.json');
    writeFileSync(secretFile, JSON.stringify({ installed: { client_id: 'mock-client.apps.googleusercontent.com', client_secret: 'mock-sec' } }));
    importClientSecretFile(secretFile, paths);
    saveColabToken({ access_token: 'mock-access', expiry_date: Date.now() + 3600_000, scope: 'openid userinfo.email colaboratory' }, paths);

    if (process.platform !== 'win32') {
      assert.equal(statSync(paths.colabTokenPath).mode & 0o777, 0o600, 'token.json must have mode 0600');
    }

    const st = await refreshColabStatus({ paths, force: true, fetchImpl: mockFetch });
    assert.equal(st.connected, true);
    assert.equal(st.tier, 'PRO+');
    assert.equal(st.cu_balance, null);
    assert.equal(st.cu_rate_hourly, null);
    assert.equal(st.estimated_hours_left, null);
    assert.equal(st.runtimes.length, 1);
    assert.equal(st.runtimes[0].accelerator, 'A100');
    assert.equal(st.runtimes[0].region, 'us-central1');
    assert.equal(st.runtimes[0].gpu_util_percent, 62);
    assert.equal(st.runtimes[0].ram_total_gb, 83.5);
    assert.equal(st.runtimes[0].vram_used_gb, 22);
    assert.ok(st.runtimes[0].idle_remaining_minutes >= 70 && st.runtimes[0].idle_remaining_minutes <= 73);

    const afterRelease = await releaseColabRuntime('rt-mock-1', { paths, fetchImpl: mockFetch });
    assert.equal(afterRelease.runtimes.length, 0);

    // Removed high-risk CLI subcommands (keepalive / snipe start) must fail closed with clear compliance message
    for (const removedSub of [['colab', 'keepalive'], ['colab', 'snipe', 'A100'], ['colab', 'snipe', '--once']]) {
      let failedMsg = '';
      try {
        execFileSync(process.execPath, [BIN_PATH, ...removedSub], {
          env: { ...process.env, AGY_HUD_HOME: work },
          encoding: 'utf8',
          stdio: 'pipe'
        });
      } catch (err) {
        failedMsg = String(err.stderr || err.message || '');
      }
      assert.ok(failedMsg.includes('合规') && failedMsg.includes('已移除'), `Subcommand ${removedSub.join(' ')} must fail closed with compliance message: ${failedMsg}`);
    }

    // Stop-only compatibility cleanup: `colab snipe --stop` must terminate a legacy worker and never kill an unrelated reused PID
    if (process.platform !== 'win32') {
      const legacyStatePath = join(paths.colabDir, 'sniper_state.v1.json');
      const legacyProc = spawn(
        process.execPath,
        ['-e', 'setInterval(() => {}, 1000)', 'agy-hud', 'colab', 'snipe', '--worker'],
        { stdio: 'ignore' }
      );
      const unrelatedProc = spawn(
        process.execPath,
        ['-e', 'setInterval(() => {}, 1000)', 'unrelated-process'],
        { stdio: 'ignore' }
      );
      try {
        writeFileSync(legacyStatePath, JSON.stringify({ active: true, pid: legacyProc.pid }), 'utf8');
        const stopRes = JSON.parse(execFileSync(process.execPath, [BIN_PATH, 'colab', 'snipe', '--stop', '--json'], {
          env: { ...process.env, AGY_HUD_HOME: work },
          encoding: 'utf8'
        }));
        assert.equal(stopRes.ok, true);
        assert.equal(stopRes.stopped, true, `Legacy worker PID ${legacyProc.pid} must be terminated`);
        assert.equal(stopRes.removed, true, 'Legacy sniper_state.v1.json must be removed');
        assert.ok(!existsSync(legacyStatePath), 'Legacy state file must no longer exist');
        await new Promise((r) => {
          if (legacyProc.exitCode !== null || legacyProc.signalCode !== null) return r();
          legacyProc.once('exit', r);
          setTimeout(r, 1500);
        });
        assert.ok(legacyProc.exitCode !== null || legacyProc.signalCode !== null, 'Legacy worker process must have exited');

        // Reused/unrelated PID must NOT be signalled
        writeFileSync(legacyStatePath, JSON.stringify({ active: true, pid: unrelatedProc.pid }), 'utf8');
        const skipRes = JSON.parse(execFileSync(process.execPath, [BIN_PATH, 'colab', 'snipe', '--stop', '--json'], {
          env: { ...process.env, AGY_HUD_HOME: work },
          encoding: 'utf8'
        }));
        assert.equal(skipRes.ok, true);
        assert.equal(skipRes.stopped, false, 'Unrelated PID must never be signalled');
        assert.equal(skipRes.skipped_pid_reuse, true);
        assert.equal(skipRes.removed, true);
        assert.doesNotThrow(() => process.kill(unrelatedProc.pid, 0), 'Unrelated process must stay alive');
      } finally {
        try { legacyProc.kill('SIGKILL'); } catch {}
        try { unrelatedProc.kill('SIGKILL'); } catch {}
      }
    }

    // Compose full snapshot & verify CLI hot path + Solo usage_hud.py contract fields
    const inc = runIncrementalSync({ scope: 'cli_only', paths });
    const { snapshot, summary } = composeSnapshot({ incrementalResult: inc, buildSessionFn: buildSessionMetricsFromIncremental, colabSummary: st, paths });
    assert.ok(existsSync(paths.snapshotPath));
    assert.ok(existsSync(paths.summaryPath));
    assert.ok(statSync(paths.summaryPath).size < 4096, 'statusline_summary.v1.json must stay < 4KB');
    assert.equal(snapshot.generated_at, snapshot.updated_at);
    assert.equal(snapshot.colab.balance_cu, null);
    assert.equal(snapshot.usage.today.total_tokens, snapshot.rollups.today.tokens);
    assert.equal(summary.colab_connected, true);
    assert.equal(summary.colab_cu, null);
    assert.equal(summary.colab_gpu, 'A100');
    assert.equal(summary.colab_ram_total, 83.5);
    assert.equal(summary.colab_vram_used, 22);
    assert.equal(summary.today_usd, summary.today_cost);

    const cliOut = execFileSync(process.execPath, [BIN_PATH, 'statusline', '--no-color'], {
      env: { ...process.env, AGY_HUD_NO_BG_SYNC: '1' },
      input: JSON.stringify({
        conversation_id: '11111111-2222-3333-4444-555555555555',
        terminal_width: 120,
        context_window: { context_window_size: 1_000_000, used_percentage: 25, current_usage: { input_tokens: 5000, cache_read_input_tokens: 45000 } },
        cost: { total_cost_usd: 0.42 },
        quota: { 'gemini-5h': { remaining_fraction: 0.85 }, '3p-5h': { remaining_fraction: 0.95 } }
      }),
      encoding: 'utf8'
    });
    assert.ok(cliOut.includes('25%') && cliOut.includes('$0.42') && cliOut.includes('Gemini') && cliOut.includes('非Gemini') && cliOut.includes('Colab A100'));

    pass('Compliant Colab REST API (read-only runtime status/release, zero ccu-info/keepalive/snipe), mode 0600 & CLI statusline e2e');
  } finally {
    if (prevHome === undefined) delete process.env.AGY_HUD_HOME;
    else process.env.AGY_HUD_HOME = prevHome;
    rmSync(work, { recursive: true, force: true });
  }
}

function testIsolatedInstallUninstall() {
  const tempPlugins = mkdtempSync(join(tmpdir(), 'agy-hud-inst-p-'));
  const tempBin = mkdtempSync(join(tmpdir(), 'agy-hud-inst-b-'));
  const env = {
    ...process.env,
    AGY_PLUGINS_DIR: tempPlugins,
    ANTIGRAVITY_PLUGINS_DIR: tempPlugins,
    AGY_BIN_DIR: tempBin,
    ANTIGRAVITY_BIN_DIR: tempBin
  };
  try {
    execFileSync('bash', [join(PLUGIN_ROOT, 'install.sh')], { cwd: PLUGIN_ROOT, env, stdio: 'pipe' });
    assert.ok(existsSync(join(tempPlugins, 'agy-cli-hud', 'plugin.json')));
    assert.ok(existsSync(join(tempPlugins, 'agy-cli-hud', 'bin', 'agy-hud.mjs')));
    assert.ok(existsSync(join(tempPlugins, 'agy-cli-hud', 'lib', 'sqlite_timing.mjs')));
    assert.ok(existsSync(join(tempPlugins, 'agy-cli-hud', 'lib', 'reconcile.mjs')));
    assert.ok(existsSync(join(tempPlugins, 'agy-cli-hud', 'lib', 'usage_probe.mjs')));
    assert.ok(existsSync(join(tempPlugins, 'agy-cli-hud', 'lib', 'doctor.mjs')));
    assert.ok(existsSync(join(tempBin, 'agy-hud')));

    const helpOut = execFileSync(join(tempBin, 'agy-hud'), ['--help'], { env, encoding: 'utf8' });
    assert.ok(helpOut.includes('agy-hud'));

    execFileSync('bash', [join(PLUGIN_ROOT, 'install.sh'), '--uninstall'], { cwd: PLUGIN_ROOT, env, stdio: 'pipe' });
    assert.ok(!existsSync(join(tempPlugins, 'agy-cli-hud')));
    assert.ok(!existsSync(join(tempBin, 'agy-hud')));

    pass('Isolated install.sh & --uninstall lifecycle');
  } finally {
    rmSync(tempPlugins, { recursive: true, force: true });
    rmSync(tempBin, { recursive: true, force: true });
  }
}

function encodeVarint(value) {
  let v = BigInt(value);
  const bytes = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    bytes.push(b);
  } while (v > 0n);
  return Buffer.from(bytes);
}

function pbVarintField(fn, value) {
  return Buffer.concat([encodeVarint((fn << 3) | 0), encodeVarint(value)]);
}

function pbBytesField(fn, buf) {
  return Buffer.concat([encodeVarint((fn << 3) | 2), encodeVarint(buf.length), buf]);
}

function pbDurationField(fn, sec, nanos) {
  const parts = [];
  if (sec > 0) parts.push(pbVarintField(1, sec));
  if (nanos > 0) parts.push(pbVarintField(2, nanos));
  return pbBytesField(fn, Buffer.concat(parts));
}

function buildMockGenMetadataBlob({ outputTokens = 0, thinkingTokens = 0, responseTokens = 0, ttft = null, streaming = null, stepIndices = [], padBytes = 0 } = {}) {
  const f1Parts = [];
  if (outputTokens > 0 || thinkingTokens > 0 || responseTokens > 0) {
    const uParts = [];
    if (outputTokens > 0) uParts.push(pbVarintField(3, outputTokens));
    if (thinkingTokens > 0) uParts.push(pbVarintField(9, thinkingTokens));
    if (responseTokens > 0) uParts.push(pbVarintField(10, responseTokens));
    f1Parts.push(pbBytesField(4, Buffer.concat(uParts)));
  }
  if (padBytes > 0) {
    // Simulated large fn=9 chatStartMetadata payload (>16KB slicing path)
    f1Parts.push(pbBytesField(9, Buffer.alloc(padBytes, 0x41)));
  }
  if (ttft) {
    f1Parts.push(pbDurationField(11, ttft.sec, ttft.nanos));
  }
  if (streaming) {
    f1Parts.push(pbDurationField(12, streaming.sec, streaming.nanos));
  }
  // Trailing anchor field fn=19 responseModel so adjacent-tag validation after fn=12 always succeeds
  f1Parts.push(pbBytesField(19, Buffer.from('gemini-4-neon-xhigh', 'utf8')));

  const topParts = [pbBytesField(1, Buffer.concat(f1Parts))];
  if (stepIndices.length) {
    topParts.push(pbBytesField(2, Buffer.concat(stepIndices.map((n) => encodeVarint(n)))));
  }
  return Buffer.concat(topParts);
}

async function testAccurateSpeedTiming() {
  const work = mkdtempSync(join(tmpdir(), 'agy-hud-speed-'));
  const prevHome = process.env.AGY_HUD_HOME;
  process.env.AGY_HUD_HOME = work;
  try {
    const paths = resolveHudPaths();
    const convA = '00000000-0000-4000-8000-0000000000a1';
    const convB = '00000000-0000-4000-8000-0000000000b2';
    const dirA = join(paths.cliBrainDir, convA, '.system_generated', 'logs');
    const dirB = join(paths.cliBrainDir, convB, '.system_generated', 'logs');
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    const txA = join(dirA, 'transcript.jsonl');
    const txB = join(dirB, 'transcript.jsonl');

    // 1) Regression: previous tool step took only 2s, while actual PLANNER_RESPONSE took 10s (811 tokens).
    //    Old buggy formula computed 811 / 2 = 405.5 t/s; fixed forward duration must yield 811 / 10 = 81.1 t/s.
    //    Subsequent USER_INPUT 120s later (human reading pause) must NOT corrupt 81.1 t/s.
    writeFileSync(
      txA,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-11-27T01:00:00Z' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-27T01:00:00Z', model: 'gemini-4-neon-xhigh', input_tokens: 10000, cache_read_tokens: 90000, output_tokens: 400 }),
        JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', created_at: '2026-11-27T01:00:05Z' }),
        // Fast 2s gap from step 2 -> step 3 (tool runtime!), then step 3 actually runs 10s (01:00:07 -> 01:00:17)
        JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-27T01:00:07Z', model: 'gemini-4-neon-xhigh', input_tokens: 5000, cache_read_tokens: 95000, output_tokens: 811 }),
        JSON.stringify({ step_index: 4, type: 'GENERIC', status: 'DONE', created_at: '2026-11-27T01:00:17Z' }),
        // Human pause 120s before next USER_INPUT must never clobber 81.1 t/s
        JSON.stringify({ step_index: 5, type: 'USER_INPUT', created_at: '2026-11-27T01:02:17Z' })
      ].join('\n') + '\n',
      'utf8'
    );

    // Seed stale v1 cursor cache with bogus 405.5 t/s to verify STATE_VERSION=2 invalidates it cleanly
    mkdirSync(paths.dataDir, { recursive: true });
    writeFileSync(
      paths.cursorStatePath,
      JSON.stringify({
        version: 1,
        updatedAt: Date.now(),
        files: {
          [txA]: {
            sessionId: convA,
            source: 'cli',
            offset: statSync(txA).size,
            size: statSync(txA).size,
            mtimeMs: statSync(txA).mtimeMs,
            seenSteps: {},
            session: { sessionId: convA, source: 'cli', turns: 2, lastOutputTps: 405.5 },
            byDay: {}
          }
        }
      }),
      'utf8'
    );

    // 2) Final reply with no following tool step: EOF mtimeMs fallback (start + 8s -> 800 / 8 = 100.0 t/s)
    const startB = Date.parse('2026-11-27T01:10:00Z');
    writeFileSync(
      txB,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-11-27T01:10:00Z' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-27T01:10:00Z', model: 'gemini-4-neon-xhigh', input_tokens: 8000, cache_read_tokens: 32000, output_tokens: 800 })
      ].join('\n') + '\n',
      'utf8'
    );
    const flushB = new Date(startB + 8000);
    utimesSync(txB, flushB, flushB);

    const inc = runIncrementalSync({ scope: 'cli_only', paths, now: new Date('2026-11-27T01:15:00Z') });
    const mA = buildSessionMetricsFromIncremental(inc.sessionsById.get(convA));
    const mB = buildSessionMetricsFromIncremental(inc.sessionsById.get(convB));
    assert.equal(mA.output_tps, 81.1, `Forward step duration must yield 81.1 t/s (never 405.5 t/s), got ${mA.output_tps}`);
    assert.equal(mB.output_tps, 100.0, `EOF mtimeMs fallback must yield 100.0 t/s, got ${mB.output_tps}`);

    // Verify protobuf decoder directly on large >16KB blob slicing
    const largeBlob = buildMockGenMetadataBlob({
      outputTokens: 1638,
      thinkingTokens: 728,
      responseTokens: 910,
      ttft: { sec: 4, nanos: 952_000_000 },
      streaming: { sec: 10, nanos: 133_000_000 },
      stepIndices: [9, 10],
      padBytes: 24_000
    });
    const decodedLarge = decodeGenMetadataTimingRow(largeBlob.subarray(0, 8192), largeBlob.subarray(-4096));
    assert.equal(decodedLarge.usage?.outputTokens, 1638);
    assert.equal(decodedLarge.ttft, 4.952);
    assert.equal(decodedLarge.streamingSec, 10.133);

    // 3) SQLite gen_metadata exact server timing priority + skipping in-progress row + CLI e2e
    if (await isSqliteAvailable()) {
      const { DatabaseSync } = await import('node:sqlite');
      mkdirSync(paths.cliConversationsDir, { recursive: true });
      const dbPath = join(paths.cliConversationsDir, `${convA}.db`);
      const db = new DatabaseSync(dbPath);
      try {
        db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)');
        const ins = db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)');
        // idx=1: completed large row (1638 / (4.952 + 10.133) = 108.6 t/s, ttft_ms = 4952)
        ins.run(1, largeBlob);
        // idx=2: newest row currently IN PROGRESS (no usage / no ttft / no streamingSec)
        ins.run(2, buildMockGenMetadataBlob({ stepIndices: [11] }));
      } finally {
        db.close();
      }

      const enrich1 = await enrichSessionsWithSqliteTiming({
        incrementalResult: inc,
        paths,
        explicitSessionId: convA
      });
      assert.equal(enrich1.changed, true, 'SQLite timing enrichment must detect new DB');
      const mASql = buildSessionMetricsFromIncremental(inc.sessionsById.get(convA));
      assert.equal(mASql.output_tps, 108.6, `SQLite exact timing must yield 108.6 t/s (skipping in-progress idx=2), got ${mASql.output_tps}`);
      assert.equal(mASql.ttft_ms, 4952, `SQLite exact timing must populate ttft_ms=4952, got ${mASql.ttft_ms}`);

      // Second call with unchanged DB signature must hit cache (changed=false)
      const enrich2 = await enrichSessionsWithSqliteTiming({
        incrementalResult: inc,
        paths,
        explicitSessionId: convA
      });
      assert.equal(enrich2.changed, false, 'Unchanged DB signature must skip re-reading SQLite');

      // End-to-end `agy-hud sync` -> `agy-hud statusline` must display 108.6 t/s (never 405.5)
      const syncSnap = JSON.parse(execFileSync(process.execPath, [BIN_PATH, 'sync', '--session', convA], {
        env: { ...process.env, AGY_HUD_HOME: work },
        encoding: 'utf8'
      }));
      assert.equal(syncSnap.active_session.output_tps, 108.6);
      assert.equal(syncSnap.active_session.ttft_ms, 4952);

      const slOut = stripAnsi(execFileSync(process.execPath, [BIN_PATH, 'statusline', '--no-color'], {
        env: { ...process.env, AGY_HUD_HOME: work, AGY_HUD_NO_BG_SYNC: '1' },
        input: JSON.stringify({
          conversation_id: convA,
          terminal_width: 120,
          context_window: { context_window_size: 1_000_000, used_percentage: 14 }
        }),
        encoding: 'utf8'
      }));
      assert.ok(slOut.includes('108.6 t/s') && !slOut.includes('405.5'), `Statusline must render exact 108.6 t/s: ${slOut}`);
    }

    pass('Accurate speed timing (SQLite exact ttft+streaming, in-progress skip, forward transcript fallback & v1 cache reset)');
  } finally {
    if (prevHome === undefined) delete process.env.AGY_HUD_HOME;
    else process.env.AGY_HUD_HOME = prevHome;
    rmSync(work, { recursive: true, force: true });
  }
}

function testDailyWeeklyQuotaTrackerAndReset() {
  const work = mkdtempSync(join(tmpdir(), 'agy-hud-weekly-'));
  const prevHome = process.env.AGY_HUD_HOME;
  process.env.AGY_HUD_HOME = work;
  try {
    // Use local-time Date constructors so calendar-day assertions work in every timezone
    const localMs = (y, m, d, hh, mm, ss = 0) => new Date(y, m - 1, d, hh, mm, ss, 0).getTime();
    const localSec = (y, m, d, hh, mm, ss = 0) => Math.floor(localMs(y, m, d, hh, mm, ss) / 1000);

    // 1) Normal mid-week accumulation + oscillation & stale multi-tab protection
    const t0900 = localMs(2026, 11, 27, 9, 0);
    const midWeekReset = localSec(2026, 12, 1, 14, 0);
    let e = applyWeeklyPoolObservation(null, { weekly_remaining_percent: 64, weekly_resets_at: midWeekReset }, { nowMs: t0900 });
    assert.equal(e.changed, true);
    assert.equal(e.entry.used_today_percent, 0);
    assert.equal(e.entry.reset_count_today, 0);

    e = applyWeeklyPoolObservation(e.entry, { weekly_remaining_percent: 60.5, weekly_resets_at: midWeekReset }, { nowMs: localMs(2026, 11, 27, 10, 0) });
    assert.equal(e.changed, true);
    assert.equal(e.entry.used_today_percent, 3.5);

    e = applyWeeklyPoolObservation(e.entry, { weekly_remaining_percent: 50, weekly_resets_at: midWeekReset }, { nowMs: localMs(2026, 11, 27, 11, 0) });
    assert.equal(e.entry.used_today_percent, 14);

    // Rounding jitter (+0.2%) & stale idle tab (61%) in same cycle must NOT inflate usage
    const jitter = applyWeeklyPoolObservation(e.entry, { weekly_remaining_percent: 50.2, weekly_resets_at: midWeekReset }, { nowMs: localMs(2026, 11, 27, 11, 5) });
    assert.equal(jitter.changed, false);
    assert.equal(jitter.entry.used_today_percent, 14);
    const staleTab = applyWeeklyPoolObservation(jitter.entry, { weekly_remaining_percent: 61, weekly_resets_at: midWeekReset }, { nowMs: localMs(2026, 11, 27, 11, 6) });
    assert.equal(staleTab.changed, false);
    assert.equal(staleTab.entry.used_today_percent, 14);
    e = applyWeeklyPoolObservation(staleTab.entry, { weekly_remaining_percent: 48, weekly_resets_at: midWeekReset }, { nowMs: localMs(2026, 11, 27, 11, 10) });
    assert.equal(e.entry.used_today_percent, 16);

    // 2) Mid-day weekly reset: pre-reset 23% (35% -> 12%) + post-reset 6% (100% -> 94%) -> 29%, then 82% -> 41%
    const resetToday14 = localSec(2026, 11, 27, 14, 0);
    const resetNextWk14 = localSec(2026, 12, 4, 14, 0);
    let r = applyWeeklyPoolObservation(null, { weekly_remaining_percent: 35, weekly_resets_at: resetToday14 }, { nowMs: localMs(2026, 11, 27, 9, 0) });
    r = applyWeeklyPoolObservation(r.entry, { weekly_remaining_percent: 12, weekly_resets_at: resetToday14 }, { nowMs: localMs(2026, 11, 27, 13, 50) });
    assert.equal(r.entry.used_today_percent, 23);
    assert.equal(r.entry.reset_count_today, 0);

    r = applyWeeklyPoolObservation(r.entry, { weekly_remaining_percent: 94, weekly_resets_at: resetNextWk14 }, { nowMs: localMs(2026, 11, 27, 14, 5) });
    assert.equal(r.changed, true);
    assert.equal(r.entry.reset_count_today, 1);
    assert.equal(r.entry.pre_reset_used_percent, 23);
    assert.equal(r.entry.used_today_percent, 29);

    r = applyWeeklyPoolObservation(r.entry, { weekly_remaining_percent: 82, weekly_resets_at: resetNextWk14 }, { nowMs: localMs(2026, 11, 27, 16, 0) });
    assert.equal(r.entry.used_today_percent, 41);
    assert.equal(r.entry.pre_reset_used_percent, 23);
    assert.equal(r.entry.reset_count_today, 1);

    // Stale pre-reset tab arriving AFTER reset must be completely ignored
    const staleOldCycle = applyWeeklyPoolObservation(r.entry, { weekly_remaining_percent: 10, weekly_resets_at: resetToday14 }, { nowMs: localMs(2026, 11, 27, 16, 1) });
    assert.equal(staleOldCycle.changed, false);
    assert.equal(staleOldCycle.entry.used_today_percent, 41);

    // 2b) Idle-full weekly reset (resetsAt=null) MUST preserve monotonic watermark so a stale
    // pre-reset tab cannot inject phantom (100 - oldRem)% usage or double-count reset_count_today
    const resetToday0911 = localSec(2026, 12, 1, 9, 11, 37);
    const resetNextWk0924 = localSec(2026, 12, 8, 9, 24, 52);
    let ng = applyWeeklyPoolObservation(
      applyWeeklyPoolObservation(null, { weekly_remaining_percent: 15.4, weekly_resets_at: resetToday0911 }, { nowMs: localMs(2026, 11, 30, 23, 55) }).entry,
      { weekly_remaining_percent: 15.4, weekly_resets_at: resetToday0911 },
      { nowMs: localMs(2026, 12, 1, 0, 0, 1) }
    );
    assert.equal(ng.entry.used_today_percent, 0);
    assert.equal(ng.entry.reset_count_today, 0);
    // Server emits untouched full bucket (100%, resets_at=null) right after 09:11:37
    ng = applyWeeklyPoolObservation(ng.entry, { weekly_remaining_percent: 100, weekly_resets_at: null }, { nowMs: localMs(2026, 12, 1, 9, 12, 0) });
    assert.equal(ng.changed, true);
    assert.equal(ng.entry.reset_count_today, 1);
    assert.equal(ng.entry.last_resets_at, null);
    assert.equal(ng.entry.min_resets_at, resetToday0911, 'Idle-full reset must preserve expired reset watermark');
    // Stale concurrent tab replays pre-reset payload (15.4%, reset=09:11:37) at 09:12:30 (only 53s past reset!)
    const ngStaleAfterNull = applyWeeklyPoolObservation(ng.entry, { weekly_remaining_percent: 15.4, weekly_resets_at: resetToday0911 }, { nowMs: localMs(2026, 12, 1, 9, 12, 30) });
    assert.equal(ngStaleAfterNull.changed, false, 'Stale pre-reset tab after idle-full null reset must be rejected');
    assert.equal(ngStaleAfterNull.entry.used_today_percent, 0);
    assert.equal(ngStaleAfterNull.entry.reset_count_today, 1);
    // First real turn in new weekly cycle arrives at 09:24:52 (98.8%, reset=12-08 09:24:52)
    ng = applyWeeklyPoolObservation(ngStaleAfterNull.entry, { weekly_remaining_percent: 98.8, weekly_resets_at: resetNextWk0924 }, { nowMs: localMs(2026, 12, 1, 9, 25, 0) });
    assert.equal(ng.changed, true);
    assert.equal(ng.entry.used_today_percent, 1.2, 'Post-reset usage must be exact 1.2% without phantom 84.6%');
    assert.equal(ng.entry.pre_reset_used_percent, 0);
    assert.equal(ng.entry.reset_count_today, 1, 'New cycle pinning must not double-count reset_count_today');
    assert.equal(ng.entry.last_resets_at, resetNextWk0924);

    // 2c) Legacy ledger entry (missing min_resets_at, last_resets_at=null after reset) must still reject expired resetsAt <= nowSec
    const legacyPostNull = {
      day_key: '2026-12-01',
      used_today_percent: 0,
      pre_reset_used_percent: 0,
      reset_count_today: 1,
      cycle_start_remaining_percent: 100,
      cycle_min_remaining_percent: 100,
      last_remaining_percent: 100,
      last_resets_at: null,
      first_observed_at_ms: localMs(2026, 12, 1, 0, 0, 1),
      last_observed_at_ms: localMs(2026, 12, 1, 9, 12, 0),
      baseline_complete: true,
      unobserved_gap_percent: 0
    };
    const legacyExpired = applyWeeklyPoolObservation(legacyPostNull, { weekly_remaining_percent: 15.4, weekly_resets_at: resetToday0911 }, { nowMs: localMs(2026, 12, 1, 9, 12, 15) });
    assert.equal(legacyExpired.changed, false, 'Legacy null-reset entry must reject already-expired resetsAt');
    assert.equal(legacyExpired.entry.used_today_percent, 0);

    // 2d) Day rollover must ignore already-expired stale pre-reset observation & preserve watermark on overnight idle-full reset
    const yestExp = applyWeeklyPoolObservation(null, { weekly_remaining_percent: 15.4, weekly_resets_at: resetToday0911 }, { nowMs: localMs(2026, 11, 30, 22, 0) }).entry;
    const rolloverExpired = applyWeeklyPoolObservation(yestExp, { weekly_remaining_percent: 15.4, weekly_resets_at: resetToday0911 }, { nowMs: localMs(2026, 12, 1, 10, 0) });
    assert.equal(rolloverExpired.changed, false, 'Day rollover must ignore already-expired pre-reset payload');
    assert.equal(rolloverExpired.entry.day_key, '2026-11-30');
    const rolloverIdleFull = applyWeeklyPoolObservation(yestExp, { weekly_remaining_percent: 100, weekly_resets_at: null }, { nowMs: localMs(2026, 12, 1, 9, 12, 0) });
    assert.equal(rolloverIdleFull.changed, true);
    assert.equal(rolloverIdleFull.entry.reset_count_today, 1);
    assert.equal(rolloverIdleFull.entry.min_resets_at, resetToday0911);
    const staleAfterRolloverIdle = applyWeeklyPoolObservation(rolloverIdleFull.entry, { weekly_remaining_percent: 15.4, weekly_resets_at: resetToday0911 }, { nowMs: localMs(2026, 12, 1, 9, 13, 0) });
    assert.equal(staleAfterRolloverIdle.changed, false, 'Stale tab after overnight idle-full rollover must be rejected');

    // 3) Extreme mid-day reset cases: >100% cumulative across reset & post-reset rem lower than pre-reset rem
    let over = applyWeeklyPoolObservation(null, { weekly_remaining_percent: 90, weekly_resets_at: resetToday14 }, { nowMs: localMs(2026, 11, 27, 9, 0) });
    over = applyWeeklyPoolObservation(over.entry, { weekly_remaining_percent: 10, weekly_resets_at: resetToday14 }, { nowMs: localMs(2026, 11, 27, 13, 0) });
    assert.equal(over.entry.used_today_percent, 80);
    over = applyWeeklyPoolObservation(over.entry, { weekly_remaining_percent: 65, weekly_resets_at: resetNextWk14 }, { nowMs: localMs(2026, 11, 27, 17, 0) });
    assert.equal(over.entry.used_today_percent, 115, 'Cumulative today usage across a reset may exceed 100%');

    let lowerAfter = applyWeeklyPoolObservation(null, { weekly_remaining_percent: 100, weekly_resets_at: resetToday14 }, { nowMs: localMs(2026, 11, 27, 9, 0) });
    lowerAfter = applyWeeklyPoolObservation(lowerAfter.entry, { weekly_remaining_percent: 90, weekly_resets_at: resetToday14 }, { nowMs: localMs(2026, 11, 27, 13, 0) });
    lowerAfter = applyWeeklyPoolObservation(lowerAfter.entry, { weekly_remaining_percent: 85, weekly_resets_at: resetNextWk14 }, { nowMs: localMs(2026, 11, 27, 15, 0) });
    assert.equal(lowerAfter.entry.used_today_percent, 25, 'New cycle resets_at shift must add 100 - 85 = 15% even when rem < prevRem');

    // Missing resets_at fallback (>=10% upward jump)
    let noTs = applyWeeklyPoolObservation(null, { weekly_remaining_percent: 30, weekly_resets_at: null }, { nowMs: localMs(2026, 11, 27, 9, 0) });
    noTs = applyWeeklyPoolObservation(noTs.entry, { weekly_remaining_percent: 15, weekly_resets_at: null }, { nowMs: localMs(2026, 11, 27, 12, 0) });
    noTs = applyWeeklyPoolObservation(noTs.entry, { weekly_remaining_percent: 96, weekly_resets_at: null }, { nowMs: localMs(2026, 11, 27, 14, 10) });
    assert.equal(noTs.entry.reset_count_today, 1);
    assert.equal(noTs.entry.used_today_percent, 19);

    // 4) First-ever observation when weekly window started earlier TODAY (resets_at - 7d is today)
    const resetToday08NextWk = localSec(2026, 12, 4, 8, 0);
    const firstPostReset = applyWeeklyPoolObservation(null, { weekly_remaining_percent: 92, weekly_resets_at: resetToday08NextWk }, { nowMs: localMs(2026, 11, 27, 11, 30) });
    assert.equal(firstPostReset.entry.used_today_percent, 8);
    assert.equal(firstPostReset.entry.reset_count_today, 1);

    // 5) Midnight day rollovers, heartbeat refresh & baseline completeness:
    // 5a) Long overnight gap with unobserved drop (yesterday 18:00 @ 80% -> today 09:00 @ 60%) -> 0%+ with gap=20
    const yest18 = applyWeeklyPoolObservation(null, { weekly_remaining_percent: 80, weekly_resets_at: midWeekReset }, { nowMs: localMs(2026, 11, 26, 18, 0) }).entry;
    const today09 = applyWeeklyPoolObservation(yest18, { weekly_remaining_percent: 60, weekly_resets_at: midWeekReset }, { nowMs: localMs(2026, 11, 27, 9, 0) }).entry;
    assert.equal(today09.used_today_percent, 0);
    assert.equal(today09.reset_count_today, 0);
    assert.equal(today09.baseline_complete, false, 'Overnight unobserved drop must mark baseline_complete=false');
    assert.equal(today09.unobserved_gap_percent, 20, 'Overnight unobserved drop must record gap=20%');

    // 5a-2) Clean overnight rollover with zero drop (yesterday 22:00 @ 80% -> today 09:00 @ 80%) -> complete baseline
    const yest22 = applyWeeklyPoolObservation(null, { weekly_remaining_percent: 80, weekly_resets_at: midWeekReset }, { nowMs: localMs(2026, 11, 26, 22, 0) }).entry;
    const today09Clean = applyWeeklyPoolObservation(yest22, { weekly_remaining_percent: 80, weekly_resets_at: midWeekReset }, { nowMs: localMs(2026, 11, 27, 9, 0) }).entry;
    assert.equal(today09Clean.used_today_percent, 0);
    assert.equal(today09Clean.baseline_complete, true, 'Zero overnight drop from yesterday must mark baseline_complete=true');
    assert.equal(today09Clean.unobserved_gap_percent, 0);
    const cold100 = applyWeeklyPoolObservation(null, { weekly_remaining_percent: 100, weekly_resets_at: midWeekReset }, { nowMs: localMs(2026, 11, 27, 9, 0) }).entry;
    assert.equal(cold100.baseline_complete, true, '100% remaining on cold start has complete baseline');

    // 5a-3) Overnight slight upward rebound (+0.2% / +2.0% same cycle) & IEEE-754 0.1% boundary regression
    const yest788 = applyWeeklyPoolObservation(null, { weekly_remaining_percent: 78.8, weekly_resets_at: midWeekReset }, { nowMs: localMs(2026, 11, 26, 22, 0) }).entry;
    const todayRebound02 = applyWeeklyPoolObservation(yest788, { weekly_remaining_percent: 79.0, weekly_resets_at: midWeekReset }, { nowMs: localMs(2026, 11, 27, 7, 14) }).entry;
    assert.equal(todayRebound02.used_today_percent, 0);
    assert.equal(todayRebound02.baseline_complete, true, 'Minor same-cycle overnight upward rebound (+0.2%) must keep baseline_complete=true');
    assert.equal(todayRebound02.unobserved_gap_percent, 0);

    const todayRebound20 = applyWeeklyPoolObservation(
      applyWeeklyPoolObservation(null, { weekly_remaining_percent: 77.0, weekly_resets_at: midWeekReset }, { nowMs: localMs(2026, 11, 26, 22, 0) }).entry,
      { weekly_remaining_percent: 79.0, weekly_resets_at: midWeekReset },
      { nowMs: localMs(2026, 11, 27, 7, 14) }
    ).entry;
    assert.equal(todayRebound20.baseline_complete, true, 'Upward rebound within 2.0% tolerance must keep baseline_complete=true');
    assert.equal(todayRebound20.unobserved_gap_percent, 0);

    const todayAnomalousJump = applyWeeklyPoolObservation(
      applyWeeklyPoolObservation(null, { weekly_remaining_percent: 50.0, weekly_resets_at: midWeekReset }, { nowMs: localMs(2026, 11, 26, 22, 0) }).entry,
      { weekly_remaining_percent: 79.0, weekly_resets_at: midWeekReset },
      { nowMs: localMs(2026, 11, 27, 7, 14) }
    ).entry;
    assert.equal(todayAnomalousJump.baseline_complete, false, 'Anomalous >2% overnight jump must stay conservatively baseline_complete=false');
    assert.equal(todayAnomalousJump.unobserved_gap_percent, 0);

    // Exhaustive IEEE-754 check: every 0.1% step (drop or +0.1% bounce) in 0.0..100.0 must stay clean,
    // and every 0.2% drop must consistently flag baseline_complete=false with unobserved_gap_percent=0.2.
    for (let tenths = 1; tenths <= 998; tenths += 1) {
      const prevPct = Number((tenths / 10).toFixed(1));
      const drop01Pct = Number(((tenths - 1) / 10).toFixed(1));
      const yestEntry = applyWeeklyPoolObservation(null, { weekly_remaining_percent: prevPct, weekly_resets_at: midWeekReset }, { nowMs: localMs(2026, 11, 26, 22, 0) }).entry;
      const rollDrop01 = applyWeeklyPoolObservation(yestEntry, { weekly_remaining_percent: drop01Pct, weekly_resets_at: midWeekReset }, { nowMs: localMs(2026, 11, 27, 7, 14) }).entry;
      assert.equal(rollDrop01.baseline_complete, true, `0.1% overnight drop ${prevPct}->${drop01Pct} must not fail IEEE-754 tolerance`);
      assert.equal(rollDrop01.unobserved_gap_percent, 0);
    }
    const yest792 = applyWeeklyPoolObservation(null, { weekly_remaining_percent: 79.2, weekly_resets_at: midWeekReset }, { nowMs: localMs(2026, 11, 26, 22, 0) }).entry;
    const rollDrop02 = applyWeeklyPoolObservation(yest792, { weekly_remaining_percent: 79.0, weekly_resets_at: midWeekReset }, { nowMs: localMs(2026, 11, 27, 7, 14) }).entry;
    assert.equal(rollDrop02.baseline_complete, false, '0.2% real overnight drop must flag baseline_complete=false');
    assert.equal(rollDrop02.unobserved_gap_percent, 0.2, '0.2% real overnight drop must record unobserved_gap_percent=0.2');

    // Legacy v1 entry without first_observed_at_ms that already consumed quota must NOT misreport last_observed_at_ms as start time
    const legacyMigrated = applyWeeklyPoolObservation({
      day_key: '2026-11-27',
      used_today_percent: 1.6,
      pre_reset_used_percent: 0,
      reset_count_today: 0,
      cycle_start_remaining_percent: 88.1,
      cycle_min_remaining_percent: 86.5,
      last_remaining_percent: 86.5,
      last_resets_at: midWeekReset,
      last_observed_at_ms: localMs(2026, 11, 27, 13, 55)
    }, { weekly_remaining_percent: 86.4, weekly_resets_at: midWeekReset }, { nowMs: localMs(2026, 11, 27, 13, 58) }).entry;
    assert.equal(legacyMigrated.baseline_complete, false);
    assert.equal(legacyMigrated.first_observed_at_ms, null, 'Legacy entry with used > 0 must keep first_observed_at_ms=null');
    assert.equal(legacyMigrated.used_today_percent, 1.7);

    // 5b) Active midnight-spanning turn (yesterday 23:50 @ 72% -> today 00:05 @ 70%) -> bridges 2%
    const yest2350 = applyWeeklyPoolObservation(null, { weekly_remaining_percent: 72, weekly_resets_at: midWeekReset }, { nowMs: localMs(2026, 11, 26, 23, 50) }).entry;
    const today0005 = applyWeeklyPoolObservation(yest2350, { weekly_remaining_percent: 70, weekly_resets_at: midWeekReset }, { nowMs: localMs(2026, 11, 27, 0, 5) }).entry;
    assert.equal(today0005.used_today_percent, 2);
    assert.equal(today0005.baseline_complete, true);

    // 5b-2) Heartbeat refresh regression: 21:00 drop (80%), active again at 23:55 (still 80%) refreshes
    // last_observed_at_ms while stale tab (85%) does NOT, so 00:05 turn (78%) bridges 2% accurately
    const yest21 = applyWeeklyPoolObservation(null, { weekly_remaining_percent: 80, weekly_resets_at: midWeekReset }, { nowMs: localMs(2026, 11, 26, 21, 0) }).entry;
    const hb2355 = applyWeeklyPoolObservation(yest21, { weekly_remaining_percent: 80, weekly_resets_at: midWeekReset }, { nowMs: localMs(2026, 11, 26, 23, 55) });
    assert.equal(hb2355.changed, true, 'Throttled heartbeat (>=8m) with current rem must refresh last_observed_at_ms');
    assert.equal(hb2355.entry.last_observed_at_ms, localMs(2026, 11, 26, 23, 55));
    const stale2356 = applyWeeklyPoolObservation(hb2355.entry, { weekly_remaining_percent: 85, weekly_resets_at: midWeekReset }, { nowMs: localMs(2026, 11, 26, 23, 56) });
    assert.equal(stale2356.changed, false, 'Stale tab with higher rem must not trigger heartbeat refresh');
    const bridgedAfterHb = applyWeeklyPoolObservation(hb2355.entry, { weekly_remaining_percent: 78, weekly_resets_at: midWeekReset }, { nowMs: localMs(2026, 11, 27, 0, 5) }).entry;
    assert.equal(bridgedAfterHb.used_today_percent, 2, 'Heartbeat-refreshed late-night session must bridge midnight turn');
    assert.equal(bridgedAfterHb.baseline_complete, true);

    // 5c) Overnight reset that happened TODAY at 08:00 (first sample at 09:30 is 95%) -> 5% + reset_count_today=1
    const yestBeforeReset = applyWeeklyPoolObservation(null, { weekly_remaining_percent: 20, weekly_resets_at: localSec(2026, 11, 27, 8, 0) }, { nowMs: localMs(2026, 11, 26, 22, 0) }).entry;
    const todayAfterMorningReset = applyWeeklyPoolObservation(yestBeforeReset, { weekly_remaining_percent: 95, weekly_resets_at: resetToday08NextWk }, { nowMs: localMs(2026, 11, 27, 9, 30) }).entry;
    assert.equal(todayAfterMorningReset.used_today_percent, 5);
    assert.equal(todayAfterMorningReset.reset_count_today, 1);
    assert.equal(todayAfterMorningReset.baseline_complete, true);

    // 5d) Reset happened 2 days ago (not today) -> clean 0%+ partial baseline
    const threeDaysAgo = applyWeeklyPoolObservation(null, { weekly_remaining_percent: 20, weekly_resets_at: localSec(2026, 11, 25, 8, 0) }, { nowMs: localMs(2026, 11, 24, 18, 0) }).entry;
    const todayOldReset = applyWeeklyPoolObservation(threeDaysAgo, { weekly_remaining_percent: 85, weekly_resets_at: localSec(2026, 12, 2, 8, 0) }, { nowMs: localMs(2026, 11, 27, 9, 30) }).entry;
    assert.equal(todayOldReset.used_today_percent, 0);
    assert.equal(todayOldReset.reset_count_today, 0);
    assert.equal(todayOldReset.baseline_complete, false);

    // 5e) Desktop host_status_cache_v1.json multi-LS entries parsing & same-day earlier anchor backfill
    const mockDesktopHostCache = {
      version: 1,
      entries: {
        ls_stale: {
          at: localMs(2026, 11, 27, 8, 0),
          quotaStatus: { stale: true, summaryStale: true },
          quotaSummaryGroups: [{
            displayName: 'Gemini Models',
            buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.99, resetTime: new Date(midWeekReset * 1000).toISOString() }]
          }]
        },
        ls_afternoon: {
          at: localMs(2026, 11, 27, 12, 0),
          quotaStatus: { stale: false, summaryStale: false },
          quotaSummaryGroups: [
            {
              displayName: 'Gemini Models',
              buckets: [
                { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.80, resetTime: new Date(localMs(2026, 11, 27, 14, 0)).toISOString() },
                { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.85, resetTime: new Date(midWeekReset * 1000).toISOString() }
              ]
            },
            {
              displayName: 'Claude and GPT models',
              buckets: [
                { bucketId: '3p-5h', window: '5h', remainingFraction: 1 },
                { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0.63, resetTime: new Date(midWeekReset * 1000).toISOString() }
              ]
            }
          ]
        },
        ls_morning: {
          at: localMs(2026, 11, 27, 9, 0),
          quotaStatus: { stale: false, summaryStale: false },
          quotas: [
            {
              id: 'summary:gemini models|gemini-5h+gemini-weekly',
              fiveHour: { remainingFraction: 0.95 },
              weekly: { remainingFraction: 0.95, resetTime: new Date(midWeekReset * 1000).toISOString() }
            }
          ]
        }
      }
    };
    const hostObs = extractHostCacheObservations(mockDesktopHostCache);
    assert.equal(hostObs.length, 2, 'extractHostCacheObservations must parse multi-LS entries and skip stale entries');
    assert.equal(hostObs[0].observed_at_ms, localMs(2026, 11, 27, 9, 0));
    assert.equal(hostObs[0].pools[0].weekly_remaining_percent, 95);
    assert.equal(hostObs[1].observed_at_ms, localMs(2026, 11, 27, 12, 0));
    assert.equal(hostObs[1].pools[0].weekly_remaining_percent, 85);
    const normNewest = normalizeHostCacheQuotas(mockDesktopHostCache);
    assert.equal(normNewest.pools.find((p) => p.id === 'gemini')?.weekly_remaining_percent, 85);

    // Backfill earlier-same-day Desktop anchor (09:00 @ 95%) after CLI cold-started at 11:00 @ 88%,
    // then apply later Desktop observation (12:00 @ 85%) -> 10% total (95% -> 85%)
    let merged = updateWeeklyQuotaLedger(null, [{ id: 'gemini', weekly_remaining_percent: 88, weekly_resets_at: midWeekReset }], { nowMs: localMs(2026, 11, 27, 11, 0) });
    assert.equal(merged.byPool.gemini.used_today_percent, 0);
    assert.equal(merged.byPool.gemini.baseline_complete, false);
    for (const obs of hostObs) {
      merged = updateWeeklyQuotaLedger(merged.ledger, obs.pools, {
        nowMs: obs.observed_at_ms,
        onlyIfNewer: true,
        allowEarlierSameDayAnchor: true
      });
    }
    assert.equal(merged.byPool.gemini.used_today_percent, 10, 'Earlier-same-day Desktop anchor + forward sync must compute 95% -> 85% = 10%');
    assert.equal(merged.byPool.gemini.first_observed_at_ms, localMs(2026, 11, 27, 9, 0));

    // End-to-end composeSnapshot wiring with Desktop host_status_cache_v1.json (backfill + forward)
    const snapDeskWork = mkdtempSync(join(tmpdir(), 'agy-hud-desk-'));
    const prevDeskHome = process.env.AGY_HUD_HOME;
    try {
      process.env.AGY_HUD_HOME = snapDeskWork;
      const dPaths = resolveHudPaths();
      const nowLiveMs = Date.now();
      const todayStart = new Date(nowLiveMs);
      todayStart.setHours(0, 0, 0, 0);
      const dayStartMs = todayStart.getTime();
      const span = Math.max(3000, nowLiveMs - dayStartMs);
      const tAnchorMs = dayStartMs + Math.floor(span * 0.25);
      const tCliMs = dayStartMs + Math.floor(span * 0.6);
      const tLiveMs = dayStartMs + span;
      const liveResetIso = new Date(tLiveMs + 4 * 86_400_000).toISOString();
      mkdirSync(dirname(dPaths.desktopHostCachePath), { recursive: true });
      writeFileSync(dPaths.desktopHostCachePath, JSON.stringify({
        version: 1,
        entries: {
          ls_morning: {
            at: tAnchorMs,
            quotaStatus: { stale: false, summaryStale: false },
            quotaSummaryGroups: [{
              displayName: 'Gemini Models',
              buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.96, resetTime: liveResetIso }]
            }]
          }
        }
      }));
      // Simulate CLI cold-starting later today at 90% before background sync runs composeSnapshot
      mkdirSync(dPaths.dataDir, { recursive: true });
      const cliInit = updateWeeklyQuotaLedger(null, [{
        id: 'gemini',
        weekly_remaining_percent: 90,
        weekly_resets_at: Math.round(Date.parse(liveResetIso) / 1000)
      }], { nowMs: tCliMs });
      writeFileSync(dPaths.quotaLedgerPath, JSON.stringify(cliInit.ledger));
      const { snapshot: deskSnap } = composeSnapshot({
        incrementalResult: null,
        buildSessionFn: null,
        liveFacts: {
          observed_at: Math.floor(tLiveMs / 1000),
          observed_at_ms: tLiveMs,
          has_stdin_payload: true,
          quotas: normalizeAgyQuotaMap({
            'gemini-weekly': { remaining_fraction: 0.89, resets_at: Math.round(Date.parse(liveResetIso) / 1000) }
          }, { nowMs: tLiveMs })
        },
        paths: dPaths
      });
      assert.equal(deskSnap.quotas.gemini.weekly.used_today_percent, 7, 'composeSnapshot must backfill morning Desktop 96% anchor -> live 89% = 7%');
      assert.equal(deskSnap.quotas.gemini.weekly.first_observed_at_ms, tAnchorMs);
    } finally {
      if (prevDeskHome === undefined) delete process.env.AGY_HUD_HOME;
      else process.env.AGY_HUD_HOME = prevDeskHome;
      rmSync(snapDeskWork, { recursive: true, force: true });
    }

    // 6) Statusline rendering: complete vs partial baseline (+), 2-line + genuine 3-line + reset ↻ tag + stale-day guard
    const now16 = localMs(2026, 11, 27, 16, 0);
    const ledgerWithReset = {
      version: 1,
      updated_at_ms: now16,
      pools: {
        gemini: { ...r.entry, baseline_complete: true },
        non_gemini: {
          ...applyWeeklyPoolObservation(
            applyWeeklyPoolObservation(null, { weekly_remaining_percent: 91, weekly_resets_at: midWeekReset }, { nowMs: localMs(2026, 11, 27, 9, 0) }).entry,
            { weekly_remaining_percent: 88, weekly_resets_at: midWeekReset },
            { nowMs: now16 }
          ).entry,
          baseline_complete: true
        }
      }
    };
    const renderPayload = {
      conversation_id: '11111111-2222-3333-4444-555555555555',
      terminal_width: 120,
      context_window: { context_window_size: 1_000_000, used_percentage: 40 },
      quota: {
        'gemini-5h': { remaining_fraction: 0.75, resets_at: Math.floor(now16 / 1000) + 7200 },
        'gemini-weekly': { remaining_fraction: 0.82, resets_at: resetNextWk14 },
        '3p-5h': { remaining_fraction: 0.90, resets_at: Math.floor(now16 / 1000) + 14400 },
        '3p-weekly': { remaining_fraction: 0.88, resets_at: midWeekReset }
      }
    };
    const renderSummaryNoColab = {
      lines: 3,
      color: false,
      session_id: '11111111-2222-3333-4444-555555555555',
      avg_cache: 85,
      tps: 60,
      sess_cost: 1.2,
      sess_saved: 3.4,
      today_tokens: 2_000_000,
      today_cost: 5.5,
      month_tokens: 40_000_000,
      month_cost: 110
    };
    const out3NoColab = stripAnsi(renderStatusLine(renderPayload, renderSummaryNoColab, {
      lines: 3,
      color: false,
      nowMs: now16,
      quotaLedger: ledgerWithReset
    }));
    const rows3NoColab = out3NoColab.split('\n');
    assert.equal(rows3NoColab.length, 3, `3-line mode without Colab must produce 3 balanced lines:\n${out3NoColab}`);
    assert.ok(rows3NoColab[0].includes('40%') && rows3NoColab[0].includes('本会话 $1.20'));
    assert.ok(rows3NoColab[1].includes('本机今日 2.00M') && rows3NoColab[1].includes('本月 40.0M'));
    assert.ok(
      rows3NoColab[2].includes('配额池 Gemini') && rows3NoColab[2].includes('周 余82% (今用41%↻)') && rows3NoColab[2].includes('周 余88% (今用3%)'),
      `3-line L3 must distinguish server quota pool & show complete-baseline weekly consumption:\n${rows3NoColab[2]}`
    );

    // Partial baseline must clearly surface `+` so mid-day cold starts never masquerade as full-day totals
    const partialLedger = {
      ...ledgerWithReset,
      pools: {
        gemini: { ...r.entry, baseline_complete: false },
        non_gemini: { ...ledgerWithReset.pools.non_gemini, baseline_complete: false }
      }
    };
    const outPartial = stripAnsi(renderStatusLine(renderPayload, renderSummaryNoColab, {
      lines: 2,
      color: false,
      nowMs: now16,
      quotaLedger: partialLedger
    }));
    assert.ok(
      outPartial.includes('周 余82% (今用41%+↻)') && outPartial.includes('周 余88% (今用3%+)'),
      `Partial baseline must render '+' suffix transparently:\n${outPartial}`
    );

    // 2-line wide also displays today's weekly consumption cleanly
    const out2Reset = stripAnsi(renderStatusLine(renderPayload, renderSummaryNoColab, {
      lines: 2,
      color: false,
      nowMs: now16,
      quotaLedger: ledgerWithReset
    }));
    assert.equal(out2Reset.split('\n').length, 2);
    assert.ok(out2Reset.split('\n')[1].includes('周 余82% (今用41%↻)') && out2Reset.split('\n')[1].includes('周 余88% (今用3%)'));

    // Stale summary from yesterday without live quota must NOT show yesterday's weekly usage
    const staleSummaryOut = stripAnsi(renderStatusLine(null, {
      lines: 2,
      color: false,
      quota_day: '2026-11-26',
      today_tokens: 0,
      today_cost: 0,
      pools: [{ id: 'gemini', five_hour_remaining_percent: 80, weekly_remaining_percent: 64, weekly_used_today_percent: 25, weekly_reset_count_today: 1 }]
    }, { lines: 2, color: false, nowMs: now16 }));
    assert.ok(!staleSummaryOut.includes('今用'), `Stale yesterday summary must hide weekly_used_today_percent: ${staleSummaryOut}`);

    // 7) CLI end-to-end across multiple statusline turns + mid-day weekly reset -> status & snapshot
    const paths = resolveHudPaths();
    const envCli = { ...process.env, AGY_HUD_HOME: work, AGY_HUD_NO_BG_SYNC: '1' };
    const nowSecLive = Math.floor(Date.now() / 1000);
    const oldResetLive = nowSecLive + 7200; // resets in 2h (today)
    const newResetLive = oldResetLive + 7 * 86_400; // shifted +7d after reset
    const runSl = (quota) => stripAnsi(execFileSync(process.execPath, [BIN_PATH, 'statusline', '--no-color'], {
      env: envCli,
      input: JSON.stringify({
        conversation_id: '11111111-2222-3333-4444-555555555555',
        terminal_width: 120,
        context_window: { context_window_size: 1_000_000, used_percentage: 20 },
        quota
      }),
      encoding: 'utf8'
    }));

    const turn1 = runSl({ 'gemini-5h': { remaining_fraction: 0.9 }, 'gemini-weekly': { remaining_fraction: 0.40, resets_at: oldResetLive } });
    assert.ok(turn1.includes('周 余40% (今用0%+)'), `Cold-start mid-week Turn 1 must initialize at 0%+: ${turn1}`);

    const turn2 = runSl({ 'gemini-5h': { remaining_fraction: 0.8 }, 'gemini-weekly': { remaining_fraction: 0.25, resets_at: oldResetLive } });
    assert.ok(turn2.includes('周 余25% (今用15%+)'), `Turn 2 must accumulate 15%+: ${turn2}`);

    const turn3 = runSl({ 'gemini-5h': { remaining_fraction: 0.95 }, 'gemini-weekly': { remaining_fraction: 0.92, resets_at: newResetLive } });
    assert.ok(turn3.includes('周 余92% (今用23%+↻)'), `Turn 3 after reset on partial-start day must show 23%+↻: ${turn3}`);

    assert.ok(existsSync(paths.quotaLedgerPath), 'quota_daily.v1.json must be persisted');
    const statusText = execFileSync(process.execPath, [BIN_PATH, 'status'], { env: envCli, encoding: 'utf8' });
    assert.ok(
      /今日周耗 23%\+（自 \d{2}:\d{2} 起计；今日已重置：重置前 15% \+ 重置后 8%）/.test(statusText),
      `agy-hud status must display transparent start-time & pre/post reset breakdown:\n${statusText}`
    );
    assert.ok(
      statusText.includes('口径说明:') && statusText.includes('共享池总消耗'),
      `agy-hud status must clarify local-token vs server-quota-pool scope:\n${statusText}`
    );
    const snapJson = JSON.parse(readFileSync(paths.snapshotPath, 'utf8'));
    assert.equal(snapJson.quotas.gemini.weekly.used_today_percent, 23);
    assert.equal(snapJson.quotas.gemini.weekly.pre_reset_used_percent, 15);
    assert.equal(snapJson.quotas.gemini.weekly.post_reset_used_percent, 8);
    assert.equal(snapJson.quotas.gemini.weekly.reset_count_today, 1);
    assert.equal(snapJson.quotas.gemini.weekly.baseline_complete, false);
    assert.ok(statSync(paths.summaryPath).size < 4096, 'summary with daily weekly fields must remain < 4KB');

    // Quick updateWeeklyQuotaLedger multi-pool sanity
    const multi = updateWeeklyQuotaLedger(null, normalizeAgyQuotaMap({
      'gemini-weekly': { remaining_fraction: 0.8, resets_at: midWeekReset },
      '3p-weekly': { remaining_fraction: 0.9, resets_at: midWeekReset }
    }).pools, { nowMs: t0900 });
    assert.equal(multi.byPool.gemini.used_today_percent, 0);
    assert.equal(multi.byPool.non_gemini.used_today_percent, 0);

    // 8) CJK display-width anti-overflow matrix across 1/2/3 lines, +/- Colab, heavy worst-case metrics (including +↻) & widths 60..140
    const heavyPayload = (width) => ({
      conversation_id: '11111111-2222-3333-4444-555555555555',
      terminal_width: width,
      context_window: {
        context_window_size: 1_048_576,
        used_percentage: 98,
        current_usage: { input_tokens: 800_000, cache_read_input_tokens: 180_000, cache_creation_input_tokens: 0 }
      },
      cost: { total_usd: 12.45 },
      quota: {
        'gemini-5h': { remaining_fraction: 0.12, resets_at: Math.floor(now16 / 1000) + 17460 },
        'gemini-weekly': { remaining_fraction: 0.64, resets_at: resetNextWk14 },
        '3p-5h': { remaining_fraction: 0.15, resets_at: Math.floor(now16 / 1000) + 17460 },
        '3p-weekly': { remaining_fraction: 0.88, resets_at: midWeekReset }
      }
    });
    const heavyBaseSummary = {
      lines: 2,
      color: false,
      session_id: '11111111-2222-3333-4444-555555555555',
      avg_cache: 18,
      last_cache: 18,
      cold_start: true,
      tps: 142.8,
      sess_cost: 12.45,
      sess_saved: 48.2,
      today_tokens: 24_200_000,
      today_cost: 68.5,
      month_tokens: 685_000_000,
      month_cost: 1924
    };
    const heavyColab = {
      tier: 'PRO+',
      cu: 184.2,
      rate: 13.1,
      hrs: 14.1,
      rt: { gpu: 'A100-40G', ram_u: 14, ram_t: 83, vram_u: 22, vram_t: 40, idle_m: 12 }
    };
    const heavyLedger = {
      version: 1,
      updated_at_ms: now16,
      pools: {
        gemini: {
          day_key: '2026-11-27',
          used_today_percent: 115,
          pre_reset_used_percent: 79,
          reset_count_today: 1,
          cycle_start_remaining_percent: 100,
          cycle_min_remaining_percent: 64,
          last_remaining_percent: 64,
          last_resets_at: resetNextWk14,
          first_observed_at_ms: localMs(2026, 11, 27, 12, 0),
          last_observed_at_ms: now16 - 1000,
          baseline_complete: false,
          unobserved_gap_percent: 8.6
        },
        non_gemini: {
          day_key: '2026-11-27',
          used_today_percent: 24,
          pre_reset_used_percent: 12,
          reset_count_today: 1,
          cycle_start_remaining_percent: 100,
          cycle_min_remaining_percent: 88,
          last_remaining_percent: 88,
          last_resets_at: midWeekReset,
          first_observed_at_ms: localMs(2026, 11, 27, 12, 0),
          last_observed_at_ms: now16 - 1000,
          baseline_complete: false,
          unobserved_gap_percent: 0
        }
      }
    };
    for (const linesCount of [1, 2, 3]) {
      for (const withColab of [false, true]) {
        const sum = withColab ? { ...heavyBaseSummary, colab: heavyColab } : heavyBaseSummary;
        for (const w of [60, 68, 74, 75, 80, 90, 100, 104, 105, 110, 117, 118, 120, 130, 140]) {
          const out = renderStatusLine(heavyPayload(w), sum, {
            lines: linesCount,
            color: true,
            colorDepth: 'truecolor',
            theme: 'nord',
            nowMs: now16,
            quotaLedger: heavyLedger
          });
          const rows = out.split('\n');
          assert.equal(rows.length, linesCount, `lines=${linesCount} colab=${withColab} w=${w} must render ${linesCount} rows`);
          rows.forEach((row, idx) => {
            const cols = measureDisplayWidth(row);
            assert.ok(
              cols <= w,
              `Display width overflow (+${cols - w}) at lines=${linesCount} colab=${withColab} w=${w} L${idx + 1}: ${stripAnsi(row)}`
            );
          });
        }
      }
    }

    pass('Daily weekly-quota consumption tracker, reset merge & CJK width anti-overflow matrix (1/2/3-line, +/- Colab)');
  } finally {
    if (prevHome === undefined) delete process.env.AGY_HUD_HOME;
    else process.env.AGY_HUD_HOME = prevHome;
    rmSync(work, { recursive: true, force: true });
  }
}

function buildTestZip(entries) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const raw = Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data), 'utf8');
    const crc = e.badCrc ? (crc32(raw) ^ 0x12345678) >>> 0 : crc32(raw);
    const comp = deflateRawSync(raw);
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(8, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(comp.length, 18);
    lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lfh, nameBuf, comp);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE((3 << 8) | 20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(8, 10);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(comp.length, 20);
    cdh.writeUInt32LE(raw.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    const mode = e.unixMode ?? (e.executable ? 0o100755 : 0o100644);
    cdh.writeUInt32LE((mode << 16) >>> 0, 38);
    cdh.writeUInt32LE(offset, 42);
    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + comp.length;
  }
  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralBuf, eocd]);
}

async function testAutoUpdater() {
  // Hot path must remain lazy: bin/agy-hud.mjs must not statically import updater.mjs
  const binSrc = readFileSync(BIN_PATH, 'utf8');
  assert.ok(!/^import\s+.*updater\.mjs/m.test(binSrc), 'bin/agy-hud.mjs must dynamically import updater.mjs only on update command');

  assert.equal(compareSemver('0.1.1', '0.1.0'), 1);
  assert.equal(compareSemver('0.1.0', '0.1.0'), 0);
  assert.equal(parseSemver('bad-ver'), null);
  assert.throws(() => extractZipBuffer(buildTestZip([{ name: '../evil.txt', data: 'x' }])), /越界路径/);
  assert.throws(() => extractZipBuffer(buildTestZip([{ name: 'agy-cli-hud/link', data: 'x', unixMode: 0o120777 }])), /符号链接/);
  assert.throws(() => extractZipBuffer(buildTestZip([{ name: 'agy-cli-hud/a.txt', data: 'abc', badCrc: true }])), /CRC-32/);

  const work = mkdtempSync(join(tmpdir(), 'agy-hud-upd-test-'));
  const targetDir = join(work, 'installed', 'agy-cli-hud');
  mkdirSync(join(targetDir, 'bin'), { recursive: true });
  mkdirSync(join(targetDir, 'lib'), { recursive: true });
  writeFileSync(join(targetDir, 'plugin.json'), JSON.stringify({
    name: 'agy-cli-hud',
    version: '0.1.0',
    repository: 'https://github.com/Dong-Kevin/agy-plugins'
  }));
  writeFileSync(join(targetDir, 'bin', 'agy-hud.mjs'), '#!/usr/bin/env node\n// old-0.1.0\n');
  writeFileSync(join(targetDir, 'lib', 'statusline.mjs'), '// old-0.1.0\n');

  const nextZip = buildTestZip([
    {
      name: 'agy-cli-hud/plugin.json',
      data: JSON.stringify({ name: 'agy-cli-hud', version: '0.1.1', repository: 'https://github.com/Dong-Kevin/agy-plugins' })
    },
    { name: 'agy-cli-hud/bin/agy-hud.mjs', data: '#!/usr/bin/env node\n// upgraded-0.1.1\n', executable: true },
    { name: 'agy-cli-hud/lib/statusline.mjs', data: '// upgraded-0.1.1\n' }
  ]);
  const validSha = createHash('sha256').update(nextZip).digest('hex');

  let mode = 'normal';
  let baseUrl = '';
  const srv = createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname === '/api/latest') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        tag_name: 'v2026.12.01',
        name: 'v2026.12.01',
        html_url: 'https://github.com/Dong-Kevin/agy-plugins/releases/tag/v2026.12.01',
        published_at: '2026-12-01T00:00:00Z',
        body: 'Test HUD release',
        assets: [
          { name: 'agy-cli-hud-v0.1.1.zip', size: nextZip.length, browser_download_url: `${baseUrl}/dl/zip` },
          { name: 'agy-cli-hud-v0.1.1.zip.sha256', size: 80, browser_download_url: `${baseUrl}/dl/sha` }
        ]
      }));
      return;
    }
    if (u.pathname === '/dl/sha') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(`${mode === 'bad-sha' ? '0'.repeat(64) : validSha}  agy-cli-hud-v0.1.1.zip\n`);
      return;
    }
    if (u.pathname === '/dl/zip') {
      res.writeHead(200, { 'Content-Type': 'application/zip' });
      res.end(nextZip);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    baseUrl = `http://127.0.0.1:${srv.address().port}`;
    const env = {
      ...process.env,
      AGY_HUD_HOME: work,
      AGY_HUD_UPDATE_TARGET_DIR: targetDir,
      AGY_HUD_UPDATE_API_URL: `${baseUrl}/api/latest`,
      AGY_HUD_UPDATE_ALLOWED_HOSTS: '127.0.0.1'
    };

    const runHudAsync = (args) => new Promise((resolveRun) => {
      execFile(process.execPath, [BIN_PATH, ...args], { env, encoding: 'utf8' }, (error, stdout, stderr) => {
        resolveRun({ error, stdout: String(stdout || ''), stderr: String(stderr || '') });
      });
    });

    const chkRun = await runHudAsync(['update', '--check', '--json']);
    assert.equal(chkRun.error, null, `Expected update --check success: ${chkRun.stderr || chkRun.stdout}`);
    const chk = JSON.parse(chkRun.stdout);
    assert.equal(chk.ok, true);
    assert.equal(chk.hasUpdate, true);
    assert.equal(chk.currentVersion, '0.1.0');
    assert.equal(chk.latestVersion, '0.1.1');

    mode = 'bad-sha';
    const badShaRun = await runHudAsync(['update', '--json']);
    assert.ok(badShaRun.error, 'Tampered SHA-256 must fail update');
    const errOut = JSON.parse(badShaRun.stdout || '{}');
    assert.equal(errOut.ok, false);
    assert.match(errOut.error || '', /SHA-256/);
    assert.ok(readFileSync(join(targetDir, 'lib', 'statusline.mjs'), 'utf8').includes('old-0.1.0'));

    mode = 'normal';
    const updRun = await runHudAsync(['update', '--json']);
    assert.equal(updRun.error, null, `Expected update success: ${updRun.stderr || updRun.stdout}`);
    const upd = JSON.parse(updRun.stdout);
    assert.equal(upd.ok, true);
    assert.equal(upd.updated, true);
    assert.equal(upd.currentVersion, '0.1.1');
    assert.equal(JSON.parse(readFileSync(join(targetDir, 'plugin.json'), 'utf8')).version, '0.1.1');
    assert.ok(readFileSync(join(targetDir, 'lib', 'statusline.mjs'), 'utf8').includes('upgraded-0.1.1'));

    pass('CLI auto-updater (lazy import, Zip-Slip/symlink/CRC-32, SHA-256 guard & agy-hud update E2E)');
  } finally {
    srv.close();
    rmSync(work, { recursive: true, force: true });
  }
}

function testSinceLastResetUsageTracking() {
  // 1) Model -> quota pool classification
  assert.equal(classifyModelQuotaPool('gemini-4-neon-xhigh'), 'gemini');
  assert.equal(classifyModelQuotaPool('MODEL_PLACEHOLDER_M532'), 'gemini');
  assert.equal(classifyModelQuotaPool('Orchestrator (Hydrogen)'), 'gemini');
  assert.equal(classifyModelQuotaPool('claude-opus-5-5'), 'non_gemini');
  assert.equal(classifyModelQuotaPool('claude-sonnet-5-5'), 'non_gemini');
  assert.equal(classifyModelQuotaPool('gpt-oss-120b'), 'non_gemini');
  assert.equal(classifyModelQuotaPool('MODEL_PLACEHOLDER_M400'), 'non_gemini');
  assert.equal(classifyModelQuotaPool(''), 'unknown');

  // 2) Window anchor state machine (active, post_reset_pending_refresh, idle_full, stale_unknown, no_reset_anchor)
  const nowSec = Math.floor(Date.parse('2026-11-30T10:00:00Z') / 1000);
  const act5h = resolveQuotaWindowAnchor({
    windowKind: '5h',
    remainingPercent: 78,
    resetsAtSec: nowSec + 3 * 3600,
    nowSec
  });
  assert.equal(act5h.window_status, 'active');
  assert.equal(act5h.window_start_at, nowSec - 2 * 3600);
  assert.equal(act5h.query_start_at, nowSec - 2 * 3600 - 60);
  assert.equal(act5h.quota_used_percent, 22);

  const postReset5h = resolveQuotaWindowAnchor({
    windowKind: '5h',
    remainingPercent: 12,
    resetsAtSec: nowSec - 1800, // passed 30m ago, no new callback yet
    nowSec
  });
  assert.equal(postReset5h.window_status, 'post_reset_pending_refresh');
  assert.equal(postReset5h.window_start_at, nowSec - 1800);
  assert.equal(postReset5h.quota_used_percent, null, 'Expired previous-cycle remaining % must never masquerade as post-reset used %');

  const stale5h = resolveQuotaWindowAnchor({
    windowKind: '5h',
    remainingPercent: 50,
    resetsAtSec: nowSec - FIVE_HOUR_WINDOW_SEC - 60,
    nowSec
  });
  assert.equal(stale5h.window_status, 'stale_unknown');
  assert.equal(stale5h.window_start_at, null);

  const idleFull = resolveQuotaWindowAnchor({
    windowKind: '5h',
    remainingPercent: 100,
    resetsAtSec: null,
    nowSec
  });
  assert.equal(idleFull.window_status, 'idle_full');
  assert.equal(idleFull.quota_used_percent, 0);

  const noAnchor = resolveQuotaWindowAnchor({
    windowKind: 'weekly',
    remainingPercent: 60,
    resetsAtSec: null,
    nowSec
  });
  assert.equal(noAnchor.window_status, 'no_reset_anchor');
  assert.equal(noAnchor.quota_used_percent, 40);

  // 3) End-to-end incremental minute slices, pool isolation, grace window, step_index dedup,
  //    10d pruning, cli_only vs all scope isolation, and CLI status/json output.
  const work = mkdtempSync(join(tmpdir(), 'agy-hud-since-reset-'));
  const prevHome = process.env.AGY_HUD_HOME;
  process.env.AGY_HUD_HOME = work;
  try {
    const paths = resolveHudPaths();
    const nowMs = Date.now();
    const curSec = Math.floor(nowMs / 1000);
    const isoOffset = (deltaSec) => new Date((curSec + deltaSec) * 1000).toISOString();

    const g5hResetSec = curSec + 3 * 3600; // started 2h ago (curSec - 7200)
    const gWkResetSec = curSec + 4 * 86_400; // started 3d ago (curSec - 3d)
    const ng5hResetSec = curSec + 4 * 3600; // started 1h ago (curSec - 3600)
    const ngWkResetSec = curSec + 5 * 86_400; // started 2d ago (curSec - 2d)

    // CLI session A: spans before weekly reset (>10d), inside weekly but before 5h,
    // inside 5h (including a turn 35s before window_start covered by 60s start grace & RUNNING->DONE dedup)
    const convCliA = '00000000-0000-4000-8000-000000000101';
    const dirCliA = join(paths.cliBrainDir, convCliA, '.system_generated', 'logs');
    mkdirSync(dirCliA, { recursive: true });
    writeFileSync(
      join(dirCliA, 'transcript.jsonl'),
      [
        // 12 days ago -> must be pruned out of bySlice (retention 10d)
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: isoOffset(-12 * 86_400),
          model: 'gemini-4-neon-xhigh',
          input_tokens: 90000,
          cache_read_tokens: 10000,
          output_tokens: 1000
        }),
        // 5 days ago -> inside 10d retention, but BEFORE 3d-old weekly reset
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: isoOffset(-5 * 86_400),
          model: 'gemini-4-neon-xhigh',
          input_tokens: 50000,
          cache_read_tokens: 50000,
          output_tokens: 2000
        }),
        // 2 days ago -> INSIDE weekly reset (3d ago), BEFORE 5h reset (2h ago)
        JSON.stringify({
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: isoOffset(-2 * 86_400),
          model: 'gemini-4-neon-xhigh',
          input_tokens: 20000,
          cache_read_tokens: 80000,
          output_tokens: 1000
        }),
        // 2h + 35s ago -> first turn triggering 5h window (within 60s grace)
        JSON.stringify({
          step_index: 4,
          type: 'PLANNER_RESPONSE',
          status: 'RUNNING',
          created_at: isoOffset(-7235),
          model: 'gemini-4-neon-xhigh',
          input_tokens: 5000,
          cache_read_tokens: 5000,
          output_tokens: 100
        }),
        // Same step_index=4 DONE -> must replace RUNNING in bySlice without double-counting
        JSON.stringify({
          step_index: 4,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: isoOffset(-7230),
          model: 'gemini-4-neon-xhigh',
          input_tokens: 10000,
          cache_read_tokens: 40000,
          output_tokens: 500
        }),
        // 30m ago -> Claude (non_gemini pool) inside 1h-old 3P 5h window
        JSON.stringify({
          step_index: 5,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: isoOffset(-1800),
          model: 'claude-sonnet-5-5',
          input_tokens: 15000,
          cache_read_tokens: 25000,
          cache_write_tokens: 5000,
          output_tokens: 800
        })
      ].join('\n') + '\n',
      'utf8'
    );

    // Desktop session B: Gemini turn 20m ago (must ONLY appear when scope=all)
    const convDeskB = '00000000-0000-4000-8000-000000000102';
    const dirDeskB = join(paths.desktopBrainDir, convDeskB, '.system_generated', 'logs');
    mkdirSync(dirDeskB, { recursive: true });
    writeFileSync(
      join(dirDeskB, 'transcript.jsonl'),
      `${JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: isoOffset(-1200),
        model: 'gemini-4-argon-high',
        input_tokens: 30000,
        cache_read_tokens: 70000,
        output_tokens: 2000
      })}\n`,
      'utf8'
    );

    const liveFacts = {
      observed_at: curSec,
      observed_at_ms: nowMs,
      has_stdin_payload: true,
      conversation_id: convCliA,
      quotas: normalizeAgyQuotaMap({
        'gemini-5h': { remaining_fraction: 0.78, resets_at: g5hResetSec },
        'gemini-weekly': { remaining_fraction: 0.64, resets_at: gWkResetSec },
        '3p-5h': { remaining_fraction: 0.90, resets_at: ng5hResetSec },
        '3p-weekly': { remaining_fraction: 0.85, resets_at: ngWkResetSec }
      })
    };

    const incCli = runIncrementalSync({ scope: 'cli_only', paths, now: new Date(nowMs) });
    // Verify 12d-old record was NOT stored in bySlice
    const cliFileState = incCli.sessionsById.get(convCliA);
    assert.ok(cliFileState && cliFileState.bySlice);
    const oldestAllowedMin = Math.floor(nowMs / 60_000) - Math.floor((10 * 86_400_000) / 60_000);
    for (const key of Object.keys(cliFileState.bySlice)) {
      const m = Number(key.split(':')[1]);
      assert.ok(m >= oldestAllowedMin, `bySlice key ${key} must be within 10d retention`);
    }

    const { snapshot: snapCli } = composeSnapshot({
      incrementalResult: incCli,
      buildSessionFn: buildSessionMetricsFromIncremental,
      liveFacts,
      paths,
      nowMs
    });

    // Gemini 5h (CLI only): only step 4 final DONE (10k + 40k + 500 = 50,500)
    const g5h = snapCli.quotas.gemini.five_hour.since_reset;
    assert.ok(g5h, 'Gemini 5h since_reset must be populated');
    assert.equal(g5h.window_status, 'active');
    assert.equal(g5h.quota_used_percent, 22);
    assert.equal(g5h.tokens, 50500);
    assert.equal(g5h.turns, 1);
    assert.equal(g5h.sessions, 1);
    assert.equal(g5h.cache_hit_percent, 80.0);

    // Gemini weekly (CLI only): step 3 (101,000) + step 4 (50,500) = 151,500 (excludes 5d-old step 2 & Claude step 5)
    const gWk = snapCli.quotas.gemini.weekly.since_reset;
    assert.ok(gWk, 'Gemini weekly since_reset must be populated');
    assert.equal(gWk.quota_used_percent, 36);
    assert.equal(gWk.tokens, 151500);
    assert.equal(gWk.turns, 2);

    // Non-Gemini 5h & weekly (CLI only): only step 5 Claude (15k + 25k + 5k + 800 = 45,800)
    const ng5h = snapCli.quotas.non_gemini.five_hour.since_reset;
    assert.ok(ng5h, 'Non-Gemini 5h since_reset must be populated');
    assert.equal(ng5h.quota_used_percent, 10);
    assert.equal(ng5h.tokens, 45800);
    assert.equal(ng5h.cache_write_tokens, 5000);
    assert.equal(ng5h.turns, 1);
    assert.equal(snapCli.quotas.non_gemini.weekly.since_reset.tokens, 45800);

    // Summary must remain < 4KB, strip bloated since_reset objects, and carry compact statusline scalars
    assert.ok(statSync(paths.summaryPath).size < 4096, 'statusline_summary.v1.json must stay < 4KB');
    const persistedSummary = JSON.parse(readFileSync(paths.summaryPath, 'utf8'));
    assert.equal(persistedSummary.pools[0].five_hour_since_reset, undefined, 'summary.pools must strip since_reset payload');
    assert.equal(persistedSummary.pools[0].five_hour_since_tokens, 50500);
    assert.equal(persistedSummary.pools[0].weekly_since_tokens, 151500);
    assert.equal(persistedSummary.pools[1].five_hour_since_tokens, 45800);
    assert.equal(persistedSummary.pools[1].weekly_since_tokens, 45800);

    // 3-line statusLine (Plan A): renders active pool's 5h & weekly since-reset on Line 2 right side
    const slSummaryFor3L = { ...persistedSummary, today_tokens: 20_800_000, today_cost: 9.35, month_tokens: 4_100_000_000, month_cost: 2071 };
    const slGeminiOut = stripAnsi(renderStatusLine({
      conversation_id: convCliA,
      terminal_width: 120,
      model: { id: 'gemini-4-neon-xhigh', display_name: 'Gemini 4 Neon (XHigh)' },
      context_window: { context_window_size: 1_000_000, used_percentage: 20 },
      quota: {
        'gemini-5h': { remaining_fraction: 0.78, resets_at: g5hResetSec },
        'gemini-weekly': { remaining_fraction: 0.64, resets_at: gWkResetSec },
        '3p-5h': { remaining_fraction: 0.90, resets_at: ng5hResetSec },
        '3p-weekly': { remaining_fraction: 0.85, resets_at: ngWkResetSec }
      }
    }, slSummaryFor3L, { lines: 3, color: false, nowMs }));
    const slGeminiRows = slGeminiOut.split('\n');
    assert.equal(slGeminiRows.length, 3, `3-line Plan A must emit 3 rows:\n${slGeminiOut}`);
    assert.ok(
      slGeminiRows[1].includes('今日 20.8M ($9.35)') &&
      slGeminiRows[1].includes('本机约占周') &&
      slGeminiRows[1].includes('G重置 5h 51K') &&
      slGeminiRows[1].includes('周 152K'),
      `3-line Line 2 must render Gemini since-reset summary & local estimate slot:\n${slGeminiRows[1]}`
    );
    const slGeminiMonthOut = stripAnsi(renderStatusLine({
      conversation_id: convCliA,
      terminal_width: 120,
      model: { id: 'gemini-4-neon-xhigh', display_name: 'Gemini 4 Neon (XHigh)' },
      context_window: { context_window_size: 1_000_000, used_percentage: 20 },
      quota: {
        'gemini-5h': { remaining_fraction: 0.78, resets_at: g5hResetSec },
        'gemini-weekly': { remaining_fraction: 0.64, resets_at: gWkResetSec }
      }
    }, slSummaryFor3L, { lines: 3, color: false, line2Slot: 'month', nowMs }));
    assert.ok(
      slGeminiMonthOut.split('\n')[1].includes('本月 4.10B ($2071)'),
      `line2Slot=month must render monthly rollup:\n${slGeminiMonthOut}`
    );
    assert.ok(measureDisplayWidth(slGeminiRows[1]) <= 120);

    // Switching current model to Claude/GPT automatically switches Line 2 to 非G重置
    const slClaudeOut = stripAnsi(renderStatusLine({
      conversation_id: convCliA,
      terminal_width: 120,
      model: { id: 'claude-opus-5-5-high', display_name: 'Claude Opus 5.5' },
      context_window: { context_window_size: 200_000, used_percentage: 15 },
      quota: {
        'gemini-5h': { remaining_fraction: 0.78, resets_at: g5hResetSec },
        'gemini-weekly': { remaining_fraction: 0.64, resets_at: gWkResetSec },
        '3p-5h': { remaining_fraction: 0.90, resets_at: ng5hResetSec },
        '3p-weekly': { remaining_fraction: 0.85, resets_at: ngWkResetSec }
      }
    }, slSummaryFor3L, { lines: 3, color: false, nowMs }));
    const slClaudeRows = slClaudeOut.split('\n');
    assert.ok(
      slClaudeRows[1].includes('非G重置 5h 46K') && slClaudeRows[1].includes('周 46K'),
      `3-line Line 2 must switch to 非G重置 for Claude sessions:\n${slClaudeRows[1]}`
    );

    // Width degradation guard across 110 / 76 / 60 columns (zero wrap)
    for (const w of [110, 76, 60]) {
      const slW = stripAnsi(renderStatusLine({
        conversation_id: convCliA,
        terminal_width: w,
        model: { id: 'gemini-4-neon-xhigh' },
        context_window: { context_window_size: 1_000_000, used_percentage: 20 },
        quota: {
          'gemini-5h': { remaining_fraction: 0.78, resets_at: g5hResetSec },
          'gemini-weekly': { remaining_fraction: 0.64, resets_at: gWkResetSec }
        }
      }, slSummaryFor3L, { lines: 3, color: false, nowMs }));
      for (const r of slW.split('\n')) {
        assert.ok(measureDisplayWidth(r) <= w, `3-line row exceeded width ${w} (${measureDisplayWidth(r)}): ${r}`);
      }
    }

    // Cycle-mismatch & expired-window guards: live 5h reset jump suppresses stale 5h while keeping matching weekly
    const slCycleShiftOut = stripAnsi(renderStatusLine({
      conversation_id: convCliA,
      terminal_width: 120,
      model: { id: 'gemini-4-neon-xhigh' },
      context_window: { context_window_size: 1_000_000, used_percentage: 20 },
      quota: {
        'gemini-5h': { remaining_fraction: 0.99, resets_at: g5hResetSec + FIVE_HOUR_WINDOW_SEC },
        'gemini-weekly': { remaining_fraction: 0.64, resets_at: gWkResetSec }
      }
    }, slSummaryFor3L, { lines: 3, color: false, nowMs }));
    const slShiftL2 = slCycleShiftOut.split('\n')[1];
    assert.ok(!slShiftL2.includes('5h 51K') && slShiftL2.includes('G重置 周 152K'), `Shifted 5h cycle must drop stale 5h while keeping weekly:\n${slShiftL2}`);

    const slExpiredOut = stripAnsi(renderStatusLine({
      conversation_id: convCliA,
      terminal_width: 120,
      model: { id: 'gemini-4-neon-xhigh' },
      context_window: { context_window_size: 1_000_000, used_percentage: 20 },
      quota: {
        'gemini-5h': { remaining_fraction: 0.78, resets_at: g5hResetSec },
        'gemini-weekly': { remaining_fraction: 0.64, resets_at: gWkResetSec }
      }
    }, slSummaryFor3L, { lines: 3, color: false, nowMs: (g5hResetSec + 60) * 1000 }));
    const slExpiredL2 = slExpiredOut.split('\n')[1];
    assert.ok(!slExpiredL2.includes('5h 51K') && slExpiredL2.includes('G重置 周 152K'), `Expired 5h cycle must drop stale 5h:\n${slExpiredL2}`);

    // Scope=all merges Desktop Gemini turn (+102,000 -> 5h = 152,500, weekly = 253,500, sessions = 2)
    const incAll = runIncrementalSync({ scope: 'all', paths, now: new Date(nowMs) });
    const aggAllG5h = aggregateUsageSince(incAll.state, {
      scope: 'all',
      poolId: 'gemini',
      sinceMs: (g5hResetSec - FIVE_HOUR_WINDOW_SEC - 60) * 1000,
      untilMs: nowMs + 60_000
    });
    assert.equal(aggAllG5h.tokens, 152500);
    assert.equal(aggAllG5h.sessions, 2);

    // CLI E2E: persist live quota via statusline, then check `agy-hud status` & temporary `--scope all`
    const envCli = { ...process.env, AGY_HUD_HOME: work, AGY_HUD_NO_BG_SYNC: '1' };
    execFileSync(process.execPath, [BIN_PATH, 'statusline', '--no-color'], {
      env: envCli,
      input: JSON.stringify({
        conversation_id: convCliA,
        terminal_width: 120,
        context_window: { context_window_size: 1_000_000, used_percentage: 20 },
        quota: {
          'gemini-5h': { remaining_fraction: 0.78, resets_at: g5hResetSec },
          'gemini-weekly': { remaining_fraction: 0.64, resets_at: gWkResetSec },
          '3p-5h': { remaining_fraction: 0.90, resets_at: ng5hResetSec },
          '3p-weekly': { remaining_fraction: 0.85, resets_at: ngWkResetSec }
        }
      }),
      encoding: 'utf8'
    });

    const statusOut = execFileSync(process.execPath, [BIN_PATH, 'status'], { env: envCli, encoding: 'utf8' });
    assert.ok(statusOut.includes('5h 自上次重置') && statusOut.includes('已用额度 22%') && statusOut.includes('本机 CLI 51K tokens'), `CLI status must render 5h since-reset line:\n${statusOut}`);
    assert.ok(statusOut.includes('周 自上次重置') && statusOut.includes('已用额度 36%') && statusOut.includes('本机 CLI 152K tokens'), `CLI status must render weekly since-reset line:\n${statusOut}`);
    assert.ok(statusOut.includes('额度 [非 Gemini（Claude · GPT）]') && statusOut.includes('本机 CLI 46K tokens'), `CLI status must render non-Gemini since-reset lines:\n${statusOut}`);

    // Temporary `--scope all` must merge Desktop session WITHOUT overwriting persisted cli_only snapshot
    const allStatusJson = JSON.parse(execFileSync(process.execPath, [BIN_PATH, 'status', '--scope', 'all', '--json'], { env: envCli, encoding: 'utf8' }));
    assert.equal(allStatusJson.rollups.scope, 'all');
    assert.equal(allStatusJson.quotas.gemini.five_hour.since_reset.tokens, 152500);
    assert.equal(allStatusJson.quotas.gemini.five_hour.since_reset.sessions, 2);
    assert.equal(allStatusJson.quotas.gemini.weekly.since_reset.tokens, 253500);

    const diskSnapAfterTemp = JSON.parse(readFileSync(paths.snapshotPath, 'utf8'));
    assert.equal(diskSnapAfterTemp.rollups.scope, 'cli_only', 'Temporary --scope all must NOT clobber persisted cli_only snapshot');
    assert.equal(diskSnapAfterTemp.quotas.gemini.five_hour.since_reset.tokens, 50500);

    // Exact 1-decimal percentage consistency (59.5% remaining -> 40.5% used, not rounded 41%)
    execFileSync(process.execPath, [BIN_PATH, 'statusline', '--no-color'], {
      env: envCli,
      input: JSON.stringify({
        conversation_id: convCliA,
        terminal_width: 120,
        context_window: { context_window_size: 1_000_000, used_percentage: 20 },
        quota: {
          'gemini-5h': { remaining_fraction: 0.99, resets_at: g5hResetSec },
          'gemini-weekly': { remaining_fraction: 0.595, resets_at: gWkResetSec }
        }
      }),
      encoding: 'utf8'
    });
    const statusFracOut = execFileSync(process.execPath, [BIN_PATH, 'status'], { env: envCli, encoding: 'utf8' });
    assert.ok(
      statusFracOut.includes('周 剩余 59.5%') && statusFracOut.includes('已用额度 40.5%'),
      `status must keep 1-decimal consistency between remaining & used %:\n${statusFracOut}`
    );

    // Other-surface hint when official quota dropped >= 1% but local CLI tokens == 0
    const { snapshot: snapOtherSurf } = composeSnapshot({
      incrementalResult: incCli,
      buildSessionFn: buildSessionMetricsFromIncremental,
      liveFacts: {
        ...liveFacts,
        quotas: normalizeAgyQuotaMap({
          'gemini-5h': { remaining_fraction: 0.80, resets_at: curSec + FIVE_HOUR_WINDOW_SEC - 10 }, // window started ~10s ago (0 local tokens)
          'gemini-weekly': { remaining_fraction: 0.90, resets_at: curSec + WEEKLY_WINDOW_SEC - 10 }
        })
      },
      paths,
      nowMs,
      persist: false
    });
    assert.equal(snapOtherSurf.quotas.gemini.five_hour.since_reset.tokens, 0);
    assert.equal(snapOtherSurf.quotas.gemini.five_hour.since_reset.other_surface_suspected, true);

    pass('Since-last-reset dual-pool usage tracking (5h/weekly anchors, minute slices, dedup, 10d pruning & non-clobbering --scope all)');
  } finally {
    if (prevHome === undefined) delete process.env.AGY_HUD_HOME;
    else process.env.AGY_HUD_HOME = prevHome;
    rmSync(work, { recursive: true, force: true });
  }
}

async function testRound1HardeningRegressions() {
  const work = mkdtempSync(join(tmpdir(), 'agy-hud-r1-hardening-'));
  const prevHome = process.env.AGY_HUD_HOME;
  try {
    process.env.AGY_HUD_HOME = work;
    const paths = resolveHudPaths();

    // 1. >64 KiB incomplete JSONL line split across two scans must NOT be dropped
    const longPad = 'x'.repeat(70_000);
    const fullLine = `${JSON.stringify({
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      step_index: 1,
      model: 'gemini-3-pro',
      created_at: new Date().toISOString(),
      input_tokens: 100,
      output_tokens: 25,
      cache_read_tokens: 40,
      response: longPad
    })}\n`;
    const splitPath = join(work, 'long_transcript.jsonl');
    writeFileSync(splitPath, fullLine.slice(0, 68_000), 'utf8');
    const scan1 = scanTranscriptFileIncremental(splitPath, null, {
      sessionId: '00000000-0000-4000-8000-000000000091',
      source: 'cli'
    });
    assert.equal(scan1.state.offset, 0, 'Incomplete >64 KiB line must keep byte cursor at line start');
    assert.equal(scan1.state.session.turns, 0);

    // Re-scanning unchanged partial file must short-circuit
    const scan1Again = scanTranscriptFileIncremental(splitPath, scan1.state, {
      sessionId: '00000000-0000-4000-8000-000000000091',
      source: 'cli'
    });
    assert.equal(scan1Again.changed, false);

    appendFileSync(splitPath, fullLine.slice(68_000), 'utf8');
    const scan2 = scanTranscriptFileIncremental(splitPath, scan1.state, {
      sessionId: '00000000-0000-4000-8000-000000000091',
      source: 'cli'
    });
    assert.equal(scan2.changed, true);
    assert.equal(scan2.state.session.turns, 1, 'Completed >64 KiB JSONL line must be counted');
    assert.equal(scan2.state.session.inputTokens, 100);
    assert.equal(scan2.state.offset, Buffer.byteLength(fullLine, 'utf8'));

    // 2. colab logout must disable fallback to legacy plugin token without deleting legacy file
    mkdirSync(paths.legacyColabDataDir, { recursive: true });
    const legacyTokenPath = join(paths.legacyColabDataDir, 'token.json');
    writeFileSync(legacyTokenPath, JSON.stringify({
      access_token: 'legacy-demo-token',
      expiry_date: Date.now() + 3_600_000
    }), 'utf8');
    assert.equal(await getValidColabAccessToken(paths), 'legacy-demo-token');
    clearColabToken(paths);
    assert.equal(await getValidColabAccessToken(paths), null, 'Logout must block legacy token fallback');
    assert.equal(existsSync(legacyTokenPath), true, 'Logout must not delete another plugin token file');
    saveColabToken({ access_token: 'fresh-own-token', expiry_date: Date.now() + 3_600_000 }, paths);
    assert.equal(await getValidColabAccessToken(paths), 'fresh-own-token', 'Explicit login must re-enable Colab token');

    // 3. Exclusive sync lock: live holder must block concurrent `sync --quiet` without clobbering lock
    mkdirSync(paths.dataDir, { recursive: true });
    const heldLockPayload = JSON.stringify({ pid: process.pid, ts: Date.now(), token: 'holder-sentinel' });
    writeFileSync(paths.syncLockPath, heldLockPayload, 'utf8');
    const envIso = { ...process.env, AGY_HUD_HOME: work, AGY_HUD_NO_BG_SYNC: '1' };
    execFileSync(process.execPath, [BIN_PATH, 'sync', '--quiet'], { env: envIso, encoding: 'utf8' });
    assert.equal(readFileSync(paths.syncLockPath, 'utf8'), heldLockPayload, 'Contended sync --quiet must not overwrite live sync.lock');
    assert.equal(existsSync(paths.snapshotPath), false, 'Contended sync --quiet must skip scanning and writing snapshot');

    // Stale dead-PID lock must be reclaimed cleanly
    writeFileSync(paths.syncLockPath, JSON.stringify({ pid: 99999999, ts: Date.now() - 120_000, token: 'dead-lock' }), 'utf8');
    execFileSync(process.execPath, [BIN_PATH, 'sync', '--quiet'], { env: envIso, encoding: 'utf8' });
    assert.equal(existsSync(paths.snapshotPath), true, 'Stale sync.lock must be reclaimed and allow sync to complete');
    assert.equal(existsSync(paths.syncLockPath), false, 'Completed sync must release its sync.lock');

    // 4. Windows install.ps1 uninstall must verify process identity before stopping legacy PID
    const ps1Source = readFileSync(join(PLUGIN_ROOT, 'install.ps1'), 'utf8');
    const verifyJsMatch = /\$VerifyJs\s*=\s*@'\r?\n([\s\S]*?)\r?\n'@/.exec(ps1Source);
    assert.ok(verifyJsMatch, 'install.ps1 must retain parseable $VerifyJs block');
    const verifyJsCode = verifyJsMatch[1];
    assert.ok(
      verifyJsCode.includes('Win32_Process') &&
        verifyJsCode.includes('isLegacyWorker(proc.Name, proc.CommandLine)') &&
        verifyJsCode.includes('--worker') &&
        verifyJsCode.includes('agy-hud'),
      'install.ps1 $VerifyJs must verify node executable & worker command line before signalling legacy PID'
    );

    pass('Round 1 hardening regressions (>64 KiB JSONL cursor, Colab logout legacy isolation, exclusive sync.lock & Windows PID verification)');
  } finally {
    if (prevHome === undefined) delete process.env.AGY_HUD_HOME;
    else process.env.AGY_HUD_HOME = prevHome;
    rmSync(work, { recursive: true, force: true });
  }
}

async function testBatch1ReconcileDoctorProbeAndHardening() {
  const work = mkdtempSync(join(tmpdir(), 'agy-hud-batch1-'));
  const prevHome = process.env.AGY_HUD_HOME;
  const prevNested = process.env.AGY_HUD_NESTED;
  const prevDisableProbe = process.env.AGY_HUD_DISABLE_USAGE_PROBE;
  const prevCliBin = process.env.AGY_CLI_BIN;
  try {
    process.env.AGY_HUD_HOME = work;
    delete process.env.AGY_HUD_NESTED;
    delete process.env.AGY_HUD_DISABLE_USAGE_PROBE;
    const paths = resolveHudPaths();

    // 1. UTF-8 BOM stripping in readJsonSafe + SQLite immutable=1 version gate
    const bomFile = join(work, 'bom.json');
    writeFileSync(bomFile, '\uFEFF{"lines":3,"line2_slot":"pool_usd"}', 'utf8');
    const bomParsed = readJsonSafe(bomFile, null);
    assert.equal(bomParsed?.lines, 3, 'readJsonSafe must strip leading UTF-8 BOM');
    assert.equal(bomParsed?.line2_slot, 'pool_usd');
    assert.equal(supportsSqliteImmutable('22.14.0'), false);
    assert.equal(supportsSqliteImmutable('22.15.0'), true);
    assert.equal(supportsSqliteImmutable('23.9.0'), false);
    assert.equal(supportsSqliteImmutable('23.10.0'), true);
    assert.equal(supportsSqliteImmutable('24.0.0'), true);

    // 2. Stdin complete-JSON early exit (must NOT block for full 800ms when pipe stays open)
    const earlyRes = await new Promise((resolvePromise, rejectPromise) => {
      const t0 = Date.now();
      const child = spawn(process.execPath, [BIN_PATH, 'render', '--no-color'], {
        env: {
          ...process.env,
          AGY_HUD_HOME: work,
          AGY_HUD_NO_BG_SYNC: '1',
          AGY_HUD_STDIN_TIMEOUT_MS: '800'
        },
        stdio: ['pipe', 'pipe', 'pipe']
      });
      let out = '';
      child.stdout.on('data', (d) => { out += d.toString('utf8'); });
      child.on('error', rejectPromise);
      child.on('close', (code) => {
        resolvePromise({ code, elapsedMs: Date.now() - t0, out });
      });
      child.stdin.write(JSON.stringify({
        conversation_id: '00000000-0000-4000-8000-000000000101',
        context_window: { used_percentage: 22, context_window_size: 1_000_000 }
      }));
      // Intentionally do NOT call child.stdin.end() to simulate open agy pipe (#698)
    });
    assert.equal(earlyRes.code, 0);
    assert.ok(earlyRes.out.includes('22%'), `Early-exit stdin render must emit context pct:\n${earlyRes.out}`);
    assert.ok(
      earlyRes.elapsedMs < 650,
      `Complete JSON stdin must exit early instead of waiting full 800ms timeout (took ${earlyRes.elapsedMs}ms)`
    );

    // 3. Line 2 slot modes (local_quota_pct / pool_usd / month), weekly pool USD basis & status display
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const txDirG = join(paths.cliBrainDir, '00000000-0000-4000-8000-000000000102', '.system_generated', 'logs');
    const txDirNg = join(paths.cliBrainDir, '00000000-0000-4000-8000-000000000103', '.system_generated', 'logs');
    mkdirSync(txDirG, { recursive: true });
    mkdirSync(txDirNg, { recursive: true });
    // Gemini turn: 4M input @ $3/M = $12.00 -> 1.5% of $800 weekly pool
    writeFileSync(join(txDirG, 'transcript.jsonl'), `${JSON.stringify({
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      step_index: 1,
      model: 'gemini-4-neon',
      created_at: new Date(nowMs - 120_000).toISOString(),
      input_tokens: 4_000_000,
      output_tokens: 0,
      cache_read_tokens: 0
    })}\n`, 'utf8');
    // Non-Gemini turn: 400K input @ $4/M = $1.60 -> 1.6% of $100 weekly pool
    writeFileSync(join(txDirNg, 'transcript.jsonl'), `${JSON.stringify({
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      step_index: 1,
      model: 'claude-opus-5-5',
      created_at: new Date(nowMs - 60_000).toISOString(),
      input_tokens: 400_000,
      output_tokens: 0,
      cache_read_tokens: 0
    })}\n`, 'utf8');

    const envIso = { ...process.env, AGY_HUD_HOME: work, AGY_HUD_NO_BG_SYNC: '1', AGY_HUD_DISABLE_USAGE_PROBE: '1' };
    saveHudConfig({ lines: 3, line2_slot: 'local_quota_pct', weekly_pool_usd_gemini: 800, weekly_pool_usd_non_gemini: 100 }, paths);
    const inc = runIncrementalSync({ scope: 'cli_only', paths, persist: true, nowMs });
    const liveFacts = {
      observed_at: nowSec,
      observed_at_ms: nowMs,
      has_stdin_payload: true,
      conversation_id: '00000000-0000-4000-8000-000000000102',
      model_id: 'gemini-4-neon',
      model_display: 'Gemini 4 Neon',
      context_used_tokens: 100_000,
      context_window_size: 1_000_000,
      context_used_percent: 10,
      quotas: normalizeAgyQuotaMap({
        'gemini-5h': { remaining_fraction: 0.94, resets_at: nowSec + 10_800 },
        'gemini-weekly': { remaining_fraction: 0.96, resets_at: nowSec + 400_000 },
        '3p-5h': { remaining_fraction: 0.98, resets_at: nowSec + 14_400 },
        '3p-weekly': { remaining_fraction: 0.97, resets_at: nowSec + 420_000 }
      }, { nowMs })
    };
    const { snapshot, summary } = composeSnapshot({
      incrementalResult: inc,
      buildSessionFn: buildSessionMetricsFromIncremental,
      liveFacts,
      config: loadHudConfig(paths),
      paths,
      nowMs,
      persist: true
    });
    assert.equal(snapshot.rollups.today_by_pool.gemini.api_cost_usd, 12);
    assert.equal(snapshot.rollups.today_by_pool.gemini.est_weekly_percent, 1.5);
    assert.equal(snapshot.rollups.today_by_pool.non_gemini.api_cost_usd, 1.6);
    assert.equal(snapshot.rollups.today_by_pool.non_gemini.est_weekly_percent, 1.6);
    assert.ok(Buffer.byteLength(JSON.stringify(summary), 'utf8') < 4096, 'Summary must stay < 4KB with today_pools');

    const linePct = stripAnsi(renderStatusLine({ terminal_width: 130, conversation_id: liveFacts.conversation_id }, summary, { lines: 3, color: false, nowMs }));
    assert.ok(linePct.includes('本机约占周 G1.5% 非G1.6%'), `Default line2_slot=local_quota_pct must show per-pool estimate:\n${linePct}`);
    for (const w of [60, 75, 90, 105, 120, 140]) {
      const r = stripAnsi(renderStatusLine({ terminal_width: w, conversation_id: liveFacts.conversation_id }, summary, { lines: 3, color: false, nowMs }));
      for (const row of r.split('\n')) {
        assert.ok(measureDisplayWidth(row) <= w, `Line2 local_quota_pct row must fit width ${w}: "${row}" (${measureDisplayWidth(row)})`);
      }
    }

    const lineUsd = stripAnsi(renderStatusLine({ terminal_width: 130, conversation_id: liveFacts.conversation_id }, summary, { lines: 3, color: false, line2Slot: 'pool_usd', nowMs }));
    assert.ok(lineUsd.includes('分池 G$12.0 非G$1.60'), `line2_slot=pool_usd must show exact USD split:\n${lineUsd}`);
    const lineMonth = stripAnsi(renderStatusLine({ terminal_width: 130, conversation_id: liveFacts.conversation_id }, summary, { lines: 3, color: false, line2Slot: 'month', nowMs }));
    assert.ok(lineMonth.includes('本月 '), `line2_slot=month must restore monthly rollup:\n${lineMonth}`);

    // Config validation rejects invalid slot or out-of-range basis
    assert.throws(
      () => execFileSync(process.execPath, [BIN_PATH, 'config', 'set', 'line2_slot', 'invalid_slot'], { env: envIso, stdio: 'pipe' }),
      'Invalid line2_slot must fail cleanly'
    );
    assert.throws(
      () => execFileSync(process.execPath, [BIN_PATH, 'config', 'set', 'weekly_pool_usd_gemini', '0'], { env: envIso, stdio: 'pipe' }),
      'Non-positive weekly_pool_usd_gemini must fail cleanly'
    );
    const statusOut = execFileSync(process.execPath, [BIN_PATH, 'status'], { env: envIso, encoding: 'utf8' });
    assert.ok(statusOut.includes('今日分池:') && statusOut.includes('本机约占周≈1.5%'), `agy-hud status must include per-pool breakdown:\n${statusOut}`);

    // 4. Zero-server offline family reconciliation (export-reconcile + reconcile)
    const expMe = buildReconcileExport(snapshot, { label: '母号', nowMs });
    assert.equal(expMe.schema, RECONCILE_SCHEMA);
    const expMeStr = JSON.stringify(expMe);
    assert.ok(!expMeStr.includes(work), 'Reconcile export must never leak local paths');
    assert.ok(!expMeStr.includes('00000000-0000-4000-8000-000000000102'), 'Reconcile export must never leak session UUIDs');

    const peerReport = {
      schema: RECONCILE_SCHEMA,
      exported_at: nowSec - 20,
      day_key: expMe.day_key,
      label: '同事',
      scope: 'cli_only',
      today_total: { tokens: 2_000_000, api_cost_usd: 6.4, turns: 12 },
      today_by_pool: {
        gemini: { tokens: 1_500_000, api_cost_usd: 4.0, turns: 8, weekly_pool_usd_basis: 800 },
        non_gemini: { tokens: 500_000, api_cost_usd: 2.4, turns: 4, weekly_pool_usd_basis: 100 }
      },
      pools: {
        gemini: {
          five_hour: { resets_at: nowSec + 10_800, window_start_at: nowSec - 7200, remaining_percent: 94, used_percent: 6, window_status: 'active', local_tokens: 1_500_000, local_api_cost_usd: 4.0, local_turns: 8 },
          weekly: { resets_at: nowSec + 400_000, window_start_at: nowSec - 204_800, remaining_percent: 96, used_percent: 4, window_status: 'active', local_tokens: 1_500_000, local_api_cost_usd: 4.0, local_turns: 8 },
          weekly_used_today_percent: 4.0,
          weekly_reset_count_today: 0,
          weekly_baseline_complete: true
        },
        non_gemini: {
          five_hour: { resets_at: nowSec + 14_400, window_start_at: nowSec - 3600, remaining_percent: 80, used_percent: 20, window_status: 'active', local_tokens: 500_000, local_api_cost_usd: 2.4, local_turns: 4 },
          weekly: { resets_at: nowSec + 420_000, window_start_at: nowSec - 184_800, remaining_percent: 97, used_percent: 3, window_status: 'active', local_tokens: 500_000, local_api_cost_usd: 2.4, local_turns: 4 },
          weekly_used_today_percent: 4.0,
          weekly_reset_count_today: 0,
          weekly_baseline_complete: true
        }
      },
      pool_usd_basis: { gemini_weekly: 800, non_gemini_weekly: 100 }
    };
    const rec = reconcileReports([expMe, peerReport], { nowMs });
    assert.equal(rec.pools.gemini.today.combined_api_cost_usd, 16);
    assert.equal(rec.pools.gemini.today.members[0].share_percent, 75, 'Me ($12 / $16) must have exact 75% Gemini share');
    assert.equal(rec.pools.gemini.today.members[1].share_percent, 25, 'Peer ($4 / $16) must have exact 25% Gemini share');
    assert.equal(rec.pools.gemini.today.notable_gap, true, 'Expected $32 (4% of $800) vs $16 recorded must trigger notable unattributed gap');
    assert.equal(rec.disagreements.length, 1, 'Non-Gemini 5h 98% vs 80% within 20s must flag shared-pool disagreement');
    const recText = formatReconcileReport(rec);
    assert.ok(recText.includes('共享读数冲突') && recText.includes('占比 75%'));

    // CLI E2E export-reconcile & reconcile
    const peerFile = join(work, 'peer.json');
    const myFile = join(work, 'me.json');
    writeFileSync(peerFile, JSON.stringify(peerReport), 'utf8');
    execFileSync(process.execPath, [BIN_PATH, 'export-reconcile', '--label', '我', '--out', myFile], { env: envIso, encoding: 'utf8' });
    assert.ok(existsSync(myFile));
    const cliRecJson = JSON.parse(
      execFileSync(process.execPath, [BIN_PATH, 'reconcile', peerFile, '--label', '我', '--json'], { env: envIso, encoding: 'utf8' })
    );
    assert.equal(cliRecJson.member_count, 2);
    assert.equal(cliRecJson.pools.gemini.today.members[0].share_percent, 75);

    // 5. Official `/usage` probe parser, mock executable, recursion guard, backoff & merge
    const future5h = nowSec + 9000;
    const futureWk = nowSec + 350_000;
    const rawUsageWithAnsi = `\x1b[32mFetching...\x1b[0m\n${JSON.stringify({
      quota: {
        'Orchestrator (Neon) 5h': { remaining_fraction: 0.85, resets_at: future5h },
        'gemini-argon-wtu-weekly': { remaining_fraction: 0.91, resets_at: futureWk },
        '3p-5h': { remaining_fraction: 1.0, reset_time: '1970-01-01T00:00:00Z' },
        '3p-weekly': { remaining_fraction: 0.72, resets_at: nowSec - 1200 }
      }
    })}`;
    const parsedUsage = parseOfficialUsageOutput(rawUsageWithAnsi, { nowMs });
    assert.ok(parsedUsage && parsedUsage.pools.length === 2);
    const pg = parsedUsage.pools.find((p) => p.id === 'gemini');
    const png = parsedUsage.pools.find((p) => p.id === 'non_gemini');
    assert.equal(pg.five_hour_remaining_percent, 85);
    assert.equal(pg.weekly_remaining_percent, 91);
    assert.equal(png.five_hour_resets_at, null, 'Epoch-0 sentinel must normalize to null resets_at');
    assert.equal(png.weekly_resets_at, null, 'Expired resets_at must be filtered');

    // Mock `agy` executable that verifies AGY_HUD_NESTED=1 and AGY_CLI_DISABLE_AUTO_UPDATE=true
    const mockAgy = join(work, 'mock-agy.sh');
    const probeEnvDump = join(work, 'probe-env.json');
    writeFileSync(mockAgy, `#!/usr/bin/env node
const fs = require('fs');
fs.writeFileSync(${JSON.stringify(probeEnvDump)}, JSON.stringify({
  argv: process.argv.slice(2),
  nested: process.env.AGY_HUD_NESTED || null,
  noAutoUpd: process.env.AGY_CLI_DISABLE_AUTO_UPDATE || null
}));
console.log(JSON.stringify({
  quota: {
    'gemini-5h': { remaining_fraction: 0.88, resets_at: ${future5h} },
    'gemini-weekly': { remaining_fraction: 0.92, resets_at: ${futureWk} },
    '3p-5h': { remaining_fraction: 0.95, resets_at: ${future5h} },
    '3p-weekly': { remaining_fraction: 0.93, resets_at: ${futureWk} }
  }
}));
`, 'utf8');
    chmodSync(mockAgy, 0o755);
    process.env.AGY_CLI_BIN = mockAgy;

    const probe1 = runUsageProbeOnce(paths, { nowMs, force: true });
    assert.equal(probe1.ok, true);
    assert.equal(probe1.pools.length, 2);
    const dumped = JSON.parse(readFileSync(probeEnvDump, 'utf8'));
    assert.deepEqual(dumped.argv, ['-p', '/usage', '--output-format', 'json']);
    assert.equal(dumped.nested, '1', 'Official /usage probe must set AGY_HUD_NESTED=1');
    assert.equal(dumped.noAutoUpd, 'true', 'Official /usage probe must set AGY_CLI_DISABLE_AUTO_UPDATE=true');
    // Cooldown skips immediate non-forced repeat
    const probe2 = runUsageProbeOnce(paths, { nowMs: nowMs + 5000, force: false });
    assert.equal(probe2.skipped, true);
    assert.equal(probe2.reason, 'cooldown');
    // Recursion guard blocks nested calls
    process.env.AGY_HUD_NESTED = '1';
    assert.equal(shouldTriggerUsageProbe(paths, { nowMs: nowMs + 999_000, force: true }), false);
    const probeNested = runUsageProbeOnce(paths, { nowMs: nowMs + 999_000, force: true });
    assert.equal(probeNested.skipped, true);
    assert.equal(probeNested.reason, 'nested_guard');
    delete process.env.AGY_HUD_NESTED;

    // Merge prefers newer reset cycle and conservative lower remaining within same window
    const merged = mergeLiveAndProbeQuotas(
      {
        source: 'agy_statusline',
        pools: [{ id: 'gemini', label: 'Gemini', five_hour_remaining_percent: 90, five_hour_resets_at: future5h, weekly_remaining_percent: 95, weekly_resets_at: futureWk - 5000 }]
      },
      nowSec - 30,
      {
        probed_at: nowSec,
        pools: [{ id: 'gemini', label: 'Gemini', five_hour_remaining_percent: 88, five_hour_resets_at: future5h, weekly_remaining_percent: 92, weekly_resets_at: futureWk }]
      },
      { nowMs }
    );
    assert.equal(merged.pools[0].five_hour_remaining_percent, 88, 'Same-window merge within 120s must pick lower remaining');
    assert.equal(merged.pools[0].weekly_resets_at, futureWk, 'Merge must pick newer weekly reset cycle');

    // 6. Pure read-only `doctor` diagnostics & home path redaction
    assert.equal(redactHomePath(join(work, 'sub', 'a.json'), work), '~/sub/a.json');
    writeFileSync(paths.syncLockPath, JSON.stringify({ pid: 99999999, ts: nowMs - 120_000 }), 'utf8');
    const docReport = await runDoctor({ paths, binPath: BIN_PATH, nowMs });
    assert.equal(docReport.schema, 'agy-hud-doctor.v1');
    assert.equal(docReport.ok, true);
    assert.equal(docReport.checks.find((c) => c.id === 'locks')?.status, 'warn', 'Doctor must flag stale dead-PID sync.lock');
    const docText = formatDoctorReport(docReport);
    assert.ok(!docText.includes(work), `Doctor output must redact home dir (${work}) to ~/:\n${docText}`);
    assert.ok(docText.includes('~/.gemini/antigravity-cli/cache/agy-cli-hud'));
    const docCliJson = JSON.parse(execFileSync(process.execPath, [BIN_PATH, 'doctor', '--json'], { env: envIso, encoding: 'utf8' }));
    assert.equal(docCliJson.schema, 'agy-hud-doctor.v1');
    assert.ok(!JSON.stringify(docCliJson).includes(work), 'Doctor --json must also redact home dir to ~/');

    pass('Batch 1 upgrades (BOM/immutable/stdin early-exit, line2 per-pool estimate, offline reconcile, official /usage probe & doctor)');
  } finally {
    if (prevHome === undefined) delete process.env.AGY_HUD_HOME;
    else process.env.AGY_HUD_HOME = prevHome;
    if (prevNested === undefined) delete process.env.AGY_HUD_NESTED;
    else process.env.AGY_HUD_NESTED = prevNested;
    if (prevDisableProbe === undefined) delete process.env.AGY_HUD_DISABLE_USAGE_PROBE;
    else process.env.AGY_HUD_DISABLE_USAGE_PROBE = prevDisableProbe;
    if (prevCliBin === undefined) delete process.env.AGY_CLI_BIN;
    else process.env.AGY_CLI_BIN = prevCliBin;
    rmSync(work, { recursive: true, force: true });
  }
}

async function main() {
  testZeroCdpCompliance();
  testIncrementalJsonlAndRollup();
  testDualPoolQuotaAndLayeredStatusline();
  testDailyWeeklyQuotaTrackerAndReset();
  testSinceLastResetUsageTracking();
  testThemeCliAndPrecedence();
  testCrossSessionSnapshotIsolation();
  await testAccurateSpeedTiming();
  testSoloBridgeChaining();
  await testStatuslineAntiKillHardening();
  await testMockColabApiAndPermissions();
  testIsolatedInstallUninstall();
  await testAutoUpdater();
  await testRound1HardeningRegressions();
  await testBatch1ReconcileDoctorProbeAndHardening();
  console.log('[agy-cli-hud] All plugin checks passed.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
