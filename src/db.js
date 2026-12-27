import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { config } from "./config.js";

mkdirSync(path.dirname(config.dbFile), { recursive: true });

export const db = new DatabaseSync(config.dbFile);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS plans (
    id            TEXT PRIMARY KEY,
    name          TEXT NOT NULL,
    price_cents   INTEGER NOT NULL,
    monthly_quota INTEGER NOT NULL,
    api_rate_max  INTEGER NOT NULL,
    features      TEXT NOT NULL DEFAULT '[]'
  );

  CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    email         TEXT NOT NULL UNIQUE,
    name          TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    plan_id       TEXT NOT NULL DEFAULT 'free' REFERENCES plans(id),
    api_key       TEXT NOT NULL UNIQUE,
    status        TEXT NOT NULL DEFAULT 'active',
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS subscriptions (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id       INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
    plan_id       TEXT NOT NULL REFERENCES plans(id),
    status        TEXT NOT NULL DEFAULT 'active',
    current_period_end TEXT,
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS usage (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    month     TEXT NOT NULL,
    count     INTEGER NOT NULL DEFAULT 0,
    UNIQUE (user_id, month)
  );
`);

const quotaNumber = new Intl.NumberFormat("en-US");

// Canonical plan copy derived from the enforced monthly quota, so display
// text can never contradict the quota the API actually enforces.
export function quotaLabel(monthlyQuota) {
  return `${quotaNumber.format(monthlyQuota)} API calls / month`;
}

const QUOTA_CLAIM_RE = /unlimited|api calls|calls?\s*\/\s*(mo|month)/i;

// Replace any stored quota claim (e.g. legacy "Unlimited calls") with the
// label derived from monthly_quota. Other features pass through unchanged.
export function normalizePlanFeatures(features, monthlyQuota) {
  if (!Array.isArray(features) || !Number.isFinite(monthlyQuota) || monthlyQuota <= 0) {
    return features;
  }
  const derived = quotaLabel(monthlyQuota);
  const normalized = features.map((feature) =>
    typeof feature === "string" && QUOTA_CLAIM_RE.test(feature) ? derived : feature,
  );
  return [...new Set(normalized)];
}

const hasPlans = db.prepare("SELECT COUNT(*) AS n FROM plans").get().n > 0;
if (!hasPlans) {
  const insert = db.prepare(
    "INSERT INTO plans (id, name, price_cents, monthly_quota, api_rate_max, features) VALUES (?, ?, ?, ?, ?, ?)",
  );
  insert.run("free", "Free", 0, 1000, 10, JSON.stringify([quotaLabel(1000), "Community support"]));
  insert.run(
    "pro",
    "Pro",
    2900,
    100000,
    100,
    JSON.stringify([quotaLabel(100000), "Email support", "Rate limit boost"]),
  );
  insert.run(
    "enterprise",
    "Enterprise",
    14900,
    10000000,
    1000,
    JSON.stringify([quotaLabel(10000000), "SSO", "Priority support"]),
  );
}

// Repair stored feature text from older seeds (e.g. "Unlimited calls" on a
// plan with a finite quota) in place. Users, subscriptions, quotas and
// prices are untouched; no data reset is needed.
for (const row of db.prepare("SELECT id, monthly_quota, features FROM plans").all()) {
  let features;
  try {
    features = JSON.parse(row.features);
  } catch {
    continue;
  }
  const normalized = JSON.stringify(normalizePlanFeatures(features, row.monthly_quota));
  if (normalized !== row.features) {
    db.prepare("UPDATE plans SET features = ? WHERE id = ?").run(normalized, row.id);
  }
}

export function getPlan(id) {
  return db.prepare("SELECT * FROM plans WHERE id = ?").get(id);
}

export function getUsageMonth(userId, month) {
  const row = db
    .prepare("SELECT count FROM usage WHERE user_id = ? AND month = ?")
    .get(userId, month);
  return row ? row.count : 0;
}

export function incrementUsage(userId, month) {
  db.prepare(
    `INSERT INTO usage (user_id, month, count) VALUES (?, ?, 1)
     ON CONFLICT(user_id, month) DO UPDATE SET count = count + 1`,
  ).run(userId, month);
}

export function currentMonth() {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function closeDb() {
  db.close();
}
