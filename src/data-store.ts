// @ts-ignore
import { DatabaseSync } from 'node:sqlite';
import * as path from 'node:path';
import * as fs from 'node:fs';
import type { SiteGenerationJob } from './site-generation-jobs.js';
export interface SavedSearch {
  searchId: string;
  createdAt: string;
  area: string;
  categories: string[];
  customCategories?: string[] | null;
  searchMode: string;
  searchScope: string;
  radiusMeters?: number | null;
  limit: number;
  businesses: unknown[];
  queryPlan: unknown;
  diagnostics: unknown;
  selectedPresets?: {
    nailSalons?: boolean;
    barbers?: boolean;
    beautyServices?: boolean;
    custom?: boolean;
  } | null;
}

export interface CallTracking {
  status: 'not_called' | 'queued' | 'called' | 'follow_up' | 'interested' | 'not_interested' | 'do_not_call';
  priority?: 'low' | 'medium' | 'high' | null;
  assignedTo?: string | null;
  notes?: string | null;
  updatedAt: string;
}


interface DB {
  exec(sql: string): void;
  prepare(sql: string): Stmt;
  close(): void;
}

interface Stmt {
  run(...args: unknown[]): { changes: number; lastInsertRowid: number | bigint };
  get(...args: unknown[]): unknown;
  all(...args: unknown[]): unknown[];
}

export class DataStore {
  private db: DB | null = null;
  public isSqliteEnabled = false;
  public sqliteDbPath = '';

  constructor(env: NodeJS.ProcessEnv = process.env) {
    const sqlitePathEnv = env.SQLITE_DB_PATH;
    if (sqlitePathEnv !== undefined) {
      this.isSqliteEnabled = true;
      if (sqlitePathEnv) {
        this.sqliteDbPath = sqlitePathEnv;
      } else {
        const dataRoot = env.DATA_ROOT || path.dirname(env.SITES_OUT || 'out/sites');
        this.sqliteDbPath = path.join(dataRoot, 'local-business-prospector.sqlite');
      }
      this.initSqlite();
    }
  }

