import { dlopen, suffix, toArrayBuffer, type Pointer } from "bun:ffi";
import { fileURLToPath } from "node:url";

function load() {
  const target = process.platform === "darwin" ? "darwin" : `${process.platform}-${process.arch}`;
  const file = fileURLToPath(new URL(`./native/${target}/libsqlite3mc.${suffix}`, import.meta.url));
  try {
    return dlopen(file, {
      sqlite3_open_v2: { args: ["buffer", "buffer", "i32", "ptr"], returns: "i32" },
      sqlite3_close_v2: { args: ["ptr"], returns: "i32" },
      sqlite3_exec: { args: ["ptr", "buffer", "ptr", "ptr", "ptr"], returns: "i32" },
      sqlite3_prepare_v2: { args: ["ptr", "buffer", "i32", "buffer", "ptr"], returns: "i32" },
      sqlite3_bind_int64: { args: ["ptr", "i32", "i64"], returns: "i32" },
      sqlite3_bind_text: { args: ["ptr", "i32", "buffer", "i32", "i64"], returns: "i32" },
      sqlite3_step: { args: ["ptr"], returns: "i32" },
      sqlite3_finalize: { args: ["ptr"], returns: "i32" },
      sqlite3_column_count: { args: ["ptr"], returns: "i32" },
      sqlite3_column_name: { args: ["ptr", "i32"], returns: "cstring" },
      sqlite3_column_type: { args: ["ptr", "i32"], returns: "i32" },
      sqlite3_column_int64: { args: ["ptr", "i32"], returns: "i64" },
      sqlite3_column_double: { args: ["ptr", "i32"], returns: "f64" },
      sqlite3_column_text: { args: ["ptr", "i32"], returns: "ptr" },
      sqlite3_column_blob: { args: ["ptr", "i32"], returns: "ptr" },
      sqlite3_column_bytes: { args: ["ptr", "i32"], returns: "i32" },
    }).symbols;
  } catch {
    throw Error("LOCAL_SQLITE_UNAVAILABLE");
  }
}

let library: ReturnType<typeof load> | undefined;
type Parameter = string | bigint;
const SQLITE_OPEN_READONLY = 1, SQLITE_ROW = 100, SQLITE_DONE = 101, SQLITE_TRANSIENT = -1n;
const decoder = new TextDecoder();
const cstring = (text: string) => Buffer.from(text + "\0");

function check(rc: number) {
  if (rc !== 0) throw Error("LOCAL_DATABASE_READ_FAILED");
}

function column(lib: ReturnType<typeof load>, statement: Pointer, index: number) {
  const type = lib.sqlite3_column_type(statement, index);
  if (type === 1) return lib.sqlite3_column_int64(statement, index);
  if (type === 2) return lib.sqlite3_column_double(statement, index);
  if (type === 5) return null;
  const data = type === 3 ? lib.sqlite3_column_text(statement, index) : lib.sqlite3_column_blob(statement, index);
  const size = lib.sqlite3_column_bytes(statement, index);
  if (!size) return type === 3 ? "" : Buffer.alloc(0);
  if (!data || size < 0 || size > 8 << 20) throw Error("INVALID_MESSAGE_OR_OVERSIZED_CONTENT");
  const bytes = new Uint8Array(toArrayBuffer(data, 0, size));
  return type === 3 ? decoder.decode(bytes) : Buffer.from(bytes);
}

export class Database {
  private readonly lib = library ??= load();
  private handle: Pointer | null = null;

  constructor(file: string) {
    const out = new BigUint64Array(1);
    const rc = this.lib.sqlite3_open_v2(cstring(file), out, SQLITE_OPEN_READONLY, null);
    this.handle = Number(out[0]) as Pointer;
    if (rc !== 0 || !this.handle) {
      this.close();
      throw Error("LOCAL_DATABASE_OPEN_FAILED");
    }
  }

  close() {
    if (this.handle) this.lib.sqlite3_close_v2(this.handle);
    this.handle = null;
  }

  exec(sql: string) {
    if (!this.handle) throw Error("LOCAL_DATABASE_OPEN_FAILED");
    const bytes = cstring(sql);
    try { check(this.lib.sqlite3_exec(this.handle, bytes, null, null, null)); }
    finally { bytes.fill(0); }
  }

  private *rows<T>(sql: string, args: Parameter[]): Generator<T> {
    if (!this.handle) throw Error("LOCAL_DATABASE_OPEN_FAILED");
    const lib = this.lib;
    const out = new BigUint64Array(1);
    check(lib.sqlite3_prepare_v2(this.handle, cstring(sql), -1, out, null));
    const statement = Number(out[0]) as Pointer;
    if (!statement) throw Error("LOCAL_DATABASE_READ_FAILED");
    try {
      for (const [index, value] of args.entries()) {
        if (typeof value === "bigint") {
          check(lib.sqlite3_bind_int64(statement, index + 1, value));
        } else {
          const text = cstring(value);
          check(lib.sqlite3_bind_text(statement, index + 1, text, text.length - 1, SQLITE_TRANSIENT));
        }
      }
      const names = Array.from({ length: lib.sqlite3_column_count(statement) }, (_, i) =>
        String(lib.sqlite3_column_name(statement, i)));
      for (;;) {
        const rc = lib.sqlite3_step(statement);
        if (rc === SQLITE_DONE) return;
        if (rc !== SQLITE_ROW) throw Error("LOCAL_DATABASE_READ_FAILED");
        const row: Record<string, unknown> = {};
        for (const [i, name] of names.entries()) row[name] = column(lib, statement, i);
        yield row as T;
      }
    } finally {
      lib.sqlite3_finalize(statement);
    }
  }

  query<T = Record<string, unknown>, Args extends Parameter[] = Parameter[]>(sql: string) {
    const iterate = (...args: Args) => this.rows<T>(sql, args);
    return {
      iterate,
      all: (...args: Args) => Array.from(iterate(...args)),
      values: (...args: Args) => Array.from(iterate(...args), row => Object.values(row as Record<string, unknown>)),
      get: (...args: Args) => {
        for (const row of iterate(...args)) return row;
        return null;
      },
    };
  }
}

export function openDatabase(file: string, base64: string): Database {
  if (!/^[A-Za-z0-9+/]{22}==$/.test(base64)) throw Error("INVALID_BASE64_KEY");
  const input = Buffer.from(base64, "base64");
  let db: Database | undefined;
  try {
    if (input.length !== 16 || input.toString("base64") !== base64) throw Error("INVALID_BASE64_KEY");
    db = new Database(file);
    db.exec(
      "PRAGMA cipher='aes128cbc'; PRAGMA legacy=0; PRAGMA hexkey='" +
        input.toString("hex") +
        "'; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY; PRAGMA mmap_size=0; PRAGMA cache_size=-2048;",
    );
    return db;
  } catch (error) {
    db?.close();
    throw error;
  } finally {
    input.fill(0);
  }
}
