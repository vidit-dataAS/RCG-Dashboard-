/**
 * Local Excel folder watcher for the RCG Dashboard.
 *
 * Edit your Excel files in `watch-data/<dataset>/` and this process imports each
 * save straight into Supabase — no login, no /upload page, and the Next dev
 * server doesn't even need to be running. Refresh a dashboard and the new
 * numbers are there.
 *
 * It reuses the app's own parsers (`app/lib/workbookParsers.ts`), Supabase
 * client, cache-invalidation and filename-meta helpers, so every write is
 * identical to what the browser upload would have produced.
 *
 * Run it with:   npm run watch:excel
 *
 * Config (optional, via environment):
 *   WATCH_USER_EMAIL  which account the data belongs to (default: the test account)
 *   WATCH_DIR         folder to watch (default: <project>/watch-data)
 *   WATCH_POLL_MS     poll interval in ms (default: 2500)
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

import {
  parseDllWorkbook,
  parseNavWorkbook,
  parseStrategyWorkbook,
  parseMaxUpsideDownsideWorkbook,
  parsePositionWorkbook,
  parseYepWorkbook,
} from '../app/lib/workbookParsers';

// ── Load .env.local before importing anything that reads process.env ─────────
const PROJECT_ROOT = process.cwd();

function loadEnv(file: string): void {
  if (!fs.existsSync(file)) return;
  for (const rawLine of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}

loadEnv(path.join(PROJECT_ROOT, '.env.local'));

// These read process.env at import time, so load them only after loadEnv().
const { supabase } = await import('../app/lib/supabase');
const redisMod = await import('../app/lib/redis');
const { invalidateCache, CACHE_KEYS } = redisMod;
const redis = redisMod.default;
const { saveFileName } = await import('../app/lib/fileMeta');

// ── Config ───────────────────────────────────────────────────────────────────
// Must match the account you log into the dashboard with — otherwise imports
// land on a different user and the dashboard never shows them. Override with
// WATCH_USER_EMAIL if you view the dashboard under a different login.
const WATCH_USER_EMAIL = (process.env.WATCH_USER_EMAIL || 'risinginternthree@gmail.com').toLowerCase();
const WATCH_DIR = process.env.WATCH_DIR
  ? path.resolve(process.env.WATCH_DIR)
  : path.join(PROJECT_ROOT, 'watch-data');
const POLL_MS = Number(process.env.WATCH_POLL_MS || 2500);

const BATCH_SIZE = 500;

// ── Small logging helpers ────────────────────────────────────────────────────
const ts = () => new Date().toLocaleTimeString('en-IN', { hour12: false });
const log = (msg: string) => console.log(`[${ts()}] ${msg}`);
const logErr = (msg: string) => console.error(`[${ts()}] ${msg}`);

// ── DB helpers (mirror the upload routes) ────────────────────────────────────
let USER_ID = '';
const withUser = <T extends Record<string, unknown>>(rows: T[]) =>
  rows.map((r) => ({ ...r, user_id: USER_ID }));

async function batchUpsert(table: string, rows: Record<string, unknown>[], conflict: string): Promise<number> {
  let total = 0;
  for (let i = 0; i < rows.length; i += BATCH_SIZE) {
    const batch = rows.slice(i, i + BATCH_SIZE);
    const { error, count } = await supabase
      .from(table)
      .upsert(batch, { onConflict: conflict, ignoreDuplicates: false })
      .select();
    if (error) throw new Error(`upsert ${table}: ${error.message}`);
    total += count ?? batch.length;
  }
  return total;
}

async function batchInsert(table: string, rows: Record<string, unknown>[]): Promise<number> {
  let total = 0;
  for (let i = 0; i < rows.length; i += BATCH_SIZE) {
    const batch = rows.slice(i, i + BATCH_SIZE);
    const { error } = await supabase.from(table).insert(batch);
    if (error) throw new Error(`insert ${table}: ${error.message}`);
    total += batch.length;
  }
  return total;
}

// ── Dataset handlers ─────────────────────────────────────────────────────────
type Handler = (bytes: Buffer, fileName: string, strategyName?: string) => Promise<string>;

async function importPerformance(bytes: Buffer, fileName: string): Promise<string> {
  const { sheet1Rows, sheet2Rows, sheet3Rows } = parseDllWorkbook(bytes);
  let s1 = 0, s2 = 0, s3 = 0;
  if (sheet1Rows.length) {
    await supabase.from('trading_data').delete().eq('user_id', USER_ID);
    s1 = await batchUpsert('trading_data', withUser(sheet1Rows), 'user_id,date');
  }
  if (sheet2Rows.length) {
    await supabase.from('portfolio_3x').delete().eq('user_id', USER_ID);
    s2 = await batchUpsert('portfolio_3x', withUser(sheet2Rows), 'user_id,date');
  }
  if (sheet3Rows.length) {
    await supabase.from('portfolio_net_asset').delete().eq('user_id', USER_ID);
    s3 = await batchUpsert('portfolio_net_asset', withUser(sheet3Rows), 'user_id,date');
  }
  await saveFileName(USER_ID, 'performance', fileName);
  await invalidateCache(
    `user:${USER_ID}:${CACHE_KEYS.DASHBOARD_3X}`,
    `user:${USER_ID}:${CACHE_KEYS.DASHBOARD_NET_ASSET}`,
    `user:${USER_ID}:${CACHE_KEYS.DASHBOARD_FORECAST}`,
    `user:${USER_ID}:${CACHE_KEYS.DASHBOARD_FILES}`,
    `user:${USER_ID}:${CACHE_KEYS.DASHBOARD_TRADING}`,
  );
  return `trading_data ${s1}, portfolio_3x ${s2}, portfolio_net_asset ${s3}`;
}

async function importYep(bytes: Buffer): Promise<string> {
  const { rows, startDate, endDate, skipped } = parseYepWorkbook(bytes);
  const n = await batchUpsert('yep_performance', withUser(rows), 'user_id,trade_date');
  return `yep_performance ${n} rows (${startDate}→${endDate}, ${skipped} skipped)`;
}

async function importPosition(bytes: Buffer, fileName: string): Promise<string> {
  const { parsedRows } = parsePositionWorkbook(bytes);
  if (!parsedRows.length) throw new Error('No valid rows parsed from the position file.');
  const n = await batchUpsert('position_data', withUser(parsedRows), 'user_id,date');
  await saveFileName(USER_ID, 'position', fileName);
  await invalidateCache(
    `user:${USER_ID}:${CACHE_KEYS.DASHBOARD_3X}`,
    `user:${USER_ID}:${CACHE_KEYS.DASHBOARD_NET_ASSET}`,
  );
  return `position_data ${n} rows`;
}

async function importMaxUpsideDownside(bytes: Buffer, fileName: string): Promise<string> {
  const rows = parseMaxUpsideDownsideWorkbook(bytes);
  const { error } = await supabase.from('max_upside_downside').delete().eq('user_id', USER_ID);
  if (error) throw new Error(`clear max_upside_downside: ${error.message}`);
  let n = 0;
  if (rows.length) n = await batchInsert('max_upside_downside', withUser(rows));
  await saveFileName(USER_ID, 'max_upside_downside', fileName);
  await invalidateCache(`user:${USER_ID}:dashboard:max_upside_downside`);
  return `max_upside_downside ${n} rows`;
}

async function importNav(bytes: Buffer): Promise<string> {
  const { data3x, dataNet } = parseNavWorkbook(bytes);
  if (data3x.series.length <= 1 || dataNet.series.length <= 1) {
    throw new Error(`No valid final NAV data points found (3x: ${data3x.series.length}, net: ${dataNet.series.length}).`);
  }

  const [delSeries, delForecast] = await Promise.all([
    supabase.from('nav_series').delete().eq('user_id', USER_ID),
    supabase.from('nav_forecast').delete().eq('user_id', USER_ID),
  ]);
  if (delSeries.error) throw new Error(`clear nav_series: ${delSeries.error.message}`);
  if (delForecast.error) throw new Error(`clear nav_forecast: ${delForecast.error.message}`);

  const seriesRows = [
    ...data3x.series.map((s) => ({ dashboard_type: '3x', date: s.date, final_nav: s.final_nav, user_id: USER_ID })),
    ...dataNet.series.map((s) => ({ dashboard_type: 'net', date: s.date, final_nav: s.final_nav, user_id: USER_ID })),
  ];
  await batchInsert('nav_series', seriesRows);

  const forecastRows = [
    { dashboard_type: '3x', annualized_forecast: data3x.forecast, user_id: USER_ID, updated_at: new Date().toISOString() },
    { dashboard_type: 'net', annualized_forecast: dataNet.forecast, user_id: USER_ID, updated_at: new Date().toISOString() },
  ];
  const { error: fErr } = await supabase.from('nav_forecast').insert(forecastRows);
  if (fErr) throw new Error(`insert nav_forecast: ${fErr.message}`);

  // Mirror the route's Redis writes (no-ops when caching is disabled).
  try {
    const sorted3x = [...data3x.series].sort((a, b) => a.date.localeCompare(b.date));
    const sortedNet = [...dataNet.series].sort((a, b) => a.date.localeCompare(b.date));
    await Promise.all([
      redis.set(`user:${USER_ID}:nav:3x:series`, sorted3x),
      redis.set(`user:${USER_ID}:nav:net:series`, sortedNet),
      redis.set(`user:${USER_ID}:nav:3x:forecast`, String(data3x.forecast)),
      redis.set(`user:${USER_ID}:nav:net:forecast`, String(dataNet.forecast)),
    ]);
    await invalidateCache(`user:${USER_ID}:${CACHE_KEYS.DASHBOARD_FORECAST}`);
  } catch (redisErr) {
    logErr(`  (non-critical nav cache write failed: ${(redisErr as Error).message})`);
  }

  return `nav_series 3x ${data3x.series.length} / net ${dataNet.series.length} (forecast ${data3x.forecast}/${dataNet.forecast})`;
}

async function importStrategy(bytes: Buffer, _fileName: string, strategyName?: string): Promise<string> {
  if (!strategyName) {
    throw new Error('Put strategy files under watch-data/strategy/<Strategy Name>/ so the strategy is identified.');
  }
  const { strategyMeta, dailyData, totals, summaryStats } = parseStrategyWorkbook(bytes);

  const [delData, delSummary] = await Promise.all([
    supabase.from('strategies_data').delete().eq('strategy_name', strategyName).eq('user_id', USER_ID),
    supabase.from('strategies_summary').delete().eq('strategy_name', strategyName).eq('user_id', USER_ID),
  ]);
  if (delData.error) throw new Error(`clear strategies_data: ${delData.error.message}`);
  if (delSummary.error) throw new Error(`clear strategies_summary: ${delSummary.error.message}`);

  if (dailyData.length) {
    const dataRows = dailyData.map((d) => ({
      strategy_name: strategyName,
      date: d.date,
      day: d.day,
      trades_count: d.trades_count,
      net_pnl: d.net_pnl,
      cumulative_pnl: d.cumulative_pnl,
      result: d.result,
      directional_pnl: d.directional_pnl ?? null,
      non_directional_pnl: d.non_directional_pnl ?? null,
      user_id: USER_ID,
    }));
    await batchInsert('strategies_data', dataRows);
  }

  const summaryRow = {
    strategy_name: strategyName,
    period: strategyMeta.period ?? null,
    lot_size: strategyMeta.lotSize ?? null,
    win_days: summaryStats.winDays,
    loss_days: summaryStats.lossDays,
    best_day_pnl: summaryStats.bestDayPnl,
    worst_day_pnl: summaryStats.worstDayPnl,
    avg_daily_pnl: summaryStats.avgDailyPnl,
    win_rate: summaryStats.winRate,
    total_net_pnl: totals.netPnl,
    total_trades: totals.trades,
    directional_pnl: (totals as Record<string, unknown>).directionalPnl ?? null,
    non_directional_pnl: (totals as Record<string, unknown>).nonDirectionalPnl ?? null,
    total_days: (totals as Record<string, unknown>).totalDays ?? null,
    user_id: USER_ID,
    updated_at: new Date().toISOString(),
  };
  const { error: sErr } = await supabase.from('strategies_summary').insert([summaryRow]);
  if (sErr) throw new Error(`insert strategies_summary: ${sErr.message}`);

  return `strategy "${strategyName}" ${dailyData.length} rows`;
}

interface Dataset {
  label: string;
  handler: Handler;
  /** Files must live under a per-strategy subfolder: strategy/<Name>/file.xlsx */
  needsSubfolder?: boolean;
}

