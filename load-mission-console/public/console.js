"use strict";
const app = document.querySelector("#app"),
  dialog = document.querySelector("#dialog"),
  notice = document.querySelector("#notice");
const state = {
  session: null,
  runners: [],
  cards: [],
  runs: [],
  detail: null,
  tab: "Files",
  runFilters: {},
  compareVersion: null,
  editor: null,
  filters: {},
  epoch: 0,
};
const paths = {
  board: "M4 4h16v16H4z M9 4v16 M15 4v16",
  runner: "M4 5h16v6H4z M4 14h16v5H4z M7 8h.1 M7 16.5h.1",
  runs: "M3 12h4l3-7 4 14 3-7h4",
  settings: "M4 6h16 M4 12h16 M4 18h16 M8 4v4 M16 10v4 M10 16v4",
  exit: "M10 5H5v14h5 M10 12h10 M16 8l4 4-4 4",
  plus: "M12 5v14 M5 12h14",
  refresh: "M19 9a7 7 0 1 0 0 7 M19 4v5h-5",
  search: "M15 15l5 5 M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0",
  next: "M5 12h14 M13 6l6 6-6 6",
  back: "M19 12H5 M11 6l-6 6 6 6",
  file: "M6 3h8l4 4v14H6z M14 3v5h5 M9 13h6",
  box: "M3 8l9-5 9 5v9l-9 5-9-5z M3 8l9 5 9-5 M12 13v9",
  clock: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M12 6v6l4 2",
  filter: "M3 5h18l-7 8v5l-4 2v-7z",
};
const icon = (k) =>
  '<svg class="icon" aria-hidden="true" viewBox="0 0 24 24"><path d="' +
  paths[k] +
  '"/></svg>';
const esc = (v) =>
  String(v ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const json = (v) => esc(JSON.stringify(v, null, 2));
const field = (label, name, value = "", type = "text", extra = "") =>
  '<label class="field">' +
  esc(label) +
  '<input name="' +
  name +
  '" type="' +
  type +
  '" value="' +
  esc(value) +
  '" ' +
  extra +
  "></label>";
const area = (label, name, value = "", cls = "") =>
  '<label class="field">' +
  esc(label) +
  '<textarea aria-label="' +
  esc(label) +
  '" spellcheck="false" name="' +
  name +
  '" class="' +
  cls +
  '">' +
  esc(value) +
  "</textarea></label>";
const options = (pairs, value) =>
  pairs
    .map(
      ([key, label]) =>
        '<option value="' +
        esc(key) +
        '" ' +
        (key === value ? "selected" : "") +
        ">" +
        esc(label) +
        "</option>",
    )
    .join("");
const select = (label, name, opts, value) =>
  '<label class="field">' +
  esc(label) +
  '<select name="' +
  name +
  '">' +
  options(opts, value) +
  "</select></label>";
const button = (action, label, style = "", symbol = "", attrs = "") =>
  '<button type="button" data-action="' +
  action +
  '" class="' +
  style +
  '" ' +
  attrs +
  ">" +
  (symbol ? icon(symbol) : "") +
  esc(label) +
  "</button>";
const attr = (name, v) => "data-" + name + '="' + esc(v) + '"';
const pill = (value, cls = "") =>
  '<span class="pill ' + cls + '">' + esc(value) + "</span>";
const dt = (v) =>
  v
    ? new Date(v).toLocaleString("en-GB", {
        dateStyle: "short",
        timeStyle: "short",
      })
    : "—";
const brand =
  '<a class="brand" href="#missions"><img src="/brand.svg" alt=""><span><b>Load Mission</b><small>Console</small></span></a>';
const labels = {
  missions: "Missions",
  runners: "Runners",
  runs: "Runs",
  settings: "Settings",
  mission: "Mission",
  run: "Run",
};
// The API uses these status values for existing board filters and MCP clients.
const laneNames = {
  Bozze: "Drafts",
  Backlog: "Backlog",
  "In attesa": "Waiting",
  "In coda": "Queued",
  "In esecuzione": "Running",
  Concluse: "Completed",
  "Da rivedere": "Needs review",
  Sospese: "Suspended",
};
const laneName = (status) => laneNames[status] ?? status;
const modes = {
  manual: "Manual",
  cron: "Recurring",
  at: "Fixed date",
  immediate: "Immediate",
  api_trigger: "API trigger",
};
const outcomes = {
  queued: "Queued",
  running: "Running",
  succeeded: "Succeeded",
  failed: "Failed",
  interrupted: "Interrupted",
};
const legacyRoutes = {
  missioni: "missions",
  missione: "mission",
  runner: "runners",
  esecuzioni: "runs",
  impostazioni: "settings",
};
function route() {
  const parts = location.hash
    .slice(1)
    .split("/")
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return "";
      }
    });
  if (Object.hasOwn(legacyRoutes, parts[0])) parts[0] = legacyRoutes[parts[0]];
  return parts;
}
function go(...parts) {
  const target = parts.map(encodeURIComponent).join("/");
  if (location.hash.slice(1) === target) return render();
  location.hash = target;
}
async function request(path, body, raw = false) {
  const res = await fetch(
    path,
    body === undefined
      ? {}
      : {
          method: "POST",
          headers: {
            "Content-Type": raw ? "application/zip" : "application/json",
          },
          body: raw ? body : JSON.stringify(body),
        },
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && state.session?.user && !state.session.localNoLogin) {
      state.session.user = null;
      dialog.close();
      auth();
    }
    throw Object.assign(new Error(data.error || "Request failed."), {
      code: data.code,
    });
  }
  return data;
}
const op = (name, args = {}) => request("/api/actions/" + name, args);
const formdata = (f) => Object.fromEntries(new FormData(f));
let toastTimer;
function toast(msg) {
  notice.textContent = msg;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (notice.textContent = ""), 4500);
}
function showError(e) {
  const target = dialog.open
    ? dialog.querySelector(".error")
    : app.querySelector(".error");
  if (target) target.textContent = e.message;
  else toast(e.message);
}
function modal(title, body, submit, label = "Save", autocomplete = "on") {
  dialog.removeAttribute("closedby");
  dialog.innerHTML =
    '<form autocomplete="' +
    autocomplete +
    '"><h2>' +
    esc(title) +
    "</h2>" +
    body +
    '<div role="alert" class="error"></div><div class="tools">' +
    (submit ? '<button class="primary">' + esc(label) + "</button>" : "") +
    button("close", "Close", "quiet") +
    "</div></form>";
  if (!dialog.open) dialog.showModal();
  const f = dialog.querySelector("form");
  f.onsubmit = async (e) => {
    e.preventDefault();
    if (!submit) return;
    const b = f.querySelector("button");
    b.disabled = true;
    try {
      await submit(formdata(f), f);
    } catch (err) {
      showError(err);
    } finally {
      b.disabled = false;
    }
  };
}
function reveal(title, value) {
  modal(
    title,
    '<p class="sub">Copy this value before closing.</p><pre class="secret">' +
      esc(value) +
      "</pre>" +
      button("copy", "Copy"),
    null,
  );
}
function auth() {
  const setup = state.session?.setup;
  app.innerHTML =
    '<main class="auth"><section class="authbox">' +
    brand +
    "<h1>" +
    (setup ? "Set up the console" : "Sign in to the console") +
    '</h1><form id="auth">' +
    (setup
      ? '<p class="sub">Use the setup code from the Docker volume to create the first administrator account.</p>' +
        field(
          "Setup code",
          "code",
          "",
          "password",
          'required autocomplete="off"',
        )
      : "") +
    field("Username", "name", "", "text", 'required autocomplete="username"') +
    field(
      "Password",
      "password",
      "",
      "password",
      'required autocomplete="' +
        (setup ? "new" : "current") +
        '-password" ' +
        (setup ? 'minlength="12" placeholder="At least 12 characters"' : ""),
    ) +
    '<div class="error" role="alert"></div><button class="primary">' +
    (setup ? "Create administrator" : "Sign in") +
    "</button></form>" +
    (setup
      ? '<details class="sub"><summary>Get the setup code</summary><pre>docker compose exec console cat /data/setup-code</pre></details>'
      : "") +
    "</section></main>";
  app.removeAttribute("aria-busy");
  app.querySelector("form").onsubmit = async (e) => {
    e.preventDefault();
    const b = e.target.querySelector("button");
    b.disabled = true;
    try {
      await request(setup ? "/api/setup" : "/api/login", formdata(e.target));
      await init();
    } catch (err) {
      showError(err);
    } finally {
      b.disabled = false;
    }
  };
}
function shell(view, body) {
  const u = state.session.user,
    page = { mission: "missions", run: "runs" }[view] || view;
  app.innerHTML =
    '<div class="shell"><aside class="side">' +
    brand +
    '<nav aria-label="Navigation">' +
    [
      ["missions", "board"],
      ["runners", "runner"],
      ["runs", "runs"],
      ["settings", "settings"],
    ]
      .map(
        ([v, k]) =>
          '<a href="#' +
          v +
          '" class="button nav ' +
          (v === page ? "active" : "") +
          '" aria-label="' +
          labels[v] +
          '" ' +
          (v === page ? 'aria-current="page"' : "") +
          ">" +
          icon(k) +
          "<span>" +
          labels[v] +
          "</span></a>",
      )
      .join("") +
    '</nav><div class="account"><div class="avatar">' +
    esc(u.name.slice(0, 1).toUpperCase()) +
    "</div><div><strong>" +
    esc(u.name) +
    "</strong><small>" +
    (state.session.localNoLogin ? "Local administrator" : u.admin ? "Administrator" : "User") +
    "</small></div>" +
    (state.session.localNoLogin
      ? ""
      : button(
          "logout",
          "",
          "quiet",
          "exit",
          'aria-label="Sign out" title="Sign out"',
        )) +
    '</div></aside><main class="work"><div class="top">Console <i>/</i><span>' +
    labels[view] +
    '</span></div><div class="view">' +
    body +
    "</div></main></div>";
  app.removeAttribute("aria-busy");
}
const heading = (title, desc, actions = "") =>
  '<header class="heading"><div><h1>' +
  esc(title) +
  "</h1>" +
  (desc ? "<p>" + esc(desc) + "</p>" : "") +
  '</div><div class="heading-actions">' +
  actions +
  "</div></header>";
