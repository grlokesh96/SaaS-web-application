import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Phase 01 HTTP-contract tests for the login/register pages. These run
// without a browser; test/browser/auth_forms_check.py covers the same
// flows in a real browser where Playwright/Chromium are available.
const tmp = mkdtempSync(path.join(tmpdir(), "saas-authpages-test-"));
process.env.NODE_ENV = "test";
process.env.DB_FILE = path.join(tmp, "test.db");
process.env.JWT_SECRET = "authpages-test-secret";

const { createApp } = await import("../src/app.js");
const { db } = await import("../src/db.js");

let server;
let base;

before(() => {
  server = createApp().listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  db.close();
  rmSync(tmp, { recursive: true, force: true });
});

async function getPage(url) {
  const res = await fetch(base + url);
  const html = await res.text();
  return { res, html };
}

function scriptSrcDirective(csp) {
  return csp
    ?.split(";")
    .map((d) => d.trim())
    .find((d) => d.startsWith("script-src "));
}

async function assertSecureFormPage(url, formId, action) {
  const { res, html } = await getPage(url);
  assert.equal(res.status, 200, `${url} status`);

  // Helmet CSP stays enabled and inline script remains blocked.
  const scriptSrc = scriptSrcDirective(res.headers.get("content-security-policy"));
  assert.ok(scriptSrc?.includes("'self'"), `${url} script-src: ${scriptSrc}`);
  assert.ok(!scriptSrc.includes("'unsafe-inline'"), `${url} script-src allows inline`);

  // No inline <script> blocks (they would be blocked by the CSP above,
  // silently breaking the forms). Same-origin external scripts only.
  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), `${url} contains an inline script`);
  assert.ok(html.includes('<script src="/js/auth.js"></script>'), `${url} loads auth.js`);

  // Explicit POST + correct action: the default (GET) would put the
  // password in the URL query string.
  assert.ok(
    html.includes(`<form id="${formId}" method="post" action="${action}">`),
    `${url} form must POST to ${action}`,
  );

  // Submission starts disabled; auth.js enables it once handlers bind.
  assert.ok(
    /type="submit"[^>]*\bdisabled\b/.test(html),
    `${url} submit button must start disabled (no-JS safe)`,
  );

  // No-JS visitors get an explanation instead of a raw JSON/API response.
  assert.ok(html.includes("<noscript>"), `${url} must explain the JS requirement`);
}

test("login page: CSP-safe form with POST action and JS-required notice", async () => {
  await assertSecureFormPage("/login", "login-form", "/api/auth/login");
});

test("register page: CSP-safe form with POST action and JS-required notice", async () => {
  await assertSecureFormPage("/register", "register-form", "/api/auth/register");
});

test("auth.js binds submit handlers once, reads FormData, prevents duplicates", async () => {
  const res = await fetch(`${base}/js/auth.js`);
  assert.equal(res.status, 200);
  const js = await res.text();

  assert.match(js, /addEventListener\("submit"/);
  assert.match(js, /new FormData\(form\)/);
  assert.match(js, /preventDefault\(\)/);
  assert.match(js, /authBound/, "handler binding must be guarded to run once");
  assert.match(js, /submitButton\.disabled = false/, "enables submit after binding");
  assert.match(js, /\/dashboard/, "success redirects to /dashboard");
  assert.ok(!/window\.submitAuth/.test(js), "no leftover inline-page global");
});
