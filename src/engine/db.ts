/**
 * SQLite（sql.js + 持久化）
 * 持久化顺序：IndexedDB → localStorage → 仅内存（都会在状态栏/自检里标出来）
 * 表结构与迁移在 migrate.ts
 */
import initSqlJs, { type Database } from "sql.js";
import wasmUrl from "sql.js/dist/sql-wasm.wasm?url";
import { migrate } from "./migrate";

const KEY = "serialmind.db.v1";
const LS_KEY = "serialmind.db.v1.b64";
const LS_PENDING_KEY = "serialmind.db.v1.pending";
const META_TENANT = "local";

let db: Database | null = null;
let ready = false;

/** 持久化方式：file（桌面端原生文件）/ idb / ls / memory */
export type StorageMode = "file" | "idb" | "ls" | "memory";
let storageMode: StorageMode = "memory";
let storageError = "";

function isTauriEnv(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return await invoke<T>(cmd, args);
}

export function getStorageMode(): StorageMode {
  return storageMode;
}
export function getStorageError(): string {
  return storageError;
}

/* ---------------- IndexedDB ---------------- */

let idbConnPromise: Promise<IDBDatabase> | null = null;
let flushChain: Promise<void> = Promise.resolve();
let dirtyPendingFlush = false;

function resetIdbConn() {
  idbConnPromise = null;
}

function idbOpen(): Promise<IDBDatabase> {
  if (idbConnPromise) return idbConnPromise;
  idbConnPromise = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("当前环境没有 IndexedDB"));
      return;
    }
    const req = indexedDB.open("serialmind", 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains("kv")) req.result.createObjectStore("kv");
    };
    req.onsuccess = () => {
      const conn = req.result;
      conn.onclose = () => resetIdbConn();
      conn.onversionchange = () => {
        try {
          conn.close();
        } catch {
          /* noop */
        }
        resetIdbConn();
      };
      resolve(conn);
    };
    req.onerror = () => {
      resetIdbConn();
      reject(req.error ?? new Error("IndexedDB 打开失败"));
    };
  });
  return idbConnPromise;
}

async function idbGet(key: string): Promise<Uint8Array | null> {
  const idb = await idbOpen();
  return await new Promise((resolve, reject) => {
    const tx = idb.transaction("kv", "readonly");
    const req = tx.objectStore("kv").get(key);
    req.onsuccess = () => resolve((req.result as Uint8Array) ?? null);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB 读取失败"));
  });
}

async function idbSet(key: string, value: Uint8Array): Promise<void> {
  try {
    const idb = await idbOpen();
    await new Promise<void>((resolve, reject) => {
      const tx = idb.transaction("kv", "readwrite");
      tx.objectStore("kv").put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB 写入失败"));
      tx.onabort = () => reject(tx.error ?? new Error("IndexedDB 事务中止"));
    });
  } catch (e) {
    resetIdbConn();
    throw e;
  }
}

/* ---------------- localStorage 兜底 ---------------- */

function bytesToB64(bytes: Uint8Array): string {
  let s = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    s += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(s);
}

