import { withControlPlaneReadDatabase, withControlPlaneTransaction, type SqliteDatabase } from './sqlite-store';

/**
 * Structured time-series persistence for ASO / search keyword rank tracking
 * and competitor keyword reverse-engineering.
 *
 * Raw snapshots intentionally live outside `cognition_memory_units` so high-frequency
 * ranking observations stay compact, indexed, and prunable without polluting semantic
 * memory retrieval or LLM context budgets.
 */

export interface TrackedKeywordInput {
  keyword: string;
  storefront: string;
  locale?: string;
  cluster?: string;
  status?: 'active' | 'paused';
}

export interface TrackedKeywordRecord extends TrackedKeywordInput {
  scopeId: string;
  status: 'active' | 'paused';
  updatedAt: string;
}

export interface KeywordRankSnapshotInput {
  keyword: string;
  storefront: string;
  observedDate: string; // YYYY-MM-DD
  appId: string;
  rank: number;
  isOwnApp?: boolean;
  source?: string;
  titleSnippet?: string;
}

export interface KeywordRankHistoryPoint {
  observedDate: string;
  ownRank: number | null;
  bestCompetitorRank: number | null;
  bestCompetitorAppId: string | null;
  rankDeltaFromPrev: number | null;
}

export interface CompetitorKeywordEntry {
  keyword: string;
  storefront: string;
  bestRank: number;
  avgRank: number;
  appearances: number;
  latestObservedDate: string;
  ownLatestRank: number | null;
}

export interface TopCompetitorSummary {
  appId: string;
  storefront: string;
  keywordCount: number;
  top10Count: number;
  bestRank: number;
  keywords: CompetitorKeywordEntry[];
}

function tableExists(db: SqliteDatabase, name: string): boolean {
  const row = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1`).get(name);
  return Boolean(row);
}

function ensureGrowthMetricsSchema(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS growth_tracked_keywords (
      scope_id TEXT NOT NULL,
      storefront TEXT NOT NULL,
      keyword TEXT NOT NULL,
      locale TEXT,
      cluster TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (scope_id, storefront, keyword)
    );
    CREATE INDEX IF NOT EXISTS growth_tracked_keywords_lookup
      ON growth_tracked_keywords (scope_id, storefront, status, cluster);

    CREATE TABLE IF NOT EXISTS growth_keyword_rank_snapshots (
      scope_id TEXT NOT NULL,
      storefront TEXT NOT NULL,
      keyword TEXT NOT NULL,
      observed_date TEXT NOT NULL,
      app_id TEXT NOT NULL,
      is_own_app INTEGER NOT NULL DEFAULT 0,
      rank INTEGER NOT NULL,
      source TEXT,
      title_snippet TEXT,
      recorded_at TEXT NOT NULL,
      PRIMARY KEY (scope_id, storefront, keyword, observed_date, app_id)
    );
    CREATE INDEX IF NOT EXISTS growth_kw_rank_by_keyword
      ON growth_keyword_rank_snapshots (scope_id, storefront, keyword, observed_date DESC, rank ASC);
    CREATE INDEX IF NOT EXISTS growth_kw_rank_by_app
      ON growth_keyword_rank_snapshots (scope_id, storefront, app_id, observed_date DESC, rank ASC);
    CREATE INDEX IF NOT EXISTS growth_kw_rank_by_date
      ON growth_keyword_rank_snapshots (observed_date ASC);
  `);
}

function normalizeStorefront(value: string): string {
  const clean = value.trim().toUpperCase();
  if (!clean) throw new Error('GROWTH_METRICS_STOREFRONT_REQUIRED');
  return clean;
}

function normalizeKeyword(value: string): string {
  const clean = value.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!clean) throw new Error('GROWTH_METRICS_KEYWORD_REQUIRED');
  return clean;
}

function normalizeDate(value: string): string {
  const clean = value.trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(clean)) {
    throw new Error('GROWTH_METRICS_DATE_INVALID');
  }
  return clean;
}

export function upsertTrackedKeywords(
  controllerHome: string,
  scopeId: string,
  keywords: readonly TrackedKeywordInput[],
  nowIso: string = new Date().toISOString(),
): number {
  const cleanScope = scopeId.trim();
  if (!cleanScope) throw new Error('GROWTH_METRICS_SCOPE_REQUIRED');
  if (keywords.length === 0) return 0;

  return withControlPlaneTransaction(controllerHome, (db) => {
    ensureGrowthMetricsSchema(db);
    const stmt = db.prepare(`
      INSERT INTO growth_tracked_keywords (scope_id, storefront, keyword, locale, cluster, status, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope_id, storefront, keyword) DO UPDATE SET
        locale = COALESCE(excluded.locale, growth_tracked_keywords.locale),
        cluster = COALESCE(excluded.cluster, growth_tracked_keywords.cluster),
        status = excluded.status,
        updated_at = excluded.updated_at
    `);
    let count = 0;
    for (const item of keywords) {
      stmt.run(
        cleanScope,
        normalizeStorefront(item.storefront),
        normalizeKeyword(item.keyword),
        item.locale?.trim() || null,
        item.cluster?.trim() || null,
        item.status ?? 'active',
        nowIso,
      );
      count += 1;
    }
    return count;
  });
}

