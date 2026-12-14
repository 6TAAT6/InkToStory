import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import * as schema from './schema.js';

export type AppDb = BetterSQLite3Database<typeof schema>;

export interface DatabaseContext {
  sqlite: Database.Database;
  db: AppDb;
  close: () => void;
}

const DEFAULT_SQLITE_CACHE_KB = 131072; // 128 MiB
const DEFAULT_SQLITE_MMAP_BYTES = 536870912; // 512 MiB（实际生效上限受编译期 SQLITE_MAX_MMAP_SIZE 约束）
const DEFAULT_WAL_AUTOCHECKPOINT = 4000;
const DEFAULT_JOURNAL_SIZE_LIMIT = 67108864; // 64 MiB

const sqliteByDb = new WeakMap<AppDb, Database.Database>();

/** 通过 Drizzle AppDb 实例获取底层 better-sqlite3 连接，供热路径预编译查询使用 */
export function getSqlite(db: AppDb): Database.Database {
  const sqlite = sqliteByDb.get(db);
  if (!sqlite) {
    throw new Error('无法找到 AppDb 对应的底层 SQLite 连接');
  }
  return sqlite;
}

function resolveCacheKb(): number {
  const raw = process.env.SQLITE_CACHE_KB?.trim();
  if (!raw) return DEFAULT_SQLITE_CACHE_KB;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1024) {
    return DEFAULT_SQLITE_CACHE_KB;
  }
  return Math.min(parsed, 1024 * 1024);
}

function isMemoryDbPath(dbPath: string): boolean {
  const trimmed = dbPath.trim();
  return trimmed === ':memory:' || trimmed.startsWith('file::memory:');
}

export function openDatabase(dbPath: string): DatabaseContext {
  const sqlite = new Database(dbPath);
  const isMemory = isMemoryDbPath(dbPath);

  // 必须先设置 busy_timeout（维持 5000ms，不拉高避免同步忙等阻塞事件循环）；
  // 文件库若已处于 WAL 模式则跳过重复切模式，防止双槽位平滑发布重叠期争写锁触发 SQLITE_BUSY
  sqlite.pragma('busy_timeout = 5000');
  if (!isMemory) {
    const currentJournalMode = String(
      sqlite.pragma('journal_mode', { simple: true }) || '',
    ).toLowerCase();
    if (currentJournalMode !== 'wal') {
      sqlite.pragma('journal_mode = WAL');
    }
  }
  sqlite.pragma('foreign_keys = ON');
  sqlite.pragma('synchronous = NORMAL');
  sqlite.pragma('temp_store = MEMORY');

  // 仅文件库设置内存映射、页缓存与 WAL 回收阈值（:memory: 库跳过无效项）
  if (!isMemory) {
    const cacheKb = resolveCacheKb();
    sqlite.pragma(`cache_size = -${cacheKb}`);
    sqlite.pragma(`mmap_size = ${DEFAULT_SQLITE_MMAP_BYTES}`);
    sqlite.pragma(`wal_autocheckpoint = ${DEFAULT_WAL_AUTOCHECKPOINT}`);
    sqlite.pragma(`journal_size_limit = ${DEFAULT_JOURNAL_SIZE_LIMIT}`);
  }

  const db = drizzle(sqlite, { schema });
  sqliteByDb.set(db, sqlite);

  return {
    sqlite,
    db,
    close: () => {
      try {
        if (sqlite.open) {
          sqlite.pragma('optimize');
        }
      } catch {
        // 只读或已关闭时忽略优化异常
      }
      sqlite.close();
    },
  };
}
