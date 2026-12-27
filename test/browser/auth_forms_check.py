#!/usr/bin/env python3
"""Phase 01 browser regression: login/register forms under the real CSP.

Runs the app on loopback with a disposable database and synthetic
accounts, then exercises signup, logout, login, invalid credentials,
duplicate email, blocked-JavaScript behaviour and plan-copy consistency
in headless Chromium (Playwright).

Prerequisites (not installed by the app; developer machine / CI only):

    pip install playwright
    python -m playwright install chromium

Usage:

    python3 test/browser/auth_forms_check.py [--screenshots DIR]

Credentials used here are generated per run and are never printed:
output only reports pass/fail per check. Exits non-zero on any failure.
"""

import argparse
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
import uuid
from pathlib import Path
from urllib.parse import urlparse

REPO_ROOT = Path(__file__).resolve().parents[2]

RESULTS = []


def record(name, ok, detail=""):
    RESULTS.append((name, ok))
    suffix = f" -- {detail}" if detail and not ok else ""
    print(f"{'PASS' if ok else 'FAIL'}  {name}{suffix}")


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def wait_for_health(base, attempts=50):
    for _ in range(attempts):
        try:
            with urllib.request.urlopen(f"{base}/healthz", timeout=2) as res:
                if res.status == 200:
                    return True
        except Exception:
            time.sleep(0.2)
    return False


