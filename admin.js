const TOKEN_KEY = "dmsProjectAdminToken";
const ADMIN_PAGES = ["dashboard", "terminal", "users", "payments", "devices", "landing", "settings"];
let adminToken = sessionStorage.getItem(TOKEN_KEY) || "";
let currentAdminId = null;
let relayLogTimer = null;
let relayLogRefreshPending = false;
let paymentProofObjectUrl = null;
let landingContent = null;

const $ = id => document.getElementById(id);

function setError(id, message) {
  const element = $(id);
  if (element) element.textContent = message || "";
}

function getAdminPageFromHash() {
  const page = window.location.hash.slice(1);
  return ADMIN_PAGES.includes(page) ? page : "dashboard";
}

function setAdminPage(page) {
  const activePage = ADMIN_PAGES.includes(page) ? page : "dashboard";

  document.querySelectorAll("[data-admin-page-view]").forEach(view => {
    view.hidden = view.dataset.adminPageView !== activePage;
  });
  document.querySelectorAll("[data-admin-page]").forEach(button => {
    const active = button.dataset.adminPage === activePage;
    button.classList.toggle("active", active);
    if (active) {
      button.setAttribute("aria-current", "page");
    } else {
      button.removeAttribute("aria-current");
    }
  });

  return activePage;
}

function navigateAdminPage(page) {
  const activePage = setAdminPage(page);
  const url = `${window.location.pathname}#${activePage}`;
  if (window.location.pathname + window.location.hash !== url) {
    history.pushState({ view: activePage }, "", url);
  }
}

function setAdminNavOpen(open) {
  const sidebar = document.querySelector(".admin-sidebar");
  const toggle = $("adminNavToggle");
  if (!sidebar || !toggle) return;

  sidebar.classList.toggle("is-open", open);
  toggle.setAttribute("aria-expanded", String(open));
  toggle.setAttribute(
    "aria-label",
    open ? "Close admin navigation" : "Open admin navigation",
  );
}

function toast(message, type = "success") {
  const container = $("toastContainer");
  if (!container) return;

  const item = document.createElement("div");
  item.className = `toast ${type === "error" ? "error" : ""}`;
  item.textContent = message;
  container.append(item);

  requestAnimationFrame(() => item.classList.add("show"));

  setTimeout(() => {
    item.classList.remove("show");
    setTimeout(() => item.remove(), 260);
  }, 3200);
}

async function api(path, options = {}) {
  const headers = Object.assign({}, options.headers || {});
  if (adminToken) headers.Authorization = `Bearer ${adminToken}`;

  const response = await fetch(path, Object.assign({}, options, { headers }));

  let body = {};
  try {
    body = await response.json();
  } catch {
    body = {};
  }

  if (!response.ok) {
    const error = new Error(body.detail || `Request failed (${response.status})`);
    error.status = response.status;
    throw error;
  }

  return body;
}

function showAdminView(show) {
  $("loginView").hidden = show;
  $("adminView").hidden = !show;
  document.body.classList.toggle("admin-authenticated", show);
  setAdminNavOpen(false);

  const page = show ? setAdminPage(getAdminPageFromHash()) : null;
  const url = show
    ? `${window.location.pathname}#${page}`
    : window.location.pathname;
  if (window.location.pathname + window.location.hash !== url) {
    history.pushState({ view: page || "login" }, "", url);
  }
}

async function login(event) {
  event.preventDefault();
  setError("loginError", "");

  const button = event.currentTarget.querySelector("button[type='submit']");
  button.disabled = true;

  try {
    const response = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        identifier: $("identifier").value.trim(),
        password: $("password").value,
      }),
    });

    const rawBody = await response.text();
    let body = {};

    try {
      body = rawBody ? JSON.parse(rawBody) : {};
    } catch {
      throw new Error(
        `Login endpoint returned non-JSON (${response.status} ${response.statusText || ""}). ` +
        "The relay server may be stale or unavailable."
      );
    }

    if (!response.ok) throw new Error(body.detail || "Login failed");

    adminToken = body.access_token;
    sessionStorage.setItem(TOKEN_KEY, adminToken);

    await loadAdmin();
    toast("Logged in successfully");
  } catch (error) {
    adminToken = "";
    sessionStorage.removeItem(TOKEN_KEY);
    setError("loginError", error.message);
  } finally {
    button.disabled = false;
  }
}

async function logout() {
  if (relayLogTimer !== null) {
    clearInterval(relayLogTimer);
    relayLogTimer = null;
  }
  if (adminToken) {
    try {
      await api("/api/auth/logout", { method: "POST" });
    } catch {
      // Clear the browser session even if the server session already expired.
    }
  }

  adminToken = "";
  currentAdminId = null;
  sessionStorage.removeItem(TOKEN_KEY);

  $("ownerServiceKeysTable").replaceChildren();
  $("ownerServiceKeysTableWrap").hidden = true;
  $("ownerServiceKeysStatus").textContent = "Keys are hidden until requested.";
  setError("ownerServiceKeysError", "");
  showAdminView(false);
  $("password").value = "";
  toast("Logged out");
}

