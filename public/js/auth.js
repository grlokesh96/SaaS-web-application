async function submitAuth(url, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error?.message ?? "Something went wrong.");
    err.code = data.error?.code;
    throw err;
  }
  window.location.href = "/dashboard";
}

// Move focus to the field the error is about (guidelines: focus first error).
function focusFieldForError(form, err) {
  let fieldName;
  if (err?.code === "email_taken") {
    fieldName = "email";
  } else if (err?.code === "invalid_credentials" || err?.code === "account_disabled") {
    fieldName = "password";
  } else {
    // Validation messages name the field, e.g. `"email" must be a valid…`.
    fieldName = err?.message?.match(/"(name|email|password)"/)?.[1] ?? null;
  }
  form.elements[fieldName]?.focus();
}

function bindAuthForm(form) {
  if (!form || form.dataset.authBound === "true") return; // bind once
  form.dataset.authBound = "true";

  const errorBox = document.getElementById("error");
  const submitButton = form.querySelector('button[type="submit"]');
  const idleLabel = submitButton?.textContent;
  const busyLabel = form.id === "register-form" ? "Creating account…" : "Logging in…";

  // The button starts disabled in the markup and is only enabled now that
  // the handler is bound, so a no-JS visit can never submit the form
  // (in particular, credentials can never leak into a GET URL).
  if (submitButton) submitButton.disabled = false;

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (submitButton?.disabled) return; // duplicate-submit guard

    const body = Object.fromEntries(new FormData(form).entries());
    for (const key of ["name", "email"]) {
      if (typeof body[key] === "string") body[key] = body[key].trim();
    }

    if (submitButton) {
      submitButton.disabled = true;
      submitButton.textContent = busyLabel;
    }
    form.setAttribute("aria-busy", "true");
    if (errorBox) errorBox.style.display = "none";

    try {
      await submitAuth(form.action, body);
    } catch (err) {
      if (errorBox) {
        errorBox.textContent = err.message;
        errorBox.style.display = "block";
      }
      focusFieldForError(form, err);
    } finally {
      form.removeAttribute("aria-busy");
      if (submitButton) {
        submitButton.disabled = false;
        submitButton.textContent = idleLabel;
      }
    }
  });
}

function initAuthForms() {
  bindAuthForm(document.getElementById("login-form"));
  bindAuthForm(document.getElementById("register-form"));
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initAuthForms);
} else {
  initAuthForms();
}