const DATASETS: Record<string, Dataset> = {
  'performance': { label: 'Performance', handler: importPerformance },
  'yep-vs-nifty': { label: 'Rising YEP vs Nifty', handler: importYep },
  'position': { label: 'Position', handler: importPosition },
  'max-upside-downside': { label: 'Max Upside/Downside', handler: importMaxUpsideDownside },
  'rcg-alpha-nav': { label: 'RCG Alpha NAV', handler: importNav },
  'strategy': { label: 'Strategy (Day-Wise P&L)', handler: importStrategy, needsSubfolder: true },
};

// ── File classification ──────────────────────────────────────────────────────
interface Classified { dataset: string; strategyName?: string }

function classify(filePath: string): Classified | null {
  const rel = path.relative(WATCH_DIR, filePath);
  if (rel.startsWith('..')) return null;
  const parts = rel.split(path.sep);
  const top = parts[0];
  const ds = DATASETS[top];
  if (!ds) return null;
  if (ds.needsSubfolder) {
    if (parts.length < 3) return null; // strategy/<Name>/file.xlsx
    return { dataset: top, strategyName: parts[parts.length - 2] };
  }
  return { dataset: top };
}

function isCandidate(filePath: string): boolean {
  const base = path.basename(filePath);
  if (base.startsWith('~$') || base.startsWith('.')) return false; // Excel lock / hidden
  return base.toLowerCase().endsWith('.xlsx');
}