function setStat(id, value) {
  $(id).textContent = value === null || value === undefined ? "—" : String(value);
}

function renderStats(database) {
  setStat("databaseName", database.database_name);
  setStat("databaseSize", database.database_size);
  setStat("userCount", database.users);
  setStat("activeSessions", database.active_sessions);
  setStat("projectAdminCount", database.project_admins);
  setStat("disabledCount", database.disabled_users);
}

async function refreshRelayLogs() {
  if (relayLogRefreshPending || !adminToken) return;
  relayLogRefreshPending = true;
  const status = $("relayLogStatus");
  try {
    const result = await api("/api/admin/logs?limit=300");
    if (!Array.isArray(result.lines)
        || result.lines.some(line => typeof line !== "string")) {
      throw new Error("Relay returned an invalid log response.");
    }
    const output = $("relayLogOutput");
    renderRelayLogLines(output, result.lines);
    output.scrollTop = output.scrollHeight;
    status.textContent = `Updated ${new Date().toLocaleTimeString()}`;
    status.classList.remove("terminal-status-error");
  } catch (error) {
    status.textContent = `Log error: ${error.message}`;
    status.classList.add("terminal-status-error");
    if (error.status === 401 || error.status === 403) {
      if (relayLogTimer !== null) {
        clearInterval(relayLogTimer);
        relayLogTimer = null;
      }
    }
  } finally {
    relayLogRefreshPending = false;
  }
}

function renderRelayLogLines(output, lines) {
  const entries = lines.length ? lines : ["No relay output recorded yet."];
  const fragment = document.createDocumentFragment();

  entries.forEach((line, index) => {
    const severity = /\b(?:ERROR|CRITICAL|FATAL|EXCEPTION|TRACEBACK)\b|\bFAIL(?:ED|URE)?\b/i.test(line)
      ? "error"
      : /\b(?:WARNING|WARN)\b/i.test(line)
        ? "warning"
        : "";
    const entry = document.createElement("span");
    entry.className = severity ? `terminal-line terminal-line--${severity}` : "terminal-line";
    entry.textContent = line;
    fragment.append(entry);
    if (index < entries.length - 1) fragment.append(document.createTextNode("\n"));
  });

  output.replaceChildren(fragment);
}

function startRelayLogPolling() {
  if (relayLogTimer !== null) clearInterval(relayLogTimer);
  refreshRelayLogs();
  relayLogTimer = setInterval(refreshRelayLogs, 5000);
}

function showEntityPushTokenForm(show) {
  $("entityPushTokenForm").hidden = !show;
  $("editEntityPushToken").hidden = show;
  $("cancelEntityPushTokenEdit").hidden = !show;
}

async function editEntityPushToken() {
  const button = $("editEntityPushToken");
  button.disabled = true;
  setError("entityPushTokenError", "");
  try {
    const result = await api("/api/admin/settings/entity-push-token/reveal", {
      method: "POST",
    });
    if (typeof result.token !== "string" || !result.token) {
      throw new Error("The saved token was not returned.");
    }
    $("entityPushToken").value = result.token;
    showEntityPushTokenForm(true);
    $("entityPushToken").focus();
    $("entityPushToken").select();
  } catch (error) {
    setError("entityPushTokenError", error.message);
    toast(error.message, "error");
  } finally {
    button.disabled = false;
  }
}

async function revealOwnerServiceKeys() {
  const button = $("revealOwnerServiceKeys");
  const table = $("ownerServiceKeysTable");
  button.disabled = true;
  table.replaceChildren();
  $("ownerServiceKeysTableWrap").hidden = true;
  $("ownerServiceKeysStatus").textContent = "Loading owner keys…";
  setError("ownerServiceKeysError", "");

  try {
    const result = await api("/api/admin/owner-service-keys", { method: "POST" });
    const labels = { delivery: "Delivery", wicket: "Wicket", batsman: "Batsman" };
    for (const serviceKey of result.keys) {
      const row = document.createElement("tr");
      const categoryCell = document.createElement("td");
      categoryCell.textContent = labels[serviceKey.category] || serviceKey.category;
      const keyCell = document.createElement("td");
      const keyText = document.createElement("code");
      keyText.textContent = serviceKey.service_key;
      keyCell.append(keyText);
      const expiryCell = document.createElement("td");
      expiryCell.textContent = serviceKey.expires_at
        ? new Date(serviceKey.expires_at).toLocaleString()
        : "Never";
      const actionCell = document.createElement("td");
      actionCell.append(makeButton("Copy", "secondary", async () => {
        try {
          await navigator.clipboard.writeText(serviceKey.service_key);
          setError("ownerServiceKeysError", "");
          toast("Service key copied");
        } catch {
          setError("ownerServiceKeysError", "Copy failed. Select and copy the key manually.");
        }
      }));
      row.append(categoryCell, keyCell, expiryCell, actionCell);
      table.append(row);
    }
    $("ownerServiceKeysTableWrap").hidden = false;
    $("ownerServiceKeysStatus").textContent = "Owner keys are active for all three categories.";
  } catch (error) {
    $("ownerServiceKeysStatus").textContent = "Owner keys could not be loaded.";
    setError("ownerServiceKeysError", error.message);
    toast(error.message, "error");
  } finally {
    button.disabled = false;
  }
}