export function recordKeywordRankSnapshots(
  controllerHome: string,
  scopeId: string,
  snapshots: readonly KeywordRankSnapshotInput[],
  nowIso: string = new Date().toISOString(),
): number {
  const cleanScope = scopeId.trim();
  if (!cleanScope) throw new Error('GROWTH_METRICS_SCOPE_REQUIRED');
  if (snapshots.length === 0) return 0;

  return withControlPlaneTransaction(controllerHome, (db) => {
    ensureGrowthMetricsSchema(db);
    const stmt = db.prepare(`
      INSERT INTO growth_keyword_rank_snapshots (
        scope_id, storefront, keyword, observed_date, app_id, is_own_app, rank, source, title_snippet, recorded_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope_id, storefront, keyword, observed_date, app_id) DO UPDATE SET
        is_own_app = excluded.is_own_app,
        rank = excluded.rank,
        source = COALESCE(excluded.source, growth_keyword_rank_snapshots.source),
        title_snippet = COALESCE(excluded.title_snippet, growth_keyword_rank_snapshots.title_snippet),
        recorded_at = excluded.recorded_at
    `);
    let count = 0;
    for (const row of snapshots) {
      const appId = row.appId.trim();
      if (!appId || !Number.isFinite(row.rank) || row.rank < 1) continue;
      stmt.run(
        cleanScope,
        normalizeStorefront(row.storefront),
        normalizeKeyword(row.keyword),
        normalizeDate(row.observedDate),
        appId,
        row.isOwnApp ? 1 : 0,
        Math.trunc(row.rank),
        row.source?.trim() || null,
        row.titleSnippet?.trim().slice(0, 160) || null,
        nowIso,
      );
      count += 1;
    }
    return count;
  });
}

export function readKeywordRankHistory(
  controllerHome: string,
  input: {
    scopeId: string;
    storefront: string;
    keyword: string;
    limitDays?: number;
  },
): KeywordRankHistoryPoint[] {
  const cleanScope = input.scopeId.trim();
  const storefront = normalizeStorefront(input.storefront);
  const keyword = normalizeKeyword(input.keyword);
  const limitDays = Math.max(1, Math.min(365, Math.trunc(input.limitDays ?? 30)));

  return withControlPlaneReadDatabase(controllerHome, (db) => {
    if (!tableExists(db, 'growth_keyword_rank_snapshots')) return [];
    const rows = db
      .prepare(`
        SELECT observed_date, app_id, is_own_app, rank
        FROM growth_keyword_rank_snapshots
        WHERE scope_id = ? AND storefront = ? AND keyword = ?
        ORDER BY observed_date DESC, rank ASC
      `)
      .all(cleanScope, storefront, keyword) as Array<{
      observed_date: string;
      app_id: string;
      is_own_app: number;
      rank: number;
    }>;

    const byDate = new Map<string, KeywordRankHistoryPoint>();
    for (const row of rows) {
      let point = byDate.get(row.observed_date);
      if (!point) {
        if (byDate.size >= limitDays) break;
        point = {
          observedDate: row.observed_date,
          ownRank: null,
          bestCompetitorRank: null,
          bestCompetitorAppId: null,
          rankDeltaFromPrev: null,
        };
        byDate.set(row.observed_date, point);
      }
      if (row.is_own_app === 1) {
        point.ownRank = point.ownRank === null ? row.rank : Math.min(point.ownRank, row.rank);
      } else if (point.bestCompetitorRank === null || row.rank < point.bestCompetitorRank) {
        point.bestCompetitorRank = row.rank;
        point.bestCompetitorAppId = row.app_id;
      }
    }

    const chronological = [...byDate.values()].sort((a, b) => a.observedDate.localeCompare(b.observedDate));
    let prevOwn: number | null = null;
    for (const point of chronological) {
      if (point.ownRank !== null && prevOwn !== null) {
        // Positive delta means ranking improved (smaller rank number).
        point.rankDeltaFromPrev = prevOwn - point.ownRank;
      }
      if (point.ownRank !== null) prevOwn = point.ownRank;
    }
    return chronological;
  });
}

/**
 * Reverse-engineers which keywords surface a specific competitor app (or the top-ranking
 * competitors in a storefront) using indexed SQL aggregation so only compact findings
 * enter the LLM prompt.
 */