def password_in_url(page, password):
    return password in page.url


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--screenshots", help="Directory for screenshots (password fields are cleared first)")
    args = parser.parse_args()

    from playwright.sync_api import sync_playwright

    port = free_port()
    base = f"http://127.0.0.1:{port}"
    tmp = tempfile.mkdtemp(prefix="nexora-browser-check-")
    env = {
        **os.environ,
        "DB_FILE": os.path.join(tmp, "browser-check.db"),
        "PORT": str(port),
        "HOST": "127.0.0.1",
        "NODE_ENV": "test",
        "JWT_SECRET": "browser-check-secret",
    }
    server = subprocess.Popen(
        ["node", "src/server.js"],
        cwd=REPO_ROOT,
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )

    # Synthetic, per-run credentials. Never printed.
    email = f"browser-{uuid.uuid4().hex[:10]}@example.com"
    password = f"dummy-{uuid.uuid4().hex[:8]}-Pass9"
    wrong_password = "dummy-wrong-pass-9"

    csp_violations = []

    def watch(page):
        def on_console(msg):
            text = msg.text or ""
            if "Content Security Policy" in text or "Refused to execute inline" in text:
                csp_violations.append(text[:160])

        page.on("console", on_console)

    shot_dir = Path(args.screenshots) if args.screenshots else None
    if shot_dir:
        shot_dir.mkdir(parents=True, exist_ok=True)

    try:
        if not wait_for_health(base):
            record("server starts on loopback with disposable DB", False)
            return 1
        record("server starts on loopback with disposable DB", True)

        with sync_playwright() as playwright:
            try:
                browser = playwright.chromium.launch(headless=True)
            except Exception as exc:  # e.g. browsers not downloaded yet
                record(
                    "Chromium launches",
                    False,
                    f"{type(exc).__name__}: run `python -m playwright install chromium`",
                )
                return 1
            page = browser.new_page()
            watch(page)

            def submit_enabled(form_selector):
                page.wait_for_function(
                    f"document.querySelector('{form_selector} button[type=\"submit\"]').disabled === false",
                    timeout=5000,
                )

            def assert_clean_url(page, expected_path, name):
                parsed = urlparse(page.url)
                record(
                    name,
                    parsed.path == expected_path and parsed.query == "" and not password_in_url(page, password),
                )

            # --- Register via the UI -------------------------------------
            page.goto(f"{base}/register", wait_until="networkidle")
            form_method = page.get_attribute("#register-form", "method")
            form_action = page.get_attribute("#register-form", "action") or ""
            record(
                "register form is POST /api/auth/register",
                (form_method or "").lower() == "post" and form_action.endswith("/api/auth/register"),
            )
            submit_enabled("#register-form")
            record("register submit enabled once JS binds handler", True)

            page.fill("#name", "Browser Tester")
            page.fill("#email", email)
            page.fill("#password", password)
            page.click('#register-form button[type="submit"]')
            page.wait_for_url("**/dashboard", timeout=8000)
            assert_clean_url(page, "/dashboard", "signup redirects to /dashboard without credentials in URL")

            # --- Plan copy in the subscription panel ---------------------
            page.wait_for_selector("#plan-grid .card", timeout=8000)
            panel_text = page.locator("#plan-grid").inner_text()
            record(
                "subscription panel shows quota-derived Enterprise label",
                "10,000,000 API calls / month" in panel_text,
            )
            record("subscription panel never claims unlimited calls", "Unlimited" not in panel_text)
            if shot_dir:
                page.screenshot(path=str(shot_dir / "dashboard-plans.png"), full_page=True)

            # --- Logout ---------------------------------------------------
            page.click("#logout")
            page.wait_for_url("**/", timeout=8000)
            record("logout returns to homepage", urlparse(page.url).path == "/")

            # --- Invalid login -------------------------------------------
            page.goto(f"{base}/login", wait_until="networkidle")
            submit_enabled("#login-form")
            page.fill("#email", email)
            page.fill("#password", wrong_password)
            page.click('#login-form button[type="submit"]')
            page.wait_for_selector("#error", state="visible", timeout=8000)
            record("invalid credentials show inline error", page.locator("#error").inner_text().strip() != "")
            assert_clean_url(page, "/login", "invalid login stays on /login without credentials in URL")
            if shot_dir:
                page.fill("#password", "")  # never capture typed values in screenshots
                page.screenshot(path=str(shot_dir / "login-error.png"), full_page=True)

            # --- Correct login -------------------------------------------
            page.fill("#password", password)
            page.click('#login-form button[type="submit"]')
            page.wait_for_url("**/dashboard", timeout=8000)
            assert_clean_url(page, "/dashboard", "login redirects to /dashboard without credentials in URL")
            page.click("#logout")
            page.wait_for_url("**/", timeout=8000)

            # --- Duplicate email -----------------------------------------
            page.goto(f"{base}/register", wait_until="networkidle")
            submit_enabled("#register-form")
            page.fill("#name", "Browser Tester")
            page.fill("#email", email)
            page.fill("#password", password)
            page.click('#register-form button[type="submit"]')
            page.wait_for_selector("#error", state="visible", timeout=8000)
            record(
                "duplicate email shows inline error",
                "already exists" in page.locator("#error").inner_text(),
            )
            assert_clean_url(page, "/register", "duplicate signup stays on /register without credentials in URL")

            # --- JavaScript disabled -------------------------------------
            no_js = browser.new_context(java_script_enabled=False).new_page()
            watch(no_js)
            no_js.goto(f"{base}/login", wait_until="networkidle")
            record(
                "no-JS: submit stays disabled",
                no_js.locator('#login-form button[type="submit"]').is_disabled(),
            )
            record(
                "no-JS: form method is still POST",
                (no_js.get_attribute("#login-form", "method") or "").lower() == "post",
            )
            record("no-JS: explanation is rendered", "JavaScript is required" in no_js.content())
            no_js.fill("#email", email)
            no_js.fill("#password", password)
            no_js.press("#password", "Enter")
            no_js.wait_for_timeout(600)
            parsed = urlparse(no_js.url)
            record(
                "no-JS: Enter submits nothing and credentials never enter URL",
                parsed.path == "/login" and parsed.query == "" and not password_in_url(no_js, password),
            )

            browser.close()

        record("no CSP violations in browser console", not csp_violations,
               f"{len(csp_violations)} violation(s)" if csp_violations else "")
    finally:
        server.terminate()
        try:
            server.wait(timeout=5)
        except subprocess.TimeoutExpired:
            server.kill()
        for leftover in Path(tmp).glob("*"):
            leftover.unlink(missing_ok=True)
        Path(tmp).rmdir()

    failed = [name for name, ok in RESULTS if not ok]
    print(f"\n{len(RESULTS) - len(failed)}/{len(RESULTS)} browser checks passed")
    if failed:
        print("Failed:", ", ".join(failed))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