const empty = (title, desc, actions = "") =>
  '<div class="empty">' +
  icon("box") +
  "<h2>" +
  esc(title) +
  "</h2><p>" +
  esc(desc) +
  "</p>" +
  actions +
  "</div>";
const runnerOpts = () => state.runners.map((r) => [r.id, r.name]);
const stat = (name, n, k) =>
  '<div class="stat"><small>' +
  icon(k) +
  esc(name) +
  "</small><strong>" +
  esc(n) +
  "</strong></div>";
async function init() {
  state.session = await request("/api/session");
  if (!state.session.user) return auth();
  await render(true);
}
async function render(refresh = false) {
  const epoch = ++state.epoch;
  if (!state.session?.user) return auth();
  const [raw, a, b] = route(),
    view = labels[raw] ? raw : "missions";
  try {
    const [runners, accounts] = await Promise.all([
      op("list_runners", { refresh }),
      view === "runners" ? request("/api/runner-accounts") : [],
    ]);
    if (epoch !== state.epoch) return;
    state.runners = runners;
    let html;
    if (view === "missions") {
      state.cards = await op("list_missions");
      html = board();
    }
    if (view === "mission") {
      state.detail = await op("get_mission", {
        mission_id: a,
        ...(b ? { runner_id: b } : {}),
        ...(state.compareVersion
          ? { compare_version: state.compareVersion }
          : {}),
      });
      html = detail(b);
    }
    if (view === "runners") {
      for (const account of accounts) {
        const runner = runners.find((r) => r.id === account.runner);
        if (runner) runner.subscription = account;
      }
      html = runnerPage(runners);
    }
    if (view === "runs") {
      state.runs = await op("list_runs");
      html =
        heading(
          "Runs",
          "Run history and results across your runners.",
          button("refresh", "Refresh", "", "refresh"),
        ) +
        runFilters() +
        '<div id="filteredRuns">' +
        filteredRuns() +
        "</div>";
    }
    if (view === "run") {
      const r = await op("get_run", { runner_id: a, run_id: b });
      html = runPage(r, a);
    }
    if (view === "settings") html = settings(await request("/api/settings"));
    if (epoch === state.epoch && state.session.user) {
      const offset = app.querySelector("#lanes")?.scrollLeft || 0;
      shell(view, html);
      const board = app.querySelector("#lanes");
      if (board) board.scrollLeft = offset;
    }
  } catch (err) {
    if (epoch === state.epoch && state.session.user)
      shell(
        view,
        empty(
          "Could not open this page",
          err.message,
          button("refresh", "Try again"),
        ),
      );
  }
}
function card(c) {
  return (
    '<button class="card" data-action="mission" ' +
    attr("id", c.id) +
    " " +
    attr("runner", c.runner_id || "") +
    "><strong>" +
    esc(c.title) +
    "</strong><p>" +
    esc(c.description) +
    "</p>" +
    pill(modes[c.mode] || c.mode) +
    (c.trigger ? pill("API trigger") : "") +
    (c.dirty ? pill("Modified", "warm") : "") +
    (c.pending ? pill("Publication unconfirmed", "warm") : "") +
    (c.outbox ? pill("Output · " + c.outbox, "good") : "") +
    (c.queued ? pill("Queued · " + c.queued) : "") +
    (c.last_outcome ? pill(outcomes[c.last_outcome] || c.last_outcome) : "") +
    (c.next_due ? "<small>Next run " + dt(c.next_due) + "</small>" : "") +
    (c.offline ? pill("Offline · " + dt(c.seen)) : "") +
    (c.runner
      ? "<small>" + esc(c.runner) + " · v" + esc(c.version) + "</small>"
      : "") +
    "</button>"
  );
}
function lanes() {
  const f = state.filters,
    items = state.cards.filter(
      (c) =>
        (!f.search ||
          [c.title, c.description]
            .join(" ")
            .toLowerCase()
            .includes(f.search.toLowerCase())) &&
        (!f.runner || f.runner === (c.runner_id || "unassigned")) &&
        (!f.mode ||
          (f.mode === "api_trigger" ? c.trigger : c.mode === f.mode)) &&
        (!f.dirty || c.dirty) &&
        (!f.outcome || c.last_outcome === f.outcome),
    );
  return state.session.lanes
    .map((s, i) => [s, i, items.filter((c) => c.status === s)])
    .filter(([s]) => !f.status || s === f.status)
    .map(
      ([s, i, cards]) =>
        '<section class="lane" aria-label="' +
        esc(laneName(s)) +
        '"><div class="lanehead"><span class="dot l' +
        i +
        '"></span>' +
        esc(laneName(s)) +
        '<span class="count">' +
        cards.length +
        "</span></div>" +
        cards.map(card).join("") +
        (!cards.length ? '<div class="lane-empty">No missions</div>' : "") +
        (i === 0 ? button("create", "Add draft", "quiet", "plus") : "") +
        "</section>",
    )
    .join("");
}
function board() {
  const f = state.filters;
  return (
    heading(
      "Mission board",
      "Prepare drafts and track missions across your runners.",
      button("import", "Import ZIP", "quiet") +
        button("create", "New mission", "primary", "plus"),
    ) +
    '<div class="stats">' +
    stat("Missions", new Set(state.cards.map((c) => c.id)).size, "box") +
    stat(
      "Running",
      state.cards.filter((c) => c.status === "In esecuzione").length,
      "runs",
    ) +
    stat(
      "Connected runners",
      state.runners.filter((r) => !r.error).length,
      "runner",
    ) +
    "</div>" +
    '<div class="bar"><label class="search">' +
    icon("search") +
    '<input data-filter="search" value="' +
    esc(f.search) +
    '" aria-label="Search missions" placeholder="Search missions…"></label><select data-filter="runner" aria-label="Filter by runner">' +
    options(
      [["", "All runners"], ["unassigned", "Unassigned"], ...runnerOpts()],
      f.runner,
    ) +
    "</select>" +
    button("filters", "Filters", "quiet", "filter") +
    button("refresh", "Refresh", "filters", "refresh") +
    '<div class="board-nav">' +
    button(
      "board-prev",
      "",
      "quiet",
      "back",
      'aria-label="Previous columns" title="Previous columns"',
    ) +
    button(
      "board-next",
      "",
      "quiet",
      "next",
      'aria-label="Next columns" title="Next columns"',
    ) +
    "</div>" +
    '</div><div class="board" id="lanes">' +
    lanes() +
    "</div>"
  );
}
function subscription(account) {
  if (!account)
    return '<p class="sub">No account verified locally. The runner does not report an email.</p>';
  return (
    '<div class="subscription break"><strong>' + esc(account.email) +
    "</strong>" + (account.plan ? "<span>" + esc(account.plan) + "</span>" : "") +
    "<small>Local record · Verified " + dt(account.verified_at) + "</small></div>"
  );
}
function quotaSummary(r) {
  if (!r.info?.capabilities?.accountLimits)
    return "<p>Usage limits are not supported by this runner.</p>";
  const groups = r.limits?.limits;
  if (!Array.isArray(groups) || !groups.length)
    return "<p>Usage limits are currently unavailable.</p>";
  return groups.map((group) => {
    const windows = Array.isArray(group.windows) ? group.windows : [];
    return (
      '<section class="quotas"><div class="line"><strong>' +
      esc(group.group || group.provider) + "</strong><small>" +
      (r.error ? "Last known " : "Updated ") + dt(group.observed_at) +
      "</small></div>" +
      windows.map((w) => {
        const min = w.duration_minutes;
        const label = min === 10080 ? "Weekly" :
          min === 1440 ? "Daily" :
          Number.isInteger(min) && min > 0 && min % 60 === 0 ? min / 60 + "h" : w.id;
        const pct = w.remaining_percent;
        return (
          '<div class="quota"><span>' + esc(label) + "</span><strong>" +
          (Number.isFinite(pct) ? Number(pct.toFixed(1)) + "% left" : "—") +
          "</strong><small>" +
          (w.resets_at ? "Resets " + dt(w.resets_at) : "") +
          "</small></div>"
        );
      }).join("") + "</section>"
    );
  }).join("");
}
function runnerPage(runners) {
  const list = runners.map(
    (r) =>
      '<article class="panel"><div class="line"><h2>' +
      esc(r.name) +
      "</h2>" +
      pill(
        r.error ? "Offline" : r.health?.status || "Connected",
        r.error ? "warm" : "good",
      ) +
      '</div><p class="mono break">' +
      esc(r.url) +
      "</p><p>" +
      esc(r.info?.harness?.type) +
      " · " +
      r.missions +
      " missions · " +
      r.active +
      " active runs</p><p>Last seen " +
      dt(r.seen) +
      "</p>" +
      (r.subscription ? subscription(r.subscription) : "") +
      (r.error ? '<p class="error">' + esc(r.error) + "</p>" : "") +
      '<div class="tools">' +
      button("runner-board", "Board", "", "", attr("id", r.id)) +
      button("runner-info", "Details", "", "", attr("id", r.id)) +
      button("runner-edit", "Configure", "quiet", "", attr("id", r.id)) +
      "</div></article>",
  );
  return (
    heading(
      "Runners",
      "Runner status, models and LRP connections.",
      button("refresh", "Refresh", "", "refresh") +
        button("runner-edit", "Connect runner", "primary", "plus"),
    ) +
    (list.length
      ? '<div class="grid">' + list.join("") + "</div>"
      : empty(
          "Connect your first runner",
          "Enter the runner’s LRP endpoint and management token.",
        ))
  );
}
function settings(s) {
  return (
    heading("Settings", "Console access and MCP credentials.") +
    '<div class="stack"><section class="panel"><div class="line"><h2>MCP tokens</h2>' +
    button("issue", "Create token", "primary", "plus") +
    '</div><p class="sub">Streamable HTTP endpoint · <code>' +
    esc(location.origin) +
    "/mcp</code></p>" +
    (s.tokens
      .map(
        (t) =>
          '<div class="item line"><div><strong>' +
          esc(t.name) +
          "</strong><small>" +
          (t.scope === "read" ? "Read only" : "Read and write") +
          " · " +
          dt(t.created) +
          "</small></div>" +
          button("revoke", "Revoke", "quiet", "", attr("id", t.id)) +
          "</div>",
      )
      .join("") || "<p>No tokens issued.</p>") +
    "</section>" +
    (state.session.user.admin
      ? '<section class="panel"><div class="line"><h2>Users</h2>' +
        (state.session.localNoLogin ? "" : button("user", "Add user")) +
        "</div>" +
        s.users
          .map(
            (u) =>
              '<div class="item line"><strong>' +
              esc(u.name) +
              "</strong>" +
              pill(u.admin ? "Administrator" : "User") +
              "</div>",
          )
          .join("") +
        '</section><section class="panel"><div class="line"><h2>Allowed runner origins</h2>' +
        button("origin", "Add origin") +
        "</div><p>Users can connect runners at these origins.</p>" +
        s.origins
          .map((o) => '<div class="item mono">' + esc(o.origin) + "</div>")
          .join("") +
        "</section>"
      : "") +
    "</div>"
  );
}
function runFilters() {
  const rows = state.runs,
    f = state.runFilters;
  const lists = {
    runner_id: [["", "All runners"], ...runnerOpts()],
    mission_id: [
      ["", "All missions"],
      ...new Map(rows.map((r) => [r.mission_id, r.title])).entries(),
    ],
    mission_version: [
      ["", "All versions"],
      ...[...new Set(rows.map((r) => r.mission_version))].map((v) => [
        String(v),
        "v" + v,
      ]),
    ],
    status: [["", "All statuses"], ...Object.entries(outcomes)],
  };
  return (
    '<div class="bar">' +
    Object.entries(lists)
      .map(
        ([k, opts]) =>
          '<select data-run-filter="' +
          k +
          '" aria-label="' +
          esc(opts[0][1]) +
          '">' +
          options(opts, f[k]) +
          "</select>",
      )
      .join("") +
    "</div>"
  );
}
function filteredRuns() {
  return runTable(
    state.runs.filter((r) =>
      Object.entries(state.runFilters).every(
        ([k, v]) => !v || String(r[k]) === v,
      ),
    ),
  );
}
function runTable(runs) {
  if (!runs.length)
    return empty("No runs", "Runs will appear here once a mission starts.");
  return (
    '<div class="panel scroll"><table><thead><tr><th>Mission</th><th>Runner</th><th>Status</th><th>Date</th><th>Output</th></tr></thead><tbody>' +
    runs
      .map(
        (r) =>
          "<tr><td>" +
          button(
            "run",
            r.title || r.mission_id,
            "quiet",
            "",
            attr("id", r.run_id) + " " + attr("runner", r.runner_id),
          ) +
          "</td><td>" +
          esc(r.runner) +
          " · v" +
          esc(r.mission_version) +
          "</td><td>" +
          pill(outcomes[r.status] || r.status) +
          "</td><td>" +
          dt(r.finished_at || r.started_at || r.accepted_at) +
          "</td><td>" +
          esc(
            r.acked
              ? "Archived"
              : r.collected
                ? "ACK pending"
                : r.outbox
                  ? "Ready to collect"
                  : "—",
          ) +
          "</td></tr>",
      )
      .join("") +
    "</tbody></table></div>"
  );
}
function runPage(r, rid) {
  const end = ["succeeded", "failed", "interrupted"].includes(r.status);
  return (
    button("back-runs", "Runs", "back", "back") +
    heading(
      "Run result",
      r.run_id,
      button("refresh", "Refresh", "", "refresh") +
        (end && !r.acked
          ? button(
              "collect",
              r.collected ? "Retry ACK" : "Collect result",
              "primary",
              "",
              attr("id", r.run_id) + " " + attr("runner", rid),
            )
          : ""),
    ) +
    '<section class="panel"><div class="line"><h2>' +
    esc(r.mission_id) +
    "</h2>" +
    pill(outcomes[r.status] || r.status) +
    "</div><p>" +
    esc(
      r.acked
        ? "Result archived · ACK confirmed"
        : r.collected
          ? "Result archived · ACK pending"
          : end
            ? "Result on runner"
            : "In progress",
    ) +
    (r.offline ? " · Last seen " + dt(r.seen) : "") +
    "</p><p>Version " +
    esc(r.mission_version) +
    " · " +
    (r.origin ? esc(r.origin) + " · " : "") +
    "Started " +
    dt(r.started_at) +
    " · Finished " +
    dt(r.finished_at) +
    "</p><pre>" +
    esc(r.text || r.error || "No output text available.") +
    "</pre>" +
    (r.data !== undefined
      ? "<h3>Structured data</h3><pre>" + json(r.data) + "</pre>"
      : "") +
    '</section><section class="panel"><h2>Attachments</h2>' +
    ((r.attachments || [])
      .map(
        (a) =>
          '<div class="item line"><span>' +
          esc(a.name) +
          " <small>" +
          esc(a.size_bytes) +
          " bytes</small></span>" +
          (r.collected
            ? '<a class="button" href="/api/attachments/' +
              encodeURIComponent(rid) +
              "/" +
              encodeURIComponent(r.run_id) +
              "/" +
              encodeURIComponent(a.id) +
              '">Download</a>'
            : pill("Ready to collect")) +
          "</div>",
      )
      .join("") || "<p>No attachments.</p>") +
    "</section><details><summary>Run data</summary><pre>" +
    json(r) +
    "</pre></details>"
  );
}
function fileTree(files) {
  const root = new Map();
  for (const file of files) {
    let parent = root;
    const parts = file.path.split("/");
    for (const dir of parts.slice(0, -1)) {
      if (!parent.has(dir)) parent.set(dir, new Map());
      parent = parent.get(dir);
    }
    parent.set(parts.at(-1), file);
  }
  function branch(nodes) {
    return [...nodes]
      .map(([name, node]) =>
        node instanceof Map
          ? '<details class="folder" open><summary>' +
            esc(name) +
            "</summary>" +
            branch(node) +
            "</details>"
          : '<div class="fileline">' +
            button(
              "file-open",
              name,
              "quiet",
              "file",
              attr("path", node.path),
            ) +
            "<small>" +
            node.size_bytes +
            " B</small></div>",
      )
      .join("");
  }
  return branch(root);
}
function files(d) {
  const editor = state.editor;
  return (
    '<div class="split"><section class="panel"><div class="line"><h2>Draft files</h2>' +
    button("file-new", "", "quiet", "plus", 'aria-label="Add file"') +
    "</div>" +
    (fileTree(d.files) ||
      "<p>Add the mission and agent instruction files.</p>") +
    '<div class="tools">' +
    button("file-upload", "Upload file") +
    '</div></section><section class="panel">' +
    (editor
      ? '<form id="editor">' +
        field(
          "Path in package",
          "path",
          editor.path,
          "text",
          "required " + (editor.existing ? "readonly" : ""),
        ) +
        area(
          editor.encoding === "base64" ? "Content · base64" : "Content",
          "content",
          editor.content,
          "editor",
        ) +
        '<div class="tools"><button class="primary">Save file</button>' +
        (editor.existing ? button("file-delete", "Delete", "quiet") : "") +
        "</div></form>"
      : "<h2>Editor</h2><p>Select a file to read or edit it.</p>") +
    "</section></div>"
  );
}
function metadata(d) {
  const m = d.meta,
    {
      title,
      description,
      mission,
      agent,
      workspace,
      schedule,
      enabled,
      parameters,
      skills,
      assets,
      ...extra
    } = m;
  const kind = !schedule
    ? "manual"
    : schedule.cron
      ? "cron"
      : schedule.at
        ? "at"
        : "immediate";
  const models = [
    ...new Set(
      state.runners.flatMap((r) => r.parameters?.model?.options || []),
    ),
  ].filter((x) => typeof x === "string");
  return (
    '<form id="metadata" class="panel"><div class="grid"><div>' +
    field("Title", "title", title, "text", "required") +
    area("Short description", "description", description) +
    field("Mission file", "mission", mission, "text", "required") +
    field("Agent file", "agent", agent, "text", "required") +
    area("Skills · one path per line", "skills", skills.join("\n")) +
    area("Assets · one path per line", "assets", assets.join("\n")) +
    "</div><div>" +
    field("Model", "model", parameters.model, "text", 'list="models"') +
    '<datalist id="models">' +
    models.map((x) => '<option value="' + esc(x) + '">').join("") +
    "</datalist>" +
    select(
      "Start mode",
      "mode",
      Object.entries(modes).filter(([k]) => k !== "api_trigger"),
      kind,
    ) +
    field(
      "Cron expression",
      "cron",
      schedule?.cron,
      "text",
      'placeholder="0 9 * * 1-5"',
    ) +
    field("Cron time zone", "timezone", schedule?.timezone || "Europe/Rome") +
    field(
      "Fixed date · ISO 8601 with time zone",
      "at",
      schedule?.at,
      "text",
      'placeholder="2026-12-01T09:00:00+01:00"',
    ) +
    select(
      "Workspace",
      "workspace",
      [
        ["temporary", "Temporary"],
        ["persistent", "Persistent"],
      ],
      workspace,
    ) +
    '<p class="sub">Enable the API trigger on an installation after publishing.</p><label class="checks"><input type="checkbox" name="enabled" ' +
    (enabled ? "checked" : "") +
    '>Enable on publication</label></div></div><details class="sub"><summary>Advanced parameters</summary>' +
    area(
      "Additional model parameters · JSON",
      "params",
      JSON.stringify(
        Object.fromEntries(
          Object.entries(parameters).filter(([k]) => k !== "model"),
        ),
        null,
        2,
      ),
    ) +
    area(
      "Environment, channels and destinations · JSON",
      "extra",
      JSON.stringify(extra, null, 2),
    ) +
    '</details><div role="alert" class="error"></div><button class="primary">Save settings</button></form>'
  );
}
function conflictAction(d, attempt) {
  if (
    attempt.state !== "rejected" ||
    !/version_conflict|superseded/.test(attempt.error)
  )
    return "";
  const installed = d.installations.find((i) => i.runner_id === attempt.runner);
  return installed
    ? button(
        "resolve",
        "Publish after v" + installed.version,
        "quiet",
        "",
        attr("runner", attempt.runner) +
          " " +
          attr("version", installed.version),
      )
    : "";
}
function versions(d, rid) {
  const groups = {
    added: "Added files",
    changed: "Modified files",
    removed: "Removed files",
    fields: "Changed fields",
  };
  return (
    '<section class="panel"><h2>Changes since the reference version</h2>' +
    (d.versions.length
      ? '<label class="field">Reference version<select data-compare>' +
        options(
          d.versions.map((v) => [v.version, "v" + v.version]),
          d.comparison_version,
        ) +
        "</select></label>"
      : "") +
    (d.diff
      ? Object.entries(d.diff)
          .filter(([, v]) => v.length)
          .map(
            ([k, v]) =>
              '<div class="item"><strong>' +
              groups[k] +
              "</strong><p>" +
              esc(v.join(", ")) +
              "</p></div>",
          )
          .join("") || "<p>The draft matches the reference version.</p>"
      : "<p>The first version will be archived when you publish.</p>") +
    '</section><section class="panel"><h2>Archived packages</h2>' +
    (d.versions
      .map(
        (v) =>
          '<div class="item line"><div><strong>Version ' +
          v.version +
          "</strong><small>" +
          dt(v.created) +
          '</small></div><div class="cluster"><a class="button" href="/api/archive/' +
          encodeURIComponent(d.mission_id) +
          "/" +
          v.version +
          '">Download ZIP</a>' +
          button(
            "publish",
            "Publish version",
            "",
            "",
            attr("version", v.version),
          ) +
          "</div></div>",
      )
      .join("") || "<p>No archived packages.</p>") +
    '</section><section class="panel"><h2>Publication receipts</h2>' +
    (d.attempts
      .map(
        (a) =>
          '<div class="item"><strong>' +
          esc(a.runner_name) +
          " · v" +
          a.version +
          "</strong> " +
          pill(
            {
              confirmed: "Confirmed",
              pending: "Unconfirmed",
              rejected: "Rejected",
            }[a.state],
          ) +
          conflictAction(d, a) +
          (a.state === "pending"
            ? button(
                "publish",
                "Retry publication",
                "",
                "",
                attr("version", a.version) + " " + attr("runner", a.runner),
              )
            : "") +
          "<p>" +
          esc(a.error || dt(a.updated)) +
          "</p></div>",
      )
      .join("") || "<p>No publications recorded.</p>") +
    "</section>"
  );
}
function detail(rid) {
  const d = state.detail,
    tab = d.remote_only ? "Installations" : state.tab;
  const actions = d.remote_only
    ? button("import", "Import source ZIP", "primary")
    : button("validate", "Validate", "quiet") +
      button("publish", "Publish", "primary");
  const tabs = d.remote_only
    ? ["Installations", "Runs"]
    : ["Files", "Settings", "Versions", "Manifest", "Installations", "Runs"];
  const active = d.remote_only && state.tab === "Runs" ? "Runs" : tab;
  let content = "";
  if (active === "Files") content = files(d);
  if (active === "Settings") content = metadata(d);
  if (active === "Versions") content = versions(d, rid);
  if (active === "Manifest")
    content =
      '<section class="panel"><h2>LRP manifest preview</h2><pre>' +
      json(d.manifest) +
      "</pre></section>";
  if (active === "Runs") content = runTable(d.runs);
  if (active === "Installations") {
    content =
      d.installations
        .map(
          (i) =>
            '<section class="panel"><div class="line"><h2>' +
            esc(i.runner) +
            "</h2>" +
            pill(laneName(i.status)) +
            "</div><p>Version " +
            i.version +
            " · " +
            esc(modes[i.mode]) +
            (i.dirty ? " · Unpublished changes" : "") +
            (i.observed_only
              ? " · Observed version, no receipt"
              : " · Publication confirmed") +
            (i.confirmed_version && i.confirmed_version !== i.version
              ? " · Last confirmed version v" + esc(i.confirmed_version)
              : "") +
            (i.last_skipped
              ? " · Missed scheduled run: " + esc(i.last_skipped.reason)
              : "") +
            '</p><div class="tools">' +
            button(
              "start",
              "Start run",
              "primary",
              "",
              attr("runner", i.runner_id),
            ) +
            button(
              "enable",
              i.enabled ? "Suspend" : "Re-enable",
              "",
              "",
              attr("runner", i.runner_id) +
                " " +
                attr("enabled", i.enabled ? "0" : "1"),
            ) +
            button(
              "trigger",
              i.trigger ? "Rotate trigger token" : "Create API trigger",
              "quiet",
              "",
              attr("runner", i.runner_id) + ' data-enabled="1"',
            ) +
            (i.trigger
              ? button(
                  "trigger",
                  "Revoke trigger",
                  "quiet",
                  "",
                  attr("runner", i.runner_id) + ' data-enabled="0"',
                )
              : "") +
            "</div></section>",
        )
        .join("") ||
      empty("No installations", "Publish the draft to a runner to start it.");
    content += (d.starts || [])
      .map(
        (s) =>
          '<div class="panel line"><span>Start unconfirmed</span>' +
          button(
            "start",
            "Retry start",
            "",
            "",
            attr("runner", s.runner) + " " + attr("request", s.request),
          ) +
          "</div>",
      )
      .join("");
  }
  return (
    button("back-board", "Board", "back", "back") +
    heading(d.meta.title, d.meta.description, actions) +
    '<div class="cluster">' +
    pill(d.remote_only ? "On runner only" : "Revision " + d.revision) +
    d.installations.map((i) => pill(i.runner + " · v" + i.version)).join("") +
    (d.installations.some((i) => i.dirty) ? pill("Modified", "warm") : "") +
    '</div><nav class="tabs" aria-label="Mission details">' +
    tabs
      .map((t) =>
        button(
          "tab",
          t,
          "tab " + (t === active ? "active" : ""),
          "",
          attr("tab", t),
        ),
      )
      .join("") +
    "</nav>" +
    content
  );
}
const showDetail = () => shell("mission", detail(route()[2]));
function editFile(
  path = "",
  content = "",
  encoding = "utf8",
  existing = false,
) {
  state.editor = {
    path,
    content,
    encoding,
    existing,
    revision: state.detail.revision,
  };
  showDetail();
}
function closeRender() {
  dialog.close();
  return render();
}
function confirmAction(title, desc, fn, label) {
  modal(
    title,
    "<p>" + esc(desc) + "</p>",
    async () => {
      await fn();
      await closeRender();
    },
    label,
  );
}
async function act(b) {
  const a = b.dataset.action,
    id = b.dataset.id,
    rid = b.dataset.runner,
    d = state.detail;
  if (a === "board-next" || a === "board-prev") {
    const board = app.querySelector("#lanes");
    board.scrollBy({
      left: (a === "board-next" ? 1 : -1) * Math.max(1, board.clientWidth - 44),
      behavior: "smooth",
    });
    return;
  }
  if (a === "close") return dialog.close();
  if (a === "copy") {
    await navigator.clipboard.writeText(
      dialog.querySelector(".secret").textContent,
    );
    return toast("Copied.");
  }
  if (a === "logout") {
    await request("/api/logout", {});
    state.editor = null;
    state.filters = {};
    state.detail = null;
    state.cards = [];
    return init();
  }
  if (a === "refresh") return render(true);
  if (a === "runner-board") {
    state.filters = { runner: id };
    return go("missions");
  }
  if (a === "back-board") return go("missions");
  if (a === "back-runs") return go("runs");
  if (a === "mission") {
    state.tab = "Files";
    state.editor = null;
    return go("mission", id, ...(rid ? [rid] : []));
  }
  if (a === "run") return go("run", rid, id);
  if (a === "tab") {
    state.tab = b.dataset.tab;
    state.editor = null;
    return showDetail();
  }
  if (a === "create")
    return modal(
      "New mission",
      field("Title", "title", "", "text", 'required maxlength="500"') +
        area("Short description", "description"),
      async (f) => {
        const m = await op("create_mission", f);
        dialog.close();
        state.tab = "Files";
        state.editor = null;
        go("mission", m.mission_id);
      },
      "Create draft",
    );
  if (a === "import")
    return modal(
      "Import LRP package",
      field("ZIP package", "zip", "", "file", 'accept=".zip" required') +
        area("Short description", "description"),
      async (f, el) => {
        const file = el.elements.zip.files[0],
          m = await request(
            "/api/import?description=" + encodeURIComponent(f.description),
            file,
            true,
          );
        dialog.close();
        state.tab = "Files";
        state.editor = null;
        go("mission", m.mission_id);
      },
      "Import",
    );
  if (a === "filters")
    return modal(
      "Board filters",
      select(
        "Column",
        "status",
        [["", "All"], ...state.session.lanes.map((v) => [v, laneName(v)])],
        state.filters.status,
      ) +
        select(
          "Mode",
          "mode",
          [["", "All"], ...Object.entries(modes)],
          state.filters.mode,
        ) +
        select(
          "Last outcome",
          "outcome",
          [["", "All"], ...Object.entries(outcomes)],
          state.filters.outcome,
        ) +
        '<label class="checks sub"><input type="checkbox" name="dirty" ' +
        (state.filters.dirty ? "checked" : "") +
        ">Modified drafts only</label>",
      async (f) => {
        Object.assign(state.filters, { ...f, dirty: !!f.dirty });
        dialog.close();
        shell("missions", board());
      },
      "Apply",
    );
  if (a === "runner-edit") {
    const r = state.runners.find((v) => v.id === id);
    const inputHints =
      'autocomplete="off" autocapitalize="none" spellcheck="false" data-1p-ignore data-lpignore="true" data-bwignore';
    // A management token is a service credential. Keep the form out of login autofill
    // while masking its value, including on browsers without CSS text masking.
    const tokenControl = CSS.supports("-webkit-text-security", "disc")
      ? '<label class="field">Management token<textarea class="runner-token" name="runnerManagementToken" rows="1" required maxlength="4096" ' +
        inputHints +
        "></textarea></label>"
      : field(
          "Management token",
          "runnerManagementToken",
          "",
          "password",
          'required maxlength="4096" autocomplete="new-password" data-1p-ignore data-lpignore="true" data-bwignore',
        );
    return modal(
      r ? "Configure runner" : "Connect runner",
      field(
        "Runner name",
        "runnerDisplayName",
        r?.name,
        "text",
        'required maxlength="120" ' + inputHints,
      ) +
        field(
          "LRP endpoint",
          "runnerEndpoint",
          r?.url,
          "url",
          'required placeholder="http://host.docker.internal:4110" ' +
            inputHints,
        ) +
        tokenControl,
      async (f) => {
        await request("/api/runners", {
          name: f.runnerDisplayName,
          url: f.runnerEndpoint.trim(),
          token: f.runnerManagementToken.trim(),
          ...(id ? { id } : {}),
        });
        await closeRender();
      },
      r ? "Save connection" : "Connect",
      "off",
    );
  }
  if (a === "runner-info") {
    const card = state.runners.find((v) => v.id === id);
    const r = await op("get_runner", {
      runner_id: id,
      refresh: true,
      limits: true,
    });
    if (route()[0] !== "runners" || dialog.open) return;
    modal(
      r.name,
      '<div class="line">' +
        esc(r.info?.harness?.type) +
        " " + esc(r.info?.harness?.version || "") +
        pill(r.error ? "Offline" : r.health?.status, r.error ? "warm" : "good") +
        "</div>" +
        (r.error ? '<p class="error">' + esc(r.error) + "</p>" : "") +
        '<h3 class="section-title">Subscription account</h3>' +
        subscription(card?.url === r.url ? card.subscription : null) +
        '<h3 class="section-title">Usage limits</h3>' +
        quotaSummary(r) +
        '<h3 class="section-title">Models</h3><p class="break">' +
        esc(r.parameters?.model?.options?.join(", ") || "Unavailable") +
        '</p><details class="sub"><summary>Capabilities and limits (JSON)</summary><pre>' +
        json({
          capabilities: r.info?.capabilities,
          limits: r.limits ?? "Unavailable",
        }) +
        "</pre></details>",
      null,
    );
    dialog.setAttribute("closedby", "any");
    return;
  }
  if (a === "issue")
    return modal(
      "Create MCP token",
      field(
        "Token name",
        "name",
        "",
        "text",
        'required placeholder="Local Codex"',
      ) +
        select(
          "Permissions",
          "scope",
          [
            ["read", "Read only"],
            ["write", "Read and write"],
          ],
          "read",
        ),
      async (f) => {
        const t = await request("/api/tokens", f);
        await render();
        reveal("MCP token", t.token);
      },
      "Generate token",
    );
  if (a === "revoke")
    return confirmAction(
      "Revoke MCP token",
      "This token will immediately lose access.",
      () => request("/api/tokens/" + encodeURIComponent(id) + "/revoke", {}),
      "Revoke",
    );
  if (a === "user")
    return modal(
      "Add user",
      field("Username", "name", "", "text", 'required minlength="2"') +
        field(
          "Password",
          "password",
          "",
          "password",
          'required minlength="12" autocomplete="new-password"',
        ),
      async (f) => {
        await request("/api/users", f);
        await closeRender();
      },
      "Create user",
    );
  if (a === "origin")
    return modal(
      "Allow runner origin",
      field("HTTP or HTTPS origin", "url", "", "url", "required"),
      async (f) => {
        await request("/api/origins", f);
        await closeRender();
      },
    );
  if (a === "file-new") return editFile();
  if (a === "file-open") {
    const path = b.dataset.path;
    let r;
    try {
      r = await op("read_mission_file", { mission_id: d.mission_id, path });
    } catch (e) {
      if (e.code !== "binary_file") throw e;
      r = await op("read_mission_file", {
        mission_id: d.mission_id,
        path,
        encoding: "base64",
      });
    }
    return editFile(path, r.content, r.encoding, true);
  }
  if (a === "file-delete")
    return confirmAction(
      "Delete file",
      state.editor.path,
      async () => {
        await op("delete_mission_file", {
          mission_id: d.mission_id,
          revision: state.editor.revision,
          path: state.editor.path,
        });
        state.editor = null;
      },
      "Delete",
    );
  if (a === "file-upload")
    return modal(
      "Upload file",
      field("Local file", "upload", "", "file", "required") +
        field(
          "Path in package",
          "path",
          "",
          "text",
          'placeholder="Use the file name"',
        ),
      async (f, el) => {
        const file = el.elements.upload.files[0],
          data = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onerror = () => reject(Error("Could not read the file."));
            reader.onload = () => resolve(String(reader.result).split(",")[1]);
            reader.readAsDataURL(file);
          });
        await op("put_mission_file", {
          mission_id: d.mission_id,
          revision: d.revision,
          path: f.path || file.name,
          content: data,
          encoding: "base64",
        });
        state.editor = null;
        await closeRender();
      },
      "Upload",
    );
  if (a === "resolve") {
    const version = Number(b.dataset.version);
    return confirmAction(
      "Publish a new version",
      "The draft will replace version " +
        version +
        " currently installed on this runner." +
        (d.meta.schedule?.immediate ? " Publishing will start a run." : ""),
      () =>
        op("publish_mission", {
          mission_id: d.mission_id,
          runner_id: rid,
          revision: d.revision,
          after_version: version,
        }),
      "Confirm publication",
    );
  }
  if (a === "validate" || a === "publish") {
    const send = a === "publish",
      v = Number(b.dataset.version) || undefined;
    if (send && !state.runners.length)
      return modal(
        "Connect a runner",
        "<p>Connect a runner before publishing.</p>",
        async () => {
          dialog.close();
          go("runners");
        },
        "Go to runners",
      );
    return modal(
      send ? "Publish mission" : "Validate draft",
      select(
        "Runner",
        "runner_id",
        [...(!send ? [["", "LRP package only"]] : []), ...runnerOpts()],
        rid || route()[2] || "",
      ) +
        (send
          ? '<p class="sub">' +
            (v
              ? "Publish archived package v" +
                v +
                (d.versions.find((x) => x.version === v)?.immediate
                  ? ". Publishing may start a run immediately."
                  : ".")
              : d.meta.schedule?.immediate
                ? "Publishing will start a run immediately."
                : "Archive the package and send it to the selected runner.") +
            "</p>"
          : ""),
      async (f) => {
        const args = {
          mission_id: d.mission_id,
          ...(v ? { version: v } : { revision: d.revision }),
          ...(f.runner_id ? { runner_id: f.runner_id } : {}),
        };
        try {
          await op(send ? "publish_mission" : "validate_mission", args);
        } catch (error) {
          if (send && /version_conflict|superseded/.test(error.message)) {
            dialog.close();
            state.tab = "Versions";
            await render(true);
            toast(
              "The installed version conflicts with this draft. Check the publication receipts.",
            );
            return;
          }
          throw error;
        }
        dialog.close();
        if (send) {
          state.tab = "Installations";
          await go("mission", d.mission_id, f.runner_id);
        }
        toast(send ? "Publication confirmed." : "Package validated.");
      },
      send ? "Publish" : "Validate",
    );
  }
  if (a === "start") {
    const requestId =
      b.dataset.request ||
      d.starts?.find((s) => s.runner === rid)?.request ||
      crypto.randomUUID();
    return confirmAction(
      "Start run",
      "Start the version installed on this runner.",
      async () => {
        await op("start_mission", {
          mission_id: d.mission_id,
          runner_id: rid,
          request_id: requestId,
        });
        toast("The runner accepted the start request.");
      },
      "Start",
    );
  }
  if (a === "enable")
    return confirmAction(
      b.dataset.enabled === "1" ? "Re-enable mission" : "Suspend mission",
      "This change applies to this installation.",
      () =>
        op("set_mission_enabled", {
          mission_id: d.mission_id,
          runner_id: rid,
          enabled: b.dataset.enabled === "1",
        }),
      "Confirm",
    );
  if (a === "trigger") {
    const enabled = b.dataset.enabled === "1";
    return modal(
      enabled ? "Issue trigger token" : "Revoke trigger",
      "<p>The previous token for this mission will stop working.</p>",
      async () => {
        const t = await request("/api/triggers", {
          mission_id: d.mission_id,
          runner_id: rid,
          enabled,
        });
        await render();
        if (enabled) reveal("API trigger", t.url + "\n\n" + t.token);
        else dialog.close();
      },
      "Confirm",
    );
  }
  if (a === "collect") {
    await op("collect_run_result", { runner_id: rid, run_id: id });
    toast("Result archived and collection confirmed.");
    return render(true);
  }
}
document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-action]");
  if (!b) return;
  b.disabled = true;
  try {
    await act(b);
  } catch (err) {
    showError(err);
  } finally {
    b.disabled = false;
  }
});
document.addEventListener("input", (e) => {
  if (e.target.hasAttribute("data-compare")) {
    state.compareVersion = Number(e.target.value);
    render();
    return;
  }
  const runFilter = e.target.dataset.runFilter;
  if (runFilter) {
    state.runFilters[runFilter] = e.target.value;
    document.querySelector("#filteredRuns").innerHTML = filteredRuns();
    return;
  }
  const f = e.target.dataset.filter;
  if (f) {
    state.filters[f] = e.target.value;
    document.querySelector("#lanes").innerHTML = lanes();
  }
});
document.addEventListener("submit", async (e) => {
  const f = e.target;
  if (!["editor", "metadata"].includes(f.id)) return;
  e.preventDefault();
  const d = state.detail,
    args = { mission_id: d.mission_id, revision: d.revision },
    a = formdata(f),
    submit = f.querySelector("button[type=submit],button.primary");
  submit.disabled = true;
  try {
    if (f.id === "editor") {
      await op("put_mission_file", {
        ...args,
        revision: state.editor.revision,
        path: a.path,
        content: a.content,
        encoding: state.editor.encoding,
      });
      state.editor = null;
    } else {
      const lines = (v) =>
          v
            .split(/\r?\n/)
            .map((x) => x.trim())
            .filter(Boolean),
        extra = JSON.parse(a.extra),
        params = JSON.parse(a.params);
      if (
        Object.keys(extra).some(
          (k) => !["env", "channels", "allowed_destinations"].includes(k),
        )
      )
        throw Error("Unrecognized advanced field.");
      const schedule =
        a.mode === "manual"
          ? null
          : a.mode === "cron"
            ? { cron: a.cron, timezone: a.timezone }
            : a.mode === "at"
              ? { at: a.at }
              : { immediate: true };
      await op("update_mission", {
        ...args,
        changes: {
          title: a.title,
          description: a.description,
          mission: a.mission,
          agent: a.agent,
          skills: lines(a.skills),
          assets: lines(a.assets),
          workspace: a.workspace,
          schedule,
          enabled: !!a.enabled,
          parameters: { ...params, ...(a.model ? { model: a.model } : {}) },
          env: null,
          channels: null,
          allowed_destinations: null,
          ...extra,
        },
      });
    }
    await render();
    toast("Draft saved.");
  } catch (err) {
    showError(err);
  } finally {
    submit.disabled = false;
  }
});
window.addEventListener("hashchange", () => {
  state.compareVersion = null;
  dialog.close();
  state.editor = null;
  render();
});
let monitorBusy = false;
async function monitor() {
  if (
    monitorBusy ||
    !state.session?.user ||
    document.hidden ||
    dialog.open ||
    !["", "missions", "runs", "runners"].includes(route()[0]) ||
    app.querySelector("input:focus,select:focus")
  )
    return;
  monitorBusy = true;
  try {
    await render(true);
  } finally {
    monitorBusy = false;
  }
}
setInterval(monitor, 30000);
init().catch((e) => {
  app.textContent = e.message;
  app.removeAttribute("aria-busy");
});

dialog.addEventListener("close", () => {
  if (!dialog.open) dialog.replaceChildren();
});
// Older browsers do not implement the dialog's native light dismissal.
if (!("closedBy" in dialog)) {
  let startedOutside = false;
  const outside = (e) => {
    if (e.target !== dialog || dialog.getAttribute("closedby") !== "any")
      return false;
    const box = dialog.getBoundingClientRect();
    return e.clientX < box.left || e.clientX > box.right ||
      e.clientY < box.top || e.clientY > box.bottom;
  };
  dialog.addEventListener("pointerdown", (e) => {
    startedOutside = outside(e);
  });
  dialog.addEventListener("click", (e) => {
    if (startedOutside && outside(e)) dialog.close();
    startedOutside = false;
  });
}
