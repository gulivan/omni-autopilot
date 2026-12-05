import { Database } from "bun:sqlite";

export type UsageKind = "text" | "image" | "video" | "audio";

export type User = {
  id: string;
  name: string;
  email: string;
  api_key_hash: string;
  balance_kop: number;
  autopay_enabled: number;
  autopay_limit_kop: number;
  autopay_method_id: string | null;
  autopay_method_title: string | null;
  created_at: string;
};

export type UsageRow = {
  id: number;
  user_id: string;
  session_id: string;
  kind: UsageKind;
  model: string;
  units: number;
  input_tokens: number;
  output_tokens: number;
  cost_kop: number;
  created_at: string;
};

export type TopUpKind = "invoice" | "payment" | "autopay";
export type TopUpStatus = "pending" | "succeeded" | "canceled";

export type TopUp = {
  id: string;
  user_id: string;
  kind: TopUpKind;
  yk_id: string;
  yk_payment_id: string | null;
  amount_kop: number;
  refunded_kop: number;
  status: TopUpStatus;
  credited: number;
  url: string | null;
  cart_json: string;
  reason: string;
  receipt_status: string | null;
  created_at: string;
  updated_at: string;
};

export type ApprovalAction = "refund" | "autopay_over_limit";
export type ApprovalStatus = "awaiting" | "approved" | "rejected" | "done" | "failed";

export type Approval = {
  id: string;
  user_id: string;
  action: ApprovalAction;
  payload_json: string;
  summary: string;
  status: ApprovalStatus;
  result_json: string | null;
  created_at: string;
};

export type Refund = {
  id: string;
  user_id: string;
  topup_id: string;
  yk_refund_id: string;
  amount_kop: number;
  status: string;
  created_at: string;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  api_key_hash TEXT NOT NULL UNIQUE,
  balance_kop INTEGER NOT NULL DEFAULT 0,
  autopay_enabled INTEGER NOT NULL DEFAULT 0,
  autopay_limit_kop INTEGER NOT NULL DEFAULT 0,
  autopay_method_id TEXT,
  autopay_method_title TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id),
  session_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('text','image','video','audio')),
  model TEXT NOT NULL,
  units REAL NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_kop INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS usage_user_time ON usage(user_id, created_at);
