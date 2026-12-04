const $ = (id) => document.getElementById(id);
let account;
let busy = false;

function node(tag, value, className) {
  const el = document.createElement(tag);
  el.textContent = String(value);
  if (className) el.className = className;
  return el;
}

async function request(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    cache: "no-store",
    headers: { "Content-Type": "application/json", ...options.headers },
  });
  if (res.status === 401 && !url.startsWith("/api/v1/")) {
    window.location.assign("/login");
    throw new Error("Session expired");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok)
    throw new Error(
      (typeof data.error === "string" ? data.error : data.error?.message) ?? "Request failed",
    );
  return data;
}

function price(cents) {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(cents / 100);
}

function view() {
  const panels = [...document.querySelectorAll("[data-panel]")];
  const id = panels.some((p) => p.id === location.hash.slice(1))
    ? location.hash.slice(1)
    : "overview";
  for (const p of panels) p.hidden = p.id !== id;
  for (const a of document.querySelectorAll(".sidebar nav a")) {
    const active = a.hash === "#" + id;
    a.classList.toggle("active", active);
    if (active) {
      a.setAttribute("aria-current", "page");
      $("page-title").textContent = a.textContent;
    } else {
      a.removeAttribute("aria-current");
    }
  }
  $("api-key").type = "password";
  $("reveal-key").textContent = "Reveal";
}

async function load() {
  const [stats, me, catalog] = await Promise.all([
    request("/api/dashboard/stats"),
    request("/api/auth/me"),
    request("/api/plans"),
  ]);
  account = me.user;
  $("nav-email").textContent = account.email;
  $("profile-name").value = account.name;
  $("api-key").value = account.apiKey;
  const u = stats.usage;
  $("stat-grid").replaceChildren();
  for (const [label, value] of [
    ["Current plan", stats.user.planName],
    ["API calls", u.used.toLocaleString()],
    ["Remaining quota", u.remaining.toLocaleString()],
    ["Monthly plan price", price(stats.plan.priceCents)],
  ]) {
    const card = node("div", "", "stat");
    card.append(node("div", label, "label"), node("div", value, "value"));
    $("stat-grid").append(card);
  }
  $("usage-label").textContent =
    u.used.toLocaleString() + " / " + u.quota.toLocaleString() + " calls · " + u.month;
  $("usage-percent").textContent = u.percent + "%";
  $("usage-bar").value = Math.min(100, Math.max(0, u.percent));
  $("history").replaceChildren();
  const max = Math.max(1, ...(stats.history ?? []).map((entry) => entry.count));
  for (const entry of stats.history ?? []) {
    const label = node("label", entry.month + " · " + entry.count.toLocaleString() + " calls");
    const bar = document.createElement("progress");
    bar.max = max;
    bar.value = entry.count;
    bar.setAttribute("aria-label", label.textContent);
    $("history").append(label, bar);
  }
  if (!stats.history?.length) $("history").textContent = "No recorded usage yet.";
  $("subscription-summary").textContent =
    stats.user.planName + " · " + (stats.subscription?.status ?? "Free account");
  $("cancel-plan").disabled = !stats.subscription;
  $("plan-grid").replaceChildren();
  for (const p of catalog.plans) {
    const card = node("article", "", "card");
    const list = node("ul", "");
    for (const feature of p.features) list.append(node("li", feature));
    const button = node(
      "button",
      p.id === account.plan ? "Current plan" : "Switch plan",
      "btn primary",
    );
    button.disabled = p.id === account.plan;
    button.addEventListener("click", () => {
      if (window.confirm("Switch to " + p.name + "? Demo billing only.")) {
        perform(async () => {
          await request("/api/billing/subscribe", {
            method: "POST",
            body: JSON.stringify({ plan_id: p.id, payment_method: "card" }),
          });
          await load();
        });
      }
    });
    card.append(
      node("h3", p.name),
      node("div", price(p.price_cents) + " / month", "price"),
      list,
      button,
    );
    $("plan-grid").append(card);
  }
  $("profile").replaceChildren();
  for (const [label, value] of [
    ["Name", account.name],
    ["Email", account.email],
    ["Status", account.status],
    ["Created", account.createdAt],
  ]) {
    $("profile").append(node("dt", label), node("dd", value));
  }
}

async function perform(action) {
  if (busy) return;
  busy = true;
  $("status").textContent = "Working…";
  try {
    await action();
    $("status").textContent = "Ready";
  } catch (err) {
    $("status").textContent = err.message;
  } finally {
    busy = false;
  }
}

$("refresh").addEventListener("click", () => perform(load));
$("reveal-key").addEventListener("click", () => {
  const hidden = $("api-key").type === "password";
  $("api-key").type = hidden ? "text" : "password";
  $("reveal-key").textContent = hidden ? "Hide" : "Reveal";
});
$("copy-key").addEventListener("click", () =>
  perform(async () => {
    if (!account) throw new Error("Account not loaded");
    await navigator.clipboard.writeText(account.apiKey);
  }),
);
$("cancel-plan").addEventListener("click", () => {
  if (window.confirm("Cancel demo subscription and return to Free?")) {
    perform(async () => {
      await request("/api/billing/subscribe", { method: "DELETE" });
      await load();
    });
  }
});
$("logout").addEventListener("click", () =>
  perform(async () => {
    await request("/api/auth/logout", { method: "POST" });
    window.location.assign("/");
  }),
);
$("pg-call").addEventListener("click", () =>
  perform(async () => {
    if (!account) throw new Error("Account not loaded");
    let value = $("pg-value").value;
    try {
      value = JSON.parse(value);
    } catch {
      // Plain text is also accepted.
    }
    const result = await request("/api/v1/data", {
      method: "POST",
      headers: { "X-API-Key": account.apiKey },
      body: JSON.stringify({ value }),
    });
    $("pg-output").textContent = JSON.stringify(result, null, 2);
    await load();
  }),
);
$("profile-form").addEventListener("submit", (event) => {
  event.preventDefault();
  perform(async () => {
    await request("/api/auth/profile", {
      method: "PATCH",
      body: JSON.stringify({ name: $("profile-name").value }),
    });
    await load();
  });
});
window.addEventListener("hashchange", view);
view();
perform(load);