function b64ToBytes(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

function lsGet(): Uint8Array | null {
  try {
    const raw = localStorage.getItem(LS_KEY);
    return raw ? b64ToBytes(raw) : null;
  } catch {
    return null;
  }
}

function lsSet(bytes: Uint8Array): boolean {
  try {
    localStorage.setItem(LS_KEY, bytesToB64(bytes));
    return true;
  } catch {
    return false;
  }
}

/* ---------------- 生命周期 ---------------- */

export async function initDb(): Promise<void> {
  if (ready) return;

  // 1) 载入 wasm（失败要给出明确原因，不要只说"SQLite 异常"）
  let SQL: Awaited<ReturnType<typeof initSqlJs>>;
  try {
    SQL = await initSqlJs({ locateFile: () => wasmUrl });
  } catch (e) {
    throw new Error(`SQLite 引擎加载失败（wasm）：${(e as Error).message}`);
  }

  // 2) 读旧数据：桌面端优先读取原生磁盘文件（并兼容从旧版 IDB/localStorage 无缝迁移）
  let saved: Uint8Array | null = null;
  let pendingLs: Uint8Array | null = null;
  try {
    if (typeof localStorage !== "undefined" && localStorage.getItem(LS_PENDING_KEY) === "1") {
      pendingLs = lsGet();
    }
  } catch {
    /* noop */
  }

  let fileSaved: Uint8Array | null = null;
  if (isTauriEnv()) {
    try {
      const b64 = await tauriInvoke<string | null>("db_load");
      storageMode = "file";
      storageError = "";
      if (b64) fileSaved = b64ToBytes(b64);
    } catch (e) {
      storageError = (e as Error)?.message ?? String(e);
    }
  }

  if (pendingLs && pendingLs.length) {
    saved = pendingLs;
  } else if (fileSaved && fileSaved.length) {
    saved = fileSaved;
  } else {
    try {
      const idbSaved = await idbGet(KEY);
      if (!isTauriEnv() || storageMode !== "file") {
        storageMode = "idb";
        storageError = "";
      }
      saved = idbSaved;
      if (!saved || !saved.length) {
        const lsSaved = lsGet();
        if (lsSaved && lsSaved.length) saved = lsSaved;
      }
    } catch (e) {
      if (storageMode !== "file") storageError = (e as Error).message;
      const lsSaved = lsGet();
      saved = lsSaved;
      if (storageMode !== "file") storageMode = saved ? "ls" : "memory";
    }
  }

  db = saved && saved.length ? new SQL.Database(saved) : new SQL.Database();
  migrate(db);
  ready = true;

  // 3) 立刻落一次盘（初始失败仅记录 storageError，避免阻塞启动查看已有数据）
  try {
    await flush();
  } catch (e) {
    storageError = (e as Error)?.message ?? String(e);
  }
}

/** 同步快照落盘到 localStorage（窗口关闭/刷新前兜底，防止异步写入来不及完成） */
export function flushSyncFallback(): void {
  if (!db) return;
  try {
    const data = db.export();
    if (lsSet(data)) {
      localStorage.setItem(LS_PENDING_KEY, "1");
    }
  } catch {
    /* noop */
  }
}

/** 清空本地数据库（重来） */
export async function wipeDb(): Promise<void> {
  if (isTauriEnv()) {
    try {
      await tauriInvoke<void>("db_wipe");
    } catch {
      /* noop */
    }
  }
  try {
    const idb = await idbOpen();
    await new Promise<void>((resolve, reject) => {
      const tx = idb.transaction("kv", "readwrite");
      tx.objectStore("kv").delete(KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    /* noop */
  }
  resetIdbConn();
  try {
    localStorage.removeItem(LS_KEY);
    localStorage.removeItem(LS_PENDING_KEY);
  } catch {
    /* noop */
  }
  db = null;
  ready = false;
  storageMode = "memory";
}

export function rawDb(): Database {
  if (!db) throw new Error("数据库未初始化");
  return db;
}

/** 落盘：串行合并刷新到本地文件 / IndexedDB / localStorage；全部失败则明确抛错，绝不静默丢数据 */
export async function flush(): Promise<void> {
  if (!db) return;
  dirtyPendingFlush = true;
  const next = flushChain
    .catch(() => undefined)
    .then(async () => {
      if (!db || !dirtyPendingFlush) return;
      dirtyPendingFlush = false;
      const data = db.export();
      const b64 = bytesToB64(data);
      let lsOk = false;
      try {
        if (typeof localStorage !== "undefined") {
          localStorage.setItem(LS_KEY, b64);
          lsOk = true;
        }
      } catch {
        lsOk = false;
      }

      if (isTauriEnv()) {
        try {
          await tauriInvoke<string>("db_save", { b64 });
          storageMode = "file";
          storageError = "";
          try {
            localStorage.removeItem(LS_PENDING_KEY);
          } catch {
            /* noop */
          }
          // 同步预热 IndexedDB（best-effort）
          void idbSet(KEY, data).catch(() => {});
          return;
        } catch (e) {
          storageError = (e as Error)?.message ?? String(e);
        }
      }

      try {
        await idbSet(KEY, data);
        storageMode = "idb";
        storageError = "";
        try {
          localStorage.removeItem(LS_PENDING_KEY);
        } catch {
          /* noop */
        }
        return;
      } catch (e) {
        storageError = (e as Error)?.message ?? String(e);
      }

      if (lsOk) {
        storageMode = "ls";
        try {
          localStorage.removeItem(LS_PENDING_KEY);
        } catch {
          /* noop */
        }
        return;
      }

      storageMode = "memory";
      dirtyPendingFlush = true;
      throw new Error(storageError || "本地持久化存储空间不足或不可写");
    });
  flushChain = next.catch(() => undefined);
  return await next;
}

function sanitizeParams(params: unknown[]): unknown[] {
  return params.map((v) => (v === undefined ? null : typeof v === "number" && !Number.isFinite(v) ? 0 : v));
}

export function query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): T[] {
  const d = rawDb();
  const stmt = d.prepare(sql);
  try {
    stmt.bind(sanitizeParams(params) as never);
    const out: T[] = [];
    while (stmt.step()) out.push(stmt.getAsObject() as T);
    return out;
  } finally {
    stmt.free();
  }
}

export function run(sql: string, params: unknown[] = []): void {
  const d = rawDb();
  const stmt = d.prepare(sql);
  try {
    stmt.bind(sanitizeParams(params) as never);
    stmt.step();
  } finally {
    stmt.free();
  }
}

export function exec(sql: string): void {
  rawDb().run(sql);
}

export function tableCount(table: string): number {
  const rows = query<{ c: number }>(`SELECT COUNT(*) AS c FROM ${table}`);
  return Number(rows[0]?.c ?? 0);
}

let txDepth = 0;

export function tx(fn: () => void): void {
  const d = rawDb();
  if (txDepth > 0) {
    fn();
    return;
  }
  d.run("BEGIN");
  txDepth++;
  try {
    fn();
    d.run("COMMIT");
  } catch (e) {
    try {
      d.run("ROLLBACK");
    } catch {
      /* noop */
    }
    throw e;
  } finally {
    txDepth--;
  }
}

/* ---------------- 工具 ---------------- */

/** UUIDv7 风格（时间有序） */
export function uuid(): string {
  const ts = Date.now().toString(16).padStart(12, "0");
  const rnd = () => Math.floor(Math.random() * 0x10000).toString(16).padStart(4, "0");
  return `${ts.slice(0, 8)}-${ts.slice(8, 12)}-7${rnd().slice(0, 3)}-${(8 + Math.floor(Math.random() * 4)).toString(16)}${rnd().slice(0, 3)}-${rnd()}${rnd()}${rnd()}`;
}

export function utcNow(): string {
  return new Date().toISOString();
}

export const TENANT_ID = META_TENANT;