export function reverseEngineerCompetitorKeywords(
  controllerHome: string,
  input: {
    scopeId: string;
    storefront: string;
    competitorAppId?: string;
    sinceDate?: string;
    topRankCutoff?: number;
    limitCompetitors?: number;
    limitKeywords?: number;
  },
): TopCompetitorSummary[] {
  const cleanScope = input.scopeId.trim();
  const storefront = normalizeStorefront(input.storefront);
  const sinceDate = input.sinceDate ? normalizeDate(input.sinceDate) : '0000-01-01';
  const topRankCutoff = Math.max(1, Math.trunc(input.topRankCutoff ?? 20));
  const limitCompetitors = Math.max(1, Math.min(50, Math.trunc(input.limitCompetitors ?? 5)));
  const limitKeywords = Math.max(1, Math.min(100, Math.trunc(input.limitKeywords ?? 20)));
  const targetCompetitor = input.competitorAppId?.trim() || null;

  return withControlPlaneReadDatabase(controllerHome, (db) => {
    if (!tableExists(db, 'growth_keyword_rank_snapshots')) return [];

    const ownLatestRows = db
      .prepare(`
        SELECT keyword, rank
        FROM growth_keyword_rank_snapshots s
        WHERE scope_id = ? AND storefront = ? AND is_own_app = 1
          AND observed_date = (
            SELECT MAX(s2.observed_date)
            FROM growth_keyword_rank_snapshots s2
            WHERE s2.scope_id = s.scope_id
              AND s2.storefront = s.storefront
              AND s2.keyword = s.keyword
              AND s2.is_own_app = 1
          )
      `)
      .all(cleanScope, storefront) as Array<{ keyword: string; rank: number }>;
    const ownLatestByKeyword = new Map<string, number>();
    for (const row of ownLatestRows) {
      const prev = ownLatestByKeyword.get(row.keyword);
      if (prev === undefined || row.rank < prev) {
        ownLatestByKeyword.set(row.keyword, row.rank);
      }
    }

    const competitorIds: string[] = targetCompetitor
      ? [targetCompetitor]
      : (
          db
            .prepare(`
              SELECT app_id, COUNT(DISTINCT keyword) AS kw_count, MIN(rank) AS best_rank
              FROM growth_keyword_rank_snapshots
              WHERE scope_id = ? AND storefront = ? AND is_own_app = 0
                AND observed_date >= ? AND rank <= ?
              GROUP BY app_id
              ORDER BY kw_count DESC, best_rank ASC, app_id ASC
              LIMIT ?
            `)
            .all(cleanScope, storefront, sinceDate, topRankCutoff, limitCompetitors) as Array<{ app_id: string }>
        ).map((row) => row.app_id);

    const summaries: TopCompetitorSummary[] = [];
    const kwStmt = db.prepare(`
      SELECT
        keyword,
        MIN(rank) AS best_rank,
        AVG(rank) AS avg_rank,
        COUNT(*) AS appearances,
        MAX(observed_date) AS latest_date
      FROM growth_keyword_rank_snapshots
      WHERE scope_id = ? AND storefront = ? AND app_id = ? AND is_own_app = 0
        AND observed_date >= ? AND rank <= ?
      GROUP BY keyword
      ORDER BY best_rank ASC, appearances DESC, keyword ASC
      LIMIT ?
    `);

    for (const appId of competitorIds) {
      const rows = kwStmt.all(cleanScope, storefront, appId, sinceDate, topRankCutoff, limitKeywords) as Array<{
        keyword: string;
        best_rank: number;
        avg_rank: number;
        appearances: number;
        latest_date: string;
      }>;
      if (rows.length === 0) continue;
      const keywords: CompetitorKeywordEntry[] = rows.map((row) => ({
        keyword: row.keyword,
        storefront,
        bestRank: row.best_rank,
        avgRank: Number(row.avg_rank.toFixed(2)),
        appearances: row.appearances,
        latestObservedDate: row.latest_date,
        ownLatestRank: ownLatestByKeyword.get(row.keyword) ?? null,
      }));
      summaries.push({
        appId,
        storefront,
        keywordCount: keywords.length,
        top10Count: keywords.filter((k) => k.bestRank <= 10).length,
        bestRank: Math.min(...keywords.map((k) => k.bestRank)),
        keywords,
      });
    }
    return summaries;
  });
}

/**
 * Deletes raw keyword rank snapshots older than `cutoffDate` (YYYY-MM-DD) in a bounded batch
 * so time-series growth data stays compact over long-running bot operations.
 */
export function pruneOldKeywordRankSnapshots(
  controllerHome: string,
  cutoffDate: string,
  maxRows = 500,
): { deletedCount: number } {
  const cleanCutoff = normalizeDate(cutoffDate);
  const limit = Math.max(1, Math.min(5000, Math.trunc(maxRows)));
  return withControlPlaneTransaction(controllerHome, (db) => {
    if (!tableExists(db, 'growth_keyword_rank_snapshots')) return { deletedCount: 0 };
    const result = db
      .prepare(`
        DELETE FROM growth_keyword_rank_snapshots
        WHERE rowid IN (
          SELECT rowid FROM growth_keyword_rank_snapshots
          WHERE observed_date < ?
          ORDER BY observed_date ASC
          LIMIT ?
        )
      `)
      .run(cleanCutoff, limit) as { changes?: number };
    return { deletedCount: result?.changes ?? 0 };
  });
}