function makeButton(text, className, handler) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = text;
  button.className = `button ${className}`;
  button.addEventListener("click", handler);
  return button;
}

function makeStatus(value) {
  const badge = document.createElement("span");
  badge.className = `status-badge${value ? "" : " off"}`;
  badge.textContent = value ? "Yes" : "No";
  return badge;
}

function renderUsers(users) {
  const table = $("usersTable");
  table.replaceChildren();

  if (!users.length) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 9;
    cell.textContent = "No users found.";
    row.append(cell);
    table.append(row);
    return;
  }

  for (const user of users) {
    const row = document.createElement("tr");

    const userCell = document.createElement("td");
    userCell.className = "user-cell";
    const name = document.createElement("strong");
    name.textContent = user.username;
    const email = document.createElement("span");
    email.textContent = user.email;
    userCell.append(name, email);

    const roleCell = document.createElement("td");
    roleCell.textContent = "User";

    const approvedCell = document.createElement("td");
    const approved = document.createElement("input");
    approved.type = "checkbox";
    approved.checked = user.approved;
    approvedCell.append(approved);

    const disabledCell = document.createElement("td");
    const disabled = document.createElement("input");
    disabled.type = "checkbox";
    disabled.checked = user.disabled;
    disabledCell.append(disabled);

    const sessionsCell = document.createElement("td");
    sessionsCell.append(makeStatus(user.active_sessions > 0));
    sessionsCell.append(document.createTextNode(` ${user.active_sessions}`));

    const deviceCell = document.createElement("td");
    deviceCell.className = "device-mac";
    deviceCell.textContent = user.device_mac || "Not registered";

    const subscriptionCell = document.createElement("td");
    const expiry = user.subscription_expires_at ? new Date(user.subscription_expires_at) : null;
    const daysRemaining = expiry && !Number.isNaN(expiry.getTime())
      ? Math.max(0, Math.ceil((expiry.getTime() - Date.now()) / 86400000))
      : null;
    subscriptionCell.textContent = user.subscription_plan
      ? `${user.subscription_plan} · ${daysRemaining === null ? "no expiry" : `${daysRemaining} days`}`
      : "Not assigned";

    const createdCell = document.createElement("td");
    createdCell.textContent = new Date(user.created_at).toLocaleString();

    const actionsCell = document.createElement("td");
    actionsCell.className = "row-actions";

    const save = makeButton("Save", "secondary", async () => {
      try {
        await api(`/api/admin/users/${user.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            role: "user",
            approved: approved.checked,
            disabled: disabled.checked,
          }),
        });
        toast("User updated");
        await loadAdmin();
      } catch (error) {
        setError("adminError", error.message);
        toast(error.message, "error");
      }
    });

    const reset = makeButton("Password", "secondary", () => openPasswordDialog(user));
    const resetDevice = makeButton("Delete device", "secondary", async () => {
      if (!window.confirm(
        `Delete the registered device for ${user.username}? This will sign out active app sessions.`
      )) return;

      try {
        const result = await api(`/api/admin/users/${user.id}/device/reset`, {
          method: "POST",
        });
        toast(`Device reset; ${result.revoked} session(s) revoked`);
        await loadAdmin();
      } catch (error) {
        setError("adminError", error.message);
        toast(error.message, "error");
      }
    });
    resetDevice.disabled = !user.device_mac;

    const setDevice = makeButton(
      user.device_mac ? "Replace MAC" : "Add MAC",
      "secondary",
      async () => {
        const deviceMac = window.prompt(
          `Enter the device MAC address for ${user.username}:`,
          user.device_mac || "",
        );
        if (deviceMac === null || !deviceMac.trim()) return;
        if (user.device_mac && !window.confirm(
          `Replace ${user.username}'s registered device? Active app sessions on the old device will be revoked.`
        )) return;

        try {
          await api(`/api/admin/users/${user.id}/device`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ device_mac: deviceMac.trim() }),
          });
          toast("Registered device updated");
          await loadAdmin();
        } catch (error) {
          setError("adminError", error.message);
          toast(error.message, "error");
        }
      },
    );

    const subscription = makeButton("Plan", "secondary", () => openSubscriptionDialog(user));

    const revoke = makeButton("Revoke sessions", "secondary", async () => {
      if (user.id === currentAdminId) return;
      try {
        await api(`/api/admin/users/${user.id}/revoke-sessions`, { method: "POST" });
        toast("Sessions revoked");
        await loadAdmin();
      } catch (error) {
        setError("adminError", error.message);
        toast(error.message, "error");
      }
    });

    const remove = makeButton("Delete", "danger", async () => {
      if (user.id === currentAdminId) return;
      if (!window.confirm(`Delete ${user.username}? This cannot be undone.`)) return;

      try {
        await api(`/api/admin/users/${user.id}`, { method: "DELETE" });
        toast("User deleted");
        await loadAdmin();
      } catch (error) {
        setError("adminError", error.message);
        toast(error.message, "error");
      }
    });

    if (user.id === currentAdminId) {
      revoke.disabled = true;
      remove.disabled = true;
    }

    actionsCell.append(save, reset, setDevice, resetDevice, subscription, revoke, remove);
    row.append(
      userCell, roleCell, approvedCell, disabledCell, sessionsCell,
      deviceCell, subscriptionCell, createdCell, actionsCell,
    );
    table.append(row);
  }
}