async function* walk(dir: string): AsyncGenerator<string> {
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(full);
    else if (e.isFile()) yield full;
  }
}

// ── Watch loop (poll + settle debounce) ──────────────────────────────────────
interface Stat { mtimeMs: number; size: number }
const lastImported = new Map<string, Stat>();
const pending = new Map<string, Stat>();

async function poll(initial: boolean): Promise<void> {
  const seen = new Set<string>();

  for await (const filePath of walk(WATCH_DIR)) {
    if (!isCandidate(filePath)) continue;
    const cls = classify(filePath);
    seen.add(filePath);
    if (!cls) continue;

    let st: Stat;
    try {
      const s = await fsp.stat(filePath);
      st = { mtimeMs: s.mtimeMs, size: s.size };
    } catch {
      continue;
    }

    const last = lastImported.get(filePath);
    if (last && last.mtimeMs === st.mtimeMs && last.size === st.size) continue; // already imported

    // Debounce: on a normal poll, wait one cycle of no-change before importing
    // so we never read a file mid-save. Startup imports immediately.
    if (!initial) {
      const pend = pending.get(filePath);
      if (!pend || pend.mtimeMs !== st.mtimeMs || pend.size !== st.size) {
        pending.set(filePath, st);
        continue;
      }
    }

    // Read the bytes. A failure here is almost always an Excel lock while the
    // file is open/saving — leave it pending and retry on the next poll.
    let bytes: Buffer;
    try {
      bytes = await fsp.readFile(filePath);
    } catch {
      pending.set(filePath, st);
      continue;
    }

    const rel = path.relative(WATCH_DIR, filePath);
    try {
      const summary = await DATASETS[cls.dataset].handler(bytes, path.basename(filePath), cls.strategyName);
      lastImported.set(filePath, st);
      pending.delete(filePath);
      log(`✓ ${DATASETS[cls.dataset].label}: ${rel} → ${summary}`);
    } catch (err) {
      // Parse/DB failure: mark as seen so we don't retry (and log) every cycle;
      // it re-triggers only when the file is edited and saved again.
      lastImported.set(filePath, st);
      pending.delete(filePath);
      logErr(`✗ ${DATASETS[cls.dataset].label}: ${rel} — ${(err as Error).message}`);
    }
  }

  // Forget files that were deleted so re-adding them re-imports.
  for (const key of [...lastImported.keys()]) if (!seen.has(key)) lastImported.delete(key);
  for (const key of [...pending.keys()]) if (!seen.has(key)) pending.delete(key);
}