  private initSqlite(): void {
    const dir = path.dirname(this.sqliteDbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const database = new DatabaseSync(this.sqliteDbPath) as unknown as DB;
    this.db = database;

    database.exec(`
      CREATE TABLE IF NOT EXISTS searches (
        search_id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        area TEXT NOT NULL,
        categories TEXT NOT NULL,
        custom_categories TEXT,
        search_mode TEXT NOT NULL,
        search_scope TEXT NOT NULL,
        radius_meters REAL,
        limit_val INTEGER NOT NULL,
        query_plan TEXT NOT NULL,
        diagnostics TEXT NOT NULL,
        businesses TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);

    database.exec(`
      CREATE TABLE IF NOT EXISTS call_tracking (
        search_id TEXT NOT NULL,
        place_id TEXT NOT NULL,
        status TEXT NOT NULL,
        priority TEXT,
        assigned_to TEXT,
        notes TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (search_id, place_id),
        FOREIGN KEY (search_id) REFERENCES searches(search_id) ON DELETE CASCADE
      );
    `);

    database.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        job_id TEXT PRIMARY KEY,
        search_id TEXT NOT NULL,
        place_id TEXT NOT NULL,
        state TEXT NOT NULL,
        stage TEXT NOT NULL,
        message TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        result TEXT,
        error TEXT,
        last_stage TEXT
      );
    `);

    const userVersionRow = database.prepare('PRAGMA user_version').get() as Record<string, unknown> | undefined;
    const userVersion = Number(userVersionRow?.user_version || 0);
    if (userVersion < 1) {
      database.exec('BEGIN IMMEDIATE');
      try {
        database.exec(`
          CREATE TABLE IF NOT EXISTS global_call_tracking (
            place_id TEXT PRIMARY KEY,
            status TEXT NOT NULL,
            priority TEXT,
            assigned_to TEXT,
            notes TEXT,
            updated_at TEXT NOT NULL
          );
        `);
        database.exec(`
          INSERT OR REPLACE INTO global_call_tracking (
            place_id, status, priority, assigned_to, notes, updated_at
          )
          SELECT place_id, status, priority, assigned_to, notes, updated_at
          FROM call_tracking AS ct
          WHERE rowid = (
            SELECT rowid
            FROM call_tracking AS latest
            WHERE latest.place_id = ct.place_id
            ORDER BY updated_at DESC, rowid DESC
            LIMIT 1
          );
        `);
        database.exec('PRAGMA user_version = 1');
        database.exec('COMMIT');
      } catch (err) {
        database.exec('ROLLBACK');
        throw err;
      }
    }

    // Interrupted marking: any queued/running jobs are marked failed on startup
    const nowStr = new Date().toISOString();
    database.prepare(`
      UPDATE jobs
      SET state = 'failed', stage = 'failed', message = 'Job interrupted', error = 'Job interrupted', updated_at = ?
      WHERE state IN ('queued', 'running')
    `).run(nowStr);
  }

  public close(): void {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  private callTrackingFromRow(row: Record<string, unknown>): CallTracking {
    return {
      status: String(row.status) as CallTracking['status'],
      priority: (row.priority !== null && row.priority !== undefined) ? String(row.priority) as CallTracking['priority'] : null,
      assignedTo: (row.assigned_to !== null && row.assigned_to !== undefined) ? String(row.assigned_to) : null,
      notes: (row.notes !== null && row.notes !== undefined) ? String(row.notes) : null,
      updatedAt: String(row.updated_at)
    };
  }

  public overlayGlobalCallTracking<T>(businesses: T[]): T[] {
    if (!this.db) return businesses;

    const placeIds = Array.from(new Set(businesses
      .map((business) => {
        if (business && typeof business === 'object' && 'place_id' in business) {
          return String((business as Record<string, unknown>).place_id);
        }
        return '';
      })
      .filter(Boolean)));

    if (placeIds.length === 0) return businesses;

    const placeholders = placeIds.map(() => '?').join(', ');
    const rows = this.db.prepare(`SELECT * FROM global_call_tracking WHERE place_id IN (${placeholders})`).all(...placeIds);
    const trackingMap = new Map<string, CallTracking>();
    for (const row of rows) {
      const record = row as Record<string, unknown>;
      trackingMap.set(String(record.place_id), this.callTrackingFromRow(record));
    }

    return businesses.map((business) => {
      if (business && typeof business === 'object' && 'place_id' in business) {
        const placeId = String((business as Record<string, unknown>).place_id);
        const tracking = trackingMap.get(placeId);
        if (tracking) {
          return {
            ...(business as Record<string, unknown>),
            call_tracking: tracking
          } as T;
        }
      }
      return business;
    });
  }

  public checkHealth(): { ok: boolean; configured: boolean; path: string | null; message?: string } {
    if (!this.isSqliteEnabled) {
      return {
        configured: false,
        ok: false,
        path: null,
        message: 'SQLITE_DB_PATH is not configured'
      };
    }
    if (!this.db) {
      return {
        configured: true,
        ok: false,
        path: this.sqliteDbPath,
        message: 'SQLite database is not available'
      };
    }

    try {
      this.db.prepare('SELECT 1 AS ok').get();
      return {
        configured: true,
        ok: true,
        path: this.sqliteDbPath
      };
    } catch {
      return {
        configured: true,
        ok: false,
        path: this.sqliteDbPath,
        message: 'SQLite health check failed'
      };
    }
  }

  // --- Saved Searches API ---

  public getSearch(searchId: string): SavedSearch | null {
    if (!this.db) return null;

    const row = this.db.prepare('SELECT * FROM searches WHERE search_id = ?').get(searchId);
    if (!row || typeof row !== 'object') return null;

    const searchRow = row as Record<string, unknown>;
    
    // Fetch search-scoped call tracking records to overlay first.
    const ctRows = this.db.prepare('SELECT * FROM call_tracking WHERE search_id = ?').all(searchId);
    const trackingMap = new Map<string, CallTracking>();
    for (const r of ctRows) {
      const ctRow = r as Record<string, unknown>;
      trackingMap.set(String(ctRow.place_id), this.callTrackingFromRow(ctRow));
    }

    let parsedBusinesses: unknown[] = [];
    try {
      parsedBusinesses = JSON.parse(String(searchRow.businesses || '[]')) as unknown[];
    } catch {
      parsedBusinesses = [];
    }

    const searchScopedBusinesses = parsedBusinesses.map((b) => {
      if (b && typeof b === 'object' && 'place_id' in b) {
        const placeId = String((b as Record<string, unknown>).place_id);
        const tracking = trackingMap.get(placeId);
        if (tracking) {
          return {
            ...b,
            call_tracking: tracking
          };
        }
      }
      return b;
    });
    const businesses = this.overlayGlobalCallTracking(searchScopedBusinesses);

    let categories: string[] = [];
    try {
      categories = JSON.parse(String(searchRow.categories || '[]')) as string[];
    } catch {
      categories = [];
    }

    let customCategories: string[] | null = null;
    if (searchRow.custom_categories) {
      try {
        customCategories = JSON.parse(String(searchRow.custom_categories)) as string[];
      } catch {
        customCategories = null;
      }
    }

    let queryPlan: Record<string, unknown> = {};
    try {
      queryPlan = JSON.parse(String(searchRow.query_plan || '{}')) as Record<string, unknown>;
    } catch {
      queryPlan = {};
    }

    let selectedPresets: SavedSearch['selectedPresets'] = null;
    if (queryPlan && typeof queryPlan === 'object' && 'selectedPresets' in queryPlan) {
      const sp = queryPlan.selectedPresets;
      if (sp && typeof sp === 'object') {
        const spRecord = sp as Record<string, unknown>;
        selectedPresets = {
          nailSalons: typeof spRecord.nailSalons === 'boolean' ? spRecord.nailSalons : undefined,
          barbers: typeof spRecord.barbers === 'boolean' ? spRecord.barbers : undefined,
          beautyServices: typeof spRecord.beautyServices === 'boolean' ? spRecord.beautyServices : undefined,
          custom: typeof spRecord.custom === 'boolean' ? spRecord.custom : undefined,
        };
      }
    }

    let diagnostics: unknown = null;
    try {
      diagnostics = JSON.parse(String(searchRow.diagnostics || '{}'));
    } catch {
      diagnostics = {};
    }

    return {
      searchId: String(searchRow.search_id),
      createdAt: String(searchRow.created_at),
      area: String(searchRow.area),
      categories,
      customCategories,
      searchMode: String(searchRow.search_mode),
      searchScope: String(searchRow.search_scope),
      radiusMeters: searchRow.radius_meters ? Number(searchRow.radius_meters) : null,
      limit: Number(searchRow.limit_val),
      businesses,
      queryPlan,
      diagnostics,
      selectedPresets
    };
  }

  public saveSearch(search: SavedSearch): void {
    if (!this.db) return;

    const transaction = <T>(fn: () => T): T => {
      if (!this.db) throw new Error('DB not initialized');
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const res = fn();
        this.db.exec('COMMIT');
        return res;
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    };

    transaction(() => {
      if (!this.db) return;

      const nowStr = new Date().toISOString();
      // Insert or replace in searches table
      let serializedQueryPlan = '';
      if (search.queryPlan && typeof search.queryPlan === 'object') {
        const qp = { ...(search.queryPlan as Record<string, unknown>) };
        if (search.selectedPresets !== undefined && search.selectedPresets !== null) {
          qp.selectedPresets = search.selectedPresets;
        }
        serializedQueryPlan = JSON.stringify(qp);
      } else {
        const qp: Record<string, unknown> = {};
        if (search.selectedPresets !== undefined && search.selectedPresets !== null) {
          qp.selectedPresets = search.selectedPresets;
        }
        serializedQueryPlan = JSON.stringify(qp);
      }

      this.db.prepare(`
        INSERT OR REPLACE INTO searches (
          search_id, created_at, area, categories, custom_categories,
          search_mode, search_scope, radius_meters, limit_val,
          query_plan, diagnostics, businesses, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        search.searchId,
        search.createdAt,
        search.area,
        JSON.stringify(search.categories),
        search.customCategories ? JSON.stringify(search.customCategories) : null,
        search.searchMode,
        search.searchScope,
        search.radiusMeters || null,
        search.limit,
        serializedQueryPlan,
        JSON.stringify(search.diagnostics),
        JSON.stringify(search.businesses),
        nowStr
      );

      // Extract call_tracking from businesses and populate search-scoped and global call tracking tables.
      const upsertCt = this.db.prepare(`
        INSERT OR REPLACE INTO call_tracking (
          search_id, place_id, status, priority, assigned_to, notes, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      const upsertGlobalCt = this.db.prepare(`
        INSERT OR REPLACE INTO global_call_tracking (
          place_id, status, priority, assigned_to, notes, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
      `);

      for (const b of search.businesses) {
        if (b && typeof b === 'object' && 'place_id' in b) {
          const placeId = String((b as Record<string, unknown>).place_id);
          if ('call_tracking' in b) {
            const ct = (b as Record<string, unknown>).call_tracking;
            if (ct && typeof ct === 'object' && 'status' in ct) {
              const ctRec = ct as Record<string, unknown>;
              const status = String(ctRec.status);
              const priority = (ctRec.priority !== null && ctRec.priority !== undefined) ? String(ctRec.priority) : null;
              const assignedTo = (ctRec.assignedTo !== null && ctRec.assignedTo !== undefined) ? String(ctRec.assignedTo) : null;
              const notes = (ctRec.notes !== null && ctRec.notes !== undefined) ? String(ctRec.notes) : null;
              const updatedAt = String(ctRec.updatedAt || nowStr);
              upsertCt.run(search.searchId, placeId, status, priority, assignedTo, notes, updatedAt);
              upsertGlobalCt.run(placeId, status, priority, assignedTo, notes, updatedAt);
            }
          }
        }
      }
    });
  }

  public listSearches(limit: number, offset: number): SavedSearch[] {
    if (!this.db) return [];

    const rows = this.db.prepare('SELECT search_id FROM searches ORDER BY updated_at DESC LIMIT ? OFFSET ?').all(limit, offset);
    const searches: SavedSearch[] = [];
    for (const r of rows) {
      const row = r as Record<string, unknown>;
      const search = this.getSearch(String(row.search_id));
      if (search) {
        searches.push(search);
      }
    }
    return searches;
  }

  public updateCallTracking(
    searchId: string,
    placeId: string,
    callTracking: Omit<CallTracking, 'updatedAt'>
  ): CallTracking | null {
    if (!this.db) return null;

    const transaction = <T>(fn: () => T): T => {
      if (!this.db) throw new Error('DB not initialized');
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const res = fn();
        this.db.exec('COMMIT');
        return res;
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    };

    return transaction(() => {
      if (!this.db) return null;

      // Ensure search exists
      const searchRow = this.db.prepare('SELECT search_id, businesses FROM searches WHERE search_id = ?').get(searchId);
      if (!searchRow || typeof searchRow !== 'object') return null;

      const searchObj = searchRow as Record<string, unknown>;
      let parsedBusinesses: unknown[] = [];
      try {
        parsedBusinesses = JSON.parse(String(searchObj.businesses || '[]')) as unknown[];
      } catch {
        parsedBusinesses = [];
      }

      // Verify business placeId exists in this search
      const businessIndex = parsedBusinesses.findIndex((b) => b && typeof b === 'object' && 'place_id' in b && String(b.place_id) === placeId);
      if (businessIndex === -1) return null;

      const nowStr = new Date().toISOString();
      const updatedCt: CallTracking = {
        status: callTracking.status,
        priority: callTracking.priority,
        assignedTo: callTracking.assignedTo,
        notes: callTracking.notes,
        updatedAt: nowStr
      };

      // 1. Update call_tracking table
      this.db.prepare(`
        INSERT OR REPLACE INTO call_tracking (
          search_id, place_id, status, priority, assigned_to, notes, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        searchId,
        placeId,
        updatedCt.status,
        (updatedCt.priority !== null && updatedCt.priority !== undefined) ? updatedCt.priority : null,
        (updatedCt.assignedTo !== null && updatedCt.assignedTo !== undefined) ? updatedCt.assignedTo : null,
        (updatedCt.notes !== null && updatedCt.notes !== undefined) ? updatedCt.notes : null,
        updatedCt.updatedAt
      );

      this.db.prepare(`
        INSERT OR REPLACE INTO global_call_tracking (
          place_id, status, priority, assigned_to, notes, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        placeId,
        updatedCt.status,
        (updatedCt.priority !== null && updatedCt.priority !== undefined) ? updatedCt.priority : null,
        (updatedCt.assignedTo !== null && updatedCt.assignedTo !== undefined) ? updatedCt.assignedTo : null,
        (updatedCt.notes !== null && updatedCt.notes !== undefined) ? updatedCt.notes : null,
        updatedCt.updatedAt
      );

      // 2. Update searches table with updated businesses JSON array so it has it too
      const updatedBusinesses = parsedBusinesses.map((b) => {
        if (b && typeof b === 'object' && 'place_id' in b && String(b.place_id) === placeId) {
          return {
            ...b,
            call_tracking: updatedCt
          };
        }
        return b;
      });

      this.db.prepare('UPDATE searches SET businesses = ?, updated_at = ? WHERE search_id = ?').run(
        JSON.stringify(updatedBusinesses),
        nowStr,
        searchId
      );

      return updatedCt;
    });
  }

  // --- Site Generation Jobs API ---

  public getJob(jobId: string): SiteGenerationJob | null {
    if (!this.db) return null;

    const row = this.db.prepare('SELECT * FROM jobs WHERE job_id = ?').get(jobId);
    if (!row || typeof row !== 'object') return null;

    const jobRow = row as Record<string, unknown>;
    
    let result: SiteGenerationJob['result'] = undefined;
    if (jobRow.result) {
      try {
        result = JSON.parse(String(jobRow.result)) as SiteGenerationJob['result'];
      } catch {
        result = undefined;
      }
    }

    return {
      jobId: String(jobRow.job_id),
      searchId: String(jobRow.search_id),
      placeId: String(jobRow.place_id),
      state: String(jobRow.state) as SiteGenerationJob['state'],
      stage: String(jobRow.stage) as SiteGenerationJob['stage'],
      message: String(jobRow.message),
      createdAt: String(jobRow.created_at),
      updatedAt: String(jobRow.updated_at),
      result,
      error: jobRow.error ? String(jobRow.error) : undefined,
      lastStage: jobRow.last_stage ? String(jobRow.last_stage) as SiteGenerationJob['lastStage'] : undefined
    };
  }

  public saveJob(job: SiteGenerationJob): void {
    if (!this.db) return;

    this.db.prepare(`
      INSERT OR REPLACE INTO jobs (
        job_id, search_id, place_id, state, stage, message,
        created_at, updated_at, result, error, last_stage
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      job.jobId,
      job.searchId,
      job.placeId,
      job.state,
      job.stage,
      job.message,
      job.createdAt,
      job.updatedAt,
      job.result ? JSON.stringify(job.result) : null,
      job.error || null,
      job.lastStage || null
    );
  }

  public getJobs(): SiteGenerationJob[] {
    if (!this.db) return [];

    const rows = this.db.prepare('SELECT * FROM jobs').all();
    const jobs: SiteGenerationJob[] = [];
    for (const r of rows) {
      const jobRow = r as Record<string, unknown>;
      
      let result: SiteGenerationJob['result'] = undefined;
      if (jobRow.result) {
        try {
          result = JSON.parse(String(jobRow.result)) as SiteGenerationJob['result'];
        } catch {
          result = undefined;
        }
      }

      jobs.push({
        jobId: String(jobRow.job_id),
        searchId: String(jobRow.search_id),
        placeId: String(jobRow.place_id),
        state: String(jobRow.state) as SiteGenerationJob['state'],
      stage: String(jobRow.stage) as SiteGenerationJob['stage'],
        message: String(jobRow.message),
        createdAt: String(jobRow.created_at),
        updatedAt: String(jobRow.updated_at),
        result,
        error: jobRow.error ? String(jobRow.error) : undefined,
      lastStage: jobRow.last_stage ? String(jobRow.last_stage) as SiteGenerationJob['lastStage'] : undefined
      });
    }
    return jobs;
  }

  public deleteJob(jobId: string): void {
    if (!this.db) return;
    this.db.prepare('DELETE FROM jobs WHERE job_id = ?').run(jobId);
  }

  public executeTransaction<T>(fn: () => T): T {
    if (!this.db) throw new Error('DB not initialized');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const res = fn();
      this.db.exec('COMMIT');
      return res;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
}