function renderReviewRequests(tableId, requests, kind) {
  const table = $(tableId);
  table.replaceChildren();
  if (!requests.length) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 5;
    cell.textContent = "No pending requests.";
    row.append(cell);
    table.append(row);
    return;
  }

  for (const request of requests) {
    const row = document.createElement("tr");
    const userCell = document.createElement("td");
    userCell.textContent = `${request.username} (${request.email})`;
    row.append(userCell);

    if (kind === "subscription") {
      for (const value of [
        request.plan,
        request.payment_reference || "—",
        new Date(request.created_at).toLocaleString(),
      ]) {
        const cell = document.createElement("td");
        cell.textContent = value;
        row.append(cell);
      }
    } else {
      for (const value of [
        request.current_device_mac || "None",
        request.requested_device_mac,
        new Date(request.created_at).toLocaleString(),
      ]) {
        const cell = document.createElement("td");
        cell.textContent = value;
        row.append(cell);
      }
    }

    const actions = document.createElement("td");
    actions.className = "row-actions";
    for (const [label, approve] of [["Approve", true], ["Reject", false]]) {
      actions.append(makeButton(label, approve ? "primary" : "danger", async () => {
        try {
          await api(`/api/admin/${kind}-requests/${request.id}/review`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ approve }),
          });
          toast(`${kind === "device" ? "Device" : "Subscription"} request ${approve ? "approved" : "rejected"}`);
          await loadAdmin();
        } catch (error) {
          setError("adminError", error.message);
          toast(error.message, "error");
        }
      }));
    }
    row.append(actions);
    table.append(row);
  }
}

function renderPlanOrders(orders) {
  const table = $("planOrdersTable");
  table.replaceChildren();
  if (!orders.length) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 7;
    cell.textContent = "No pending plan payments.";
    row.append(cell);
    table.append(row);
    return;
  }

  const categoryNames = { delivery: "Delivery", wicket: "Wicket", batsman: "Batsman" };
  for (const order of orders) {
    const row = document.createElement("tr");
    const values = [
      `${order.username} (${order.email})`,
      `${order.key_count} key(s) · ${order.duration_months} month(s) · $${order.amount_usd}`,
      (order.categories || []).map(category => categoryNames[category] || category).join(", "),
      landingContent?.payment_methods?.find(method => method.id === order.payment_method)?.label
        || order.payment_method,
      order.payment_reference,
      new Date(order.created_at).toLocaleString(),
    ];
    for (const value of values) {
      const cell = document.createElement("td");
      cell.textContent = value;
      row.append(cell);
    }

    const actions = document.createElement("td");
    actions.className = "row-actions";
    actions.append(makeButton("Screenshot", "secondary", () => showPaymentProof(order)));
    for (const [label, approve] of [["Approve", true], ["Reject", false]]) {
      actions.append(makeButton(label, approve ? "primary" : "danger", async () => {
        try {
          await api(`/api/admin/plan-orders/${order.id}/review`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ approve }),
          });
          toast(approve ? "Payment approved and service keys issued" : "Payment rejected");
          await loadAdmin();
        } catch (error) {
          setError("adminError", error.message);
          toast(error.message, "error");
        }
      }));
    }
    row.append(actions);
    table.append(row);
  }
}

async function apiBlob(path) {
  const headers = {};
  if (adminToken) headers.Authorization = `Bearer ${adminToken}`;
  const response = await fetch(path, { headers });
  if (!response.ok) {
    let message = `Request failed (${response.status})`;
    try {
      const body = await response.json();
      message = body.detail || message;
    } catch {}
    throw new Error(message);
  }
  return response.blob();
}

async function showPaymentProof(order) {
  setError("paymentProofError", "");
  try {
    const blob = await apiBlob(`/api/admin/plan-orders/${order.id}/proof`);
    if (!["image/jpeg", "image/png", "image/webp"].includes(blob.type)) {
      throw new Error("The payment proof is not a supported image.");
    }
    if (paymentProofObjectUrl) URL.revokeObjectURL(paymentProofObjectUrl);
    paymentProofObjectUrl = URL.createObjectURL(blob);
    $("paymentProofImage").src = paymentProofObjectUrl;
    $("paymentProofDialog").showModal();
  } catch (error) {
    setError("adminError", error.message);
    toast(error.message, "error");
  }
}

