import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

// Phase 01: plan copy must agree with the enforced monthly quota, including
// for databases seeded by older versions ("Unlimited calls" on Enterprise,
// whose quota is 10,000,000). This file pre-seeds a legacy-style database
// BEFORE importing the app so the startup repair path is exercised, and
// asserts existing rows survive (repair must not reset data).
const tmp = mkdtempSync(path.join(tmpdir(), "saas-plans-test-"));
const dbFile = path.join(tmp, "legacy.db");

{
  const legacy = new DatabaseSync(dbFile);
  legacy.exec(`
    CREATE TABLE plans (
      id            TEXT PRIMARY KEY,
      name          TEXT NOT NULL,
      price_cents   INTEGER NOT NULL,
      monthly_quota INTEGER NOT NULL,
      api_rate_max  INTEGER NOT NULL,
      features      TEXT NOT NULL DEFAULT '[]'
    );
    CREATE TABLE users (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      email         TEXT NOT NULL UNIQUE,
      name          TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      plan_id       TEXT NOT NULL DEFAULT 'free' REFERENCES plans(id),
      api_key       TEXT NOT NULL UNIQUE,
      status        TEXT NOT NULL DEFAULT 'active',
      created_at    TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  const insertPlan = legacy.prepare(
    "INSERT INTO plans (id, name, price_cents, monthly_quota, api_rate_max, features) VALUES (?, ?, ?, ?, ?, ?)",
  );
  insertPlan.run(
    "free",
    "Free",
    0,
    1000,
    10,
    JSON.stringify(["1k API calls/mo", "Community support"]),
  );
  insertPlan.run(
    "pro",
    "Pro",
    2900,
    100000,
    100,
    JSON.stringify(["100k API calls/mo", "Email support", "Rate limit boost"]),
  );
  insertPlan.run(
    "enterprise",
    "Enterprise",
    14900,
    10000000,
    1000,
    JSON.stringify(["Unlimited calls", "SSO", "Priority support"]),
  );
  legacy
    .prepare(
      "INSERT INTO users (email, name, password_hash, plan_id, api_key) VALUES (?, ?, ?, ?, ?)",
    )
    .run(
      "legacy@example.com",
      "Legacy User",
      "not-a-real-password-hash",
      "enterprise",
      "sk_live_legacy",
    );
  legacy.close();
}

process.env.NODE_ENV = "test";
process.env.DB_FILE = dbFile;
process.env.JWT_SECRET = "plans-test-secret";

const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");

let server;
let base;
let authCookie;

before(async () => {
  server = createApp().listen(0);
  base = `http://127.0.0.1:${server.address().port}`;

  // The legacy user has no usable password hash; register a fresh user for
  // the authenticated /api/plans assertions instead.
  const register = await fetch(`${base}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Plans Tester",
      email: "plans-tester@example.com",
      password: "super-secret-123",
    }),
  });
  assert.equal(register.status, 201);
  authCookie = register.headers.get("set-cookie")?.split(";")[0] ?? "";
});

after(() => {
  server.close();
  db.close();
  rmSync(tmp, { recursive: true, force: true });
});

const derivedLabel = (quota) => `${quota.toLocaleString("en-US")} API calls / month`;

test("legacy stored plan text is repaired at startup without resetting data", () => {
  const legacyUser = db
    .prepare("SELECT email, plan_id FROM users WHERE email = ?")
    .get("legacy@example.com");
  assert.equal(legacyUser.plan_id, "enterprise");

  const enterprise = db.prepare("SELECT * FROM plans WHERE id = 'enterprise'").get();
  assert.equal(enterprise.monthly_quota, 10000000);
  const features = JSON.parse(enterprise.features);
  assert.ok(
    !features.some((f) => /unlimited/i.test(f)),
    `features still claim unlimited: ${features}`,
  );
  assert.ok(features.includes(derivedLabel(10000000)));
});

test("GET /api/plans requires authentication", async () => {
  const res = await fetch(`${base}/api/plans`);
  assert.equal(res.status, 401);
});

test("plan features agree with enforced monthly quotas (no 'unlimited' claims)", async () => {
  const res = await fetch(`${base}/api/plans`, { headers: { Cookie: authCookie } });
  assert.equal(res.status, 200);
  const data = await res.json();

  for (const plan of data.plans) {
    assert.ok(
      !plan.features.some((f) => /unlimited/i.test(f)),
      `${plan.id} features claim unlimited calls`,
    );
    const quotaFeature = plan.features.find((f) => /api calls/i.test(f));
    assert.equal(quotaFeature, derivedLabel(plan.monthly_quota), `${plan.id} quota label`);
  }

  const enterprise = data.plans.find((p) => p.id === "enterprise");
  assert.equal(enterprise.monthly_quota, 10000000);
  assert.ok(enterprise.features.includes("10,000,000 API calls / month"));
});