// ── Startup ──────────────────────────────────────────────────────────────────
async function ensureFolders(): Promise<void> {
  await fsp.mkdir(WATCH_DIR, { recursive: true });
  for (const name of Object.keys(DATASETS)) {
    await fsp.mkdir(path.join(WATCH_DIR, name), { recursive: true });
  }
  const readme = path.join(WATCH_DIR, 'README.txt');
  if (!fs.existsSync(readme)) {
    await fsp.writeFile(
      readme,
      [
        'RCG Dashboard — auto-sync folder',
        '',
        'Drop (or keep editing) your .xlsx files inside these subfolders. Each save',
        'is imported into the dashboard automatically within a few seconds:',
        '',
        '  performance/          -> Performance workbook (RCG INTERS + 3X + NET AMOUNT sheets)',
        '  yep-vs-nifty/         -> Rising_YEP_vs_Nifty_Cumulative_Performance.xlsx (Daily Data sheet)',
        '  position/             -> Position file (SUMMERY sheet)',
        '  max-upside-downside/  -> Max Upside/Downside (Sheet1)',
        '  rcg-alpha-nav/        -> RCG Alpha NAV (RIP 3X + RIP NET sheets)',
        '  strategy/<Name>/      -> Strategy Day-Wise P&L. The <Name> subfolder is the',
        '                           strategy name, e.g. strategy/3 Red Candle/file.xlsx',
        '',
        'Filenames do not matter — the subfolder decides the dataset. One workbook',
        'per subfolder is enough; you can keep editing the same file in place.',
      ].join('\n'),
      'utf8',
    );
  }
}