const CMS_COPY_FIELDS = [
  "brand_name", "hero_kicker", "hero_title", "hero_description",
  "features_title", "features_intro", "plan_title", "plan_description",
  "download_title", "download_description", "tutorial_title",
  "tutorial_description", "contact_title", "contact_description",
  "footer_description", "risk_notice", "terms_of_use_text",
  "privacy_policy_text", "refund_policy_text", "footer_text",
];

function cmsField(item, labelText, name, value, type = "input") {
  const label = document.createElement("label");
  label.textContent = labelText;
  const control = type === "textarea"
    ? document.createElement("textarea")
    : document.createElement("input");
  control.dataset.field = name;
  control.value = value || "";
  if (type !== "textarea") control.type = type;
  label.append(control);
  return label;
}

function cmsAction(text, handler, className = "secondary") {
  const button = makeButton(text, className, handler);
  button.classList.add("cms-action");
  return button;
}

function cmsMediaInput(item, kind, value, labelText) {
  const label = document.createElement("label");
  label.textContent = labelText;
  const input = document.createElement("input");
  input.type = "file";
  input.accept = kind === "image"
    ? "image/jpeg,image/png,image/webp"
    : "video/mp4,video/webm";
  input.dataset.mediaKind = kind;
  input.addEventListener("change", async () => {
    const file = input.files[0];
    if (!file) return;
    try {
      const url = await uploadLandingMedia(file, kind);
      item.querySelector('[data-field="image_url"], [data-field="qr_url"]').value = url;
      const preview = item.querySelector(".cms-media-preview");
      if (preview) {
        preview.src = url;
        preview.hidden = false;
      }
    } catch (error) {
      setError("landingContentError", error.message);
    }
  });
  label.append(input);
  const preview = document.createElement("img");
  preview.className = "cms-media-preview";
  preview.alt = labelText;
  preview.src = value || "";
  preview.hidden = !value;
  const clear = document.createElement("button");
  clear.type = "button";
  clear.className = "button secondary cms-action";
  clear.textContent = "Remove uploaded image";
  clear.addEventListener("click", () => {
    item.querySelector('[data-field="image_url"], [data-field="qr_url"]').value = "";
    input.value = "";
    preview.removeAttribute("src");
    preview.hidden = true;
  });
  label.append(preview, clear);
  return label;
}

function reorderCmsItem(item, direction) {
  const sibling = direction < 0 ? item.previousElementSibling : item.nextElementSibling;
  if (!sibling) return;
  if (direction < 0) item.parentElement.insertBefore(item, sibling);
  else item.parentElement.insertBefore(sibling, item);
}

function renderCmsFeatures(features) {
  const container = $("cmsFeatures");
  container.replaceChildren();
  for (const feature of features) {
    const item = document.createElement("article");
    item.className = "cms-item";
    item.append(
      cmsField(item, "Feature ID", "id", feature.id),
      cmsField(item, "Title", "title", feature.title),
      cmsField(item, "Description", "description", feature.description, "textarea"),
      cmsAction("Remove feature", () => item.remove(), "danger"),
    );
    container.append(item);
  }
}

function renderCmsPaymentMethods(methods) {
  const container = $("cmsPaymentMethods");
  container.replaceChildren();
  for (const method of methods) {
    const item = document.createElement("article");
    item.className = "cms-item";
    item.append(
      cmsField(item, "Method ID", "id", method.id),
      cmsField(item, "Display name", "label", method.label),
    );
    const enabledLabel = document.createElement("label");
    enabledLabel.className = "cms-checkbox";
    const enabled = document.createElement("input");
    enabled.type = "checkbox";
    enabled.dataset.field = "enabled";
    enabled.checked = method.enabled === true;
    enabledLabel.append(enabled, document.createTextNode("Enabled"));
    item.append(enabledLabel);
    item.append(
      cmsField(item, "Payment instructions", "instructions", method.instructions, "textarea"),
      cmsField(item, "Payment URL (HTTPS)", "payment_url", method.payment_url, "url"),
    );
    const qrUrl = document.createElement("input");
    qrUrl.type = "hidden";
    qrUrl.dataset.field = "qr_url";
    qrUrl.value = method.qr_url || "";
    item.append(qrUrl, cmsMediaInput(item, "image", method.qr_url, "QR image (optional)"));
    item.append(cmsAction("Remove method", () => item.remove(), "danger"));
    container.append(item);
  }
}

function renderCmsContacts(contacts) {
  const container = $("cmsContacts");
  container.replaceChildren();
  for (const contact of contacts) {
    const item = document.createElement("article");
    item.className = "cms-item";
    item.append(
      cmsField(item, "Contact ID", "id", contact.id),
      cmsField(item, "Display name", "label", contact.label),
      cmsField(item, "Link (HTTPS, mailto:, or tel:)", "url", contact.url),
      cmsAction("Move up", () => reorderCmsItem(item, -1)),
      cmsAction("Move down", () => reorderCmsItem(item, 1)),
      cmsAction("Remove contact", () => item.remove(), "danger"),
    );
    container.append(item);
  }
}