CREATE TABLE IF NOT EXISTS topups (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL,
  yk_id TEXT NOT NULL UNIQUE,
  yk_payment_id TEXT,
  amount_kop INTEGER NOT NULL,
  refunded_kop INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  credited INTEGER NOT NULL DEFAULT 0,
  url TEXT,
  cart_json TEXT NOT NULL DEFAULT '[]',
  reason TEXT NOT NULL DEFAULT '',
  receipt_status TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS topups_user ON topups(user_id, created_at);
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  action TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  summary TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'awaiting',
  result_json TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS refunds (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  topup_id TEXT NOT NULL REFERENCES topups(id),
  yk_refund_id TEXT NOT NULL UNIQUE,
  amount_kop INTEGER NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
`;

export function openDb(path: string): Database {
  const db = new Database(path, { create: true, strict: true });
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  db.exec(SCHEMA);
  return db;
}

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;
}

export function sha256(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

export class Store {
  constructor(readonly db: Database) {}

  userByKey(apiKey: string): User | null {
    return this.db.query<User, [string]>("SELECT * FROM users WHERE api_key_hash = ?").get(sha256(apiKey));
  }

  user(id: string): User {
    const u = this.db.query<User, [string]>("SELECT * FROM users WHERE id = ?").get(id);
    if (!u) throw new Error(`unknown user ${id}`);
    return u;
  }

  firstUser(): User | null {
    return this.db.query<User, []>("SELECT * FROM users ORDER BY created_at LIMIT 1").get();
  }

  createUser(input: { name: string; email: string; apiKey: string; balanceKop: number }): User {
    const id = newId("usr");
    this.db
      .query("INSERT INTO users (id, name, email, api_key_hash, balance_kop) VALUES (?, ?, ?, ?, ?)")
      .run(id, input.name, input.email, sha256(input.apiKey), input.balanceKop);
    return this.user(id);
  }

  setBalance(userId: string, balanceKop: number) {
    this.db.query("UPDATE users SET balance_kop = ? WHERE id = ?").run(Math.round(balanceKop), userId);
  }

  setAutopay(userId: string, enabled: boolean, limitKop: number) {
    this.db
      .query("UPDATE users SET autopay_enabled = ?, autopay_limit_kop = ? WHERE id = ?")
      .run(enabled ? 1 : 0, Math.max(0, Math.round(limitKop)), userId);
  }

  saveMethod(userId: string, methodId: string, title: string) {
    this.db
      .query("UPDATE users SET autopay_method_id = ?, autopay_method_title = ? WHERE id = ?")
      .run(methodId, title, userId);
  }

  /** Records usage and debits the balance atomically. */
  recordUsage(row: Omit<UsageRow, "id" | "created_at"> & { created_at?: string }) {
    this.db.transaction(() => {
      this.db
        .query(
          `INSERT INTO usage (user_id, session_id, kind, model, units, input_tokens, output_tokens, cost_kop, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, strftime('%Y-%m-%dT%H:%M:%fZ','now')))`,
        )
        .run(
          row.user_id,
          row.session_id,
          row.kind,
          row.model,
          row.units,
          row.input_tokens,
          row.output_tokens,
          row.cost_kop,
          row.created_at ?? null,
        );
      this.db.query("UPDATE users SET balance_kop = balance_kop - ? WHERE id = ?").run(row.cost_kop, row.user_id);
    })();
  }

  usageSince(userId: string, sinceIso: string): UsageRow[] {
    return this.db
      .query<UsageRow, [string, string]>("SELECT * FROM usage WHERE user_id = ? AND created_at >= ? ORDER BY created_at")
      .all(userId, sinceIso);
  }

  recentTextSteps(userId: string, limit = 300): UsageRow[] {
    return this.db
      .query<UsageRow, [string, number]>(
        "SELECT * FROM usage WHERE user_id = ? AND kind = 'text' ORDER BY created_at DESC LIMIT ?",
      )
      .all(userId, limit);
  }

  insertTopUp(t: Omit<TopUp, "created_at" | "updated_at" | "refunded_kop" | "credited" | "receipt_status">) {
    this.db
      .query(
        `INSERT INTO topups (id, user_id, kind, yk_id, yk_payment_id, amount_kop, status, url, cart_json, reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(t.id, t.user_id, t.kind, t.yk_id, t.yk_payment_id, t.amount_kop, t.status, t.url, t.cart_json, t.reason);
  }

  topUp(id: string): TopUp | null {
    return this.db.query<TopUp, [string]>("SELECT * FROM topups WHERE id = ?").get(id);
  }

  topUps(userId: string, limit = 20): TopUp[] {
    return this.db
      .query<TopUp, [string, number]>("SELECT * FROM topups WHERE user_id = ? ORDER BY created_at DESC LIMIT ?")
      .all(userId, limit);
  }

  pendingTopUps(): TopUp[] {
    // Pending payments, plus paid ones whose receipt is not registered yet.
    return this.db
      .query<TopUp, []>(
        "SELECT * FROM topups WHERE status = 'pending' OR (status = 'succeeded' AND yk_payment_id IS NOT NULL AND (receipt_status IS NULL OR receipt_status = 'pending') AND created_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 day'))",
      )
      .all();
  }

  updateTopUp(id: string, fields: Partial<Pick<TopUp, "status" | "yk_payment_id" | "receipt_status">>) {
    const cur = this.topUp(id);
    if (!cur) return;
    this.db
      .query(
        "UPDATE topups SET status = ?, yk_payment_id = ?, receipt_status = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?",
      )
      .run(
        fields.status ?? cur.status,
        fields.yk_payment_id ?? cur.yk_payment_id,
        fields.receipt_status ?? cur.receipt_status,
        id,
      );
  }

  /** Credits a succeeded top-up exactly once. Returns true when this call credited it. */
  creditTopUp(id: string): boolean {
    return this.db.transaction(() => {
      const t = this.topUp(id);
      if (!t || t.status !== "succeeded" || t.credited) return false;
      const res = this.db.query("UPDATE topups SET credited = 1 WHERE id = ? AND credited = 0").run(id);
      if (res.changes !== 1) return false;
      this.db.query("UPDATE users SET balance_kop = balance_kop + ? WHERE id = ?").run(t.amount_kop, t.user_id);
      return true;
    })();
  }

  autopaySpentThisMonth(userId: string): number {
    const monthStart = new Date();
    monthStart.setUTCDate(1);
    monthStart.setUTCHours(0, 0, 0, 0);
    const r = this.db
      .query<{ s: number | null }, [string, string]>(
        "SELECT SUM(amount_kop) AS s FROM topups WHERE user_id = ? AND kind = 'autopay' AND status != 'canceled' AND created_at >= ?",
      )
      .get(userId, monthStart.toISOString());
    return r?.s ?? 0;
  }

  insertApproval(a: Omit<Approval, "status" | "result_json" | "created_at">) {
    this.db
      .query("INSERT INTO approvals (id, user_id, action, payload_json, summary) VALUES (?, ?, ?, ?, ?)")
      .run(a.id, a.user_id, a.action, a.payload_json, a.summary);
  }

  approval(id: string): Approval | null {
    return this.db.query<Approval, [string]>("SELECT * FROM approvals WHERE id = ?").get(id);
  }

  approvals(userId: string, limit = 10): Approval[] {
    return this.db
      .query<Approval, [string, number]>("SELECT * FROM approvals WHERE user_id = ? ORDER BY created_at DESC LIMIT ?")
      .all(userId, limit);
  }

  /** Moves an approval out of `from` exactly once. */
  transitionApproval(id: string, from: ApprovalStatus, to: ApprovalStatus, result?: unknown): boolean {
    const res = this.db
      .query("UPDATE approvals SET status = ?, result_json = COALESCE(?, result_json) WHERE id = ? AND status = ?")
      .run(to, result === undefined ? null : JSON.stringify(result), id, from);
    return res.changes === 1;
  }

  insertRefund(r: Omit<Refund, "created_at">) {
    this.db.transaction(() => {
      this.db
        .query("INSERT INTO refunds (id, user_id, topup_id, yk_refund_id, amount_kop, status) VALUES (?, ?, ?, ?, ?, ?)")
        .run(r.id, r.user_id, r.topup_id, r.yk_refund_id, r.amount_kop, r.status);
      this.db.query("UPDATE topups SET refunded_kop = refunded_kop + ? WHERE id = ?").run(r.amount_kop, r.topup_id);
      this.db.query("UPDATE users SET balance_kop = balance_kop - ? WHERE id = ?").run(r.amount_kop, r.user_id);
    })();
  }

  refunds(userId: string, limit = 10): Refund[] {
    return this.db
      .query<Refund, [string, number]>("SELECT * FROM refunds WHERE user_id = ? ORDER BY created_at DESC LIMIT ?")
      .all(userId, limit);
  }

  log(userId: string, kind: string, text: string) {
    this.db.query("INSERT INTO events (user_id, kind, text) VALUES (?, ?, ?)").run(userId, kind, text);
  }

  events(userId: string, limit = 30) {
    return this.db
      .query<{ id: number; kind: string; text: string; created_at: string }, [string, number]>(
        "SELECT id, kind, text, created_at FROM events WHERE user_id = ? ORDER BY id DESC LIMIT ?",
      )
      .all(userId, limit);
  }
}