async function resolveUser(): Promise<void> {
  const { data, error } = await supabase
    .from('users')
    .select('id, email')
    .eq('email', WATCH_USER_EMAIL)
    .single();
  if (error || !data) {
    throw new Error(
      `No account found for "${WATCH_USER_EMAIL}". Set WATCH_USER_EMAIL to a registered user, ` +
      `or register that account first. (${error?.message ?? 'not found'})`,
    );
  }
  USER_ID = data.id;
}

async function main(): Promise<void> {
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    logErr('Missing Supabase env (NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY). Check .env.local.');
    process.exit(1);
  }

  await ensureFolders();
  await resolveUser();

  log('RCG Excel watcher started.');
  log(`  user:   ${WATCH_USER_EMAIL} (${USER_ID})`);
  log(`  folder: ${WATCH_DIR}`);
  log(`  poll:   every ${POLL_MS}ms`);
  log('  datasets: ' + Object.values(DATASETS).map((d) => d.label).join(', '));
  log('Editing an .xlsx in a dataset subfolder imports it automatically. Ctrl+C to stop.');

  // Initial pass: import whatever is already present so you get immediate feedback.
  await poll(true);

  // Steady-state polling.
  let running = true;
  const tick = async () => {
    if (!running) return;
    try {
      await poll(false);
    } catch (err) {
      logErr(`poll error: ${(err as Error).message}`);
    }
    if (running) setTimeout(tick, POLL_MS);
  };
  setTimeout(tick, POLL_MS);

  const shutdown = () => {
    running = false;
    log('Watcher stopped.');
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  logErr(`Fatal: ${(err as Error).message}`);
  process.exit(1);
});