function renderCmsTutorials(tutorials) {
  const container = $("cmsTutorials");
  container.replaceChildren();
  for (const tutorial of tutorials) {
    const item = document.createElement("article");
    item.className = "cms-item cms-tutorial-item";
    const steps = Array.isArray(tutorial.steps) ? tutorial.steps.join("\n") : "";
    item.append(
      cmsField(item, "Tutorial ID", "id", tutorial.id),
      cmsField(item, "Title", "title", tutorial.title),
      cmsField(item, "Summary", "summary", tutorial.summary, "textarea"),
      cmsField(item, "Instructions (one per line)", "steps", steps, "textarea"),
    );
    const imageUrl = document.createElement("input");
    imageUrl.type = "hidden";
    imageUrl.dataset.field = "image_url";
    imageUrl.value = tutorial.image_url || "";
    item.append(
      imageUrl,
      cmsMediaInput(item, "image", tutorial.image_url, "Tutorial screenshot (optional)"),
    );
    item.append(
      cmsAction("Move up", () => reorderCmsItem(item, -1)),
      cmsAction("Move down", () => reorderCmsItem(item, 1)),
      cmsAction("Remove tutorial", () => item.remove(), "danger"),
    );
    container.append(item);
  }
}

function fillLandingContent(content) {
  landingContent = content;
  for (const field of CMS_COPY_FIELDS) {
    const input = document.querySelector(`[data-cms-copy="${field}"]`);
    input.value = content[field] || "";
  }
  for (const input of document.querySelectorAll("[data-price-keys]")) {
    input.value = content.prices_usd[input.dataset.priceKeys][input.dataset.priceMonths];
  }
  $("cmsLogoPreview").src = content.logo_url || "";
  $("cmsLogoPreview").hidden = !content.logo_url;
  $("cmsVideoPreview").src = content.demo_video_url || "";
  $("cmsVideoPreview").hidden = !content.demo_video_url;
  renderCmsFeatures(content.features);
  renderCmsContacts(content.contacts);
  renderCmsPaymentMethods(content.payment_methods);
  renderCmsTutorials(content.tutorials);
}

function readCmsItems(selector, fields) {
  return [...document.querySelectorAll(selector)].map(item => {
    const result = {};
    for (const field of fields) {
      const control = item.querySelector(`[data-field="${field}"]`);
      if (field === "enabled") result[field] = control.checked;
      else if (field === "steps") {
        result[field] = control.value.split(/\r?\n/).map(step => step.trim()).filter(Boolean);
      } else result[field] = control.value.trim();
    }
    return result;
  });
}

function collectLandingContent() {
  const content = {};
  for (const field of CMS_COPY_FIELDS) {
    content[field] = document.querySelector(`[data-cms-copy="${field}"]`).value.trim();
  }
  content.logo_url = landingContent.logo_url || "";
  content.demo_video_url = landingContent.demo_video_url || "";
  content.features = readCmsItems("#cmsFeatures .cms-item", ["id", "title", "description"]);
  content.prices_usd = { "1": {}, "2": {}, "3": {} };
  for (const input of document.querySelectorAll("[data-price-keys]")) {
    content.prices_usd[input.dataset.priceKeys][input.dataset.priceMonths] = Number(input.value);
  }
  content.contacts = readCmsItems("#cmsContacts .cms-item", ["id", "label", "url"]);
  content.payment_methods = readCmsItems(
    "#cmsPaymentMethods .cms-item",
    ["id", "label", "enabled", "instructions", "payment_url", "qr_url"],
  );
  content.tutorials = readCmsItems(
    "#cmsTutorials .cms-item",
    ["id", "title", "summary", "steps", "image_url"],
  );
  return content;
}

async function uploadLandingMedia(file, kind) {
  const limit = kind === "image" ? 5 * 1024 * 1024 : 100 * 1024 * 1024;
  if (file.size > limit) {
    throw new Error(`${kind === "image" ? "Image" : "Video"} must be no larger than ${limit / (1024 * 1024)} MB.`);
  }
  setError("landingContentError", "");
  $("cmsMediaStatus").textContent = `Uploading ${file.name}…`;
  const result = await api(`/api/admin/landing-media?kind=${kind}`, {
    method: "POST",
    headers: { "Content-Type": file.type },
    body: file,
  });
  $("cmsMediaStatus").textContent = `${file.name} uploaded. Save the landing page to publish it.`;
  return result.url;
}

async function loadLandingContent() {
  const result = await api("/api/admin/landing-content");
  if (!result.content || !Array.isArray(result.content.features)
      || !Array.isArray(result.content.payment_methods)
      || !Array.isArray(result.content.tutorials)) {
    throw new Error("The landing page content response is invalid.");
  }
  fillLandingContent(result.content);
}

