import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { PGlite } from "@electric-sql/pglite";
import type { Device, Message, Result } from "../src/index.ts";
import type { Push } from "../src/push.ts";
import type { Sql } from "../src/server.ts";
import { d1Sql, type D1Like } from "../src/d1.ts";
import { pgSql, postgresJsSql, type PostgresJsLike } from "../src/postgres.ts";
import { openSqlite } from "../src/sqlite.ts";
import { b64url } from "../src/senders/base64.ts";

export type Backend = Sql & { close(): void };

/**
 * Cloudflare's D1 as far as the store sees it, over node:sqlite: statements bound and run, a batch in one
 * transaction. It refuses what D1 refuses: more than 100 values in a statement, `undefined`, and transactions
 * written as SQL.
 */
export function fakeD1(): D1Like & { close(): void } {
  const db = new DatabaseSync(":memory:");
  const bound = (sql: string, values: unknown[]) => {
    if (values.length > 100) throw new Error(`D1_ERROR: too many SQL variables (${values.length})`);
    if (values.some((v) => v === undefined)) throw new Error("D1_TYPE_ERROR: Type 'undefined' not supported");
    if (/^\s*(begin|commit|rollback)\b/i.test(sql)) throw new Error("D1_ERROR: use batch() for transactions");
    const args = values as never[];
    return {
      sql,
      args,
      async all<T>() {
        return { results: db.prepare(sql).all(...args) as T[] };
      },
      async run() {
        return { meta: { changes: Number(db.prepare(sql).run(...args).changes) } };
      },
    };
  };
  return {
    prepare: (sql: string) => ({ bind: (...values: unknown[]) => bound(sql, values) }),
    async batch(statements: unknown[]) {
      db.exec("begin");
      try {
        for (const s of statements as { sql: string; args: never[] }[]) db.prepare(s.sql).run(...s.args);
        db.exec("commit");
      } catch (e) {
        db.exec("rollback");
        throw e;
      }
      return [];
    },
    close: () => db.close(),
  };
}

/** postgres.js as far as the store sees it (`unsafe` and `begin`), over PGlite. */
export function fakePostgresJs(pg: PGlite): PostgresJsLike {
  const over = (q: { query: PGlite["query"] }): PostgresJsLike => ({
    async unsafe(text: string, values?: unknown[]) {
      if (values?.some((v) => v === undefined)) throw new Error("UNDEFINED_VALUE: Undefined values are not allowed");
      const r = await q.query(text, values);
      return Object.assign([...r.rows], { count: r.affectedRows ?? r.rows.length });
    },
    begin: (fn) => pg.transaction((tx) => fn(over(tx))),
  });
  return over(pg);
}

/** Every server test runs on SQLite (node:sqlite), Postgres (PGlite, a real Postgres in-process) and D1 (the fake). */
export const BACKENDS: [string, () => Promise<Backend>][] = [
  ["sqlite", () => openSqlite(":memory:")],
  [
    "postgres",
    async () => {
      const pg = new PGlite();
      return { ...pgSql(pg), close: () => void pg.close() };
    },
  ],
  [
    "d1",
    async () => {
      const d1 = fakeD1();
      return { ...d1Sql(d1), close: d1.close };
    },
  ],
];

export function each(title: string, fn: (open: () => Promise<Backend>) => Promise<void>) {
  for (const [name, open] of BACKENDS) {
    test(`${name}: ${title}`, async () => {
      const opened: Backend[] = [];
      try {
        await fn(async () => {
          const sql = await open();
          opened.push(sql);
          return sql;
        });
      } finally {
        for (const sql of opened) sql.close();
      }
    });
  }
}

export { PGlite };

/** Senders that answer what `answer` says (ok by default) and remember what they were given; no network. */
export function fakePush(answer: (device: Device, message: Message) => Partial<Result> = () => ({ ok: true, status: 200 })) {
  const sent: { device: Device; message: Message }[] = [];
  const push: Push = {
    platforms: ["apns", "fcm", "web"],
    async send(devices, message) {
      const list: readonly Device[] = Array.isArray(devices) ? devices : [devices as Device];
      return list.map((device) => {
        sent.push({ device, message });
        return { device, ok: false, status: 0, dead: false, retryable: false, config: false, ...answer(device, message) };
      });
    },
  };
  return { push, sent };
}

export const apnsToken = (c: string) => c.repeat(64);

/** A browser's subscription, with keys of the right shape (a P-256 point, a 16-byte secret). */
export function webDevice(endpoint = "https://fcm.googleapis.com/fcm/send/abc"): Device {
  const point = new Uint8Array(65).fill(7);
  point[0] = 4;
  return { platform: "web", endpoint, p256dh: b64url(point), auth: b64url(new Uint8Array(16).fill(1)) };
}

export const tokenOf = (d: Device) => (d.platform === "web" ? d.endpoint : d.token);

/** `ms` from now, as a tick's clock. */
export const at = (ms = 0) => new Date(Date.now() + ms);

export const MIN = 60_000;