async function saveLandingContent(event) {
  event.preventDefault();
  setError("landingContentError", "");
  if (!event.currentTarget.checkValidity()) {
    event.currentTarget.reportValidity();
    return;
  }
  const button = $("saveLandingContent");
  button.disabled = true;
  try {
    const result = await api("/api/admin/landing-content", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(collectLandingContent()),
    });
    fillLandingContent(result.content);
    toast("Landing page content saved");
  } catch (error) {
    setError("landingContentError", error.message);
    toast(error.message, "error");
  } finally {
    button.disabled = false;
  }
}

async function loadAdmin() {
  setError("adminError", "");

  try {
    const status = await api("/api/admin/status");
    currentAdminId = status.user.id;
    $("adminIdentity").textContent = `${status.user.username} (${status.user.role})`;

    renderStats(status.database);

    const [users, tokenSettings, planOrders, deviceRequests] = await Promise.all([
      api("/api/admin/users"),
      api("/api/admin/settings/entity-push-token"),
      api("/api/admin/plan-orders"),
      api("/api/admin/device-requests"),
    ]);
    await loadLandingContent();
    renderUsers(users.users);
    renderPlanOrders(planOrders.orders);
    renderReviewRequests("deviceRequestsTable", deviceRequests.requests, "device");
    const tokenStatus = $("entityPushTokenStatus");
    tokenStatus.textContent = tokenSettings.configured ? "Configured" : "Not configured";
    tokenStatus.classList.toggle("off", !tokenSettings.configured);
    $("entityPushToken").value = "";
    showEntityPushTokenForm(!tokenSettings.configured);

    showAdminView(true);
    startRelayLogPolling();
  } catch (error) {
    if (error.status === 401 || error.status === 403) {
      await logout();
    } else {
      setError("adminError", error.message);
      toast(error.message, "error");
    }
    throw error;
  }
}

async function saveEntityPushToken(event) {
  event.preventDefault();
  setError("entityPushTokenError", "");

  const button = event.currentTarget.querySelector("button[type='submit']");
  button.disabled = true;
  try {
    await api("/api/admin/settings/entity-push-token", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: $("entityPushToken").value }),
    });

    $("entityPushToken").value = "";
    $("entityPushTokenStatus").textContent = "Configured";
    $("entityPushTokenStatus").classList.remove("off");
    showEntityPushTokenForm(false);
    toast("Token saved. Desktop users must log out and back in to use it.");
  } catch (error) {
    setError("entityPushTokenError", error.message);
    toast(error.message, "error");
  } finally {
    button.disabled = false;
  }
}

async function createUser(event) {
  event.preventDefault();
  setError("createError", "");

  try {
    await api("/api/admin/users", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: $("newUsername").value.trim(),
        email: $("newEmail").value.trim(),
        password: $("newPassword").value,
        role: "user",
        approved: $("newApproved").checked,
        disabled: $("newDisabled").checked,
        subscription_plan: $("newSubscriptionPlan").value || null,
      }),
    });

    $("createDialog").close();
    event.currentTarget.reset();
    toast("User created");
    await loadAdmin();
  } catch (error) {
    setError("createError", error.message);
    toast(error.message, "error");
  }
}

function openSubscriptionDialog(user) {
  $("subscriptionUserId").value = String(user.id);
  $("subscriptionUserName").textContent = `Subscription for ${user.username}`;
  $("adminSubscriptionPlan").value = user.subscription_plan || "monthly";
  $("extendSubscription").checked = Boolean(user.subscription_expires_at);
  setError("subscriptionError", "");
  $("subscriptionDialog").showModal();
}

async function saveSubscription(event) {
  event.preventDefault();
  setError("subscriptionError", "");
  try {
    await api(`/api/admin/users/${$("subscriptionUserId").value}/subscription`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        plan: $("adminSubscriptionPlan").value,
        extend: $("extendSubscription").checked,
      }),
    });
    $("subscriptionDialog").close();
    toast("Subscription updated");
    await loadAdmin();
  } catch (error) {
    setError("subscriptionError", error.message);
    toast(error.message, "error");
  }
}

function openPasswordDialog(user) {
  $("passwordUserId").value = String(user.id);
  $("passwordUserName").textContent = `Reset password for ${user.username}`;
  $("resetPassword").value = "";
  setError("passwordError", "");
  $("passwordDialog").showModal();
}

async function resetPassword(event) {
  event.preventDefault();
  setError("passwordError", "");

  try {
    await api(`/api/admin/users/${$("passwordUserId").value}/password`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: $("resetPassword").value }),
    });

    $("passwordDialog").close();
    toast("Password reset successful");
  } catch (error) {
    setError("passwordError", error.message);
    toast(error.message, "error");
  }
}

document.addEventListener("DOMContentLoaded", () => {
  $("loginForm").addEventListener("submit", login);
  $("logoutButton").addEventListener("click", logout);
  $("adminNavToggle").addEventListener("click", () => {
    setAdminNavOpen($("adminNavToggle").getAttribute("aria-expanded") !== "true");
  });
  document.addEventListener("keydown", event => {
    if (event.key === "Escape") setAdminNavOpen(false);
  });
  window.addEventListener("resize", () => {
    if (window.innerWidth > 760) setAdminNavOpen(false);
  });
  document.querySelectorAll("[data-admin-page]").forEach(button => {
    button.addEventListener("click", () => {
      navigateAdminPage(button.dataset.adminPage);
      setAdminNavOpen(false);
    });
  });

  $("refreshButton").addEventListener("click", () => {
    loadAdmin().catch(() => {});
  });

  $("createUserButton").addEventListener("click", () => {
    $("createUserForm").reset();
    setError("createError", "");
    $("createDialog").showModal();
  });

  $("createUserForm").addEventListener("submit", createUser);
  $("subscriptionForm").addEventListener("submit", saveSubscription);
  $("passwordForm").addEventListener("submit", resetPassword);
  $("entityPushTokenForm").addEventListener("submit", saveEntityPushToken);
  $("landingContentForm").addEventListener("submit", saveLandingContent);
  $("addCmsFeature").addEventListener("click", () => {
    const features = readCmsItems("#cmsFeatures .cms-item", ["id", "title", "description"]);
    features.push({ id: `feature-${Date.now()}`, title: "", description: "" });
    renderCmsFeatures(features);
  });
  $("addCmsPaymentMethod").addEventListener("click", () => {
    const methods = readCmsItems(
      "#cmsPaymentMethods .cms-item",
      ["id", "label", "enabled", "instructions", "payment_url", "qr_url"],
    );
    methods.push({
      id: `payment-${Date.now()}`,
      label: "",
      enabled: false,
      instructions: "",
      payment_url: "",
      qr_url: "",
    });
    renderCmsPaymentMethods(methods);
  });
  $("addCmsContact").addEventListener("click", () => {
    const contacts = readCmsItems("#cmsContacts .cms-item", ["id", "label", "url"]);
    contacts.push({ id: `contact-${Date.now()}`, label: "", url: "" });
    renderCmsContacts(contacts);
  });
  $("addCmsTutorial").addEventListener("click", () => {
    const tutorials = readCmsItems(
      "#cmsTutorials .cms-item",
      ["id", "title", "summary", "steps", "image_url"],
    );
    tutorials.push({
      id: `tutorial-${Date.now()}`,
      title: "",
      summary: "",
      steps: [],
      image_url: "",
    });
    renderCmsTutorials(tutorials);
  });
  $("cmsLogoFile").addEventListener("change", async event => {
    const file = event.currentTarget.files[0];
    if (!file) return;
    try {
      landingContent.logo_url = await uploadLandingMedia(file, "image");
      $("cmsLogoPreview").src = landingContent.logo_url;
      $("cmsLogoPreview").hidden = false;
    } catch (error) {
      setError("landingContentError", error.message);
    }
  });
  $("cmsVideoFile").addEventListener("change", async event => {
    const file = event.currentTarget.files[0];
    if (!file) return;
    try {
      landingContent.demo_video_url = await uploadLandingMedia(file, "video");
      $("cmsVideoPreview").src = landingContent.demo_video_url;
      $("cmsVideoPreview").hidden = false;
    } catch (error) {
      setError("landingContentError", error.message);
    }
  });
  $("clearCmsLogo").addEventListener("click", () => {
    landingContent.logo_url = "";
    $("cmsLogoFile").value = "";
    $("cmsLogoPreview").removeAttribute("src");
    $("cmsLogoPreview").hidden = true;
  });
  $("clearCmsVideo").addEventListener("click", () => {
    landingContent.demo_video_url = "";
    $("cmsVideoFile").value = "";
    $("cmsVideoPreview").removeAttribute("src");
    $("cmsVideoPreview").hidden = true;
  });
  $("closePaymentProof").addEventListener("click", () => {
    $("paymentProofDialog").close();
  });
  $("paymentProofDialog").addEventListener("close", () => {
    $("paymentProofImage").removeAttribute("src");
    if (paymentProofObjectUrl) URL.revokeObjectURL(paymentProofObjectUrl);
    paymentProofObjectUrl = null;
  });
  $("refreshRelayLogs").addEventListener("click", refreshRelayLogs);
  $("editEntityPushToken").addEventListener("click", editEntityPushToken);
  $("revealOwnerServiceKeys").addEventListener("click", revealOwnerServiceKeys);
  $("cancelEntityPushTokenEdit").addEventListener("click", () => {
    $("entityPushToken").value = "";
    setError("entityPushTokenError", "");
    showEntityPushTokenForm(false);
  });

  document.querySelectorAll("[data-close-dialog]").forEach(button => {
    button.addEventListener("click", () => {
      $(button.dataset.closeDialog).close();
    });
  });

  window.addEventListener("popstate", () => {
    showAdminView(Boolean(adminToken));
  });

  if (adminToken) {
    loadAdmin().catch(() => logout());
  } else {
    showAdminView(false);
  }
});