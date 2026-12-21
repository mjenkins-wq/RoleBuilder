const root = document.querySelector("#app");
const esc = value => String(value ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
const makeId = () => crypto.randomUUID();
// ---- Session expiry: when Cloudflare Access signs the user out, ask them to sign in again and carry on ----
var sessionGate = null;
function sessionLost() {
  if (sessionGate) return sessionGate.promise;
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  const gate = { promise, timer: 0, el: null };
  sessionGate = gate;
  const finish = () => {
    clearTimeout(gate.timer);
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener("focus", probe);
    gate.el?.remove();
    sessionGate = null;
    resolve();
    try { showToast("Welcome back. You are signed in again."); } catch { /* page not ready */ }
  };
  const probe = async () => {
    clearTimeout(gate.timer);
    if (sessionGate !== gate) return;
    try {
      const res = await fetch("/api/profile/check?username=hive", { credentials: "same-origin", redirect: "manual", cache: "no-store" });
      if (res.ok) { finish(); return; }
    } catch { /* still signed out */ }
    gate.timer = setTimeout(probe, 4000);
  };
  const onVisible = () => { if (document.visibilityState === "visible") probe(); };
  const el = document.createElement("div");
  el.className = "session-overlay";
  el.setAttribute("role", "alertdialog");
  el.setAttribute("aria-modal", "true");
  el.setAttribute("aria-labelledby", "sessionTitle");
  el.innerHTML = `<div class="session-box"><div class="eyebrow">Hive</div><h2 id="sessionTitle">Your session has expired</h2><p>For your security you are signed out after a while. Sign in again to carry on. Anything you were doing on this page is kept, and what did not save will be sent once you are back in.</p><div class="actions"><button type="button" class="btn primary" data-session-signin>Sign in again</button><button type="button" class="btn" data-session-reload>Reload page</button></div><p class="hint">Sign in in the tab that opens, then come back here. This page carries on by itself. If it does not, use Reload page.</p></div>`;
  el.addEventListener("click", event => {
    if (event.target.closest("[data-session-signin]")) window.open("/hive?renewed=1", "_blank");
    else if (event.target.closest("[data-session-reload]")) location.reload();
  });
  document.body.append(el);
  gate.el = el;
  el.querySelector("[data-session-signin]")?.focus();
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("focus", probe);
  gate.timer = setTimeout(probe, 4000);
  return promise;
}
const apiRaw = async (path, options = {}, tries = 0) => {
  let response;
  try {
    response = await fetch(path, { credentials: "same-origin", redirect: "manual", ...options, headers: { ...(options.body ? { "content-type": "application/json" } : {}), ...(options.headers || {}) } });
  } catch (error) {
    if (navigator.onLine === false) throw new Error("You appear to be offline. Check your connection and try again.");
    if (tries < 2) { await sessionLost(); return apiRaw(path, options, tries + 1); }
    throw new Error("Your session has expired. Please reload the page and sign in again.");
  }
  const kind = response.headers.get("content-type") || "";
  if (response.type === "opaqueredirect" || response.status === 401 || (response.status === 403 && !kind.includes("json"))) {
    if (tries < 2) { await sessionLost(); return apiRaw(path, options, tries + 1); }
    throw new Error("Your session has expired. Please reload the page and sign in again.");
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
  return data;
};
const api = async (path, options) => {
  const token = hpStart(path);
  try { return await apiRaw(path, options); } finally { hpStop(token); }
};
let state, viewer, view = "framework", screen = "overview", activeGroupId = null, assessmentStepIndex = 0, adminBoards = null, newFormOpen = false, refineFormOpen = false, renameBoardOpen = false, deleteBoardConfirmOpen = false, newHeaderOpen = false, searchTerm = "", toastTimer;

function normalize() {
  state.boards = Array.isArray(state.boards) ? state.boards : [];
  for (const board of state.boards) {
    board.groups = Array.isArray(board.groups) ? board.groups : [];
    board.loose = Array.isArray(board.loose) ? board.loose : [];
    board.aiContext = typeof board.aiContext === "string" ? board.aiContext : "";
    for (const group of board.groups) group.activities = (group.activities || []).map(a => typeof a === "string" ? { id: makeId(), title: a, group: group.id, notes: {} } : { ...a, notes: a.notes || {} });
    board.loose = board.loose.map(a => typeof a === "string" ? { id: makeId(), title: a, group: null, notes: {} } : { ...a, notes: a.notes || {} });
  }
  if (!state.boards.some(b => b.id === state.selectedBoardId)) state.selectedBoardId = state.boards[0]?.id || null;
}
const board = () => state.boards.find(b => b.id === state.selectedBoardId) || state.boards[0];
// Personal boards and boards assigned by a manager are kept apart. Which side you are on follows the selected board.
const workspaceOf = () => (board()?.assignedTeam ? "team" : "personal");
const inWorkspace = b => !!b?.assignedTeam === (workspaceOf() === "team");
const allAreas = b => [...(b?.groups || []).flatMap(g => g.activities), ...(b?.loose || []), ...(b?.skills?.items || [])];
const allItems = b => [...(b?.groups || []).flatMap(g => g.activities.map(a => ({ ...a, groupTitle: g.title }))), ...(b?.loose || []).map(a => ({ ...a, groupTitle: "Unsorted" })), ...(b?.skills?.items || []).map(a => ({ ...a, groupTitle: "Top 10 skills" }))];
function status(text) { const el = document.querySelector("#saveStatus"); if (el) el.textContent = text; }
async function save() {
  status("Saving…");
  try { const result = await api("/api/state", { method: "PUT", body: JSON.stringify(state) }); state = result.state; status("Saved privately"); showToast("Saved"); }
  catch (error) { status("Save failed"); showToast(error.message); }
}
function showToast(message) {
  let toast = document.querySelector(".toast");
  if (!toast) { toast = document.createElement("div"); toast.className = "toast"; document.body.append(toast); }
  toast.textContent = message; toast.classList.add("show"); clearTimeout(toastTimer); toastTimer = setTimeout(() => toast.classList.remove("show"), 1800);
}
function scoreClass(score) { return Number(score) >= 1 && Number(score) <= 5 ? `lv${Number(score)}` : ""; }
function tabs() {
  const items = [["framework", "Framework map"], ["table", "Table view"], ["skills", "Top 10 skills"], ["periodic", "Skills table"], ["assessment", "Self-assessment"], ["feedback", "Feedback"], ["review", "Review"]];
  if (features?.corporate) items.push(["evaluation", "Hive Evaluation"]);
  if (features?.cfReport) items.push(["cloudflare", "Cloudflare review"]);
  return `<nav class="tabs" aria-label="Workspace views">${items.map(([key, label]) => `<button class="tab ${view === key ? "active" : ""}" data-view="${key}">${label}</button>`).join("")}</nav>`;
}
const hiveLogo = () => `<svg viewBox="0 0 61 64" role="img" aria-hidden="true" focusable="false"><polygon points="6.8,20.0 13.4,8.6 26.6,8.6 33.2,20.0 26.6,31.4 13.4,31.4" fill="#f6821f"/><polygon points="27.8,32.1 34.4,20.7 47.6,20.7 54.2,32.1 47.6,43.5 34.4,43.5" fill="#fbad41"/><polygon points="6.8,44.2 13.4,32.8 26.6,32.8 33.2,44.2 26.6,55.6 13.4,55.6" fill="#fdd9a8"/><polygon points="14.8,20.0 17.4,15.5 22.6,15.5 25.2,20.0 22.6,24.5 17.4,24.5" fill="#fff" fill-opacity=".9"/></svg>`;
function brandBar() {
  const full = !!profile && state?.welcomeComplete !== false;
  const sec = full ? currentSection() : "";
  const navItem = (key, label, locked) => `<button type="button" class="navlink ${sec === key ? "active" : ""}" data-section="${key}">${label}${locked ? " 🔒" : ""}</button>`;
  const corp = !!features.corporate;
  const nav = full ? `<nav class="mainnav" aria-label="Hive sections">${navItem("mine", "My Hive")}${navItem("community", "Community")}${navItem("jobs", "Role Map")}${navItem("flight", "Flight Path")}${navItem("pathways", "Pathways")}${corp || myTeams.length ? navItem("team", "My Team", !features.team && !myTeams.length) : ""}${corp ? navItem("strategy", "Strategy", !features.strategy) + navItem("recruit", "Recruit", !features.recruit) : ""}</nav><div class="brand-right"><button type="button" class="btn" data-profile-open title="Edit your profile">${avatarMarkup(profile?.username, profile?.avatarAt, "sm")} <span class="who">${esc(myFirstName() || profile?.username || "Profile")}</span></button>${company?.canEdit ? `<button type="button" class="btn" data-section="company">🏢 Company</button>` : ""}${viewer?.isAdmin ? `<button type="button" class="btn" data-view="admin">⚙ Admin</button>` : ""}</div>` : `<span class="brand-tag">Role frameworks &amp; self-assessment</span>`;
  return `<div class="brandbar"><a class="brand" href="/hive" data-home aria-label="Hive home">${hiveLogo()}<span>Hive</span></a>${companyBadge()}${nav}</div>`;
}
function hubTabs() {
  const items = [["public", "Public boards"], ["groups", "Hive Groups"], ["skillstable", "Skills table"], ["feed", "Latest activity"]];
  return `<nav class="tabs" aria-label="Community">${items.map(([key, label]) => `<button class="tab ${view === key ? "active" : ""}" data-view="${key}">${label}</button>`).join("")}</nav>`;
}
function header() {
  const b = board();
  const options = state.boards.filter(inWorkspace).map(x => `<option value="${esc(x.id)}" ${x.id === b?.id ? "selected" : ""}>${esc(x.role || "Untitled role")}</option>`).join("");
  const renameForm = b && renameBoardOpen ? `<form class="detail inline-form" id="renameBoardForm"><label class="label rename-label" for="renamedBoardName">New board name</label><input class="text" id="renamedBoardName" name="role" required maxlength="160" value="${esc(b.role)}"><button class="btn primary" type="submit">Save name</button><button class="btn" type="button" data-cancel-rename>Cancel</button></form>` : "";
  const deletePrompt = b && deleteBoardConfirmOpen ? `<div class="detail inline-form board-delete-confirm" role="alert"><span class="delete-warning">Delete <b>${esc(b.role)}</b>? This permanently removes its framework, scores, and reflections.</span><button class="btn danger" type="button" data-confirm-delete-board>Delete permanently</button><button class="btn" type="button" data-cancel-delete-board>Cancel</button></div>` : "";
  return `<header class="top"><div><div class="eyebrow">Understand the role. Assess yourself. Grow.</div><h1 class="title">Build the picture of your role</h1><p class="sub">Map what the job involves, rate yourself honestly, and borrow what others have built. Your boards and reflections are private to your sign-in.</p></div></header>${state.boards.some(x => x.assignedTeam) ? `<div class="workspace-switch" role="group" aria-label="Personal or team boards"><button type="button" class="${workspaceOf() === "personal" ? "active" : ""}" data-workspace="personal">Personal</button><button type="button" class="${workspaceOf() === "team" ? "active" : ""}" data-workspace="team">Team assessments</button></div>` : ""}<div class="selector"><label class="label" for="boardSearch">${workspaceOf() === "team" ? "TEAM ROLE MAPS" : "MY ROLE MAPS"}</label><input class="text search" id="boardSearch" type="search" placeholder="Search saved roles" value="${esc(searchTerm)}"><select class="select" id="boardSelect" aria-label="Choose a role map">${options}</select>${b ? `<button class="btn" type="button" data-rename-toggle>Rename map</button><button class="btn danger" type="button" data-delete-board>Delete map</button>` : ""}<button class="btn primary" type="button" data-new-role-toggle>＋ New role map</button><span id="saveStatus" class="status"></span></div>${renameForm}${deletePrompt}${newFormOpen ? newRoleForm() + `<div id="similarBoards" class="similar" aria-live="polite"></div>` : ""}`;
}
function newRoleHeader() {
  return `<header class="top"><div><div class="eyebrow">New role map</div><h1 class="title">Create a role map</h1><p class="sub">Name the role and Hive will map its areas of focus. You can edit everything afterwards.</p></div><div class="toolbar"><button class="btn" type="button" data-cancel-new>← Back to my boards</button></div></header>`;
}
function newRoleForm() {
  const templates = state.boards.filter(b => !b.assignedTeam).map(b => `<option value="${esc(b.id)}">Copy ${esc(b.role)}</option>`).join("");
  return `<form class="detail inline-form" id="newRoleForm"><input class="text" name="role" placeholder="Job title" required maxlength="160"><div class="try-row"><span class="hint">Try:</span>${["Executive Assistant", "Product Manager", "Sales Director", "Partner Marketing Manager", "Customer Success Manager"].map(t => `<button type="button" class="pub-chip" data-try-role="${esc(t)}">${esc(t)}</button>`).join("")}</div><select class="select" name="source"><option value="ai" selected>Generate with AI</option><option value="blank">Start with a blank framework</option>${templates}</select><label class="label" for="newRoleManages">Does this role manage people?</label><select class="select" id="newRoleManages" name="manages"><option value="auto" selected>Work it out from the title</option><option value="yes">Yes: it has a team of direct reports</option><option value="no">No: it manages partners, accounts or projects, not people</option></select><label class="label ai-context-label" for="newRoleContext">Optional role details</label><textarea class="text role-context" id="newRoleContext" name="context" rows="3" maxlength="3000" placeholder="Add scope, level, team, products, outcomes, or anything else that makes this role unique."></textarea><button class="btn primary" type="submit">Generate board</button><button type="button" class="btn" data-cancel-new>Cancel</button><p class="hint">AI generation is selected by default. The job title and optional role details are sent to Cloudflare Workers AI; existing boards, scores, and reflections are not. Review and edit the generated draft.</p></form>`;
}
function refineRoleForm(b) {
  const refinedName = `${b.role} (refined)`.slice(0, 160);
  return `<form class="detail inline-form" id="refineRoleForm"><label class="label" for="refinedBoardName">Name for the refined copy</label><input class="text" id="refinedBoardName" name="boardName" required maxlength="160" value="${esc(refinedName)}"><label class="label ai-context-label" for="refineRoleContext">Role details to use</label><textarea class="text role-context" id="refineRoleContext" name="context" rows="4" maxlength="3000" placeholder="Add scope, level, team, products, outcomes, or other specifics.">${esc(b.aiContext || "")}</textarea><label class="label" for="refineFeedback">What should change? (optional)</label><textarea class="text" id="refineFeedback" name="feedback" rows="3" maxlength="600" placeholder="e.g. Add more on partner enablement, merge the two reporting areas, drop the finance header"></textarea><p class="hint">Hive starts from your current board and applies your changes. It creates a separate board, so your current framework stays unchanged. Scores and notes on focus areas that stay the same are copied across.</p><button class="btn primary" type="submit">Generate refined copy</button><button type="button" class="btn" data-cancel-refine>Cancel</button></form>`;
}
function hexColors(index, total) {
  const hue = Math.round((20 + index * 360 / Math.max(total, 1)) % 360);
  return `--hxb:hsl(${hue} 50% 68%);--hxf:hsl(${hue} 75% 90%);--hxc:hsl(${hue} 45% 24%)`;
}
// Honeycomb: rows alternate k and k-1 hexagons, each row nestled into the one above.
// The "Add a header" hexagon takes the last slot of the top row; headers fill the rest in order.
function honeycombMarkup(b, readonly) {
  const vw = document.documentElement.clientWidth || window.innerWidth || 900;
  const available = root.clientWidth || vw;
  const cw = Math.max(240, Math.min(1100, available));
  const gap = 16;
  const maxK = cw < 560 ? 2 : cw < 900 ? 3 : 4;
  const tiles = [...b.groups.map((g, i) => ({ g, i })), ...(readonly ? [] : [{ add: true, i: b.groups.length }])];
  const total = tiles.length;
  const rowsFor = k => { let cap = 0, r = 0; while (cap < total) { cap += r % 2 === 0 ? k : k - 1; r++; } return { rows: r, waste: cap - total }; };
  let n = maxK, best = null;
  for (let k = Math.min(3, maxK); k <= maxK; k++) { const f = rowsFor(k); const score = f.waste * 2 + f.rows; if (best === null || score < best) { best = score; n = k; } }
  const W = Math.min(170, Math.floor((cw - (2 * n - 1) * gap / 2) / (1.5 * n + .25)));
  const H = Math.round(W * .866);
  const step = .75 * W + gap / 2;
  const pitch = H / 2 + gap / 2;
  const rows = rowsFor(n).rows;
  const width = (2 * n - 1) * step + W;
  const height = (rows - 1) * pitch + H;
  const fontSize = Math.max(10, Math.round(W / 11.5));
  if (!readonly) { const addTile = tiles.pop(); tiles.splice(Math.min(n - 1, tiles.length), 0, addTile); }
  let r = 0, c = 0;
  for (const t of tiles) { if (c >= (r % 2 === 0 ? n : n - 1)) { r++; c = 0; } t.r = r; t.j = c; c++; }
  const buttons = tiles.map(t => {
    const pos = `left:${Math.round((2 * t.j + (t.r % 2)) * step)}px;top:${Math.round(t.r * pitch)}px;width:${W}px;height:${H}px`;
    if (t.add) return `<button class="hx addtile" data-add-header aria-label="Add a header" data-style="${pos}"><span><span class="addlabel"><span class="plus">＋</span><span>Add a header</span></span></span></button>`;
    if (readonly) return `<div class="hx" data-style="${pos};${hexColors(t.i, b.groups.length)}"><span>${esc(t.g.title)}<small>${t.g.activities.length} focus area${t.g.activities.length === 1 ? "" : "s"}</small></span></div>`;
    return `<button class="hx" data-open-group="${esc(t.g.id)}" data-style="${pos};${hexColors(t.i, b.groups.length)}"><span>${esc(t.g.title)}<small>${t.g.activities.length} focus area${t.g.activities.length === 1 ? "" : "s"}</small></span></button>`;
  }).join("");
  return `<div class="hc${readonly ? " ro" : ""}" data-style="width:${Math.round(width)}px;height:${Math.round(height)}px;--hxs:${fontSize}px">${buttons}</div>`;
}
let resizeTimer;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (!document.querySelector(".hc")) return;
    const active = document.activeElement;
    if (active && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)) return;
    render();
  }, 200);
});
function overview(b) {
  if (!b) return `<div class="empty">No role map yet. Choose <b>New role map</b> to create one.</div>`;
  if (screen === "detail") return detail(b);
  return `<section><div class="section-head"><div><h2>${esc(b.role)}</h2><p>Core areas of focus · select a header to open and edit its focus areas.</p></div>${boardTools(b)}</div>${b.basedOn ? `<p class="gen-note">Adapted from ${esc(b.basedOn.role)} by ${esc(b.basedOn.author)}</p>` : ""}${lastGenerationNote && lastGenerationBoardId === b.id ? `<p class="gen-note">${esc(lastGenerationNote)}</p>` : ""}${refineFormOpen ? refineRoleForm(b) : ""}${shareOpen ? shareForm(b) : ""}${personShareOpen ? personShareForm(b) : ""}${honeycombMarkup(b)}</section>`;
}
function detail(b) {
  const group = b.groups.find(g => g.id === activeGroupId);
  if (!group) { screen = "overview"; return overview(b); }
  for (const id of [...selectedAreas]) if (!group.activities.some(x => x.id === id)) selectedAreas.delete(id);
  if (pendingDelete?.type === "group" && pendingDelete.id !== group.id) pendingDelete = null;
  const areas = group.activities.map(a => `<article class="activity${selectedAreas.has(a.id) ? " selected" : ""}"><div class="area-bar"><span class="drag-handle" draggable="true" data-drag-area="${esc(a.id)}" title="Drag onto a header below to move this focus area">⠿</span><label class="area-pick"><input type="checkbox" data-pick-area="${esc(a.id)}" ${selectedAreas.has(a.id) ? "checked" : ""}> Select to move</label>${hasAssessment(a) ? `<span class="assessed" title="You have a score or notes for this focus area">✓ assessed</span>` : ""}</div><textarea class="text activity-title" data-area-title="${esc(a.id)}" rows="2" aria-label="Focus area name">${esc(a.title)}</textarea><div class="activity-tools"><select class="select" data-move-area="${esc(a.id)}" aria-label="Move focus area"><option value="${esc(group.id)}" selected>In this header</option>${b.groups.filter(g => g.id !== group.id).map(g => `<option value="${esc(g.id)}">${esc(g.title)}</option>`).join("")}<option value="loose">Unsorted</option></select><button class="btn" data-save-area="${esc(a.id)}">Save</button><button class="btn danger" data-delete-area="${esc(a.id)}" aria-label="Delete focus area">Delete</button></div></article>`).join("");
  return `<section class="detail"><div class="detail-head"><button class="back" data-back>← All role areas</button><input class="text" id="headerTitle" value="${esc(group.title)}" aria-label="Header name"><button class="btn" data-save-header>Save header</button><button class="btn danger" type="button" data-delete-header>Delete header</button></div>${deleteBanner(b, group)}<p class="hint">Focus areas describe the work that sits beneath this core area.</p>${moveStrip(b, group)}<div class="activity-grid">${areas || `<div class="empty">No focus areas yet.</div>`}</div><form class="inline-form" id="addAreaForm"><input class="text" name="title" placeholder="Add a focus area" required maxlength="240"><button class="btn primary">Add focus area</button></form></section>`;
}
function tableView(b) {
  if (!b?.groups.length) return `<div class="empty">Add headers to see the framework table.</div>`;
  return `<div class="section-head"><p class="hint">Traditional table view of the same framework.</p><div class="actions"><button class="btn" data-export="table">⇩ Export / print</button></div></div><div class="table-wrap"><table class="matrix"><thead><tr>${b.groups.map((g, i) => `<th class="mx-col" data-style="${hexColors(i, b.groups.length)}">${esc(g.title)}</th>`).join("")}</tr></thead><tbody><tr>${b.groups.map((g, i) => `<td class="mx-col" data-style="${hexColors(i, b.groups.length)}">${g.activities.map(a => `<div class="cell">${esc(a.title)}</div>`).join("") || `<span class="hint">No focus areas</span>`}</td>`).join("")}</tr></tbody></table></div>`;
}
function assessmentView(b) {
  if (!b) return `<div class="empty">Choose or create a role map to begin your assessment.</div>`;
  skAutoLink(b);
  const sections = [
    ...(b.groups || []).map(group => ({ id: group.id, title: group.title, items: group.activities.map(item => ({ ...item, groupTitle: group.title })) })),
    ...((b.loose || []).length ? [{ id: "__unsorted", title: "Unsorted", items: b.loose.map(item => ({ ...item, groupTitle: "Unsorted" })) }] : []),
    ...((b.skills?.items || []).length ? [{ id: "__skills", title: "Top 10 skills", items: b.skills.items.map(item => ({ ...item, groupTitle: "Top 10 skills" })) }] : [])
  ];
  if (!sections.length) return `<div class="empty"><h2>Build your framework first</h2><p>Add headers and focus areas on the Framework map.</p><button class="btn primary" data-view="framework">Go to framework map</button></div>`;
  assessmentStepIndex = Math.max(0, Math.min(assessmentStepIndex, sections.length - 1));
  const step = sections[assessmentStepIndex];
  const cards = step.items.map(a => `<article class="assessment-card" data-assessment-card="${esc(a.id)}"><div class="eyebrow">${esc(a.groupTitle)}</div><h3>${esc(a.title)}</h3>${a.description ? `<p class="hint">${esc(a.description)}</p>` : ""}<div class="score-row"><span>Competence</span>${[1,2,3,4,5].map(n => `<button type="button" class="score ${Number(a.notes?.score) === n ? "selected" : ""}" data-score="${n}" data-area="${esc(a.id)}" aria-label="Score ${n}">${n}</button>`).join("")}<span class="score-key">1 = new · 3 = practiced · 5 = expert</span></div><div class="fields"><div class="field"><label>Where am I today?</label><textarea data-note="today" data-area="${esc(a.id)}" placeholder="Current experience, confidence, or ownership">${esc(a.notes?.today || "")}</textarea></div><div class="field"><label>What outcomes and successes can I point to?</label><textarea data-note="done" data-area="${esc(a.id)}" placeholder="Specific results, examples of success, and the impact you had">${esc(a.notes?.done || "")}</textarea></div><div class="field"><label>What gap do I have left to fill?</label><textarea data-note="gap" data-area="${esc(a.id)}" placeholder="Skills, exposure, or experience to build">${esc(a.notes?.gap || "")}</textarea></div></div></article>`).join("");
  return `<div class="section-head"><div><div class="eyebrow">Self-assessment · section ${assessmentStepIndex + 1} of ${sections.length}</div><h2>${esc(step.title)}</h2><p>Your scores and reflections are private. Scores and notes are kept as you go, and when you move between sections.</p></div><div class="actions"><button class="btn" data-export="assessment">⇩ Export full report</button></div></div><nav class="assessment-sections" aria-label="Assessment sections">${sections.map((section, index) => `<button type="button" class="assessment-section-tab ${index === assessmentStepIndex ? "active" : ""}" data-assessment-step="${index}" aria-current="${index === assessmentStepIndex ? "step" : "false"}"><span>${String(index + 1).padStart(2, "0")}</span><b>${esc(section.title)}</b><small>${section.items.length} item${section.items.length === 1 ? "" : "s"}</small></button>`).join("")}</nav>${step.items.length ? `<div class="assessment-list">${cards}</div>` : `<div class="empty">No focus areas in this section yet.</div>`}<div class="assessment-step-actions"><button type="button" class="btn" data-assessment-step="${assessmentStepIndex - 1}" ${assessmentStepIndex === 0 ? "disabled" : ""}>← Previous section</button><span class="hint">Section ${assessmentStepIndex + 1} of ${sections.length}</span>${assessmentStepIndex < sections.length - 1 ? `<button type="button" class="btn primary" data-assessment-step="${assessmentStepIndex + 1}">Next section →</button>` : `<span class="hint final-step">Final section</span>`}</div>`;
}
function reviewView(b) {
  skAutoLink(b);
  if (pdBoardId !== b.id && !pdLoading) pdLoad(b.id);
  const items = allItems(b);
  const rated = items.filter(a => Number(a.notes?.score) >= 1 && Number(a.notes?.score) <= 5);
  const strengths = [...rated].filter(a => Number(a.notes.score) >= 4).length;
  const growth = [...rated].filter(a => Number(a.notes.score) <= 2).length;
  const avg = rated.length ? (rated.reduce((sum, a) => sum + Number(a.notes.score), 0) / rated.length).toFixed(1) : "—";
  const summary = `<div class="review-top"><div><div class="eyebrow">Assessment review</div><h2>Strengths and growth areas</h2><p class="hint">${window.matchMedia("(pointer: coarse)").matches ? "Tap" : "Double-click"} a level cell in the heatmap to update its score.</p></div><div class="hint">${rated.length} rated · ${strengths} strengths · ${growth} growth areas · ${avg}/5 average</div><div class="actions"><button class="btn" data-export="heatmap">⇩ Export heatmap</button><button class="btn primary" data-export="full">⇩ Full report</button></div></div>`;
  if (!items.length) return `${summary}<div class="empty">Add focus areas and score them on the Self-assessment tab.</div>`;
  if (reviewMode === "topbottom") {
    const card = (a, i) => `<div class="rank-item"><span>${i + 1}. ${esc(a.title)} <small>· ${esc(a.groupTitle)}</small></span><b class="${scoreClass(a.notes.score)}">${Number(a.notes.score)}/5</b></div>`;
    return `${summary}<div class="topbottom"><section class="rank"><h3>Top strengths</h3>${[...rated].sort((a,b) => Number(b.notes.score)-Number(a.notes.score)).slice(0,5).map(card).join("") || `<p class="hint">No scores yet.</p>`}</section><section class="rank"><h3>Growth priorities</h3>${[...rated].sort((a,b) => Number(a.notes.score)-Number(b.notes.score)).slice(0,5).map(card).join("") || `<p class="hint">No scores yet.</p>`}</section></div>${pdReviewSection(b)}`;
  }
  return `${summary}<div class="segmented"><button class="active" data-review-mode="heatmap">Full heatmap</button><button data-review-mode="topbottom">Top 5 / bottom 5</button></div>${heatmapMarkup(b)}${pdReviewSection(b)}`;
}
function heroMarkup(mode) {
  const welcome = mode === "welcome";
  const steps = [
    ["1", "Map the role", "Turn a job title into a honeycomb of core areas and focus areas. Let AI draft it, or build it by hand."],
    ["2", "Assess yourself", "Score each focus area from 1 to 5 and add private notes on where you are today and what to build next."],
    ["3", "Review and share", "See your strengths and growth areas, export a report, and share boards or borrow ones colleagues have built."]
  ];
  return `<div class="welcome-intro hero"><div class="hero-logo">${hiveLogo()}</div><div class="hero-name">Hive</div><div class="eyebrow hero-tagline">Understand the role. Assess yourself. Grow.</div><h1>${welcome ? "Welcome to Hive" : "Start your first board"}</h1><p class="hero-lead">Hive helps you understand what a role really involves and where you stand in it. Map the work, rate your own strengths, and plan where to grow.</p><div class="hero-steps">${steps.map(([n, title, text]) => `<div class="hero-step"><span class="hero-num">${n}</span><h3>${title}</h3><p>${text}</p></div>`).join("")}</div><div class="welcome-actions"><button type="button" class="btn primary big" ${welcome ? "data-welcome-create" : "data-empty-create"}>＋ Create my first board</button><button type="button" class="btn big" data-demo-board>Show demo board</button><button type="button" class="btn big" data-welcome-browse>Browse public boards</button></div>${welcome ? `<p class="hero-alt"><button type="button" class="linklike" data-welcome-continue>Or continue with a starter board</button></p>` : ""}<p class="welcome-privacy">Your boards, scores and reflections are visible only to you. Nothing is shared unless you choose to publish a board.</p></div>`;
}
function welcomeView() {
  const starterIds = new Set(["partner-director", "marketing-director"]);
  const cards = state.boards.map(item => {
    const creator = starterIds.has(item.id) ? "Hive team · starter template" : "You";
    const groups = (item.groups || []).map(group => `<section class="welcome-preview-group"><h4>${esc(group.title)}</h4>${group.activities?.length ? `<ul>${group.activities.map(area => `<li>${esc(area.title)}</li>`).join("")}</ul>` : `<p class="hint">No focus areas yet.</p>`}</section>`).join("");
    const unsorted = item.loose?.length ? `<section class="welcome-preview-group"><h4>Unsorted</h4><ul>${item.loose.map(area => `<li>${esc(area.title)}</li>`).join("")}</ul></section>` : "";
    return `<article class="welcome-board-card"><div class="welcome-board-heading"><div><div class="eyebrow">Role framework</div><h3>${esc(item.role || "Untitled role")}</h3><p class="hint">Created by ${esc(creator)} · ${(item.groups || []).length} headers · ${allAreas(item).length} focus areas</p></div><div class="welcome-board-actions"><button type="button" class="btn" data-welcome-preview="${esc(item.id)}" aria-expanded="false">Preview board</button><button type="button" class="btn primary" data-welcome-use="${esc(item.id)}">Use this board</button></div></div><div class="welcome-preview-content" id="welcome-preview-${esc(item.id)}" hidden><p class="hint">Framework structure only — scores and reflections are never shown in previews.</p><div class="welcome-preview-groups">${groups}${unsorted}</div></div></article>`;
  }).join("");
  return `<section class="welcome">${heroMarkup("welcome")}${offerBanner()}${cards ? `<div class="welcome-catalog"><div class="section-head"><div><div class="eyebrow">Your role maps</div><h2>Preview a role map</h2><p>See the headers and focus areas before choosing one.</p></div></div>${cards}</div>` : ""}</section>`;
}
async function finishWelcome(boardId = null, openCreate = false) {
  const selectedBoardId = state.boards.some(item => item.id === boardId) ? boardId : state.selectedBoardId;
  try {
    const result = await api("/api/state", { method: "PUT", body: JSON.stringify({ ...state, welcomeComplete: true, selectedBoardId }) });
    state = result.state;
    newFormOpen = openCreate;
    view = "framework"; screen = "overview";
    render();
    if (openCreate) document.querySelector('#newRoleForm [name="role"]')?.focus();
  } catch (error) { showToast(error.message); }
}
// ---- Page routing -------------------------------------------------------------------------
// Each tab and sub-page has its own URL so the browser's back/forward buttons and bookmarks work.
//   /framework            Framework map           /framework/<headerId>  one header's focus areas
//   /table                Table view
//   /assessment/<step>    Self-assessment, 1-based step
//   /review               Heatmap                 /review/top-bottom     Top 5 / bottom 5
//   /admin                Admin console (admins only): /admin, /admin/users, /admin/boards
// ?board=<id> records which role map is open.
const VIEWS = ["hive", "feedback", "give", "evaluation", "invite", "framework", "table", "skills", "assessment", "review", "cloudflare", "periodic", "skillstable", "public", "groups", "feed", "team", "strategy", "flight", "pathways", "watching", "recruit", "company", "profile", "admin"];
var FP_NAME_T = "Flight Path";
const TITLES = { hive: "My Hive", watching: "Watching", invite: "Invite people", feedback: "Feedback", evaluation: "Hive Evaluation", give: "Give feedback", framework: "Framework map", table: "Table view", skills: "Top 10 skills", assessment: "Self-assessment", review: "Review", cloudflare: "Cloudflare review", periodic: "Skills table", skillstable: "Skills table", public: "Public boards", team: "My Team", recruit: "Recruit", strategy: "Strategy", flight: FP_NAME_T, pathways: "Pathways", company: "Company", groups: "Hive Groups", feed: "Latest activity", profile: "Profile", admin: "Admin console" };
let replaceNextNavigation = true;
function currentPath() {
  if (view === "give") return "/give/" + encodeURIComponent(giveId);
  let path = "/" + view;
  if (view === "framework" && screen === "detail" && activeGroupId) path += "/" + encodeURIComponent(activeGroupId);
  else if (view === "assessment") path += "/" + (assessmentStepIndex + 1);
  else if (view === "review" && reviewMode === "topbottom") path += "/top-bottom";
  else if (view === "public" && publicOpen) path += "/" + encodeURIComponent(publicOpen.id);
  else if (view === "recruit" && rPlan && rSaved) path += "/" + encodeURIComponent(rPlan.id) + "/" + rStep;
  else if (view === "team" && teamOpen) path += "/" + encodeURIComponent(teamOpen.team.id) + "/" + teamTab + (teamTab === "people" && teamPerson ? "/" + encodeURIComponent(teamPerson) + "/" + teamPTab : "");
  else if (view === "flight") path += fpPath();
  else if (view === "pathways") path += pwPath();
  else if (view === "watching" && wtOpen) path += wtOpen.mentor ? "/mentor/" + encodeURIComponent(wtOpen.owner) + "/" + encodeURIComponent(wtOpen.boardId) : "/" + encodeURIComponent(wtOpen.teamId) + "/" + encodeURIComponent(wtOpen.member);
  else if (view === "strategy" && stOpenShared) path += "/shared/" + encodeURIComponent(stOpenShared.strategy.id);
  else if (view === "strategy" && stRec) path += "/" + stStep;
  else if (view === "groups" && groupOpen) path += "/" + encodeURIComponent(groupOpen.id) + (postOpen ? "/" + encodeURIComponent(postOpen.id) : "");
  else if (view === "admin" && adminTab !== "usage") path += "/" + adminTab;
  const boardId = state?.selectedBoardId;
  return path + (boardId ? "?board=" + encodeURIComponent(boardId) : "");
}
function syncUrl() {
  if (state?.welcomeComplete === false) return;
  const target = currentPath();
  if (target !== location.pathname + location.search) {
    if (replaceNextNavigation) history.replaceState(null, "", target); else history.pushState(null, "", target);
  }
  replaceNextNavigation = false;
  const b = board();
  document.title = `Hive · ${TITLES[view] || "Role frameworks"}${b?.role ? " · " + b.role : ""}`;
}
async function applyLocation() {
  const parts = location.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const wanted = parts[0] || "hive";
  const boardId = new URLSearchParams(location.search).get("board");
  if (boardId && state.boards.some(x => x.id === boardId)) state.selectedBoardId = boardId;
  newFormOpen = refineFormOpen = renameBoardOpen = deleteBoardConfirmOpen = newHeaderOpen = false;
  view = VIEWS.includes(wanted) && (wanted !== "admin" || viewer?.isAdmin) ? wanted : "hive";
  { const iv = new URLSearchParams(location.search).get("invite"); if (iv) { inviteRef = iv; try { inviteInfo = await api("/api/invite/" + encodeURIComponent(iv)); } catch { inviteInfo = null; } } }
  if (view === "invite") { invData = null; invResults = null; }
  if (view === "watching") { wtOpen = null; fbPanelKey = ""; await loadWatching(); if (parts[1] === "mentor" && parts[2] && parts[3]) await wtOpenMentor(parts[2], parts[3]); else if (parts[1] && parts[2]) await wtOpenPerson(parts[1], parts[2]); }
  if (view === "give") await loadGive(parts[1]);
  if (view === "evaluation") { evKey = ""; evData = null; evArm = false; const sp = new URLSearchParams(location.search); if (sp.get("evError")) showToast(sp.get("evError")); else if (sp.get("connected")) showToast("Google connected. Choose how far back to look, then run your evaluation."); }
  if (view === "feedback" || view === "hive") { fbPanelKey = ""; hiveData = null; fbMember = ""; }
  screen = "overview"; activeGroupId = null;
  const b = board();
  if (view === "framework" && parts[1] && b?.groups.some(g => g.id === parts[1])) { screen = "detail"; activeGroupId = parts[1]; }
  if (view === "assessment") { const step = parseInt(parts[1], 10); assessmentStepIndex = Number.isInteger(step) && step > 0 ? step - 1 : 0; }
  if (view === "review") reviewMode = parts[1] === "top-bottom" ? "topbottom" : "heatmap";
  shareOpen = false; publicOpen = null;
  if (view === "public") { await loadPublic(); if (parts[1]) await openPublic(parts[1]); }
  if (view === "groups") { groupOpen = postOpen = null; await loadGroups(); if (parts[1]) { await openGroup(parts[1]); if (groupOpen && parts[2]) await openPost(parts[1], parts[2]); } }
  if (view === "feed") await loadFeed();
  if (view === "skillstable") await loadSkillsCommunity();
  if (view === "recruit") { rPlan = null; rSaved = false; await loadRPlans(); if (features.recruit && parts[1]) await openRPlan(parts[1], parts[2]); }
  if (view === "team") { teamOpen = null; await loadTeams(); if (features.team && parts[1]) teamPerson = ""; await openTeam(parts[1], parts[2], parts[3], parts[4]); }
  if (view === "pathways") { pwBoard = null; pwNew = false; await loadPathways(); if (parts[1]) await pwOpenBoard(parts[1]); }
  if (view === "flight") { fpTab = parts[1] === "library" ? "library" : "mine"; fpBoard = fpLibOpen = null; fpNew = false; await loadFlight(); if (fpTab === "library") { await loadFpLib(); if (parts[2]) await fpOpenLib(parts[2]); } else if (parts[1] === "b" && parts[2]) await fpOpenBoard(parts[2]); }
  if (view === "strategy") { await loadStrategy(); if (parts[1] === "shared" && parts[2]) await stOpenSharedFn(decodeURIComponent(parts[2])); else if (stRec && ST_STEPS_UI.some(x => x[0] === parts[1])) stStep = parts[1]; }
  if (view === "company" && company?.canEdit) await loadCompany();
  if (view === "admin") { adminTab = ["users", "boards", "licences", "companies"].includes(parts[1]) ? parts[1] : "usage"; adminEdit = adminUserEdit = null; await loadAdmin(); }
}
window.addEventListener("popstate", async () => { await applyLocation(); replaceNextNavigation = true; render(); });
function render() {
  if (!profile) { root.innerHTML = `${brandBar()}${view === "give" ? giveBanner() : ""}${view !== "give" && inviteInfo ? inviteBanner() : ""}${profileForm(true)}`; return; }
  if (view === "give") { root.innerHTML = `${brandBar()}${giveView()}`; bind(); syncUrl(); growAll?.(); return; }
  if (assignments.length) { root.innerHTML = `${brandBar()}${assignmentView()}`; bind(); return; }
  if (state.welcomeComplete === false) {
    root.innerHTML = `${brandBar()}${welcomeView()}`;
    bind();
    return;
  }
  if (view === "invite") {
    root.innerHTML = `${brandBar()}${inviteHeader()}${invitePanel()}<p class="foot">Invitations are emails from you. People you invite create their own profile and keep their own role maps private.</p>`;
    bind();
    syncUrl();
    return;
  }
  if (view === "profile") {
    root.innerHTML = `${brandBar()}${profileForm(false)}`;
    bind();
    syncUrl();
    return;
  }
  if (view === "admin" && viewer?.isAdmin) {
    root.innerHTML = `${brandBar()}${adminConsole()}`;
    bind();
    syncUrl();
    return;
  }
  if (view === "company") {
    root.innerHTML = `${brandBar()}${companyView()}`;
    bind();
    syncUrl();
    return;
  }
  if (view === "hive") {
    root.innerHTML = `${brandBar()}${hiveHeader()}${hiveView()}<p class="foot">Everything here is private to you unless you choose to share it.</p>`;
    bind();
    syncUrl();
    return;
  }
  if (view === "watching") {
    root.innerHTML = `${brandBar()}${wtHeader()}${watchingView()}<p class="foot">You can see this person's feedback and review and add your own report. Everything else stays with their manager.</p>`;
    bind();
    syncUrl();
    return;
  }
  if (view === "recruit") {
    root.innerHTML = `${brandBar()}${recruitHeader()}${recruitView()}<p class="foot">Interview plans are private to you. Questions are AI-drafted: review them before use.</p>`;
    bind();
    syncUrl();
    return;
  }
  if (view === "pathways") {
    root.innerHTML = `${brandBar()}${pwHeader()}${pathwaysView()}<p class="foot">Pathways are private to you. AI maps are a starting point: check them against your own situation before you rely on them.</p>`;
    bind();
    syncUrl();
    return;
  }
  if (view === "flight") {
    root.innerHTML = `${brandBar()}${fpHeader()}${flightView()}<p class="foot">Boards are private to you unless you share one. AI drafts are a starting point: edit before you rely on them.</p>`;
    bind();
    syncUrl();
    fpGrow();
    return;
  }
  if (view === "strategy") {
    root.innerHTML = `${brandBar()}${strategyHeader()}${strategyView()}<p class="foot">Strategies are private to you unless you share them. AI drafts are a starting point: edit before you use them.</p>`;
    bind();
    syncUrl();
    return;
  }
  if (view === "team") {
    root.innerHTML = `${brandBar()}${teamHeader()}${teamView()}<p class="foot">Teams only ever see 1–5 self-ratings that people choose to share. Reflection notes stay private.</p>`;
    bind();
    syncUrl();
    return;
  }
  if (["public", "groups", "feed", "skillstable"].includes(view)) {
    root.innerHTML = `${brandBar()}${hubHeader()}${hubTabs()}${view === "public" ? publicView() : view === "groups" ? groupsView() : view === "skillstable" ? skillsCommunityView() : feedView()}<p class="foot">Community pages show usernames and the public boards people choose to share. Your scores and reflections stay private.</p>`;
    bind();
    syncUrl();
    return;
  }
  const b = board();
  if (["framework", "table", "skills", "assessment", "review", "cloudflare", "periodic", "feedback", "evaluation"].includes(view)) lastPersonalView = view;
  const needsBoard = !b && ["framework", "table", "assessment", "review", "cloudflare", "periodic", "feedback", "evaluation"].includes(view);
  root.innerHTML = newFormOpen && view !== "profile" ? `${brandBar()}${newRoleHeader()}${newRoleForm()}<div id="similarBoards" class="similar" aria-live="polite"></div>` : `${brandBar()}${header()}${tabs()}${offerBanner()}${(view === "framework" || view === "assessment") && b ? assignedBanner(b) : ""}${view === "framework" && b ? groupOfferBanner(b) : ""}${view === "profile" ? profileForm(false) : needsBoard ? (newFormOpen ? "" : heroMarkup("empty")) : view === "framework" ? overview(b) : view === "table" ? tableView(b) : view === "skills" ? skillsView(b) : view === "assessment" ? assessmentView(b) : view === "review" ? reviewView(b) : view === "cloudflare" ? cloudflareView(b) : view === "periodic" ? periodicView(b) : view === "feedback" ? feedbackView(b) : view === "evaluation" ? evaluationView(b) : ""}<p class="foot">Your saved board and self-assessment are stored separately from other users’ data.</p>`;
  bind();
  syncUrl();
}
function cloneBoard(source, role) {
  const copy = structuredClone(source);
  copy.id = makeId(); copy.role = role; delete copy.assignedTeam;
  copy.groups = copy.groups.map(g => { const groupId = makeId(); return { id: groupId, title: g.title, activities: g.activities.map(a => ({ id: makeId(), title: a.title, group: groupId, notes: {} })) }; });
  copy.loose = (copy.loose || []).map(a => ({ id: makeId(), title: a.title, group: null, notes: {} }));
  if (copy.skills?.items) copy.skills = { ...copy.skills, items: copy.skills.items.map(s => ({ id: makeId(), title: s.title, description: s.description, category: s.category, notes: {} })) };
  return copy;
}
function findArea(id) { return allAreas(board()).find(a => a.id === id); }
function moveArea(area, to) {
  const b = board();
  for (const g of b.groups) g.activities = g.activities.filter(a => a.id !== area.id);
  b.loose = b.loose.filter(a => a.id !== area.id);
  area.group = to === "loose" ? null : to;
  if (area.group) b.groups.find(g => g.id === area.group)?.activities.push(area); else b.loose.push(area);
}
async function generateAndSaveBoard(role, context, boardName = role, manages = "auto", rev = null) {
  const aiContext = String(context || "").trim();
  const revising = !!(rev && rev.feedback && rev.prev);
  const result = await api("/api/generate-board", { method: "POST", body: JSON.stringify({ role, context: aiContext, manages, ...(revising ? { feedback: rev.feedback, current: rev.prev.groups.map(g => ({ title: g.title, activities: g.activities.map(x => x.title) })) } : {}) }) });
  const oldNotes = new Map();
  if (revising) rev.prev.groups.forEach(g => g.activities.forEach(x => { if (x.notes && Object.keys(x.notes).length) oldNotes.set(String(x.title).trim().toLowerCase(), x.notes); }));
  const generated = result.board;
  const by = result.generatedBy;
  const failed = Array.isArray(result.attempts) ? result.attempts : [];
  lastGenerationNote = (by ? `Generated with ${by.route === "workers-ai" ? "Workers AI" : "Claude" + (by.route === "binding" ? " via AI Gateway" : " via Anthropic API")} · ${by.model}${by.reviewed ? " · reviewed for gaps" : ""}` : "") + (failed.length ? ` — not used: ${failed.map(f => `${f.label}: ${f.message}`).join(" | ")}` : "");
  const next = {
    id: makeId(), role: boardName.trim() || role, aiContext,
    groups: generated.groups.map(g => { const groupId = makeId(); return { id: groupId, title: g.title, activities: g.activities.map(area => ({ id: makeId(), title: area.title, group: groupId, notes: oldNotes.has(String(area.title).trim().toLowerCase()) ? { ...oldNotes.get(String(area.title).trim().toLowerCase()) } : {} })) }; }),
    loose: []
  };
  if (typeof result.managesPeople === "boolean") next.managesPeople = result.managesPeople;
  lastGenerationBoardId = next.id;
  const candidate = { ...state, boards: [...state.boards, next], selectedBoardId: next.id };
  const saved = await api("/api/state", { method: "PUT", body: JSON.stringify(candidate) });
  state = saved.state;
  offerGroups(next);
  return next;
}
// The page's Content-Security-Policy forbids inline style attributes, so layout styles are
// carried in data-style attributes and applied through the CSSOM, which CSP allows.
function applyLayoutStyles() {
  document.querySelectorAll("[data-style]").forEach(el => { el.style.cssText = el.dataset.style; });
}
async function bind() {
  applyLayoutStyles();
  if (state.welcomeComplete === false) {
    document.querySelectorAll("[data-welcome-preview]").forEach(el => el.addEventListener("click", () => {
      const panel = document.getElementById(`welcome-preview-${el.dataset.welcomePreview}`);
      if (!panel) return;
      panel.hidden = !panel.hidden;
      el.textContent = panel.hidden ? "Preview board" : "Hide preview";
      el.setAttribute("aria-expanded", String(!panel.hidden));
    }));
    document.querySelectorAll("[data-welcome-use]").forEach(el => el.addEventListener("click", () => finishWelcome(el.dataset.welcomeUse)));
    document.querySelector("[data-welcome-create]")?.addEventListener("click", () => finishWelcome(null, true));
    document.querySelector("[data-welcome-continue]")?.addEventListener("click", () => finishWelcome());
    return;
  }
  document.querySelectorAll("[data-view]").forEach(el => el.addEventListener("click", async () => {
    view = el.dataset.view; screen = "overview";
    if (view === "assessment") assessmentStepIndex = 0;
    shareOpen = false; publicOpen = null; groupOpen = postOpen = null;
    if (view === "public") await loadPublic();
    if (view === "groups") await loadGroups();
    if (view === "feed") await loadFeed();
    if (view === "skillstable") await loadSkillsCommunity();
    if (view === "admin" && viewer.isAdmin) { adminTab = "usage"; adminEdit = adminUserEdit = null; adminFilter = ""; await loadAdmin(); }
    render();
  }));
  document.querySelector("#boardSelect")?.addEventListener("change", async e => { deleteBoardConfirmOpen = false; renameBoardOpen = false; assessmentStepIndex = 0; state.selectedBoardId = e.target.value; screen = "overview"; await save(); render(); });
  document.querySelector("#boardSearch")?.addEventListener("input", e => {
    searchTerm = e.target.value; const select = document.querySelector("#boardSelect");
    for (const option of select.options) option.hidden = !option.textContent.toLowerCase().includes(searchTerm.toLowerCase());
  });
  document.querySelectorAll("[data-assessment-step]").forEach(el => el.addEventListener("click", async () => { const next = Number(el.dataset.assessmentStep); if (Number.isInteger(next) && next >= 0) { if (captureNotes()) await save(); assessmentStepIndex = next; render(); } }));
  document.querySelector("[data-rename-toggle]")?.addEventListener("click", () => { renameBoardOpen = true; deleteBoardConfirmOpen = false; newFormOpen = false; refineFormOpen = false; render(); document.querySelector("#renamedBoardName")?.focus(); document.querySelector("#renamedBoardName")?.select(); });
  document.querySelector("[data-cancel-rename]")?.addEventListener("click", () => { renameBoardOpen = false; render(); });
  document.querySelector("#renameBoardForm")?.addEventListener("submit", async e => {
    e.preventDefault(); const name = String(new FormData(e.target).get("role") || "").trim(); if (!name) return;
    const candidate = { ...state, boards: state.boards.map(item => item.id === state.selectedBoardId ? { ...item, role: name } : item) };
    const saveButton = e.target.querySelector('[type="submit"]'); saveButton.disabled = true;
    try { const result = await api("/api/state", { method: "PUT", body: JSON.stringify(candidate) }); state = result.state; renameBoardOpen = false; showToast("Board renamed."); render(); }
    catch (error) { saveButton.disabled = false; showToast(error.message); }
  });
  document.querySelector("[data-delete-board]")?.addEventListener("click", () => { deleteBoardConfirmOpen = true; renameBoardOpen = false; newFormOpen = false; refineFormOpen = false; render(); document.querySelector("[data-confirm-delete-board]")?.focus(); });
  document.querySelector("[data-cancel-delete-board]")?.addEventListener("click", () => { deleteBoardConfirmOpen = false; render(); });
  document.querySelector("[data-confirm-delete-board]")?.addEventListener("click", async e => {
    const remaining = state.boards.filter(item => item.id !== state.selectedBoardId);
    const candidate = { ...state, boards: remaining, selectedBoardId: remaining[0]?.id || null };
    const deleteButton = e.currentTarget; deleteButton.disabled = true;
    try {
      const result = await api("/api/state", { method: "PUT", body: JSON.stringify(candidate) });
      state = result.state; deleteBoardConfirmOpen = false; activeGroupId = null; screen = "overview"; view = "framework"; searchTerm = "";
      showToast("Board deleted."); render();
    } catch (error) { deleteButton.disabled = false; showToast(error.message); }
  });
  document.querySelector("[data-new-role-toggle]")?.addEventListener("click", () => { newFormOpen = !newFormOpen; if (newFormOpen) { renameBoardOpen = false; deleteBoardConfirmOpen = false; refineFormOpen = false; } render(); window.scrollTo({ top: 0 }); document.querySelector('#newRoleForm [name="role"]')?.focus(); });
  document.querySelectorAll("[data-cancel-new]").forEach(el => el.addEventListener("click", () => { newFormOpen = false; render(); window.scrollTo({ top: 0 }); }));
  document.querySelector('#newRoleForm [name="source"]')?.addEventListener("change", e => {
    const submit = document.querySelector('#newRoleForm [type="submit"]');
    if (submit) submit.textContent = e.target.value === "ai" ? "Generate board" : "Create board";
  });
  document.querySelector("#newRoleForm")?.addEventListener("submit", async e => {
    e.preventDefault(); const form = new FormData(e.target); const role = String(form.get("role") || "").trim(); if (!role) return;
    const source = String(form.get("source")); const template = state.boards.find(x => x.id === source);
    const submit = e.target.querySelector('[type="submit"]');
    if (source === "ai") {
      submit.disabled = true; submit.textContent = "Generating…";
      try {
        await generateAndSaveBoard(role, String(form.get("context") || ""), role, String(form.get("manages") || "auto"));
        newFormOpen = false; screen = "overview"; view = "framework";
        showToast("Draft created. Review and edit the framework."); render();
      } catch (error) { submit.disabled = false; submit.textContent = "Generate board"; showToast(error.message); }
      return;
    }
    const next = template ? cloneBoard(template, role) : { id: makeId(), role, aiContext: "", groups: [], loose: [] };
    state.boards.push(next); state.selectedBoardId = next.id; newFormOpen = false; screen = "overview"; view = "framework"; await save(); render(); offerGroups(next);
  });
  document.querySelector("[data-refine-toggle]")?.addEventListener("click", () => { refineFormOpen = !refineFormOpen; if (refineFormOpen) { renameBoardOpen = false; deleteBoardConfirmOpen = false; newFormOpen = false; } render(); document.querySelector('#refineRoleForm [name="context"]')?.focus(); });
  document.querySelector("[data-cancel-refine]")?.addEventListener("click", () => { refineFormOpen = false; render(); });
  document.querySelector("#refineRoleForm")?.addEventListener("submit", async e => {
    e.preventDefault(); const form = new FormData(e.target); const boardName = String(form.get("boardName") || "").trim(); const context = String(form.get("context") || "");
    const role = board().role; if (!boardName || !role) return;
    const submit = e.target.querySelector('[type="submit"]'); submit.disabled = true; submit.textContent = "Regenerating…";
    try {
      await generateAndSaveBoard(role, context, boardName, board().managesPeople === true ? "yes" : board().managesPeople === false ? "no" : "auto", { feedback: String(form.get("feedback") || "").trim(), prev: board() });
      refineFormOpen = false; screen = "overview"; view = "framework";
      showToast("Refined copy created. Your original board is unchanged."); render();
    } catch (error) { submit.disabled = false; submit.textContent = "Generate refined copy"; showToast(error.message); }
  });
  document.querySelectorAll("[data-open-group]").forEach(el => el.addEventListener("click", () => { activeGroupId = el.dataset.openGroup; pendingDelete = null; selectedAreas.clear(); screen = "detail"; render(); }));
  document.querySelector("[data-back]")?.addEventListener("click", () => { screen = "overview"; render(); });
  document.querySelectorAll("[data-add-header]").forEach(el => el.addEventListener("click", () => { newHeaderOpen = true; render(); document.querySelector('#newHeaderForm [name="title"]')?.focus(); }));
  if (newHeaderOpen && view === "framework" && screen === "overview") {
    const form = document.createElement("form"); form.id = "newHeaderForm"; form.className = "detail inline-form"; form.innerHTML = '<input class="text" name="title" placeholder="Name this core area" required maxlength="180"><button class="btn primary">Add header</button><button class="btn" type="button" data-cancel-header>Cancel</button>';
    document.querySelector(".section-head")?.after(form); form.querySelector("[data-cancel-header]").onclick = () => { newHeaderOpen = false; render(); };
    form.onsubmit = async e => { e.preventDefault(); const title = String(new FormData(form).get("title") || "").trim(); if (!title) return; board().groups.push({ id: makeId(), title, activities: [] }); newHeaderOpen = false; await save(); render(); };
  }
  document.querySelector("[data-save-header]")?.addEventListener("click", async () => { const group = board().groups.find(g => g.id === activeGroupId); if (!group) return; group.title = document.querySelector("#headerTitle").value.trim() || group.title; await save(); render(); });
  document.querySelector("#addAreaForm")?.addEventListener("submit", async e => { e.preventDefault(); const title = String(new FormData(e.target).get("title") || "").trim(); if (!title) return; const group = board().groups.find(g => g.id === activeGroupId); group.activities.push({ id: makeId(), title, group: group.id, notes: {} }); await save(); render(); });
  document.querySelectorAll("[data-save-area]").forEach(el => el.addEventListener("click", async () => { const area = findArea(el.dataset.saveArea); const input = document.querySelector(`[data-area-title="${CSS.escape(el.dataset.saveArea)}"]`); if (area && input) area.title = input.value.trim() || area.title; await save(); render(); }));
  document.querySelectorAll("[data-delete-area]").forEach(el => el.addEventListener("click", () => requestDeleteArea(el.dataset.deleteArea)));
  document.querySelectorAll("[data-move-area]").forEach(el => el.addEventListener("change", async () => { const area = findArea(el.dataset.moveArea); if (area) moveArea(area, el.value); await save(); render(); }));
  document.querySelectorAll("[data-score][data-area]").forEach(el => el.addEventListener("click", async () => { captureNotes(); const area = findArea(el.dataset.area); if (!area) return; area.notes = { ...(area.notes || {}), score: el.dataset.score }; await save(); render(); }));
  document.querySelectorAll("[data-save-reflection]").forEach(el => el.addEventListener("click", async () => { const area = findArea(el.dataset.saveReflection); if (!area) return; const card = el.closest(".assessment-card"); area.notes = { ...(area.notes || {}), today: card.querySelector('[data-note="today"]').value, done: card.querySelector('[data-note="done"]').value, gap: card.querySelector('[data-note="gap"]').value }; await save(); }));
  document.querySelectorAll("[data-review-mode]").forEach(el => el.addEventListener("click", () => { reviewMode = el.dataset.reviewMode; render(); }));
  document.querySelectorAll("[data-heat-area]").forEach(el => { const setScore = async e => { e.preventDefault(); const area = findArea(el.dataset.heatArea); if (!area) return; area.notes = { ...(area.notes || {}), score: el.dataset.heatScore }; await save(); render(); }; el.addEventListener("dblclick", setScore); if (window.matchMedia("(pointer: coarse)").matches) el.addEventListener("click", setScore); });
}
let reviewMode = "heatmap";
let profile = null, countries = [];
let publicData = null, publicSort = "popular", publicMine = false, publicQuery = "", publicCategory = "", publicOpen = null, myPublished = {}, shareOpen = false, searchTimer;
const SUGGESTED_CATEGORIES = ["Engineering", "Product", "Design", "Marketing", "Sales", "Partnerships", "Customer Success", "Operations", "People & HR", "Finance", "Legal", "Security", "IT", "Data & Analytics", "Executive & Admin"];
let lastGenerationNote = "", lastGenerationBoardId = null;

// ---- Export: builds a print-ready report, then opens the browser print dialog (choose "Save as PDF") ----
const LEVELS = ["", "New", "Learning", "Practiced", "Proficient", "Expert"];
const hueFor = (i, total) => Math.round((20 + i * 360 / Math.max(total, 1)) % 360);
const scoreOf = a => Number(a?.notes?.score);
const isRated = a => scoreOf(a) >= 1 && scoreOf(a) <= 5;
function wrapWords(text, max) {
  const lines = []; let cur = "";
  for (const word of String(text).split(/\s+/)) {
    if (cur && (cur + " " + word).length > max) { lines.push(cur); cur = word; } else cur = cur ? cur + " " + word : word;
  }
  if (cur) lines.push(cur);
  return lines.slice(0, 4);
}
function mapSvg(b) {
  const total = b.groups.length;
  const n = total > 9 ? 4 : 3;
  const W = 190, H = Math.round(W * .866), gap = 12;
  const step = .75 * W + gap / 2, pitch = H / 2 + gap / 2;
  const pos = []; let r = 0, c = 0;
  for (let i = 0; i < total; i++) { if (c >= (r % 2 === 0 ? n : n - 1)) { r++; c = 0; } pos.push({ r, c }); c++; }
  const rows = (pos.length ? pos[pos.length - 1].r : 0) + 1;
  const width = Math.round((2 * n - 1) * step + W), height = Math.round((rows - 1) * pitch + H);
  const shape = [[.25 * W, 0], [.75 * W, 0], [W, H / 2], [.75 * W, H], [.25 * W, H], [0, H / 2]];
  const hexes = b.groups.map((g, i) => {
    const x = (2 * pos[i].c + (pos[i].r % 2)) * step, y = pos[i].r * pitch, hue = hueFor(i, total);
    const points = shape.map(([dx, dy]) => `${Math.round(x + dx)},${Math.round(y + dy)}`).join(" ");
    const lines = wrapWords(g.title, 16), lh = 19;
    const count = `${g.activities.length} focus area${g.activities.length === 1 ? "" : "s"}`;
    const top = y + H / 2 - ((lines.length + 1) * lh) / 2 + 14;
    const text = lines.map((t, k) => `<text x="${Math.round(x + W / 2)}" y="${Math.round(top + k * lh)}" text-anchor="middle" font-size="16" font-weight="700" fill="hsl(${hue} 45% 24%)">${esc(t)}</text>`).join("")
      + `<text x="${Math.round(x + W / 2)}" y="${Math.round(top + lines.length * lh)}" text-anchor="middle" font-size="12" fill="hsl(${hue} 45% 30%)">${esc(count)}</text>`;
    return `<polygon points="${points}" fill="hsl(${hue} 75% 90%)" stroke="hsl(${hue} 50% 68%)" stroke-width="3"/>${text}`;
  }).join("");
  return `<svg class="pr-map" viewBox="-8 -8 ${width + 16} ${height + 16}" role="img" aria-label="Framework map">${hexes}</svg>`;
}
const secMap = b => `<section class="pr-sec"><h2>Framework map</h2><p class="pr-sub">${esc(b.role)} · ${b.groups.length} core areas</p>${b.groups.length ? mapSvg(b) : `<p>No headers yet.</p>`}</section>`;
function secTable(b) {
  if (!b.groups.length) return `<section class="pr-sec pr-wide"><h2>Table view</h2><p>No headers yet.</p></section>`;
  return `<section class="pr-sec pr-wide"><h2>Table view</h2><p class="pr-sub">${esc(b.role)}</p><table class="pr-table"><thead><tr>${b.groups.map((g, i) => `<th class="pr-h${i % 6}">${esc(g.title)}</th>`).join("")}</tr></thead><tbody><tr>${b.groups.map(g => `<td>${g.activities.map(a => `<div>${esc(a.title)}</div>`).join("")}</td>`).join("")}</tr></tbody></table></section>`;
}
function secAssess(b) {
  const sections = [...b.groups.map(g => ({ title: g.title, items: g.activities })), ...(b.loose.length ? [{ title: "Unsorted", items: b.loose }] : []), ...((b.skills?.items || []).length ? [{ title: "Top 10 skills", items: b.skills.items }] : [])];
  const fields = [["Where am I today?", "today"], ["What outcomes and successes can I point to?", "done"], ["What gap do I have left to fill?", "gap"]];
  const body = sections.map(s => `<h3 class="pr-group">${esc(s.title)}</h3>${s.items.map(a => {
    const sc = scoreOf(a), ok = isRated(a);
    const notes = fields.map(([label, key]) => a.notes?.[key] ? `<p class="pr-note"><b>${label}</b> ${esc(a.notes[key])}</p>` : "").join("");
    return `<article class="pr-item"><div class="pr-item-head"><span>${esc(a.title)}</span><b class="pr-score pr-s${ok ? sc : 0}">${ok ? `${sc}/5 · ${LEVELS[sc]}` : "Not rated"}</b></div>${notes}</article>`;
  }).join("")}`).join("");
  return `<section class="pr-sec"><h2>Self-assessment report</h2><p class="pr-sub">${esc(b.role)} · 1 = new · 3 = practiced · 5 = expert</p>${body || "<p>No focus areas yet.</p>"}</section>`;
}
function heatTable(b) {
  const row = a => `<tr><th>${esc(a.title)}</th>${[1, 2, 3, 4, 5].map(n => `<td class="${scoreOf(a) === n ? `on pr-s${n}` : ""}">${scoreOf(a) === n ? "●" : ""}</td>`).join("")}</tr>`;
  const groups = [...b.groups.map(g => [g.title, g.activities]), ...(b.loose.length ? [["Unsorted", b.loose]] : [])];
  return `<table class="pr-heat"><thead><tr><th>Focus area</th>${["1 · New", "2 · Learning", "3 · Practiced", "4 · Proficient", "5 · Expert"].map(t => `<th>${t}</th>`).join("")}</tr></thead><tbody>${groups.map(([title, list]) => `<tr><th class="pr-heat-group" colspan="6">${esc(title)}</th></tr>${list.map(row).join("")}`).join("")}</tbody></table>`;
}
const secHeat = b => `<section class="pr-sec pr-wide"><h2>Review heatmap</h2><p class="pr-sub">${esc(b.role)}</p>${allItems(b).length ? heatTable(b) : "<p>No focus areas yet.</p>"}</section>`;
function topBottom(b) {
  const rated = allItems(b).filter(isRated);
  if (!rated.length) return "";
  const li = a => `<li><span>${esc(a.title)} <small>· ${esc(a.groupTitle)}</small></span><b class="pr-score pr-s${scoreOf(a)}">${scoreOf(a)}/5</b></li>`;
  const top = [...rated].sort((x, y) => scoreOf(y) - scoreOf(x)).slice(0, 5), low = [...rated].sort((x, y) => scoreOf(x) - scoreOf(y)).slice(0, 5);
  return `<div class="pr-two"><div><h3>Top strengths</h3><ol>${top.map(li).join("")}</ol></div><div><h3>Growth priorities</h3><ol>${low.map(li).join("")}</ol></div></div>`;
}
const secReview = b => `<section class="pr-sec pr-wide"><h2>Review</h2><p class="pr-sub">${esc(b.role)}</p>${allItems(b).length ? heatTable(b) : "<p>No focus areas yet.</p>"}${topBottom(b)}</section>`;
function secSummary(b) {
  const items = allItems(b), rated = items.filter(isRated);
  if (!rated.length) return `<section class="pr-sec"><h2>Executive summary</h2><p>No focus areas have been scored yet, so there is no summary to show. Score them on the Self-assessment tab and export again.</p></section>`;
  const mean = list => list.reduce((s, a) => s + scoreOf(a), 0) / list.length;
  const strong = rated.filter(a => scoreOf(a) >= 4), mid = rated.filter(a => scoreOf(a) === 3), weak = rated.filter(a => scoreOf(a) <= 2);
  const byGroup = new Map();
  for (const a of rated) byGroup.set(a.groupTitle, [...(byGroup.get(a.groupTitle) || []), a]);
  const ranked = [...byGroup].map(([title, list]) => ({ title, avg: mean(list), n: list.length })).sort((x, y) => y.avg - x.avg);
  const k = Math.floor(ranked.length / 2) ? Math.min(2, Math.floor(ranked.length / 2)) : 0;
  const topG = ranked.slice(0, Math.max(1, k)), lowG = k ? ranked.slice(-k).reverse() : [];
  const fmtG = g => `${esc(g.title)} (${g.avg.toFixed(1)}/5)`;
  const strengths = [...strong].sort((x, y) => scoreOf(y) - scoreOf(x)).slice(0, 5);
  const gaps = [...rated].filter(a => scoreOf(a) <= 3).sort((x, y) => scoreOf(x) - scoreOf(y)).slice(0, 5);
  const unrated = items.length - rated.length;
  const li = a => `<li><span>${esc(a.title)} <small>· ${esc(a.groupTitle)}</small>${a.notes?.gap ? `<em>Gap noted: ${esc(a.notes.gap)}</em>` : ""}</span><b class="pr-score pr-s${scoreOf(a)}">${scoreOf(a)}/5</b></li>`;
  const m = methodologyBlock(b), cut = m.indexOf("<ul>"), scaleTop = m.slice(0, cut) + "</div>", scaleNotes = '<div class="pr-method">' + m.slice(cut);
  const who = myFullName(), they = who ? "Their" : "Your";
  const story = `${who ? esc(who) : "You"} scored ${rated.length} of ${items.length} focus areas, with an average self-rating of <b>${mean(rated).toFixed(1)}/5</b>. ${strong.length} are rated as strengths (4–5), ${mid.length} as practiced (3) and ${weak.length} as growth areas (1–2). ${they} strongest ${topG.length > 1 ? "areas are" : "area is"} ${topG.map(fmtG).join(" and ")}.${lowG.length ? ` The biggest opportunity ${lowG.length > 1 ? "areas are" : "area is"} ${lowG.map(fmtG).join(" and ")}.` : ""}${unrated ? ` ${unrated} focus area${unrated === 1 ? " has" : "s have"} not been scored yet.` : ""}`;
  return `<section class="pr-sec"><h2>Executive summary</h2><p class="pr-sub">${esc(b.role)} · ${who ? "based on the self-assessment of <b>" + esc(who) + "</b>" : "based on your self-assessment"}</p><p class="pr-story">${story}</p>${scaleTop}${outcomesBlock(b)}<div class="pr-two"><div><h3>Strength areas</h3>${strengths.length ? `<ol>${strengths.map(li).join("")}</ol>` : "<p>No focus areas are rated 4 or higher yet.</p>"}</div><div><h3>Areas to develop</h3>${gaps.length ? `<ol>${gaps.map(li).join("")}</ol>` : "<p>No focus areas are rated 3 or lower.</p>"}</div></div><h3>Core areas, strongest to weakest</h3><table class="pr-avg"><tbody>${ranked.map(g => `<tr><th>${esc(g.title)}</th><td><span class="pr-bar"><i class="pr-w${Math.round(g.avg * 2) * 10}"></i></span></td><td>${g.avg.toFixed(1)}/5 · ${g.n} scored</td></tr>`).join("")}</tbody></table>${scaleNotes}</section>`;
}
const REPORTS = {
  map: ["Framework map", [secMap]],
  table: ["Table view", [secTable]],
  assessment: ["Self-assessment report", [secAssess]],
  heatmap: ["Review heatmap", [secHeat, secPeriodic]],
  full: ["Full report", [secIntro, secSummary, secMap, secTable, secSkills, secAssess, secReview, secPeriodic]]
};
async function runExport(kind) {
  const b = board(); const report = REPORTS[kind];
  if (!b || !report) return;
  if ((kind === "heatmap" || kind === "full") && pdBoardId !== b.id) {
    if (!pdLoading) pdLoad(b.id);
    for (let i = 0; i < 30 && pdLoading; i++) await new Promise(r => setTimeout(r, 100));
  }
  const [label, builders] = report;
  const date = new Date().toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });
  const head = `<header class="pr-head"><div class="pr-brand">${hiveLogo()}<div><b>Hive</b><span>Understand the role. Assess yourself. Grow.</span></div>${company ? `<div class="pr-co">${company.logoAt ? `<img src="${esc(coLogoUrl(company))}" alt="">` : ""}<b>${esc(company.name)}</b></div>` : ""}</div><div class="pr-eyebrow">${esc(label)}</div><h1>${esc(b.role)}</h1>${myFullName() ? `<p class="pr-for">Prepared for <b>${esc(myFullName())}</b></p>` : ""}<p>${esc(viewer?.email || "")} · ${esc(date)}</p></header>`;
  let html = builders.map(fn => fn(b)).join("");
  html = html.replace(/<section class="pr-sec( pr-wide)?">/, (m, wide) => `<section class="pr-sec pr-first${wide || ""}">${head}`);
  document.getElementById("printRoot")?.remove();
  const el = document.createElement("div"); el.id = "printRoot"; el.innerHTML = html; document.body.append(el);
  const oldTitle = document.title; document.title = `${b.role} - ${label}`;
  document.body.classList.add("printing");
  const done = () => { document.body.classList.remove("printing"); el.remove(); document.title = oldTitle; window.removeEventListener("afterprint", done); };
  window.addEventListener("afterprint", done);
  showToast("In the print window, choose “Save as PDF”.");
  setTimeout(() => window.print(), 300);
}
document.addEventListener("click", event => {
  const trigger = event.target.closest?.("[data-export]");
  if (trigger) runExport(trigger.dataset.export);
});

// ---- Public boards: browse, search, preview and copy shared frameworks ----
async function loadPublic() {
  try { publicData = await api(`/api/public?q=${encodeURIComponent(publicQuery)}&category=${encodeURIComponent(publicCategory)}&sort=${publicSort}${publicMine ? "&mine=1" : ""}`); }
  catch (error) { showToast(error.message); publicData = publicData || { boards: [], categories: [] }; }
}
async function openPublic(id) {
  try { publicOpen = (await api("/api/public/" + encodeURIComponent(id))).board; }
  catch (error) { showToast(error.message); publicOpen = null; }
}
function publicCatsMarkup() {
  const cats = publicData?.categories || [];
  const chip = (value, label, count) => `<button type="button" class="pub-chip ${publicCategory.toLowerCase() === value.toLowerCase() ? "active" : ""}" data-pub-cat="${esc(value)}">${esc(label)}${count == null ? "" : `<small>${count}</small>`}</button>`;
  return chip("", "All", publicData ? cats.reduce((n, c) => n + c.count, 0) : null) + cats.map(c => chip(c.name, c.name, c.count)).join("");
}
function publicResultsMarkup() {
  if (!publicData) return `<p class="hint">Loading public boards…</p>`;
  if (!publicData.boards.length) return `<div class="empty">${publicData.categories.length ? "No public boards match your search." : "No boards have been shared yet. Open one of your boards and choose <b>Share publicly</b> to start the library."}</div>`;
  return `<div class="pub-grid">${publicData.boards.map(item => `<article class="pub-card"><div class="eyebrow">${esc(item.category)}${popularBadge(item)}</div><h3>${esc(item.role)}</h3><p class="hint">Shared by ${avatarMarkup(item.author, item.authorAvatar, "sm")} ${esc(item.author)}${item.mine ? " (you)" : ""} · ${item.headers} headers · ${item.focusAreas} focus areas${item.skillCount ? ` · ${item.skillCount} skills mapped` : ""}${item.adapted ? " · adapted" : ""}</p><p class="hint pub-stats">${statsMarkup(item)}</p><p class="pub-heads">${item.headerTitles.map(esc).join(" · ")}</p><div><button type="button" class="btn" data-pub-open="${esc(item.id)}">Preview &amp; use</button></div></article>`).join("")}</div>`;
}
function publicView() {
  if (publicOpen) return publicDetail(publicOpen);
  return `<section><div class="section-head"><div><h2>Public boards</h2><p>Role frameworks shared by colleagues. Pick one to preview it, then copy it into your own boards. Your scores and reflections always stay private.</p></div></div><div class="pub-controls"><input class="text search" id="pubSearch" type="search" placeholder="Search roles, categories or focus areas" value="${esc(publicQuery)}" aria-label="Search public boards"><label class="label" for="pubSort">Sort by</label><select class="select" id="pubSort">${sortSelectMarkup()}</select><label class="pub-check"><input type="checkbox" id="pubMine" ${publicMine ? "checked" : ""}> Only boards I shared</label></div><div class="pub-cats" id="pubCats">${publicCatsMarkup()}</div><div id="pubResults">${publicResultsMarkup()}</div></section>`;
}
function publicDetail(pb) {
  const count = pb.groups.reduce((n, g) => n + g.activities.length, 0);
  const groups = pb.groups.map(g => `<section class="pub-group"><h4>${esc(g.title)}</h4>${g.activities.length ? `<ul>${g.activities.map(t => `<li>${esc(t)}</li>`).join("")}</ul>` : `<p class="hint">No focus areas.</p>`}</section>`).join("");
  return `<section><button class="back" type="button" data-pub-back>← All public boards</button><div class="section-head"><div><div class="eyebrow">${esc(pb.category)}</div><h2>${esc(pb.role)}</h2><p>Shared by ${avatarMarkup(pb.author, pb.authorAvatar, "sm")} ${esc(pb.author)}${pb.mine ? " (you)" : ""}${liLink(pb.authorLinkedin)} · ${pb.groups.length} headers · ${count} focus areas · updated ${esc(new Date(pb.updatedAt).toLocaleDateString())}</p><p class="hint pub-stats">${statsMarkup(pb)}</p>${adaptedFromMarkup(pb.basedOn)}</div></div><div class="detail inline-form"><label class="label" for="pubUseName">Name for your copy</label><input class="text" id="pubUseName" maxlength="160" value="${esc(pb.role)}"><button type="button" class="btn primary" data-pub-use="${esc(pb.id)}">Use this board</button>${pb.mine || viewer?.isAdmin ? `<button type="button" class="btn danger" data-pub-remove="${esc(pb.id)}">Remove from public</button>` : ""}${viewer?.isAdmin && pb.authorAvatar && !pb.mine ? `<button type="button" class="btn danger" data-admin-avatar="${esc(pb.author)}">Remove author’s picture</button>` : ""}</div><p class="hint">Using a board copies its headers and focus areas into your own boards. You can change your copy freely; the public version is not affected.</p>${shareRow(pb)}${pb.skillMap ? pubSkillMap(pb) : `<p class="hint">The author hasn't published a skills table for this role.${pb.mine ? " Open the board's Skills table tab to publish one." : ""}</p>`}${pb.groups.length ? `<div class="table-wrap"><table class="matrix"><thead><tr>${pb.groups.map(g => `<th>${esc(g.title)}</th>`).join("")}</tr></thead><tbody><tr>${pb.groups.map(g => `<td>${g.activities.map(t => `<div class="cell">${esc(t)}</div>`).join("") || `<span class="hint">No focus areas</span>`}</td>`).join("")}</tr></tbody></table></div>` : `<div class="empty">This board has no headers.</div>`}${pubSkills(pb)}${reviewSection(pb)}</section>`;
}
function shareForm(b) {
  const current = myPublished[b.id];
  const names = new Map();
  for (const name of [...(publicData?.categories || []).map(c => c.name), ...SUGGESTED_CATEGORIES]) if (!names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
  return `<form class="detail inline-form" id="shareForm"><p class="hint pub-share-note">${current ? "This board is public. Update the shared copy after you change it, or stop sharing." : "Sharing publishes this board’s role title, headers, focus areas and top 10 skills (if you have generated them) to everyone who signs in."} ${current ? `<span class="pub-stats">${statsMarkup(current)}</span> ` : ""}Your scores, reflections and role details are never shared, and your name is shown as “${esc(profile?.username || "you")}”.</p><label class="label" for="shareCategory">Category</label><input class="text" id="shareCategory" name="category" list="shareCats" required maxlength="40" value="${esc(current?.category || "")}" placeholder="Choose, or type a new category"><datalist id="shareCats">${[...names.values()].map(n => `<option value="${esc(n)}"></option>`).join("")}</datalist><button class="btn primary" type="submit">${current ? "Update shared copy" : "Share publicly"}</button>${current ? `<button type="button" class="btn danger" data-share-remove>Stop sharing</button>` : ""}<button type="button" class="btn" data-share-cancel>Close</button>${current ? `<div class="pub-link pub-share-note"><label class="label" for="pubLink">Link for colleagues</label> <input class="text" id="pubLink" readonly value="${esc(shareLinkUrl(current.id))}"> <button type="button" class="btn" data-copy-link="${esc(shareLinkUrl(current.id))}">Copy link</button></div>` : ""}</form>`;
}
function refreshPublicResults() {
  const cats = document.querySelector("#pubCats"), results = document.querySelector("#pubResults");
  if (cats) cats.innerHTML = publicCatsMarkup();
  if (results) results.innerHTML = publicResultsMarkup();
}
async function usePublic(id, name) {
  const pb = publicOpen;
  if (!pb || pb.id !== id) return;
  const next = {
    id: makeId(), role: (name || "").trim() || pb.role, aiContext: "", basedOn: { id: pb.id, role: pb.role, author: pb.author },
    groups: pb.groups.filter(g => g.title !== "Unsorted" || g.activities.length).map(g => { const groupId = makeId(); return { id: groupId, title: g.title, activities: g.activities.map(title => ({ id: makeId(), title, group: groupId, notes: {} })) }; }),
    loose: []
  };
  if (pb.skills?.length) next.skills = { generatedAt: new Date().toISOString(), by: "Copied from a public board", items: pb.skills.map(s => ({ id: makeId(), title: s.title, description: s.description, category: s.category, notes: {} })) };
  try {
    const result = await api("/api/state", { method: "PUT", body: JSON.stringify({ ...state, boards: [...state.boards, next], selectedBoardId: next.id }) });
    state = result.state; normalize();
    view = "framework"; screen = "overview"; publicOpen = null; offerGroups(next);
    api("/api/public/use", { method: "POST", body: JSON.stringify({ id }) }).catch(() => {}); publicData = null;
    showToast("Copied to your boards. Edit it, then share it again if you like."); render();
  } catch (error) { showToast(error.message); }
}
document.addEventListener("click", async event => {
  const t = event.target.closest?.("[data-pub-open],[data-pub-cat],[data-pub-back],[data-pub-use],[data-pub-remove],[data-share-toggle],[data-share-cancel],[data-share-remove]");
  if (!t) return;
  if (t.dataset.pubCat !== undefined) { publicCategory = t.dataset.pubCat; await loadPublic(); refreshPublicResults(); }
  else if (t.dataset.pubOpen) { await openPublic(t.dataset.pubOpen); render(); window.scrollTo({ top: 0 }); }
  else if (t.hasAttribute("data-pub-back")) { publicOpen = null; await loadPublic(); render(); }
  else if (t.dataset.pubUse) await usePublic(t.dataset.pubUse, document.querySelector("#pubUseName")?.value);
  else if (t.dataset.pubRemove) {
    if (!t.dataset.armed) { t.dataset.armed = "1"; t.textContent = "Click again to confirm"; return; }
    try {
      await api("/api/public/remove", { method: "POST", body: JSON.stringify({ id: t.dataset.pubRemove }) });
      for (const [boardId, info] of Object.entries(myPublished)) if (info.id === t.dataset.pubRemove) delete myPublished[boardId];
      publicOpen = null; await loadPublic(); showToast("Removed from public boards."); render();
    } catch (error) { showToast(error.message); }
  }
  else if (t.hasAttribute("data-share-toggle")) { if (!publicData) await loadPublic(); shareOpen = !shareOpen; render(); document.querySelector("#shareCategory")?.focus(); }
  else if (t.hasAttribute("data-share-cancel")) { shareOpen = false; render(); }
  else if (t.hasAttribute("data-share-remove")) {
    const info = myPublished[board()?.id];
    if (!info) return;
    try { await api("/api/public/remove", { method: "POST", body: JSON.stringify({ id: info.id }) }); delete myPublished[board().id]; shareOpen = false; publicData = null; showToast("This board is no longer public."); render(); }
    catch (error) { showToast(error.message); }
  }
});
document.addEventListener("submit", async event => {
  if (event.target.id !== "shareForm") return;
  event.preventDefault();
  const b = board(); if (!b) return;
  const button = event.target.querySelector('[type="submit"]'); button.disabled = true;
  try {
    // Make sure the latest edits are saved first, because sharing publishes the saved copy.
    const saved = await api("/api/state", { method: "PUT", body: JSON.stringify(state) }); state = saved.state; normalize();
    const result = await api("/api/public/publish", { method: "POST", body: JSON.stringify({ boardId: b.id, category: new FormData(event.target).get("category") }) });
    myPublished[b.id] = result.published; shareOpen = true; publicData = null;
    showToast(`Shared in “${result.published.category}”.`); render();
  } catch (error) { button.disabled = false; showToast(error.message); }
});
document.addEventListener("input", event => {
  if (event.target.id !== "pubSearch") return;
  publicQuery = event.target.value;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(async () => { await loadPublic(); refreshPublicResults(); }, 250);
});

// ---- Public boards, part 2: popularity, sorting, lineage and share links ----
const shareLinkUrl = id => `${location.origin}/public/${encodeURIComponent(id)}`;
const statsMarkup = item => `<span title="People who have opened this board">👁 ${item.views} view${item.views === 1 ? "" : "s"}</span> · <span title="Times it was copied into a personal board">⬇ ${item.uses} applied</span> · <span title="Upvotes and downvotes">👍 ${item.up || 0} 👎 ${item.down || 0}</span> · <span title="Comments">💬 ${Array.isArray(item.comments) ? item.comments.length : item.comments || 0}</span>`;
const popularBadge = item => item.uses >= 3 ? ` <span class="pub-badge">★ Popular</span>` : "";
function adaptedFromMarkup(basedOn) {
  if (!basedOn) return "";
  return `<p class="hint pub-adapted">Adapted from <button type="button" class="linklike" data-pub-open="${esc(basedOn.id)}">${esc(basedOn.role)}</button> by ${esc(basedOn.author)}</p>`;
}
function shareRow(pb) {
  const url = shareLinkUrl(pb.id);
  const subject = encodeURIComponent(`Hive role: ${pb.role}`);
  const body = encodeURIComponent(`I thought this role framework might be useful for you:\n\n${pb.role} (${pb.category})\n${url}\n\nYou will need to sign in with your Cloudflare account.`);
  return `<div class="detail inline-form pub-link"><label class="label" for="pubLink">Share this board</label><input class="text" id="pubLink" readonly value="${esc(url)}"><button type="button" class="btn" data-copy-link="${esc(url)}">Copy link</button><a class="btn" href="mailto:?subject=${subject}&body=${body}">Email link</a></div>`;
}
function sortSelectMarkup() {
  return [["popular", "Most popular"], ["applied", "Most applied"], ["viewed", "Most viewed"], ["rated", "Top rated"], ["newest", "Newest"]].map(([v, l]) => `<option value="${v}" ${publicSort === v ? "selected" : ""}>${l}</option>`).join("");
}
document.addEventListener("click", async event => {
  const t = event.target.closest?.("[data-copy-link]");
  if (!t) return;
  try { await navigator.clipboard.writeText(t.dataset.copyLink); showToast("Link copied."); }
  catch { const input = document.querySelector("#pubLink"); input?.focus(); input?.select(); showToast("Press Ctrl+C (or ⌘C) to copy the link."); }
});
document.addEventListener("change", async event => {
  if (event.target.id === "pubSort") { publicSort = event.target.value; await loadPublic(); refreshPublicResults(); }
  else if (event.target.id === "pubMine") { publicMine = event.target.checked; await loadPublic(); refreshPublicResults(); }
});

document.addEventListener("click", event => {
  const home = event.target.closest?.("[data-home]");
  if (!home) return;
  event.preventDefault();
  if (!state || state.welcomeComplete === false) return;
  view = "hive"; hiveData = null; screen = "overview"; activeGroupId = null; publicOpen = null;
  shareOpen = newFormOpen = refineFormOpen = renameBoardOpen = deleteBoardConfirmOpen = newHeaderOpen = false;
  render(); window.scrollTo({ top: 0 });
});

document.addEventListener("click", async event => {
  const browse = event.target.closest?.("[data-welcome-browse]");
  if (browse) {
    if (state.welcomeComplete === false) await finishWelcome();
    view = "public"; screen = "overview"; publicOpen = null; shareOpen = false;
    await loadPublic(); render(); window.scrollTo({ top: 0 });
    return;
  }
  if (event.target.closest?.("[data-empty-create]")) {
    newFormOpen = true; render();
    document.querySelector('#newRoleForm [name="role"]')?.focus();
  }
});

document.addEventListener("click", event => {
  const chip = event.target.closest?.("[data-try-role]");
  if (!chip) return;
  const input = chip.closest("form")?.querySelector('[name="role"]');
  if (input) { input.value = chip.dataset.tryRole; input.focus(); input.dispatchEvent(new Event("input", { bubbles: true })); }
});

// ---- Demo board: a read-only Executive Assistant example shown in a small window ----
const DEMO_BOARD = { role: "Executive Assistant", groups: [{"title":"Calendar & Time Management","areas":["Manage and protect the executive's calendar","Schedule and reschedule meetings across time zones","Prepare daily agendas and briefing notes","Resolve scheduling conflicts and prioritize requests","Block focus time and preparation time"]},{"title":"Communication & Gatekeeping","areas":["Triage and manage the executive's inbox","Draft emails, memos, and correspondence","Screen calls and visitors with discretion","Relay messages and follow up on action items","Represent the executive professionally to internal and external contacts"]},{"title":"Meetings & Events","areas":["Prepare agendas, materials, and pre-reads","Take minutes and track decisions and actions","Coordinate board and leadership team meetings","Plan offsites, events, and client visits","Arrange catering, rooms, and virtual meeting logistics"]},{"title":"Travel & Expenses","areas":["Book flights, hotels, and ground transport","Build detailed itineraries with contingency plans","Prepare and submit expense reports","Track budgets and reconcile receipts","Manage visas, passports, and loyalty programs"]},{"title":"Projects & Operations Support","areas":["Track executive priorities and deadlines","Support special projects and cross-team initiatives","Research and compile information for decisions","Build reports, slide decks, and summaries","Coordinate with other assistants and department teams"]},{"title":"Confidentiality & Administration","areas":["Handle sensitive documents and information securely","Maintain filing systems and contact records","Manage access, accounts, and permissions","Improve and document recurring admin processes"]}] };
function closeDemo() { document.querySelector(".modal-backdrop")?.remove(); document.removeEventListener("keydown", demoKey); }
function demoKey(event) { if (event.key === "Escape") closeDemo(); }
function openDemo() {
  closeDemo();
  const total = DEMO_BOARD.groups.length;
  const tableHtml = `<div class="table-wrap"><table class="matrix"><thead><tr>${DEMO_BOARD.groups.map(g => `<th>${esc(g.title)}</th>`).join("")}</tr></thead><tbody><tr>${DEMO_BOARD.groups.map(g => `<td>${g.areas.map(a => `<div class="cell">${esc(a)}</div>`).join("")}</td>`).join("")}</tr></tbody></table></div>`;
  const cards = DEMO_BOARD.groups.map((g, i) => `<section class="demo-card" data-style="${hexColors(i, total)}"><h4>${esc(g.title)}</h4><ul>${g.areas.map(a => `<li>${esc(a)}</li>`).join("")}</ul></section>`).join("");
  const wrap = document.createElement("div");
  wrap.className = "modal-backdrop";
  wrap.innerHTML = `<div class="modal" role="dialog" aria-modal="true" aria-labelledby="demoTitle"><div class="modal-head"><div><div class="eyebrow">Demo board · read only</div><h2 id="demoTitle">${esc(DEMO_BOARD.role)}</h2><p class="hint">${total} core areas, each with focus areas you can assess yourself against. The hexagon map comes first, then the same board as a table. This is an example only; nothing here is saved.</p></div><button type="button" class="btn" data-demo-close aria-label="Close demo">✕</button></div><div class="demo-map-wrap">${mapSvg({ groups: DEMO_BOARD.groups.map(g => ({ title: g.title, activities: g.areas })) })}</div><p class="hint demo-scroll">↓ Scroll down for the table view</p><h3 class="demo-sub">Table view</h3>${tableHtml}<div class="modal-foot"><button type="button" class="btn primary" data-demo-create>＋ Create my own board</button><button type="button" class="btn" data-demo-close>Close</button></div></div>`;
  document.body.append(wrap);
  wrap.querySelectorAll("[data-style]").forEach(el => { el.style.cssText = el.dataset.style; });
  document.addEventListener("keydown", demoKey);
  wrap.querySelector("[data-demo-close]")?.focus();
}
document.addEventListener("click", async event => {
  if (event.target.closest?.("[data-demo-board]")) { openDemo(); return; }
  if (event.target.classList?.contains("modal-backdrop") || event.target.closest?.("[data-demo-close]")) { closeDemo(); return; }
  if (event.target.closest?.("[data-demo-create]")) {
    closeDemo();
    if (state.welcomeComplete === false) await finishWelcome(null, true);
    else { newFormOpen = true; render(); document.querySelector('#newRoleForm [name="role"]')?.focus(); }
  }
});

// ---- Reviews (votes + comments) and "similar boards" suggestions while creating a board ----
function reviewSection(pb) {
  const vote = (value, icon, count, label) => `<button type="button" class="btn vote ${pb.myVote === value ? "on" : ""}" data-vote="${value}" data-vote-id="${esc(pb.id)}" aria-pressed="${pb.myVote === value}" aria-label="${label}" ${pb.mine ? 'disabled title="You can\'t vote on your own board"' : ""}>${icon} ${count}</button>`;
  const comments = (pb.comments || []).map(c => `<article class="comment"><div class="comment-head">${avatarMarkup(c.author, c.avatar, "sm")}<b>${esc(c.author)}${c.mine ? " (you)" : ""}</b>${liLink(c.linkedin)}<span class="hint">${esc(new Date(c.createdAt).toLocaleDateString())}</span>${viewer?.isAdmin && c.avatar && !c.mine ? `<button type="button" class="linklike" data-admin-avatar="${esc(c.author)}">Remove picture</button>` : ""}${c.canDelete ? `<button type="button" class="linklike" data-comment-delete="${esc(c.id)}" data-comment-board="${esc(pb.id)}">Delete</button>` : ""}</div><p>${esc(c.text)}</p></article>`).join("");
  return `<section class="reviews"><h3>Review this board</h3><div class="actions"><span class="hint">Was it useful?</span>${vote(1, "👍", pb.up || 0, "Upvote this board")}${vote(-1, "👎", pb.down || 0, "Downvote this board")}</div><h3>Comments <small>(${(pb.comments || []).length})</small></h3>${comments || `<p class="hint">No comments yet. Tell the author what worked, or what is missing.</p>`}<div class="comment-form"><textarea class="text" id="pubComment" rows="3" maxlength="1000" placeholder="Add a comment for the author and other users"></textarea><button type="button" class="btn primary" data-comment-post="${esc(pb.id)}">Post comment</button></div></section>`;
}
let similarToken = 0;
async function updateSimilar(text) {
  const box = document.querySelector("#similarBoards");
  if (!box) return;
  const q = text.trim(), token = ++similarToken;
  if (q.length < 2) { box.innerHTML = ""; return; }
  let data;
  try { data = await api(`/api/public?q=${encodeURIComponent(q)}&sort=popular&match=any`); } catch { return; }
  if (token !== similarToken || !document.querySelector("#similarBoards")) return;
  const list = data.boards.slice(0, 5);
  if (!list.length) { box.innerHTML = `<p class="hint similar-none">No public boards match “${esc(q)}” yet. Go ahead and create it, and consider sharing it afterwards.</p>`; return; }
  box.innerHTML = `<div class="similar-head"><b>${data.boards.length} public board${data.boards.length === 1 ? "" : "s"} already match “${esc(q)}”</b><span class="hint">Using one is quicker than starting from scratch, and you can adapt it afterwards.</span></div>${list.map(item => `<article class="similar-card"><div><div class="eyebrow">${esc(item.category)}${popularBadge(item)}</div><b>${esc(item.role)}</b><div class="hint">by ${esc(item.author)} · ${item.headers} headers · ${item.focusAreas} focus areas</div><div class="pub-stats">${statsMarkup(item)}</div></div><div class="actions"><button type="button" class="btn" data-similar-preview="${esc(item.id)}">Preview</button><button type="button" class="btn primary" data-similar-use="${esc(item.id)}">Use this board</button></div></article>`).join("")}`;
}
document.addEventListener("input", event => {
  if (event.target.matches?.('#newRoleForm [name="role"]')) { clearTimeout(updateSimilar.timer); updateSimilar.timer = setTimeout(() => updateSimilar(event.target.value), 250); }
});
document.addEventListener("click", async event => {
  const t = event.target.closest?.("[data-vote],[data-comment-post],[data-comment-delete],[data-similar-preview],[data-similar-use]");
  if (!t) return;
  try {
    if (t.dataset.vote) {
      const value = Number(t.dataset.vote), next = publicOpen?.myVote === value ? 0 : value;
      const result = await api("/api/public/vote", { method: "POST", body: JSON.stringify({ id: t.dataset.voteId, value: next }) });
      Object.assign(publicOpen, result); render();
    } else if (t.dataset.commentPost) {
      const box = document.querySelector("#pubComment"); const text = box?.value || "";
      await api("/api/public/comment", { method: "POST", body: JSON.stringify({ id: t.dataset.commentPost, text }) });
      await openPublic(t.dataset.commentPost); render(); showToast("Comment posted.");
    } else if (t.dataset.commentDelete) {
      await api("/api/public/comment/delete", { method: "POST", body: JSON.stringify({ id: t.dataset.commentBoard, commentId: t.dataset.commentDelete }) });
      await openPublic(t.dataset.commentBoard); render();
    } else if (t.dataset.similarPreview) {
      view = "public"; newFormOpen = false; shareOpen = false;
      await openPublic(t.dataset.similarPreview); render(); window.scrollTo({ top: 0 });
    } else if (t.dataset.similarUse) {
      await openPublic(t.dataset.similarUse);
      if (publicOpen) { newFormOpen = false; await usePublic(publicOpen.id, publicOpen.role); }
    }
  } catch (error) { showToast(error.message); }
});

// ---- Profile: required before using Hive (email comes from sign-in; name, country and a unique username are added here) ----
let profileCheckTimer, profileCheckToken = 0;
function profileForm(creating) {
  const p = profile || {};
  const countryOptions = [`<option value="">Choose your country</option>`, ...(countries || []).map(c => `<option value="${esc(c)}" ${p.country === c ? "selected" : ""}>${esc(c)}</option>`)].join("");
  return `<section class="detail profile-card"><div class="eyebrow">${creating ? "One last step" : "Your profile"}</div><h2>${creating ? "Create your Hive profile" : "Edit your profile"}</h2><p class="hint">${creating ? "Tell us a little about you before you start. " : ""}Your <b>username</b> is the only part shown to others, on boards you share and comments you post. Your name, email and country are never shown publicly.</p>${p.avatarRemoved ? `<p class="profile-error">An administrator removed your profile picture because it was not appropriate. Please choose a different one.</p>` : ""}<form id="profileForm" class="profile-form" novalidate><div class="avatar-edit"><div id="pfAvatar">${avatarMarkup(p.username, p.avatarAt, "lg")}</div><div><input type="file" id="pfPhoto" accept="image/png,image/jpeg,image/webp" hidden><button type="button" class="btn" data-avatar-pick>Upload photo</button> <button type="button" class="btn" data-avatar-edit ${p.avatarAt ? "" : "hidden"}>Edit</button> <button type="button" class="btn" data-avatar-remove ${p.avatarAt ? "" : "hidden"}>Remove</button><p class="hint">Optional. Square pictures work best; it is resized and cropped automatically. Others will see it next to your username.</p></div></div><label class="label" for="pfEmail">Email (from your sign-in)</label><input class="text" id="pfEmail" value="${esc(viewer?.email || "")}" readonly><label class="label" for="pfSurname">Surname</label><input class="text" id="pfSurname" name="surname" required maxlength="80" autocomplete="family-name" value="${esc(p.surname || "")}"><label class="label" for="pfFirst">First name(s)</label><input class="text" id="pfFirst" name="firstNames" required maxlength="80" autocomplete="given-name" value="${esc(p.firstNames || "")}"><label class="label" for="pfCountry">Country</label><select class="select" id="pfCountry" name="country" required>${countryOptions}</select><label class="label" for="pfLinkedin">LinkedIn profile (optional)</label><input class="text" id="pfLinkedin" name="linkedin" type="url" maxlength="200" autocomplete="url" placeholder="https://www.linkedin.com/in/your-name" value="${esc(p.linkedin || "")}"><label class="check"><input type="checkbox" name="linkedinPublic" ${(p.linkedin ? p.linkedinPublic : true) ? "checked" : ""}> Show a LinkedIn link next to my username in the community</label><p class="hint">Optional. It lets others see the experience behind the boards you share and the comments you post. It is only shown if you tick this box. It is never shown in My Team or to your manager, and your name and email stay private.</p><label class="label" for="pfUser">Username</label><input class="text" id="pfUser" name="username" required maxlength="20" autocomplete="off" autocapitalize="off" spellcheck="false" value="${esc(p.username || "")}" ${p.username ? "readonly" : ""}><p class="hint" id="pfUserHint">${p.username ? "Usernames can't be changed once created." : "3 to 20 characters: letters, numbers, dots, dashes or underscores. It must be unique, and appropriate for a professional site."}</p><p class="profile-error" id="pfError" role="alert"></p><div class="actions"><button class="btn primary" type="submit">${creating ? "Create profile and continue" : "Save profile"}</button>${creating ? "" : `<button type="button" class="btn" data-profile-cancel>Cancel</button>`}</div></form></section>`;
}
document.addEventListener("input", event => {
  if (event.target.id !== "pfUser" || event.target.readOnly) return;
  const hint = document.querySelector("#pfUserHint"), value = event.target.value.trim(), token = ++profileCheckToken;
  clearTimeout(profileCheckTimer);
  if (!value) { hint.textContent = ""; hint.className = "hint"; return; }
  hint.textContent = "Checking…"; hint.className = "hint";
  profileCheckTimer = setTimeout(async () => {
    try {
      const result = await api(`/api/profile/check?username=${encodeURIComponent(value)}`);
      if (token !== profileCheckToken) return;
      hint.textContent = result.ok ? "✓ Available" : result.reason;
      hint.className = result.ok ? "hint ok" : "hint bad";
    } catch (error) { if (token === profileCheckToken) { hint.textContent = error.message; hint.className = "hint bad"; } }
  }, 350);
});
document.addEventListener("submit", async event => {
  if (event.target.id !== "profileForm") return;
  event.preventDefault();
  const form = new FormData(event.target), error = document.querySelector("#pfError"), button = event.target.querySelector('[type="submit"]');
  const creating = !profile;
  error.textContent = ""; button.disabled = true;
  try {
    const result = await api("/api/profile", { method: "POST", body: JSON.stringify({ surname: form.get("surname"), firstNames: form.get("firstNames"), country: form.get("country"), linkedin: form.get("linkedin"), linkedinPublic: form.has("linkedinPublic"), username: form.get("username"), invite: inviteRef }) });
    profile = result.profile; viewer.username = profile.username; inviteRef = ""; inviteInfo = null;
    if (pendingAvatar) { try { await uploadAvatar(pendingAvatar); } catch (problem) { showToast("Profile saved, but the picture could not be uploaded."); } }
    if (!creating) { view = "hive"; hiveData = null; showToast("Profile saved."); }
    render();
  } catch (problem) { error.textContent = problem.message; button.disabled = false; }
});
document.addEventListener("click", event => {
  if (event.target.closest?.("[data-profile-open]")) { view = "profile"; screen = "overview"; render(); window.scrollTo({ top: 0 }); }
  else if (event.target.closest?.("[data-profile-cancel]")) { view = "hive"; hiveData = null; render(); window.scrollTo({ top: 0 }); }
});

// ---- Profile pictures ----
function avatarHue(name) { return [...String(name || "?")].reduce((n, ch) => n + ch.charCodeAt(0), 0) % 8; }
function avatarMarkup(username, version, size = "md") {
  if (version && username) return `<img class="avatar ${size}" src="/api/avatar/${encodeURIComponent(username)}?v=${version}" alt="" width="40" height="40" loading="lazy">`;
  return `<span class="avatar ph av${avatarHue(username)} ${size}" aria-hidden="true">${esc(String(username || "?").charAt(0).toUpperCase())}</span>`;
}
var pendingAvatar = null;
async function resizeAvatar(file) {
  const bitmap = await createImageBitmap(file);
  const size = 256, canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext("2d"), side = Math.min(bitmap.width, bitmap.height);
  ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, size, size);
  ctx.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, size, size);
  canvas.className = "avatar lg";
  return { canvas, data: canvas.toDataURL("image/jpeg", 0.85) };
}
async function uploadAvatar(data) {
  const result = await api("/api/profile/avatar", { method: "POST", body: JSON.stringify({ image: data }) });
  profile.avatarAt = result.avatarAt; pendingAvatar = null;
}
document.addEventListener("click", async event => {
  if (event.target.closest?.("[data-avatar-pick]")) { document.querySelector("#pfPhoto")?.click(); return; }
  if (event.target.closest?.("[data-avatar-remove]")) {
    pendingAvatar = null;
    try {
      if (profile?.avatarAt) { await api("/api/profile/avatar/remove", { method: "POST", body: "{}" }); profile.avatarAt = null; }
      const slot = document.querySelector("#pfAvatar"); if (slot) slot.innerHTML = avatarMarkup(profile?.username || document.querySelector("#pfUser")?.value, null, "lg");
      document.querySelector("[data-avatar-remove]")?.setAttribute("hidden", ""); document.querySelector("[data-avatar-edit]")?.setAttribute("hidden", ""); avatarSource = null;
      showToast("Picture removed.");
    } catch (error) { showToast(error.message); }
  }
});
document.addEventListener("change", async event => {
  if (event.target.id !== "pfPhoto") return;
  const file = event.target.files?.[0]; event.target.value = "";
  if (!file) return;
  if (!/^image\/(png|jpeg|webp)$/.test(file.type)) { showToast("Please choose a JPEG, PNG or WebP picture."); return; }
  if (file.size > 8 * 1024 * 1024) { showToast("That picture is over 8 MB. Please choose a smaller one."); return; }
  try { pendingAvatar = null; openAvatarEditor(await createImageBitmap(file)); } catch { showToast("That picture could not be used."); }
});

// ---- Picture editor: zoom, drag to reposition and rotate before saving ----
var avatarEditor = null, avatarSource = null;
function drawAvatarEditor() {
  const e = avatarEditor, canvas = document.querySelector("#avCanvas");
  if (!e || !canvas) return;
  const ctx = canvas.getContext("2d"), size = 256, { bitmap } = e;
  const swap = e.rot % 2 !== 0, w = swap ? bitmap.height : bitmap.width, h = swap ? bitmap.width : bitmap.height;
  const scale = size / Math.min(w, h) * e.zoom;
  const maxX = Math.max(0, (w * scale - size) / 2), maxY = Math.max(0, (h * scale - size) / 2);
  e.ox = Math.max(-maxX, Math.min(maxX, e.ox)); e.oy = Math.max(-maxY, Math.min(maxY, e.oy));
  ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, size, size);
  ctx.save();
  ctx.translate(size / 2 + e.ox, size / 2 + e.oy); ctx.rotate(e.rot * Math.PI / 2); ctx.scale(scale, scale);
  ctx.drawImage(bitmap, -bitmap.width / 2, -bitmap.height / 2);
  ctx.restore();
}
function closeAvatarEditor() { document.querySelector(".avatar-modal")?.remove(); avatarEditor = null; document.removeEventListener("keydown", avatarEditorKey); }
function avatarEditorKey(event) { if (event.key === "Escape") closeAvatarEditor(); }
function openAvatarEditor(bitmap) {
  closeAvatarEditor();
  avatarSource = bitmap;
  avatarEditor = { bitmap, rot: 0, zoom: 1, ox: 0, oy: 0 };
  const wrap = document.createElement("div");
  wrap.className = "modal-backdrop avatar-modal";
  wrap.innerHTML = `<div class="modal avatar-editor" role="dialog" aria-modal="true" aria-labelledby="avTitle"><h2 id="avTitle">Edit your picture</h2><p class="hint">Drag the picture to reposition it, use the slider to zoom, and rotate if needed. It will be shown as a circle.</p><div class="av-stage"><canvas id="avCanvas" width="256" height="256"></canvas></div><label class="label" for="avZoom">Zoom</label><input type="range" id="avZoom" min="1" max="3" step="0.01" value="1"><div class="modal-foot"><button type="button" class="btn" data-av-rot="-1">⟲ Rotate left</button><button type="button" class="btn" data-av-rot="1">⟳ Rotate right</button><button type="button" class="btn" data-av-cancel>Cancel</button><button type="button" class="btn primary" data-av-use>Use picture</button></div></div>`;
  document.body.append(wrap);
  document.addEventListener("keydown", avatarEditorKey);
  const canvas = wrap.querySelector("#avCanvas");
  let drag = null;
  canvas.addEventListener("pointerdown", ev => { drag = { x: ev.clientX, y: ev.clientY, ox: avatarEditor.ox, oy: avatarEditor.oy }; canvas.setPointerCapture(ev.pointerId); });
  canvas.addEventListener("pointermove", ev => { if (!drag || !avatarEditor) return; const k = 256 / canvas.getBoundingClientRect().width; avatarEditor.ox = drag.ox + (ev.clientX - drag.x) * k; avatarEditor.oy = drag.oy + (ev.clientY - drag.y) * k; drawAvatarEditor(); });
  canvas.addEventListener("pointerup", () => { drag = null; });
  canvas.addEventListener("pointercancel", () => { drag = null; });
  wrap.querySelector("#avZoom").addEventListener("input", ev => { avatarEditor.zoom = Number(ev.target.value); drawAvatarEditor(); });
  drawAvatarEditor();
  wrap.querySelector("[data-av-use]")?.focus();
}
async function commitAvatar() {
  const source = document.querySelector("#avCanvas");
  if (!source) return;
  const data = source.toDataURL("image/jpeg", 0.85);
  const preview = document.createElement("canvas");
  preview.width = preview.height = 256; preview.className = "avatar lg";
  preview.getContext("2d").drawImage(source, 0, 0);
  closeAvatarEditor();
  const slot = document.querySelector("#pfAvatar");
  if (slot) { slot.innerHTML = ""; slot.append(preview); }
  document.querySelector("[data-avatar-remove]")?.removeAttribute("hidden");
  document.querySelector("[data-avatar-edit]")?.removeAttribute("hidden");
  try {
    if (profile) { await uploadAvatar(data); showToast("Picture saved."); }
    else { pendingAvatar = data; showToast("Picture ready. It will be saved with your profile."); }
  } catch (error) { showToast(error.message); }
}
document.addEventListener("click", async event => {
  const rot = event.target.closest?.("[data-av-rot]");
  if (rot && avatarEditor) { avatarEditor.rot = (avatarEditor.rot + Number(rot.dataset.avRot) + 4) % 4; avatarEditor.ox = avatarEditor.oy = 0; drawAvatarEditor(); return; }
  if (event.target.closest?.("[data-av-cancel]") || event.target.classList?.contains("avatar-modal")) { closeAvatarEditor(); return; }
  if (event.target.closest?.("[data-av-use]")) { await commitAvatar(); return; }
  if (event.target.closest?.("[data-avatar-edit]")) {
    try {
      if (!avatarSource || !pendingAvatar) {
        const response = await fetch(`/api/avatar/${encodeURIComponent(profile.username)}?v=${profile.avatarAt}`, { credentials: "same-origin" });
        if (!response.ok) throw new Error("Could not load your current picture.");
        avatarSource = await createImageBitmap(await response.blob());
      }
      openAvatarEditor(avatarSource);
    } catch (error) { showToast(error.message); }
    return;
  }
  const admin = event.target.closest?.("[data-admin-avatar]");
  if (admin) {
    if (!admin.dataset.armed) { admin.dataset.armed = "1"; admin.textContent = "Click again to confirm"; return; }
    try {
      await api("/api/admin/avatar/remove", { method: "POST", body: JSON.stringify({ username: admin.dataset.adminAvatar }) });
      showToast("Picture removed.");
      if (view === "admin") await loadAdmin();
      if (publicOpen) await openPublic(publicOpen.id);
      render();
    } catch (error) { showToast(error.message); }
  }
});

// ---- Top 10 skills: drawn from the skills table ----
var skillsBusy = false, skillsLinked = {};
function skFlat() { return (pdCat || []).flatMap(c => c.skills.map(s => ({ id: s.id, name: s.name, desc: s.desc || "", cat: c.title }))); }
function skItem(s, old) { return { id: s.id, title: s.name, description: s.desc, category: s.cat, notes: old?.notes || {} }; }
function skHasWork(s) { return Boolean(Number(s.notes?.score) || ["today", "done", "gap"].some(k => String(s.notes?.[k] || "").trim())); }
function skSuggest(b) {
  if (!pdCat || !pdRec || pdBoardId !== b.id) return null;
  const flat = new Map(skFlat().map(s => [s.id, s]));
  return Object.entries(pdRec.items || {}).filter(([id]) => flat.has(id))
    .map(([id, v], i) => ({ s: flat.get(id), level: Number(v.level) || 1, i }))
    .sort((x, y) => y.level - x.level || x.i - y.i).slice(0, 10).map(x => x.s);
}
var SK_STOP = new Set(["and", "the", "for", "with", "skills", "skill", "ability"]);
var SK_SYN = { speak: "presenting", present: "presenting", writ: "written-communication", influenc: "influencing", collaborat: "cross-functional-collaboration", strateg: "strategic-thinking", analyt: "analytical-thinking", analys: "analytical-thinking", negotiat: "negotiation", stakeholder: "stakeholder-management", relationship: "relationship-building", customer: "customer-focus", adapt: "adaptability", resilien: "resilience", emotional: "emotional-intelligence", coach: "coaching", mentor: "mentoring", plan: "planning", prioriti: "prioritisation", problem: "problem-solving", decision: "decision-making", creativ: "creativity-and-innovation", innovat: "creativity-and-innovation", curios: "curiosity-and-learning", learn: "curiosity-and-learning", ownership: "accountability", accountab: "accountability", listen: "active-listening", storytell: "storytelling", time: "time-management", commercial: "financial-acumen", financ: "financial-acumen", communicat: "verbal-communication", teamwork: "teamwork", empath: "empathy", conflict: "conflict-resolution", delegat: "delegation", initiativ: "initiative", integrit: "integrity-and-ethics", ethic: "integrity-and-ethics", confiden: "confidence", pressure: "composure-under-pressure", composure: "composure-under-pressure" };
function skTokens(t) { return String(t || "").toLowerCase().split(/[^a-z]+/).filter(w => w.length > 2 && !SK_STOP.has(w)).map(w => w.replace(/(ing|ion|ive|ed|es|s)$/, "")); }
function skLink(b) {
  const items = b.skills?.items || [];
  if (!pdCat || !items.length) return 0;
  const flat = skFlat(), ids = new Map(flat.map(s => [s.id, s]));
  const used = new Set(items.filter(s => ids.has(s.id)).map(s => s.id));
  let n = 0;
  const out = items.map(item => {
    if (ids.has(item.id)) return item;
    const cands = [];
    const title = String(item.title || "").toLowerCase().trim();
    const exact = flat.find(s => s.name.toLowerCase() === title);
    if (exact) cands.push(exact);
    const toks = skTokens(item.title);
    for (const t of toks) for (const k of Object.keys(SK_SYN)) if (t.startsWith(k) && ids.has(SK_SYN[k])) cands.push(ids.get(SK_SYN[k]));
    let best = null, bs = 0; const set = new Set(toks);
    for (const s of flat) { const c = skTokens(s.name).filter(w => set.has(w)).length; if (c > bs) { bs = c; best = s; } }
    if (best) cands.push(best);
    const pick = cands.find(s => !used.has(s.id));
    if (!pick) return item;
    used.add(pick.id); n++;
    return skItem(pick, item);
  });
  if (n) b.skills.items = out;
  return n;
}
function skAutoLink(b) {
  if (!b?.skills?.items?.length || b.assignedTeam || skillsLinked[b.id]) return;
  if (!pdCat) {
    if (!pdCatLoading) { pdCatLoading = true; api("/api/periodic?boardId=-").then(r => { pdCat = r.catalogue; }).catch(() => {}).finally(() => { pdCatLoading = false; skAutoLink(board()); }); }
    return;
  }
  skillsLinked[b.id] = true;
  const n = skLink(b);
  if (n) save().then(() => { render(); showToast(`${n} of your top skills now match the skills table. Your scores and notes were kept.`); });
}
function skillsView(b) {
  if (!b) return `<div class="empty">Choose or create a role map first.</div>`;
  if (pdBoardId !== b.id && !pdLoading) pdLoad(b.id);
  skAutoLink(b);
  const items = b.skills?.items || [];
  const areaCount = (b.groups || []).reduce((n, g) => n + g.activities.length, 0) + (b.loose || []).length;
  const mapped = Boolean(pdRec && pdBoardId === b.id && Object.keys(pdRec.items || {}).length);
  const label = skillsBusy ? "Picking your skills…" : !mapped ? "✨ Map my skills and pick the top 10" : items.length ? "↻ Re-pick from my skills table" : "✨ Pick my top 10 from my skills table";
  const by = b.skills?.by ? ` · ${esc(b.skills.by)}` : "";
  const sug = skSuggest(b);
  const dropped = sug ? items.filter(s => skHasWork(s) && !sug.some(x => x.id === s.id)) : [];
  const warn = dropped.length ? `<div class="detail skills-warn" role="alert"><b>⚠ Re-picking would change your self-assessment.</b> Skills that stay in your Top 10 keep their scores and notes. ${dropped.length} assessed skill${dropped.length === 1 ? "" : "s"} would drop out and be removed from the Self-assessment, Review and reports: ${dropped.map(s => esc(s.title)).join(", ")}.</div>` : "";
  const linked = new Set(skFlat().map(s => s.id));
  const list = items.length ? `<ol class="skills-list">${items.map((s, i) => { const lv = pdRec && pdBoardId === b.id ? pdRec.items?.[s.id]?.level : 0; return `<li class="skill-card"><span class="skill-rank">${i + 1}</span><div class="skill-body"><h3>${esc(s.title)}${s.category ? ` <small class="skill-cat">${esc(s.category)}</small>` : ""}${lv ? ` <small class="skill-cat">${esc(PD_LEVEL[lv])}</small>` : ""}</h3>${s.description ? `<p>${esc(s.description)}</p>` : ""}${Number(s.notes?.score) ? `<p class="hint">Your self-assessment: ${Number(s.notes.score)}/5</p>` : ""}${pdCat && !linked.has(s.id) ? `<p class="hint">Not in the skills table. Remove it and add the closest match below.</p>` : ""}</div><button type="button" class="linklike" data-remove-skill="${esc(s.id)}">Remove</button></li>`; }).join("")}</ol>` : `<div class="empty"><h2>No skills yet</h2><p>${areaCount < 3 ? "Add a few focus areas on the Framework map first, then come back." : "Hive maps the skills this role needs onto the skills table, then takes the ten that matter most: core skills first, then important ones."}</p></div>`;
  const taken = new Set(items.map(s => s.id));
  const add = pdCat ? (items.length < 10 ? `<div class="inline-form"><label class="label" for="addSkill">Swap one in</label><select class="select" id="addSkill" data-add-skill><option value="">+ Add a skill from the table…</option>${pdCat.map(c => { const opts = c.skills.filter(s => !taken.has(s.id)); return opts.length ? `<optgroup label="${esc(c.title)}">${opts.map(s => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join("")}</optgroup>` : ""; }).join("")}</select></div>` : `<p class="hint">Your Top 10 is full. Remove a skill to swap in another.</p>`) : "";
  const foot = items.length ? `<div class="actions"><button type="button" class="btn primary" data-view="assessment">Assess yourself on these skills →</button><button type="button" class="btn" data-view="periodic">See them in the skills table</button></div><p class="hint">Picked ${esc(new Date(b.skills.generatedAt || Date.now()).toLocaleDateString())}${by}. These skills are the last section of your Self-assessment and appear in the Review. They are shared with the board if you share it publicly; your scores and notes never are.</p>` : "";
  return `<div class="section-head"><div><div class="eyebrow">Top 10 skills</div><h2>The skills this role relies on most</h2><p>Your ten most important skills for “${esc(b.role)}”, taken from your Skills table: core skills first, then important ones. Change the table and re-pick, or swap skills in and out by hand. Scores and notes follow each skill.</p></div><div class="actions"><button type="button" class="btn ${items.length ? "" : "primary"}" data-generate-skills ${skillsBusy || areaCount < 3 ? "disabled" : ""}>${label}</button></div></div>${warn}${list}${add}${foot}`;
}
function pubSkills(pb) {
  const items = pb.skills || [];
  if (!items.length) return "";
  return `<section class="pub-skills"><h3>Top ${items.length} skills for this role</h3><ol class="skills-list">${items.map((s, i) => `<li class="skill-card"><span class="skill-rank">${i + 1}</span><div class="skill-body"><h3>${esc(s.title)}${s.category ? ` <small class="skill-cat">${esc(s.category)}</small>` : ""}</h3>${s.description ? `<p>${esc(s.description)}</p>` : ""}</div></li>`).join("")}</ol></section>`;
}
function secSkills(b) {
  const items = b.skills?.items || [];
  if (!items.length) return "";
  return `<section class="pr-sec"><h2>Top ${items.length} skills</h2><p class="pr-sub">${esc(b.role)}</p>${items.map((s, i) => `<article class="pr-item"><div class="pr-item-head"><span>${i + 1}. ${esc(s.title)}${s.category ? ` · ${esc(s.category)}` : ""}</span></div>${s.description ? `<p class="pr-note">${esc(s.description)}</p>` : ""}</article>`).join("")}</section>`;
}
document.addEventListener("click", async event => {
  const remove = event.target.closest?.("[data-remove-skill]");
  if (remove) {
    const b = board(); if (!b?.skills) return;
    b.skills.items = b.skills.items.filter(s => s.id !== remove.dataset.removeSkill);
    if (!b.skills.items.length) delete b.skills;
    await save(); render(); return;
  }
  const gen = event.target.closest?.("[data-generate-skills]");
  if (!gen) return;
  const b = board();
  if (!b || skillsBusy) return;
  const before = b.skills?.items || [];
  const sug = skSuggest(b);
  const dropped = sug ? before.filter(s => skHasWork(s) && !sug.some(x => x.id === s.id)) : [];
  if (dropped.length && !gen.dataset.armed) { gen.dataset.armed = "1"; gen.textContent = `Click again: ${dropped.length} assessed skill${dropped.length === 1 ? "" : "s"} will be removed`; return; }
  skillsBusy = true; render();
  try {
    if (pdBoardId !== b.id || !pdCat || !pdRec || !Object.keys(pdRec.items || {}).length) {
      if (pdBoardId !== b.id || !pdCat) { const r = await api(`/api/periodic?boardId=${encodeURIComponent(b.id)}`); pdCat = r.catalogue; pdRec = r.record || null; pdPub = r.published || null; pdBoardId = b.id; }
      if (!pdRec || !Object.keys(pdRec.items || {}).length) { pdRec = (await api("/api/periodic/generate", { method: "POST", body: JSON.stringify({ boardId: b.id }) })).record; pdBoardId = b.id; pdSel = ""; }
    }
    const pick = skSuggest(b);
    if (!pick || !pick.length) throw new Error("The skills table is empty, so there is nothing to pick from.");
    const byId = new Map(before.map(s => [s.id, s])), byTitle = new Map(before.map(s => [String(s.title).toLowerCase(), s]));
    b.skills = { generatedAt: new Date().toISOString(), by: "Picked from your skills table", items: pick.map(s => skItem(s, byId.get(s.id) || byTitle.get(s.name.toLowerCase()))) };
    skillsLinked[b.id] = true;
    await save();
    showToast("Top 10 skills ready. They are the last section of your Self-assessment.");
  } catch (error) { showToast(error.message || "The skills could not be picked."); }
  finally { skillsBusy = false; render(); }
});
document.addEventListener("change", event => {
  const sel = event.target.closest?.("[data-add-skill]");
  if (!sel || !sel.value) return;
  const b = board(); if (!b) return;
  const s = skFlat().find(x => x.id === sel.value);
  if (!s) return;
  const items = b.skills?.items || [];
  if (items.length >= 10) { showToast("Your Top 10 is full. Remove one first."); return; }
  if (items.some(x => x.id === s.id)) return;
  if (!b.skills) b.skills = { generatedAt: new Date().toISOString(), by: "Chosen by you", items: [] };
  b.skills.items.push(skItem(s));
  save().then(() => render());
});
// ---- Self-assessment text boxes grow as you type, so there is no scrolling inside them ----
function autoGrow(el) { if (!el || !el.scrollHeight) return; el.style.height = "auto"; el.style.height = (el.scrollHeight + 2) + "px"; }
function growAll() { document.querySelectorAll("textarea[data-note], textarea[data-st]").forEach(autoGrow); }
document.addEventListener("input", e => { if (e.target.matches?.("textarea[data-note], textarea[data-st]")) autoGrow(e.target); });
var growQueued = false;
new MutationObserver(() => { if (growQueued) return; growQueued = true; requestAnimationFrame(() => { growQueued = false; growAll(); }); }).observe(document.body, { childList: true, subtree: true });
window.addEventListener("resize", growAll);


// Copy whatever is typed in the visible assessment boxes into the board, so re-drawing the page never loses it.
function captureNotes() {
  let changed = false;
  document.querySelectorAll(".assessment-card [data-note][data-area]").forEach(box => {
    const area = findArea(box.dataset.area);
    if (!area) return;
    const key = box.dataset.note;
    if ((area.notes?.[key] || "") !== box.value) { area.notes = { ...(area.notes || {}), [key]: box.value }; changed = true; }
  });
  return changed;
}
document.addEventListener("change", async event => {
  if (!event.target.matches?.(".assessment-card [data-note][data-area]")) return;
  if (captureNotes()) { try { await save(); } catch { /* the Save reflection button still works */ } }
});

// ---- Full report: intro for a manager, role areas, key outcomes ----
function isRevenueRole(role) {
  return /\b(sales|account (?:executive|manager|director|owner)|ae|bdr|sdr|business development|revenue|quota|customer success|csm|renewals?|partner(?:ship)? (?:manager|lead)|channel|gtm|go-to-market|commercial|solutions? (?:engineer|consultant)|sales engineer)\b/i.test(String(role || ""));
}
function clip(text, n) {
  const t = String(text || "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1).trimEnd() + "…" : t;
}
const REV_VALUE = /(?:[$£€]\s?\d|\b(?:usd|eur|gbp)\s?\d|\d[\d,.]*\s?(?:%|k\b|m\b|mm\b|bn\b|million|billion|x\b)|\b\d+\s+(?:new\s+)?(?:deals?|opportunit\w*|meetings?|logos?|customers?|accounts?|sqls?|pipeline|wins?))/i;
const REV_METRIC = /\b(?:quota attainment|attainment|attained|% of quota|of quota|bookings?|ARR|ACV|TCV|MRR|revenue|closed[- ]won|new logos?|NRR|GRR|net retention|gross retention|renewal rate|renewed|win rate|conversion|pipeline|opportunit\w*|sourced|meetings? (?:booked|set)|upsell|expansion|cross-sell|new business|exceeded|achieved|over-?achieved)\b/i;
const REV_OPS = /\b(?:quota[- ]setting|setting quotas?|quota (?:exercise|allocation|planning)|territory (?:planning|design|setting|alignment)|account planning|forecast(?:ing)? (?:calls?|submission|process)|crm (?:hygiene|updates?|admin)|admin\w*|training|enablement|onboarding|expenses?|travel|compliance|reporting process|process improvement)\b/i;
const REV_DRIVER = /\b(?:pipeline|prospect\w*|outbound|sourc\w+|new business|new logos?|clos\w+|negotiat\w+|deals?|opportunit\w*|renewals?|expansion|upsell|cross-sell|revenue|attainment|bookings?|win rate|conversion|meetings?|demos?|proposals?|discovery|forecast accuracy|customer growth|quota attainment|ARR|ACV)\b/i;
function revenueRank(text) {
  if (/\b(?:quota attainment|attainment|attained|of quota)\b/i.test(text)) return 0;
  if (/\b(?:bookings?|ARR|ACV|TCV|MRR|revenue|closed[- ]won|NRR|GRR|net retention|renewal rate|new logos?)\b/i.test(text)) return 1;
  return 2;
}
function salesFigures(b) {
  const found = [];
  for (const item of allItems(b)) {
    for (const key of ["done", "today"]) {
      const sentences = String(item.notes?.[key] || "").split(/(?<=[.!?;])\s+|\n+/);
      for (const s of sentences) {
        if (!REV_VALUE.test(s) || !REV_METRIC.test(s)) continue;
        if (REV_OPS.test(s) && !/\b(?:attainment|attained|bookings?|ARR|closed[- ]won|revenue|pipeline)\b/i.test(s)) continue;
        found.push({ text: clip(s, 240), area: item.title, rank: revenueRank(s) });
      }
    }
  }
  const seen = new Set();
  return found.filter(f => { const k = f.text.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; }).sort((x, y) => x.rank - y.rank).slice(0, 6);
}
function outcomesBlock(b) {
  const parts = [];
  const revenue = isRevenueRole(b.role);
  const withOutcomes = allItems(b).filter(a => String(a.notes?.done || "").trim());
  const outcomeLi = a => `<li><b>${esc(a.title)}</b>${isRated(a) ? ` <span class="pr-score pr-s${scoreOf(a)}">${scoreOf(a)}/5</span>` : ""} <small>· ${esc(a.groupTitle)}</small><br>${esc(clip(a.notes.done, 280))}</li>`;
  if (revenue) {
    const figures = salesFigures(b);
    parts.push(`<h3>Sales results: revenue attainment and pipeline</h3>${figures.length ? `<ul class="pr-outcomes">${figures.map(f => `<li><b>${esc(f.text)}</b> <small>· ${esc(f.area)}</small></li>`).join("")}</ul>` : `<p class="pr-note">No quota attainment, bookings, pipeline or win-rate figures have been recorded yet. Add them to the outcomes box on the relevant focus areas, for example “Achieved 112% of quota in Q3 ($2.4M bookings)” or “Created $3.1M of qualified pipeline”.</p>`}`);
    const driving = withOutcomes.filter(a => {
      const text = `${a.title} ${a.notes.done}`;
      const quantified = REV_VALUE.test(a.notes.done) && REV_METRIC.test(a.notes.done);
      return REV_DRIVER.test(text) && (!REV_OPS.test(text) || quantified);
    }).sort((x, y) => {
      const qx = REV_VALUE.test(x.notes.done) && REV_METRIC.test(x.notes.done) ? 0 : 1, qy = REV_VALUE.test(y.notes.done) && REV_METRIC.test(y.notes.done) ? 0 : 1;
      return qx - qy || scoreOf(y) - scoreOf(x);
    }).slice(0, 6);
    const left = withOutcomes.length - withOutcomes.filter(a => driving.includes(a)).length;
    parts.push(`<h3>Key outcomes that drive revenue and pipeline</h3>${driving.length ? `<ul class="pr-outcomes">${driving.map(outcomeLi).join("")}</ul>` : `<p class="pr-note">No outcomes tied to revenue or pipeline have been recorded yet. Add results from prospecting, deal progression, closing and renewals or expansion on the Self-assessment tab.</p>`}${left > 0 ? `<p class="pr-sub">Operational and enablement items (such as quota setting, planning, admin and training) are left out of this summary. They remain in the self-assessment detail.</p>` : ""}`);
    return parts.join("");
  }
  const top = withOutcomes.sort((x, y) => scoreOf(y) - scoreOf(x)).slice(0, 6);
  parts.push(`<h3>Key outcomes and successes</h3>${top.length ? `<ul class="pr-outcomes">${top.map(outcomeLi).join("")}</ul>` : `<p class="pr-note">No outcomes have been recorded yet. Add specific results and examples of success on the Self-assessment tab.</p>`}`);
  return parts.join("");
}
function secIntro(b) {
  const date = new Date().toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });
  const areas = (b.groups || []).map((g, i) => {
    const titles = g.activities.map(a => a.title);
    const rated = g.activities.filter(isRated);
    const avg = rated.length ? (rated.reduce((s, a) => s + scoreOf(a), 0) / rated.length).toFixed(1) : "";
    return `<article class="pr-item"><div class="pr-item-head"><span class="pr-chip pr-h${i % 6}">${esc(g.title)}</span>${avg ? `<b class="pr-score pr-s${Math.round(Number(avg))}">${avg}/5 avg</b>` : ""}</div><p class="pr-note">${titles.length ? `Covers ${esc(titles.slice(0, 6).join("; "))}${titles.length > 6 ? ` and ${titles.length - 6} more` : ""}.` : "No focus areas yet."}</p></article>`;
  }).join("");
  const skills = (b.skills?.items || []).length ? ` It also names the top ${b.skills.items.length} soft skills that cut across the role.` : "";
  return `<section class="pr-sec"><h2>About this report</h2><div class="pr-intro"><p><b>Hive</b> is a workspace for mapping what a role really involves and assessing yourself against it. A role is broken into <b>core areas</b>, each made up of <b>focus areas</b>. For every focus area the person records a self-rating from 1 (new) to 5 (expert), where they are today, the outcomes and successes they can point to, and the gaps they want to close.${skills}</p><p>This report brings that together${myFullName() ? " for <b>" + esc(myFullName()) + "</b>" : ""}: a summary of key outcomes, strengths and growth priorities, followed by the full map, the self-assessment detail and a review heatmap. The ratings are a <b>self-assessment to support a conversation</b>, not a performance rating.</p><p class="pr-sub">${myFullName() ? `Prepared for <b>${esc(myFullName())}</b> (${esc(viewer?.email || "")})` : `Prepared by ${esc(viewer?.email || "the author")}`} · ${esc(date)}</p></div><h3>The role at a glance: core areas</h3><p class="pr-sub">${esc(b.role)} is described as ${(b.groups || []).length} core area${(b.groups || []).length === 1 ? "" : "s"}. Each one is defined by the focus areas listed beneath it.</p>${areas || "<p>No core areas have been defined yet.</p>"}</section>`;
}

function methodologyBlock(b) {
  const hasSkills = (b.skills?.items || []).length > 0;
  const counts = [0, 0, 0, 0, 0, 0];
  for (const item of allItems(b)) if (isRated(item)) counts[scoreOf(item)]++;
  const scale = [["1", "New", "Little or no experience yet; learning the basics."], ["2", "Learning", "Some exposure; needs guidance or support to deliver."], ["3", "Practiced", "Delivers independently and reliably in familiar situations."], ["4", "Proficient", "Delivers strong results consistently, including in complex situations; others seek advice."], ["5", "Expert", "A recognised go-to person; shapes how the work is done and develops others."]];
  return '<h3>How the scores work</h3><div class="pr-method"><p>Every focus area is <b>self-rated from 1 to 5</b> against the scale below. The person completing the assessment chooses the score, so it reflects their own view and has not been validated by anyone else.</p><table class="pr-levels"><thead><tr>' + scale.map(([n, name]) => '<th class="pr-s' + n + '"><span>' + n + '</span>' + name + '</th>').join("") + '</tr></thead><tbody><tr>' + scale.map(([n, name, text]) => '<td>' + text + '</td>').join("") + '</tr><tr class="pr-levels-count">' + scale.map(([n]) => '<td><b>' + counts[Number(n)] + '</b><small>your focus area' + (counts[Number(n)] === 1 ? '' : 's') + '</small></td>').join("") + '</tr></tbody></table><ul><li><b>Strengths</b> are focus areas rated 4 or 5; <b>practiced</b> areas are rated 3; <b>growth areas</b> are rated 1 or 2.</li><li>A <b>core area average</b> is the simple mean of the scored focus areas inside it, and core areas are ranked from highest to lowest. Focus areas that are not yet scored are left out of every average, and the count shown is the number scored.</li><li>The <b>overall average</b> is the mean of all scored focus areas' + (hasSkills ? ', including the soft skills' : '') + ', each counted equally. It is not weighted by importance.</li><li><b>Key outcomes</b> are taken from the person\'s own notes. They are ordered by self-rating' + (isRevenueRole(b.role) ? ', and for sales roles only outcomes tied to revenue attainment and pipeline are listed, with figures first' : '') + '. Nothing is added or inferred by Hive.</li>' + (hasSkills ? '<li>The <b>top soft skills</b> were suggested by AI from the headers and focus areas on this board, then rated by the person in the same way.</li>' : '') + '</ul><p class="pr-sub">Best used as a starting point for a development conversation between the person and their manager: compare these views with real examples and feedback.</p></div>';
}

// ---- Review heatmap: one coloured card per section ----
function heatmapMarkup(b) {
  const sections = [
    ...(b.groups || []).map(g => ({ title: g.title, items: g.activities })),
    ...((b.loose || []).length ? [{ title: "Unsorted", items: b.loose }] : []),
    ...((b.skills?.items || []).length ? [{ title: "Top 10 skills", items: b.skills.items }] : [])
  ];
  const levels = ["1 · New", "2 · Learning", "3 · Practiced", "4 · Proficient", "5 · Expert"];
  const ng = (b.groups || []).length;
  const colourFor = i => hexColors(i < ng ? i : ng - 0.5 + (i - ng) * 0.25, ng);
  const stats = items => {
    const rated = items.filter(a => Number(a.notes?.score) >= 1 && Number(a.notes?.score) <= 5);
    return { rated: rated.length, total: items.length, avg: rated.length ? rated.reduce((s, a) => s + Number(a.notes.score), 0) / rated.length : null };
  };
  const glance = sections.map((s, i) => {
    const st = stats(s.items);
    return `<span class="heat-chip" data-style="${colourFor(i)}"><b>${esc(s.title)}</b><i>${st.avg === null ? "not scored" : st.avg.toFixed(1) + " / 5"}</i></span>`;
  }).join("");
  const cards = sections.map((s, i) => {
    const st = stats(s.items);
    const rows = s.items.map(a => `<tr><th>${esc(a.title)}</th>${[1, 2, 3, 4, 5].map(n => `<td class="hit ${scoreClass(n)}" data-heat-area="${esc(a.id)}" data-heat-score="${n}" title="${window.matchMedia("(pointer: coarse)").matches ? "Tap" : "Double-click"} to set score ${n}">${Number(a.notes?.score) === n ? "●" : ""}</td>`).join("")}</tr>`).join("");
    return `<section class="heat-card" data-style="${colourFor(i)}"><header class="heat-card-head"><h3>${esc(s.title)}</h3><span class="heat-avg">${st.avg === null ? "Not scored yet" : `Average <b>${st.avg.toFixed(1)}</b> / 5`} · ${st.rated} of ${st.total} scored</span></header><table class="heat"><thead><tr><th>Focus area</th>${levels.map(t => `<th>${t}</th>`).join("")}</tr></thead><tbody>${rows || `<tr><th colspan="6">No focus areas</th></tr>`}</tbody></table></section>`;
  }).join("");
  return `<div class="heat-glance" aria-label="Average by section">${glance}</div><div class="heat-cards">${cards}</div>`;
}

// ---- Admin console: usage, users and boards ----
var adminTab = "usage", adminData = {}, adminEdit = null, adminUserEdit = null, adminFilter = "";
const ADMIN_TABS = [["usage", "Usage"], ["users", "Users & profiles"], ["boards", "Boards"], ["licences", "Licences"], ["companies", "Companies"]];
async function loadAdmin() {
  const tab = adminTab;
  try {
    if (tab === "usage") adminData.usage = await api("/api/admin/usage");
    else if (tab === "users") { const r = await api("/api/admin/users"); adminData.users = r.users; adminData.countries = r.countries; }
    else if (tab === "boards") adminData.boards = (await api("/api/admin/boards")).boards;
    else if (tab === "licences") adminData.licences = (await api("/api/admin/licences")).licences;
    else if (tab === "companies") adminData.companies = (await api("/api/admin/companies")).companies;
  } catch (error) { showToast(error.message); }
}
const adminWhen = ms => ms ? new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "—";
const adminAgo = ms => {
  if (!ms) return "never";
  const mins = Math.round((Date.now() - ms) / 60000);
  if (mins < 2) return "just now"; if (mins < 60) return `${mins} min ago`;
  const hrs = Math.round(mins / 60); if (hrs < 48) return `${hrs} h ago`;
  return `${Math.round(hrs / 24)} days ago`;
};
function adminConsole() {
  const nav = ADMIN_TABS.map(([key, label]) => `<button type="button" class="tab ${adminTab === key ? "active" : ""}" data-admin-tab="${key}">${label}</button>`).join("");
  const body = adminTab === "users" ? adminUsersPanel() : adminTab === "boards" ? adminBoardsPanel() : adminTab === "licences" ? adminLicencesPanel() : adminTab === "companies" ? adminCompaniesPanel() : adminUsagePanel();
  return `<header class="top admin-top"><div><div class="eyebrow">Administrator</div><h1 class="title">Admin console</h1><p class="sub">Usage, people and boards. You can see board structure and profile details, never anyone’s scores or reflections.</p></div><div class="toolbar"><button type="button" class="btn" data-view="framework">← Back to my boards</button></div></header><nav class="tabs" aria-label="Admin sections">${nav}</nav>${body}`;
}
function adminChart(days) {
  const w = 720, h = 170, left = 30, bottom = 22, top = 8, n = days.length, slot = (w - left) / n;
  const max = Math.max(4, ...days.map(d => d.sessions));
  const y = v => top + (h - top - bottom) * (1 - v / max);
  const bars = days.map((d, i) => {
    const x = left + i * slot, bw = slot * 0.7;
    return `<g><title>${d.date}: ${d.sessions} login${d.sessions === 1 ? "" : "s"}, ${d.users} user${d.users === 1 ? "" : "s"}</title><rect x="${(x + slot * 0.15).toFixed(1)}" y="${y(d.sessions).toFixed(1)}" width="${bw.toFixed(1)}" height="${(h - bottom - y(d.sessions)).toFixed(1)}" fill="#fbad41"/><rect x="${(x + slot * 0.15 + bw * 0.2).toFixed(1)}" y="${y(d.users).toFixed(1)}" width="${(bw * 0.6).toFixed(1)}" height="${(h - bottom - y(d.users)).toFixed(1)}" fill="#c25b00"/></g>`;
  }).join("");
  const ticks = [0, Math.round(max / 2), max].map(v => `<text x="${left - 5}" y="${(y(v) + 3).toFixed(1)}" text-anchor="end" font-size="9" fill="#77665d">${v}</text><line x1="${left}" x2="${w}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" stroke="#e6d8cc" stroke-width="0.5"/>`).join("");
  const fmt = d => new Date(d + "T00:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric" });
  return `<svg class="admin-chart" viewBox="0 0 ${w} ${h}" role="img" aria-label="Logins and active users per day, last 30 days">${ticks}${bars}<text x="${left}" y="${h - 6}" font-size="9" fill="#77665d">${fmt(days[0].date)}</text><text x="${w}" y="${h - 6}" text-anchor="end" font-size="9" fill="#77665d">${fmt(days[n - 1].date)}</text></svg>`;
}
function adminUsagePanel() {
  const u = adminData.usage;
  if (!u) return `<div class="empty">Loading usage…</div>`;
  const t = u.totals;
  const tile = (value, label) => `<div class="stat-tile"><b>${value}</b><span>${label}</span></div>`;
  const since = t.trackedSince ? `Login tracking started ${esc(new Date(t.trackedSince).toLocaleDateString())}; earlier visits were not recorded.` : "Login tracking has just started, so there is nothing to show yet.";
  const rows = u.recent.map(r => `<tr><td>${esc(adminWhen(r.at))}</td><td>${esc(r.username || "—")}</td><td>${esc(r.email)}</td></tr>`).join("");
  return `<section class="admin-section"><div class="stat-grid">${tile(t.active1d, "people today")}${tile(t.active7d, "people, last 7 days")}${tile(t.active30d, "people, last 30 days")}${tile(t.sessions7d, "logins, last 7 days")}${tile(t.sessions30d, "logins, last 30 days")}${tile(t.profiles, "profiles created")}${tile(t.boards, "boards")}${tile(t.publicBoards, "public boards")}</div><div class="detail"><h3>Logins per day <small class="hint">· last 30 days</small></h3><p class="hint"><span class="legend l1"></span>Logins <span class="legend l2"></span>Different people</p>${adminChart(u.days)}<p class="hint">A login is a visit that starts after at least 30 minutes away. ${since}</p></div><div class="detail"><h3>Recent logins</h3>${rows ? `<div class="table-wrap"><table class="admin-table"><thead><tr><th>When</th><th>Username</th><th>Email</th></tr></thead><tbody>${rows}</tbody></table></div>` : `<p class="hint">No logins recorded yet.</p>`}</div></section>`;
}
function adminUsersPanel() {
  const users = adminData.users;
  if (!users) return `<div class="empty">Loading users…</div>`;
  const q = adminFilter.trim().toLowerCase();
  const shown = users.filter(u => !q || [u.email, u.username, u.surname, u.firstNames, u.country].some(v => String(v).toLowerCase().includes(q)));
  const rows = shown.map(u => {
    const editing = adminUserEdit === u.subject;
    const name = u.hasProfile ? `${esc(u.firstNames)} ${esc(u.surname)}` : `<span class="hint">No profile yet</span>`;
    const status = u.suspended ? `<span class="pill bad">Paused</span>` : `<span class="pill ok">Active</span>`;
    const main = `<tr><td>${u.hasProfile ? avatarMarkup(u.username, u.avatarAt, "sm") : ""} <b>${esc(u.username || "—")}</b><br><small>${esc(u.email)}</small></td><td>${name}<br><small>${esc(u.country)}</small></td><td>${esc(adminAgo(u.lastSeen))}<br><small>${u.sessions} login${u.sessions === 1 ? "" : "s"}</small></td><td>${u.boards} board${u.boards === 1 ? "" : "s"}<br><small>${u.shared} shared</small></td><td>${status}</td><td class="access-cell">${u.email ? `<label class="lic"><input type="checkbox" data-lic="team" data-lic-email="${esc(u.email.toLowerCase())}" ${u.licence?.team ? "checked" : ""}> My Team</label><label class="lic"><input type="checkbox" data-lic="recruit" data-lic-email="${esc(u.email.toLowerCase())}" ${u.licence?.recruit ? "checked" : ""}> Recruit</label>` : "—"}</td><td class="admin-actions">${u.hasProfile ? `<button type="button" class="btn" data-user-edit="${esc(u.subject)}">${editing ? "Close" : "Edit"}</button>` : ""}<button type="button" class="btn" data-user-suspend="${esc(u.subject)}" data-suspend-to="${u.suspended ? "0" : "1"}">${u.suspended ? "Restore access" : "Pause access"}</button></td></tr>`;
    if (!editing) return main;
    const options = (adminData.countries || []).map(c => `<option ${c === u.country ? "selected" : ""}>${esc(c)}</option>`).join("");
    const form = `<tr class="admin-edit-row"><td colspan="7"><form class="admin-user-form" data-subject="${esc(u.subject)}"><label class="label">Username<input class="text" name="username" maxlength="20" value="${esc(u.username)}"></label><label class="label">Surname<input class="text" name="surname" maxlength="80" value="${esc(u.surname)}"></label><label class="label">First name(s)<input class="text" name="firstNames" maxlength="80" value="${esc(u.firstNames)}"></label><label class="label">Country<select class="select" name="country">${options}</select></label><div class="actions"><button class="btn primary" type="submit">Save profile</button>${u.avatarAt ? `<button type="button" class="btn danger" data-admin-avatar="${esc(u.username)}">Remove picture</button>` : ""}<button type="button" class="btn danger" data-user-delete="${esc(u.subject)}">Delete this person’s data</button></div><p class="hint">Changing a username updates it on everything they have shared. Deleting removes their boards, profile, picture, shared boards, comments and votes. They can sign in again and start fresh unless you pause their access.</p></form></td></tr>`;
    return main + form;
  }).join("");
  return `<section class="admin-section"><div class="inline-form"><input class="text search" id="adminUserFilter" type="search" placeholder="Search by name, username, email or country" value="${esc(adminFilter)}"><span class="hint">${shown.length} of ${users.length} people</span><label class="check notify-box"><input type="checkbox" id="licNotify" ${adminNotify ? "checked" : ""}> Email people when I give them new access</label></div><div class="table-wrap"><table class="admin-table"><thead><tr><th>Person</th><th>Name</th><th>Last seen</th><th>Boards</th><th>Status</th><th>Access</th><th></th></tr></thead><tbody>${rows || `<tr><td colspan="7" class="hint">No one matches.</td></tr>`}</tbody></table></div><p class="hint">Pausing blocks someone from using Hive until you restore them. Administrators can’t be paused.</p></section>`;
}
function adminEditor(e) {
  const b = e.board;
  const groups = b.groups.map((g, gi) => `<section class="admin-group"><div class="inline-form"><input class="text" data-ae="group" data-gi="${gi}" value="${esc(g.title)}" maxlength="180" aria-label="Header name"><button type="button" class="btn danger" data-ae-remove-group="${gi}">Remove header</button></div>${g.activities.map((a, ai) => `<div class="inline-form ae-row"><input class="text" data-ae="area" data-gi="${gi}" data-ai="${ai}" value="${esc(a.title)}" maxlength="240" aria-label="Focus area"><button type="button" class="linklike" data-ae-remove-area="${gi}.${ai}">Remove</button></div>`).join("")}<button type="button" class="btn" data-ae-add-area="${gi}">＋ Add focus area</button></section>`).join("");
  return `<div class="admin-editor"><label class="label">Board name<input class="text" data-ae="role" value="${esc(b.role)}" maxlength="160"></label><p class="hint">Changes are saved to the owner’s board. Scores and reflections on the focus areas you keep are left untouched. If the owner has Hive open, they need to refresh before editing, or their next save will overwrite yours. A shared public copy isn’t changed; remove it from public if it needs to go.</p>${groups}<div class="actions"><button type="button" class="btn" data-ae-add-group>＋ Add header</button><button type="button" class="btn primary" data-ae-save>Save changes</button><button type="button" class="btn" data-ae-cancel>Cancel</button></div></div>`;
}
function adminBoardsPanel() {
  const boards = adminData.boards;
  if (!boards) return `<div class="empty">Loading boards…</div>`;
  const q = adminFilter.trim().toLowerCase();
  const shown = boards.filter(x => !q || [x.board.role, x.ownerEmail, x.ownerUsername].some(v => String(v).toLowerCase().includes(q)));
  const list = shown.map(x => {
    const b = x.board, editing = adminEdit && adminEdit.boardId === b.id && adminEdit.ownerSubject === x.ownerSubject;
    const count = b.groups.reduce((n, g) => n + g.activities.length, 0) + b.loose.length;
    const detail = editing ? adminEditor(adminEdit) : `<div class="admin-groups">${b.groups.map(g => `<section class="admin-group"><h4>${esc(g.title)}</h4><ul>${g.activities.map(a => `<li>${esc(a.title)}</li>`).join("")}</ul></section>`).join("")}${b.loose.length ? `<section class="admin-group"><h4>Unsorted</h4><ul>${b.loose.map(a => `<li>${esc(a.title)}</li>`).join("")}</ul></section>` : ""}</div>`;
    const pending = adminEdit?.confirmDelete === `${x.ownerSubject}:${b.id}`;
    return `<details class="admin-board" ${editing ? "open" : ""}><summary>${esc(b.role)} <small>· ${x.ownerUsername ? esc(x.ownerUsername) + " · " : ""}${esc(x.ownerEmail)} · ${b.groups.length} headers · ${count} focus areas${x.skills ? ` · ${x.skills} skills` : ""} · updated ${esc(new Date(x.updatedAt).toLocaleDateString())}${x.publicId ? ` · <b>public</b>` : ""}</small></summary>${detail}${editing ? "" : `<div class="actions"><button type="button" class="btn" data-ab-edit="${esc(x.ownerSubject)}|${esc(b.id)}">Edit board</button>${x.publicId ? `<button type="button" class="btn" data-ab-unpublish="${esc(x.publicId)}">Remove from public</button>` : ""}<button type="button" class="btn danger" data-ab-delete="${esc(x.ownerSubject)}|${esc(b.id)}">${pending ? "Click again to delete permanently" : "Delete board"}</button></div>`}</details>`;
  }).join("");
  return `<section class="admin-section"><div class="inline-form"><input class="text search" id="adminUserFilter" type="search" placeholder="Search by role, username or email" value="${esc(adminFilter)}"><span class="hint">${shown.length} of ${boards.length} boards</span></div>${list || `<div class="empty">No boards match.</div>`}</section>`;
}
async function adminRefresh(tab = adminTab) { adminTab = tab; await loadAdmin(); render(); }
async function adminDo(path, body, message) {
  try { await api(path, { method: "POST", body: JSON.stringify(body) }); if (message) showToast(message); return true; }
  catch (error) { showToast(error.message); return false; }
}
function adminCaptureFilter(event) {
  if (event.target.id !== "adminUserFilter") return;
  adminFilter = event.target.value;
  const pos = event.target.selectionStart;
  render();
  const box = document.querySelector("#adminUserFilter");
  if (box) { box.focus(); try { box.setSelectionRange(pos, pos); } catch {} }
}
document.addEventListener("input", event => {
  adminCaptureFilter(event);
  const f = event.target.dataset?.ae;
  if (!f || !adminEdit) return;
  const gi = Number(event.target.dataset.gi), ai = Number(event.target.dataset.ai);
  if (f === "role") adminEdit.board.role = event.target.value;
  else if (f === "group") adminEdit.board.groups[gi].title = event.target.value;
  else if (f === "area") adminEdit.board.groups[gi].activities[ai].title = event.target.value;
});
document.addEventListener("submit", async event => {
  const form = event.target.closest?.(".admin-user-form");
  if (!form) return;
  event.preventDefault();
  const data = Object.fromEntries(new FormData(form));
  if (await adminDo("/api/admin/user/update", { subject: form.dataset.subject, ...data }, "Profile saved.")) { adminUserEdit = null; await adminRefresh("users"); }
});
document.addEventListener("click", async event => {
  const t = event.target;
  const tab = t.closest?.("[data-admin-tab]");
  if (tab) { adminEdit = null; adminUserEdit = null; adminFilter = ""; adminData[tab.dataset.adminTab] = adminData[tab.dataset.adminTab]; await adminRefresh(tab.dataset.adminTab); return; }
  const userEdit = t.closest?.("[data-user-edit]");
  if (userEdit) { adminUserEdit = adminUserEdit === userEdit.dataset.userEdit ? null : userEdit.dataset.userEdit; render(); return; }
  const suspend = t.closest?.("[data-user-suspend]");
  if (suspend) {
    const pause = suspend.dataset.suspendTo === "1";
    if (pause && !suspend.dataset.armed) { suspend.dataset.armed = "1"; suspend.textContent = "Click again to pause"; return; }
    if (await adminDo("/api/admin/user/suspend", { subject: suspend.dataset.userSuspend, suspended: pause }, pause ? "Access paused." : "Access restored.")) await adminRefresh("users");
    return;
  }
  const del = t.closest?.("[data-user-delete]");
  if (del) {
    if (!del.dataset.armed) { del.dataset.armed = "1"; del.textContent = "Click again to delete permanently"; return; }
    if (await adminDo("/api/admin/user/delete", { subject: del.dataset.userDelete }, "Person’s data deleted.")) { adminUserEdit = null; await adminRefresh("users"); }
    return;
  }
  const edit = t.closest?.("[data-ab-edit]");
  if (edit) {
    const [ownerSubject, boardId] = edit.dataset.abEdit.split("|");
    const found = adminData.boards.find(x => x.ownerSubject === ownerSubject && x.board.id === boardId);
    if (found) { adminEdit = { ownerSubject, boardId, board: structuredClone(found.board) }; render(); }
    return;
  }
  if (!adminEdit) {
    const unpub = t.closest?.("[data-ab-unpublish]");
    if (unpub) { if (await adminDo("/api/public/remove", { id: unpub.dataset.abUnpublish }, "Removed from public.")) await adminRefresh("boards"); return; }
  }
  const delBoard = t.closest?.("[data-ab-delete]");
  if (delBoard) {
    const [ownerSubject, boardId] = delBoard.dataset.abDelete.split("|");
    const mark = `${ownerSubject}:${boardId}`;
    if (adminEdit?.confirmDelete !== mark) { adminEdit = { confirmDelete: mark }; render(); return; }
    if (await adminDo("/api/admin/board/delete", { ownerSubject, boardId }, "Board deleted.")) { adminEdit = null; await adminRefresh("boards"); }
    return;
  }
  if (!adminEdit?.board) return;
  const addArea = t.closest?.("[data-ae-add-area]");
  if (addArea) { adminEdit.board.groups[Number(addArea.dataset.aeAddArea)].activities.push({ id: "", title: "" }); render(); return; }
  const rmArea = t.closest?.("[data-ae-remove-area]");
  if (rmArea) { const [gi, ai] = rmArea.dataset.aeRemoveArea.split(".").map(Number); adminEdit.board.groups[gi].activities.splice(ai, 1); render(); return; }
  const rmGroup = t.closest?.("[data-ae-remove-group]");
  if (rmGroup) { adminEdit.board.groups.splice(Number(rmGroup.dataset.aeRemoveGroup), 1); render(); return; }
  if (t.closest?.("[data-ae-add-group]")) { adminEdit.board.groups.push({ id: "", title: "New header", activities: [] }); render(); return; }
  if (t.closest?.("[data-ae-cancel]")) { adminEdit = null; render(); return; }
  if (t.closest?.("[data-ae-save]")) {
    const { ownerSubject, boardId, board } = adminEdit;
    if (await adminDo("/api/admin/board/save", { ownerSubject, boardId, board }, "Board saved.")) { adminEdit = null; await adminRefresh("boards"); }
  }
});


// ---- Board toolbar: icon buttons with hover / focus tooltips ----
const TOOL_ICONS = {
  export: '<path d="M12 4v11M7.5 10.5 12 15l4.5-4.5M5 19h14"/>',
  share: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3.2 3 14.8 0 18M12 3c-3 3.2-3 14.8 0 18"/>',
  people: '<circle cx="9" cy="8" r="3.2"/><path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6"/><circle cx="17" cy="9" r="2.5"/><path d="M17 14.2c2.4.3 4 2.4 4 5"/>',
  refine: '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8z"/>',
  header: '<path d="M8 3h8l5 9-5 9H8l-5-9z"/><path d="M12 9v6M9 12h6"/>',
  person: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.6-3.6 3.2-5.5 6.5-5.5s5.9 1.9 6.5 5.5"/><path d="M19 8v6M16 11h6"/>'
};
function toolButton(icon, tip, attrs = "", on = false) {
  return `<button type="button" class="icon-btn${on ? " on" : ""}" ${attrs} data-tip="${esc(tip)}" aria-label="${esc(tip)}"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${TOOL_ICONS[icon]}</svg></button>`;
}
function boardTools(b) {
  const shared = myPublished[b.id];
  return `<div class="board-tools" role="toolbar" aria-label="Board tools">${toolButton("header", "Add a header", "data-add-header")}${toolButton("refine", "Refine with AI: make a new, improved copy of this board", "data-refine-toggle")}${toolButton("share", shared ? "Shared publicly in " + shared.category + ". Click to update or stop sharing" : "Share this board publicly", "data-share-toggle", !!shared)}${toolButton("person", "Send a private copy to a person (not the community)", "data-sendp-toggle", personShareOpen)}${toolButton("export", "Export this map (print or save as PDF)", 'data-export="map"')}</div>`;
}

// ---- Editing headers and focus areas: safe deletes and easy moves ----
var selectedAreas = new Set(), pendingDelete = null, dragIds = [];
const MOVE_HINT = "Tick focus areas, then click a header below to move them there. Or drag the ⠿ handle onto a header.";
const hasAssessment = a => !!(a?.notes && (a.notes.score || String(a.notes.today || "").trim() || String(a.notes.done || "").trim() || String(a.notes.gap || "").trim()));
function assessmentNote(a) {
  const parts = [];
  if (a.notes?.score) parts.push(`a score of ${a.notes.score}/5`);
  const n = ["today", "done", "gap"].filter(k => String(a.notes?.[k] || "").trim()).length;
  if (n) parts.push(`${n} written note${n === 1 ? "" : "s"}`);
  return parts.join(" and ");
}
function deleteBanner(b, group) {
  if (!pendingDelete) return "";
  if (pendingDelete.type === "area") {
    const a = findArea(pendingDelete.id);
    if (!a) return "";
    return `<div class="detail confirm-banner" role="alert"><p><b>Delete “${esc(a.title)}”?</b> Your self-assessment for it includes ${esc(assessmentNote(a))}. Deleting it removes that permanently.</p><div class="actions"><button type="button" class="btn danger" data-confirm-delete-area>Delete anyway</button><button type="button" class="btn" data-cancel-pending>Keep it</button></div><p class="hint">Not sure? Keep it and move it to another header instead.</p></div>`;
  }
  const n = group.activities.length, assessed = group.activities.filter(hasAssessment).length;
  const targets = b.groups.filter(g => g.id !== group.id).map(g => `<option value="${esc(g.id)}">${esc(g.title)}</option>`).join("") + `<option value="loose">Unsorted</option>`;
  const lost = assessed ? ` ${assessed} of them already ${assessed === 1 ? "has" : "have"} self-assessment scores or notes, which would be lost.` : "";
  return `<div class="detail confirm-banner" role="alert"><p><b>Delete the header “${esc(group.title)}”?</b> It contains ${n} focus area${n === 1 ? "" : "s"}.${lost}</p><div class="actions"><button type="button" class="btn danger" data-confirm-delete-group="all">Delete header and ${n === 1 ? "its focus area" : "all " + n + " focus areas"}</button><button type="button" class="btn" data-cancel-pending>Cancel</button></div><div class="inline-form"><label class="label" for="keepTarget">Or keep the focus areas, with their scores and notes, and move them to</label><select id="keepTarget" class="select">${targets}</select><button type="button" class="btn" data-confirm-delete-group="keep">Delete header, keep focus areas</button></div></div>`;
}
function moveStrip(b, group) {
  const chips = b.groups.map((g, i) => g.id === group.id ? "" : `<button type="button" class="move-chip" data-move-to="${esc(g.id)}" data-style="${hexColors(i, b.groups.length)}">${esc(g.title)}</button>`).join("");
  return `<div class="move-strip"><div class="hint" id="moveHint">${MOVE_HINT}</div><div class="chips">${chips}<button type="button" class="move-chip unsorted" data-move-to="loose">Unsorted</button></div></div>`;
}
function refreshMoveBar() {
  const n = selectedAreas.size;
  document.querySelectorAll(".move-chip").forEach(c => c.classList.toggle("ready", n > 0));
  const hint = document.querySelector("#moveHint");
  if (hint) hint.textContent = n ? `${n} selected. Click a header below to move ${n === 1 ? "it" : "them"} there.` : MOVE_HINT;
}
async function moveAreas(ids, to) {
  const b = board(); let count = 0;
  for (const id of ids) { const area = findArea(id); if (area) { moveArea(area, to); count++; } }
  selectedAreas.clear();
  if (!count) return;
  const name = to === "loose" ? "Unsorted" : b.groups.find(g => g.id === to)?.title || "the header";
  await save(); normalize();
  showToast(`Moved ${count} focus area${count === 1 ? "" : "s"} to “${name}”. Scores and notes moved with ${count === 1 ? "it" : "them"}.`);
  render();
}
async function deleteArea(id) {
  const b = board();
  for (const g of b.groups) g.activities = g.activities.filter(a => a.id !== id);
  b.loose = b.loose.filter(a => a.id !== id);
  selectedAreas.delete(id); pendingDelete = null;
  await save(); render();
}
async function requestDeleteArea(id) {
  const a = findArea(id);
  if (a && hasAssessment(a)) { pendingDelete = { type: "area", id }; render(); document.querySelector(".confirm-banner")?.scrollIntoView({ block: "nearest" }); }
  else await deleteArea(id);
}
async function removeGroup(id, mode, target) {
  const b = board(), group = b.groups.find(g => g.id === id);
  if (!group) return;
  if (mode === "keep") for (const a of [...group.activities]) moveArea(a, target);
  b.groups = b.groups.filter(g => g.id !== id);
  selectedAreas.clear(); pendingDelete = null; activeGroupId = null; screen = "overview";
  await save(); normalize();
  showToast(mode === "keep" ? "Header deleted. Its focus areas were kept." : "Header deleted.");
  render();
}
document.addEventListener("change", event => {
  const box = event.target.closest?.("[data-pick-area]");
  if (!box) return;
  if (box.checked) selectedAreas.add(box.dataset.pickArea); else selectedAreas.delete(box.dataset.pickArea);
  box.closest(".activity")?.classList.toggle("selected", box.checked);
  refreshMoveBar();
});
document.addEventListener("click", async event => {
  const t = event.target;
  const chip = t.closest?.("[data-move-to]");
  if (chip) {
    if (!selectedAreas.size) { showToast("Tick one or more focus areas first, or drag one onto a header."); return; }
    await moveAreas([...selectedAreas], chip.dataset.moveTo); return;
  }
  if (t.closest?.("[data-delete-header]")) {
    const group = board()?.groups.find(g => g.id === activeGroupId);
    if (!group) return;
    if (!group.activities.length) { await removeGroup(group.id, "all"); return; }
    pendingDelete = { type: "group", id: group.id }; render();
    document.querySelector(".confirm-banner")?.scrollIntoView({ block: "nearest" }); return;
  }
  if (t.closest?.("[data-confirm-delete-area]")) { if (pendingDelete?.type === "area") await deleteArea(pendingDelete.id); return; }
  const confirmGroup = t.closest?.("[data-confirm-delete-group]");
  if (confirmGroup && pendingDelete?.type === "group") { await removeGroup(pendingDelete.id, confirmGroup.dataset.confirmDeleteGroup, document.querySelector("#keepTarget")?.value || "loose"); return; }
  if (t.closest?.("[data-cancel-pending]")) { pendingDelete = null; render(); }
});
document.addEventListener("dragstart", event => {
  const handle = event.target.closest?.("[data-drag-area]");
  if (!handle) return;
  const id = handle.dataset.dragArea;
  dragIds = selectedAreas.has(id) ? [...selectedAreas] : [id];
  event.dataTransfer.setData("text/plain", id); event.dataTransfer.effectAllowed = "move";
  document.querySelectorAll(".move-chip").forEach(c => c.classList.add("ready"));
});
document.addEventListener("dragend", () => { document.querySelectorAll(".move-chip").forEach(c => c.classList.remove("over")); refreshMoveBar(); });
document.addEventListener("dragover", event => { const chip = event.target.closest?.(".move-chip"); if (!chip) return; event.preventDefault(); chip.classList.add("over"); });
document.addEventListener("dragleave", event => { event.target.closest?.(".move-chip")?.classList.remove("over"); });
document.addEventListener("drop", async event => {
  const chip = event.target.closest?.(".move-chip");
  if (!chip) return;
  event.preventDefault();
  const ids = dragIds.length ? dragIds : [event.dataTransfer.getData("text/plain")];
  dragIds = [];
  await moveAreas(ids, chip.dataset.moveTo);
});


// ---- Community hub: Hive Groups, discussions and activity ----
var groupsData = null, groupOpen = null, postOpen = null, groupOffer = null, feedData = null, createGroupOpen = false, lastPersonalView = "framework";
const plural = (n, word, many) => `${n} ${n === 1 ? word : many || word + "s"}`;
const timeAgo = iso => {
  const mins = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (mins < 2) return "just now"; if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60); if (hours < 48) return `${hours} h ago`;
  return new Date(iso).toLocaleDateString();
};
const HUB_COPY = {
  community: ["Community", "Learn from people in similar roles", "Browse role maps shared by colleagues, join a Hive Group, and swap ideas with others who do the same job."]
};
function hubHeader() {
  const [eyebrow, title, sub] = HUB_COPY[currentSection()] || HUB_COPY.community;
  return `<header class="top hub-top"><div><div class="eyebrow">${esc(eyebrow)}</div><h1 class="title">${esc(title)}</h1><p class="sub">${esc(sub)}</p></div></header>`;
}
async function loadGroups() {
  try { groupsData = (await api("/api/groups")).groups; } catch (error) { showToast(error.message); groupsData = groupsData || []; }
}
async function openGroup(id) {
  try { groupOpen = (await api("/api/groups/" + encodeURIComponent(id))).group; } catch (error) { showToast(error.message); groupOpen = null; }
  postOpen = null;
}
async function openPost(gid, pid) {
  try { postOpen = (await api(`/api/groups/${encodeURIComponent(gid)}/post/${encodeURIComponent(pid)}`)).post; } catch (error) { showToast(error.message); postOpen = null; }
}
async function loadFeed() {
  try { feedData = (await api("/api/community/feed")).items; } catch (error) { showToast(error.message); feedData = feedData || []; }
}
async function offerGroups(b) {
  try {
    const result = await api(`/api/groups/suggest?role=${encodeURIComponent(b.role)}`);
    groupOffer = result.groups.length ? { boardId: b.id, groups: result.groups } : null;
    if (groupOffer && view === "framework" && state.selectedBoardId === b.id) render();
  } catch { /* suggestions are optional */ }
}
function groupOfferBanner(b) {
  if (!groupOffer || groupOffer.boardId !== b.id || !groupOffer.groups.length) return "";
  const rows = groupOffer.groups.map(g => `<div class="offer-row"><span><b>${esc(g.name)}</b> <small>· ${plural(g.members, "member")}</small><br><small>${esc(g.blurb)}</small></span><span class="actions"><button type="button" class="btn primary" data-offer-join="${esc(g.id)}">Join</button><button type="button" class="btn" data-offer-dismiss="${esc(g.id)}">Not for me</button></span></div>`).join("");
  return `<section class="detail offer-banner"><div><b>Connect with people in similar roles</b><p class="hint">“${esc(b.role)}” overlaps with ${groupOffer.groups.length > 1 ? "these Hive Groups" : "a Hive Group"}. Join to swap ideas and get feedback from others who do the job.</p></div><div class="inline-form"><label class="label" for="offerHeadline">Role to show next to your name</label><input class="text" id="offerHeadline" maxlength="60" value="${esc(b.role)}"><span class="hint">Optional. Clear it to show only your username.</span></div><div class="offer-list">${rows}</div><button type="button" class="linklike" data-offer-close>Maybe later</button></section>`;
}
function groupsView() {
  if (postOpen) return postDetail(postOpen);
  if (groupOpen) return groupDetail(groupOpen);
  if (!groupsData) return `<div class="empty">Loading groups…</div>`;
  const mine = groupsData.filter(g => g.isMember), others = groupsData.filter(g => !g.isMember);
  const card = g => `<article class="group-card ${g.isMember ? "joined" : ""}"><div class="eyebrow">${g.seeded ? "Hive Group" : "Created by " + esc(g.createdByName)}</div><h3>${esc(g.name)}</h3><p>${esc(g.blurb)}</p><p class="hint">👥 ${plural(g.members, "member")} · 💬 ${plural(g.posts, "topic")}${g.lastPostAt ? " · last post " + esc(timeAgo(g.lastPostAt)) : ""}</p><div class="actions"><button type="button" class="btn ${g.isMember ? "" : "primary"}" data-group-open="${esc(g.id)}">${g.isMember ? "Open group" : "View group"}</button>${g.isMember ? `<span class="pill ok">Joined</span>` : ""}</div></article>`;
  const form = createGroupOpen ? `<form class="detail" id="createGroupForm"><h3>Create a Hive Group</h3><p class="hint">Start a group for a role, craft or interest that isn’t covered yet. People whose boards match your keywords will be invited to join.</p><label class="label" for="cgName">Group name</label><input class="text" id="cgName" name="name" required minlength="3" maxlength="50" placeholder="e.g. Developer Relations"><label class="label" for="cgBlurb">What is it for?</label><input class="text" id="cgBlurb" name="blurb" required minlength="10" maxlength="200" placeholder="One sentence about who it’s for and what you’ll discuss"><label class="label" for="cgKeywords">Role keywords (comma separated)</label><input class="text" id="cgKeywords" name="keywords" maxlength="200" placeholder="developer relations, devrel, advocate"><div class="actions"><button class="btn primary" type="submit">Create group</button><button type="button" class="btn" data-create-group-toggle>Cancel</button></div></form>` : "";
  return `<section><div class="section-head"><div><h2>Hive Groups</h2><p>Communities of people in similar roles. Post a topic, ask for feedback, and learn how others approach the work.</p></div><div class="actions"><button type="button" class="btn" data-create-group-toggle>＋ Create a group</button></div></div>${form}${mine.length ? `<h3 class="group-heading">Your groups</h3><div class="group-grid">${mine.map(card).join("")}</div>` : ""}<h3 class="group-heading">${mine.length ? "More groups" : "All groups"}</h3><div class="group-grid">${others.map(card).join("") || `<p class="hint">You’ve joined every group.</p>`}</div></section>`;
}
function personLine(name, avatar, extra = "") {
  return `<span class="person">${avatarMarkup(name, avatar, "sm")} <b>${esc(name)}</b>${extra}</span>`;
}
function groupDetail(g) {
  const joinBox = g.isMember
    ? `<form class="detail" id="newPostForm"><h3>Start a discussion</h3><label class="label" for="postTitle">Topic</label><input class="text" id="postTitle" name="title" required minlength="3" maxlength="120" placeholder="e.g. How do you structure your quarterly partner reviews?"><label class="label" for="postBody">Details</label><textarea class="text" id="postBody" name="body" rows="4" required maxlength="2000" placeholder="Share context, ask for feedback, or offer something that worked for you."></textarea><div class="actions"><button class="btn primary" type="submit">Post to the group</button><span class="hint">Be kind and keep it professional. Posts are visible to everyone who signs in to Hive.</span></div></form>`
    : `<div class="detail inline-form"><label class="label" for="grpHeadline">Role to show next to your name</label><input class="text" id="grpHeadline" maxlength="60" value="${esc(board()?.role || "")}" placeholder="e.g. Partner Manager"><span class="hint">Optional.</span><button type="button" class="btn primary" data-group-join="${esc(g.id)}">Join this group</button></div>`;
  const posts = g.posts.map(p => `<article class="topic"><button type="button" class="topic-title" data-post-open="${esc(g.id)}|${esc(p.id)}">${esc(p.title)}</button><p>${esc(p.snippet)}${p.snippet.length >= 220 ? "…" : ""}</p><p class="hint">${personLine(p.author, p.authorAvatar)} · ${esc(timeAgo(p.createdAt))} · 💬 ${p.replies} · 👍 ${p.helpful}</p></article>`).join("");
  const members = g.members.map(m => `<li>${personLine(m.username, m.avatarAt, m.mine ? " (you)" : "")}${m.headline ? `<br><small>${esc(m.headline)}</small>` : ""}</li>`).join("");
  return `<section><button class="back" type="button" data-group-back>← All groups</button><div class="section-head"><div><div class="eyebrow">${g.seeded ? "Hive Group" : "Created by " + esc(g.createdByName)}</div><h2>${esc(g.name)}</h2><p>${esc(g.blurb)}</p><p class="hint">👥 ${plural(g.members.length, "member")} · 💬 ${plural(g.posts.length, "topic")}</p></div><div class="actions">${g.isMember ? `<button type="button" class="btn" data-group-leave="${esc(g.id)}">Leave group</button>` : ""}${g.canDelete ? `<button type="button" class="btn danger" data-group-delete="${esc(g.id)}">Delete group</button>` : ""}</div></div><div class="group-layout"><div>${joinBox}<h3 class="group-heading">Discussions</h3>${posts || `<div class="empty">No discussions yet.${g.isMember ? " Start the first one above." : " Join the group to start one."}</div>`}</div><aside class="group-members detail"><h3>Members</h3><p class="hint">People in this group. Only usernames and the role they chose to show are visible.</p><ul>${members || `<li class="hint">No members yet.</li>`}</ul></aside></div></section>`;
}
function postDetail(p) {
  const replies = p.replies.map(r => `<article class="comment"><div class="comment-head">${avatarMarkup(r.author, r.authorAvatar, "sm")}<b>${esc(r.author)}${r.mine ? " (you)" : ""}</b><span class="hint">${esc(timeAgo(r.createdAt))}</span>${r.canDelete ? `<button type="button" class="linklike" data-reply-delete="${esc(r.id)}">Delete</button>` : ""}</div><p>${esc(r.text)}</p></article>`).join("");
  const form = p.isMember
    ? `<form id="replyForm" class="detail"><label class="label" for="replyText">Add a reply</label><textarea class="text" id="replyText" name="text" rows="3" required maxlength="1500" placeholder="Share your experience or feedback"></textarea><div class="actions"><button class="btn primary" type="submit">Reply</button></div></form>`
    : `<p class="hint">Join <b>${esc(p.groupName)}</b> to reply.</p>`;
  return `<section><button class="back" type="button" data-post-back>← ${esc(p.groupName)}</button><article class="detail topic-full"><div class="eyebrow">${esc(p.groupName)}</div><h2>${esc(p.title)}</h2><p class="hint">${personLine(p.author, p.authorAvatar)} · ${esc(timeAgo(p.createdAt))}</p><p class="topic-body">${esc(p.body)}</p><div class="actions">${p.mine ? "" : `<button type="button" class="btn ${p.myHelpful ? "primary" : ""}" data-post-helpful="${esc(p.id)}">👍 Helpful · ${p.helpful}</button>`}${p.mine ? `<span class="hint">👍 ${p.helpful} found this helpful</span>` : ""}${p.canDelete ? `<button type="button" class="btn danger" data-post-delete="${esc(p.id)}">Delete topic</button>` : ""}</div></article><h3 class="group-heading">${plural(p.replies.length, "reply").replace("replys", "replies")}</h3>${replies || `<p class="hint">No replies yet.</p>`}${form}</section>`;
}
function feedView() {
  if (!feedData) return `<div class="empty">Loading activity…</div>`;
  const rows = feedData.map(i => i.type === "post"
    ? `<article class="feed-item">${avatarMarkup(i.author, i.avatar, "md")}<div><p><b>${esc(i.author)}</b> started a discussion in <button type="button" class="linklike" data-feed-group="${esc(i.groupId)}">${esc(i.groupName)}</button></p><p><button type="button" class="topic-title" data-feed-post="${esc(i.groupId)}|${esc(i.postId)}">${esc(i.text)}</button></p><p class="hint">${esc(timeAgo(i.at))} · 💬 ${i.replies}</p></div></article>`
    : `<article class="feed-item">${avatarMarkup(i.author, i.avatar, "md")}<div><p><b>${esc(i.author)}</b> commented on <button type="button" class="linklike" data-feed-board="${esc(i.boardId)}">${esc(i.boardRole)}</button></p><p class="feed-quote">“${esc(i.text)}”</p><p class="hint">${esc(timeAgo(i.at))}</p></div></article>`).join("");
  return `<section><div class="section-head"><div><h2>Latest activity</h2><p>Recent comments on public boards and new discussions in Hive Groups.</p></div></div>${rows || `<div class="empty">Nothing here yet. Comment on a public board or start a discussion in a group.</div>`}</section>`;
}
function currentSection() {
  if (["public", "groups", "feed", "skillstable"].includes(view)) return "community";
  if (view === "hive" || view === "give" || view === "profile" || view === "invite" || view === "watching") return "mine";
  if (view === "team") return "team";
  if (view === "recruit") return "recruit";
  if (view === "flight") return "flight";
  if (view === "pathways") return "pathways";
  if (view === "strategy") return "strategy";
  if (view === "company") return "company";
  if (view === "hiring") return "hiring";
  if (view === "admin") return "admin";
  return "jobs";
}
async function loadViewData() {
  if (view === "public") await loadPublic();
  else if (view === "groups") await loadGroups();
  else if (view === "feed") await loadFeed();
  else if (view === "skillstable") await loadSkillsCommunity();
  else if (view === "hive") { hiveData = null; }
  else if (view === "invite") { invData = null; invResults = null; }
  else if (view === "watching") { wtOpen = null; fbPanelKey = ""; await loadWatching(); }
  else if (view === "feedback") { fbPanelKey = ""; fbReqOpen = false; }
  else if (view === "team") { teamOpen = null; fbMember = ""; fbPanelKey = ""; await loadTeams(); }
  else if (view === "recruit") { rPlan = null; rSaved = false; await loadRPlans(); }
  else if (view === "flight") { fpTab = "mine"; fpBoard = fpLibOpen = null; fpNew = false; await loadFlight(); }
  else if (view === "pathways") { pwBoard = null; pwNew = false; await loadPathways(); }
  else if (view === "strategy") { stStep = "context"; await loadStrategy(); }
  else if (view === "company") { if (company?.canEdit) await loadCompany(); }
  else if (view === "admin" && viewer?.isAdmin) { adminTab = "usage"; adminEdit = adminUserEdit = null; adminFilter = ""; await loadAdmin(); }
}
async function refreshGroup(gid) {
  await openGroup(gid); await loadGroups(); render();
}
document.addEventListener("click", async event => {
  const t = event.target;
  const section = t.closest?.("[data-section]");
  if (section) {
    const want = section.dataset.section;
    view = want === "mine" ? "hive" : want === "jobs" ? lastPersonalView : want === "community" ? "public" : want;
    screen = "overview"; shareOpen = false; publicOpen = null; groupOpen = null; postOpen = null;
    await loadViewData(); render(); window.scrollTo({ top: 0 }); return;
  }
  if (t.closest?.("[data-create-group-toggle]")) { createGroupOpen = !createGroupOpen; render(); document.querySelector("#cgName")?.focus(); return; }
  const open = t.closest?.("[data-group-open],[data-feed-group]");
  if (open) { await openGroup(open.dataset.groupOpen || open.dataset.feedGroup); view = "groups"; render(); window.scrollTo({ top: 0 }); return; }
  if (t.closest?.("[data-group-back]")) { groupOpen = null; postOpen = null; await loadGroups(); render(); return; }
  const postBtn = t.closest?.("[data-post-open],[data-feed-post]");
  if (postBtn) {
    const [gid, pid] = (postBtn.dataset.postOpen || postBtn.dataset.feedPost).split("|");
    if (!groupOpen || groupOpen.id !== gid) await openGroup(gid);
    await openPost(gid, pid); view = "groups"; render(); window.scrollTo({ top: 0 }); return;
  }
  if (t.closest?.("[data-post-back]")) { postOpen = null; await openGroup(groupOpen?.id || ""); render(); return; }
  const feedBoard = t.closest?.("[data-feed-board]");
  if (feedBoard) { view = "public"; await loadPublic(); await openPublic(feedBoard.dataset.feedBoard); render(); window.scrollTo({ top: 0 }); return; }
  const join = t.closest?.("[data-group-join]");
  if (join) {
    try { await api("/api/groups/join", { method: "POST", body: JSON.stringify({ id: join.dataset.groupJoin, headline: document.querySelector("#grpHeadline")?.value || "" }) }); showToast("You’ve joined the group."); await refreshGroup(join.dataset.groupJoin); }
    catch (error) { showToast(error.message); }
    return;
  }
  const leave = t.closest?.("[data-group-leave]");
  if (leave) { try { await api("/api/groups/leave", { method: "POST", body: JSON.stringify({ id: leave.dataset.groupLeave }) }); showToast("You’ve left the group."); await refreshGroup(leave.dataset.groupLeave); } catch (error) { showToast(error.message); } return; }
  const delGroup = t.closest?.("[data-group-delete]");
  if (delGroup) {
    if (!delGroup.dataset.armed) { delGroup.dataset.armed = "1"; delGroup.textContent = "Click again to delete the group and all its posts"; return; }
    try { await api("/api/groups/delete", { method: "POST", body: JSON.stringify({ id: delGroup.dataset.groupDelete }) }); groupOpen = null; showToast("Group deleted."); await loadGroups(); render(); } catch (error) { showToast(error.message); }
    return;
  }
  const helpful = t.closest?.("[data-post-helpful]");
  if (helpful && postOpen) { try { await api("/api/groups/helpful", { method: "POST", body: JSON.stringify({ groupId: postOpen.groupId, postId: postOpen.id }) }); await openPost(postOpen.groupId, postOpen.id); render(); } catch (error) { showToast(error.message); } return; }
  const delPost = t.closest?.("[data-post-delete]");
  if (delPost && postOpen) {
    if (!delPost.dataset.armed) { delPost.dataset.armed = "1"; delPost.textContent = "Click again to delete"; return; }
    try { const gid = postOpen.groupId; await api("/api/groups/post/delete", { method: "POST", body: JSON.stringify({ groupId: gid, postId: postOpen.id }) }); showToast("Topic deleted."); postOpen = null; await refreshGroup(gid); } catch (error) { showToast(error.message); }
    return;
  }
  const delReply = t.closest?.("[data-reply-delete]");
  if (delReply && postOpen) { try { await api("/api/groups/reply/delete", { method: "POST", body: JSON.stringify({ groupId: postOpen.groupId, postId: postOpen.id, replyId: delReply.dataset.replyDelete }) }); await openPost(postOpen.groupId, postOpen.id); render(); } catch (error) { showToast(error.message); } return; }
  const offerJoin = t.closest?.("[data-offer-join]");
  if (offerJoin && groupOffer) {
    const gid = offerJoin.dataset.offerJoin;
    try {
      await api("/api/groups/join", { method: "POST", body: JSON.stringify({ id: gid, headline: document.querySelector("#offerHeadline")?.value || "" }) });
      const name = groupOffer.groups.find(g => g.id === gid)?.name || "the group";
      groupOffer.groups = groupOffer.groups.filter(g => g.id !== gid); groupsData = null;
      showToast(`Joined ${name}. Find it under Community → Hive Groups.`); render();
    } catch (error) { showToast(error.message); }
    return;
  }
  const offerNo = t.closest?.("[data-offer-dismiss]");
  if (offerNo && groupOffer) { const gid = offerNo.dataset.offerDismiss; api("/api/groups/dismiss", { method: "POST", body: JSON.stringify({ id: gid }) }).catch(() => {}); groupOffer.groups = groupOffer.groups.filter(g => g.id !== gid); render(); return; }
  if (t.closest?.("[data-offer-close]")) { groupOffer = null; render(); }
});
document.addEventListener("submit", async event => {
  const form = event.target;
  if (form.id === "createGroupForm") {
    event.preventDefault();
    try { const result = await api("/api/groups/create", { method: "POST", body: JSON.stringify(Object.fromEntries(new FormData(form))) }); createGroupOpen = false; showToast("Group created. You’re its first member."); await loadGroups(); await openGroup(result.id); render(); window.scrollTo({ top: 0 }); }
    catch (error) { showToast(error.message); }
  } else if (form.id === "newPostForm" && groupOpen) {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(form));
    try { await api("/api/groups/post", { method: "POST", body: JSON.stringify({ groupId: groupOpen.id, ...data }) }); showToast("Posted."); await refreshGroup(groupOpen.id); }
    catch (error) { showToast(error.message); }
  } else if (form.id === "replyForm" && postOpen) {
    event.preventDefault();
    try { await api("/api/groups/reply", { method: "POST", body: JSON.stringify({ groupId: postOpen.groupId, postId: postOpen.id, text: new FormData(form).get("text") }) }); await openPost(postOpen.groupId, postOpen.id); render(); }
    catch (error) { showToast(error.message); }
  }
});


var adminNotify = true;
async function adminSetAccess(body) {
  try {
    const r = await api("/api/admin/licence", { method: "POST", body: JSON.stringify({ ...body, notify: adminNotify }) });
    const who = String(body.email);
    if (r.emailed === true) showToast("Access updated. Email sent to " + who + ".");
    else if (r.emailed === false) showToast("Access updated, but the email wasn’t sent: " + r.emailMessage);
    else showToast("Access updated.");
    return true;
  } catch (error) { showToast(error.message); return false; }
}

// ---- My Team: managers build teams, assign boards and compare self-assessments ----
var features = {}, assignments = [], myTeams = [], teamsData = null, teamOpen = null, teamTab = "people", teamTpl = "", lastInvite = null;
const TEAM_TABS = [["people", "People"], ["boards", "Team boards"], ["view", "Team view"]];
async function loadTeams() {
  if (myTeams.length) await loadReviewsMine();
  if (!features.team) return;
  try { teamsData = (await api("/api/team/list")).teams; } catch (error) { showToast(error.message); teamsData = teamsData || []; }
}
async function openTeam(id, tab, person, ptab) {
  try {
    teamOpen = await api("/api/team/" + encodeURIComponent(id));
    reviewOpen = null; progressMember = ""; await loadTeamReviews(id);
    tab = { feedback: "people", reviews: "people", cf: "people" }[tab] || tab;
    if (tab && TEAM_TABS.some(t => t[0] === tab)) teamTab = tab;
    if (person) { try { person = decodeURIComponent(person); } catch {} teamPerson = person; teamPTab = TP_TABS.some(x => x[0] === ptab) ? ptab : "overview"; }
    if (!teamOpen.templates.some(t => t.id === teamTpl)) teamTpl = teamOpen.templates[0]?.id || "";
  } catch (error) { showToast(error.message); teamOpen = null; }
}
function teamHeader() {
  return `<header class="top hub-top"><div><div class="eyebrow">My Team</div><h1 class="title">Build and understand your team</h1><p class="sub">Create a team, give each person a role map, and see where the team is strong and where it has gaps. People share scores only, never their notes.</p></div></header>`;
}
function lockedPage(name, text) {
  return `<section class="detail locked"><h2>🔒 ${esc(name)} isn’t enabled for your account</h2><p>${esc(text)}</p><p class="hint">It’s an optional extra, licensed per person. Ask your Hive administrator to switch it on for your email address.</p></section>`;
}
function teamView() {
  const mine = memberBoardsPanel();
  if (!features.team) return mine + lockedPage("My Team", "My Team lets a manager set up a team, assign role maps to each person, and compare everyone’s self-assessments in one view.");
  if (!teamsData) return `<div class="empty">Loading your teams…</div>`;
  if (!teamOpen) {
    const cards = teamsData.map(t => `<article class="group-card"><h3>${esc(t.name)}</h3><p class="hint">👥 ${plural(t.members, "person").replace("persons", "people")} · 🧩 ${plural(t.boards, "board")}</p><div class="actions"><button type="button" class="btn primary" data-team-open="${esc(t.id)}">Open team</button></div></article>`).join("");
    return mine + `<section><div class="section-head"><div><h2>Your teams</h2></div></div>${cards ? `<div class="group-grid">${cards}</div>` : `<div class="empty">You haven’t set up a team yet. Name one below to begin.</div>`}<form class="detail inline-form" id="teamCreateForm"><label class="label" for="teamName">Team name</label><input class="text" id="teamName" name="name" required minlength="2" maxlength="60" placeholder="e.g. EMEA Partnerships"><button class="btn primary" type="submit">Create team</button></form></section>`;
  }
  const t = teamOpen;
  const tabs = `<nav class="tabs" aria-label="Team sections">${TEAM_TABS.map(([k, l]) => `<button type="button" class="tab ${teamTab === k ? "active" : ""}" data-team-tab="${k}">${l}</button>`).join("")}</nav>`;
  const body = teamTab === "boards" ? teamBoardsPanel(t) : teamTab === "view" ? teamCompare(t) : teamPerson ? teamPersonPage(t) : teamPeoplePanel(t);
  return `<section><button class="back" type="button" data-team-back>← All teams</button><div class="section-head"><div><div class="eyebrow">Team</div><h2>${esc(t.team.name)}</h2></div><div class="actions"><button type="button" class="btn danger" data-team-delete="${esc(t.team.id)}">Delete team</button></div></div>${tabs}${body}</section>`;
}
function tplOptions(t, selected, blankLabel) {
  return `${blankLabel ? `<option value="">${esc(blankLabel)}</option>` : ""}${t.templates.map(x => `<option value="${esc(x.id)}" ${x.id === selected ? "selected" : ""}>${esc(x.role)}</option>`).join("")}`;
}
function tplTotal(tpl) { return tpl.groups.reduce((n, g) => n + g.activities.length, 0) + (tpl.loose || []).length + (tpl.skills?.items?.length || 0); }
function inviteMail(added, tpl, teamName) {
  const link = location.origin;
  const subject = `Join ${teamName} on Hive`;
  const body = `Hi,\n\nI've set up our team "${teamName}" on Hive, a tool for mapping what our roles involve and assessing ourselves against them.\n\n${tpl ? `I've already created a board for you: "${tpl}". When you sign in, you'll go straight to it.\n\n` : ""}1. Open ${link}\n2. Sign in with your work email\n3. Create your short profile (name, country, username and a picture)\n4. ${tpl ? "Review your board and rate yourself 1 to 5 on each focus area" : "Open the board I assign you and rate yourself 1 to 5 on each focus area"}\n\nYou can choose whether I see your scores. I can only ever see the 1 to 5 scores, never your notes.\n\nThanks!`;
  return { subject, body, to: added.join(","), href: `mailto:?bcc=${encodeURIComponent(added.join(","))}&subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}` };
}
function teamAddPeople(t) {
  const rows = t.members.map(m => {
    const tpl = t.templates.find(x => x.id === m.templateId);
    const total = tpl ? tplTotal(tpl) : 0;
    const status = m.status === "joined" ? (m.accepted ? `<span class="pill ok">Started</span>` : `<span class="pill">Signed in</span>`) : `<span class="pill wait">Invited</span>`;
    const progress = !tpl ? "—" : !m.accepted ? "Not started" : !m.share ? "Not sharing scores" : `${m.scored} of ${total} scored`;
    return `<tr><td>${m.username ? avatarMarkup(m.username, m.avatarAt, "sm") + " " : ""}<div>${esc(m.name || m.email)}</div>${m.name ? `<small>${esc(m.email)}</small>` : ""}</td><td>${status}${m.emailedAt ? `<br><small>Emailed ${esc(new Date(m.emailedAt).toLocaleDateString())}</small>` : ""}</td><td><select class="text" data-assign-member="${esc(m.email)}" aria-label="Board for ${esc(m.email)}">${tplOptions(t, m.templateId, "— No board yet —")}</select></td><td>${esc(progress)}</td><td>${features.email && !m.accepted ? `<button type="button" class="linklike" data-send-one="${esc(m.email)}">${m.emailedAt ? "Resend" : "Email"} invite</button> · ` : ""}<button type="button" class="linklike" data-member-remove="${esc(m.email)}">Remove</button></td></tr>`;
  }).join("");
  const invite = lastInvite && lastInvite.teamId === t.team.id ? (() => {
    const mail = inviteMail(lastInvite.added, lastInvite.tpl, t.team.name);
    const skipped = lastInvite.skipped.length ? `<p class="hint">Not added: ${lastInvite.skipped.map(s => esc(s.email) + " (" + esc(s.reason) + ")").join("; ")}</p>` : "";
    return `<div class="detail invite-result"><h3>Invitation ready for ${plural(lastInvite.added.length, "person").replace("persons", "people")}</h3><p class="hint">${features.email ? "Hive can email this for you, or you can send it yourself from your own mailbox." : "Email sending isn’t switched on yet, so send this from your own mailbox."} Colleagues also need to be allowed through your company’s Cloudflare Access policy to open the app.</p><label class="label">Subject</label><div class="invite-box">${esc(mail.subject)}</div><label class="label">Message</label><pre class="invite-box">${esc(mail.body)}</pre><div class="actions">${features.email ? `<button type="button" class="btn primary" data-send-invites>Send invitations now</button>` : ""}<a class="btn ${features.email ? "" : "primary"}" href="${esc(mail.href)}">Open in my email app</a><button type="button" class="btn" data-copy-invite>Copy message</button><button type="button" class="btn" data-invite-dismiss>Done</button></div>${skipped}</div>`;
  })() : "";
  const form = `<form class="detail" id="inviteForm"><h3>Add people</h3><p class="hint">One person per line: email address, then an optional name. Only colleagues with your company email domain can be added.</p><textarea class="text" name="people" rows="4" required placeholder="alex.kim@company.com, Alex Kim&#10;sam.lee@company.com, Sam Lee"></textarea><label class="label" for="inviteTpl">Assign this board to them</label><select class="text" id="inviteTpl" name="templateId">${tplOptions(t, t.templates[0]?.id, "— Assign later —")}</select><div class="actions"><button class="btn primary" type="submit">Add and prepare invitation</button></div>${t.templates.length ? "" : `<p class="hint">Tip: add a board on the “Team boards” tab first so people land straight on it.</p>`}</form>`;
  return { invite, form };
}
function teamBoardsPanel(t) {
  const mine = state.boards.filter(b => !b.assignedTeam);
  const list = t.templates.map(x => {
    const assigned = t.members.filter(m => m.templateId === x.id).length;
    return `<article class="group-card"><div class="eyebrow">Team board</div><h3>${esc(x.role)}</h3><p class="hint">${x.groups.length} headers · ${tplTotal(x)} focus areas${x.skills ? " (incl. top skills)" : ""} · ${plural(assigned, "person").replace("persons", "people")} assigned</p><div class="actions"><button type="button" class="btn danger" data-tboard-remove="${esc(x.id)}">Remove</button></div></article>`;
  }).join("");
  return `<p class="hint">A team board is a copy of one of your role maps. Everyone assigned to it gets the same headers and focus areas, so scores can be compared. Build or generate the board in My Hive first, then add it here.</p><form class="detail inline-form" id="teamBoardForm"><label class="label" for="teamBoardPick">Add one of my boards</label><select class="text" id="teamBoardPick" name="boardId">${mine.map(b => `<option value="${esc(b.id)}">${esc(b.role || "Untitled")}</option>`).join("")}</select><button class="btn primary" type="submit" ${mine.length ? "" : "disabled"}>Add to team</button></form>${list ? `<div class="group-grid">${list}</div>` : `<div class="empty">No team boards yet.</div>`}`;
}
function teamStats(t, tplId) {
  const tpl = t.templates.find(x => x.id === tplId);
  if (!tpl) return null;
  const people = t.members.filter(m => m.templateId === tplId && t.scores[m.email]);
  const sections = tpl.groups.map(g => ({ title: g.title, items: g.activities }));
  if ((tpl.loose || []).length) sections.push({ title: "Unsorted", items: tpl.loose });
  if (tpl.skills?.items?.length) sections.push({ title: "Top skills", items: tpl.skills.items });
  const assignedCount = t.members.filter(m => m.templateId === tplId).length;
  const all = [];
  for (const s of sections) {
    s.rows = s.items.map(it => {
      const vals = people.map(m => Number(t.scores[m.email][it.id]) || 0);
      const real = vals.filter(Boolean);
      const row = { id: it.id, title: it.title, section: s.title, vals, n: real.length, avg: real.length ? real.reduce((a, b) => a + b, 0) / real.length : 0, min: real.length ? Math.min(...real) : 0, max: real.length ? Math.max(...real) : 0 };
      row.spread = row.max - row.min;
      all.push(row);
      return row;
    });
    const avgs = s.rows.filter(r => r.n).map(r => r.avg);
    s.avg = avgs.length ? avgs.reduce((a, b) => a + b, 0) / avgs.length : 0;
  }
  return { tpl, people, sections, all: all.filter(r => r.n), assignedCount };
}
function teamCompare(t) {
  if (!t.templates.length) return `<div class="empty">Add a team board first, then assign people to it.</div>`;
  const s = teamStats(t, teamTpl || t.templates[0].id);
  const picker = `<div class="inline-form"><label class="label" for="teamViewTpl">Compare people on</label><select class="text" id="teamViewTpl">${tplOptions(t, s.tpl.id)}</select></div>`;
  if (!s.people.length) return `${picker}<div class="empty">No shared scores yet for this board. ${s.assignedCount ? `${plural(s.assignedCount, "person").replace("persons", "people")} assigned. Scores appear as people rate themselves, if they choose to share.` : "Assign people to it on the People tab."}</div>`;
  const short = m => m.name || m.username || m.email.split("@")[0];
  const cell = v => v ? `<td class="tcell lv${v}">${v}</td>` : `<td class="tcell none">·</td>`;
  const head = `<tr><th>Focus area</th>${s.people.map(m => `<th class="tperson" title="${esc(m.name || m.email)}">${esc(short(m))}</th>`).join("")}<th>Avg</th><th>Range</th></tr>`;
  const body = s.sections.map(sec => `<tr class="tsection"><td colspan="${s.people.length + 1}">${esc(sec.title)}</td><td class="tavg">${sec.avg ? sec.avg.toFixed(1) : "–"}</td></tr>` + sec.rows.map(r => `<tr><td>${esc(r.title)}</td>${r.vals.map(cell).join("")}<td class="tavg">${r.n ? r.avg.toFixed(1) : "–"}</td><td class="trange">${r.n ? (r.min === r.max ? r.min : r.min + "–" + r.max) : "–"}</td></tr>`).join("")).join("");
  const byAvg = [...s.all].sort((a, b) => b.avg - a.avg);
  const strengths = byAvg.slice(0, 3), gaps = [...byAvg].reverse().slice(0, 3);
  const risks = s.all.filter(r => r.max < 4).sort((a, b) => a.avg - b.avg).slice(0, 6);
  const spread = s.all.filter(r => r.spread >= 3 && r.n > 1).sort((a, b) => b.spread - a.spread).slice(0, 4);
  const li = (r, extra) => `<li><b>${esc(r.title)}</b> <small>${esc(r.section)} · ${extra(r)}</small></li>`;
  const insights = `<div class="insight-grid"><div class="detail"><h3>Team strengths</h3><ul>${strengths.map(r => li(r, x => "avg " + x.avg.toFixed(1))).join("")}</ul></div><div class="detail"><h3>Biggest gaps</h3><ul>${gaps.map(r => li(r, x => "avg " + x.avg.toFixed(1))).join("")}</ul></div><div class="detail"><h3>Coverage risk</h3><p class="hint">Nobody on the team rates 4 or higher.</p><ul>${risks.map(r => li(r, x => "best " + x.max)).join("") || "<li>None. Every area has someone at 4 or above.</li>"}</ul></div><div class="detail"><h3>Big differences</h3><p class="hint">Scores far apart: a good coaching conversation or a chance to pair people up.</p><ul>${spread.map(r => li(r, x => `${x.min} to ${x.max}`)).join("") || "<li>No large differences.</li>"}</ul></div></div>`;
  const hidden = s.assignedCount - s.people.length;
  return `${picker}<p class="hint">Showing ${plural(s.people.length, "person").replace("persons", "people")} who have shared scores${hidden > 0 ? `; ${plural(hidden, "other")} assigned but not yet scoring or not sharing` : ""}. Scores are self-ratings from 1 (developing) to 5 (expert). Reflection notes are never shared.</p>${insights}<div class="tmatrix-wrap"><table class="team-table matrix"><thead>${head}</thead><tbody>${body}</tbody></table></div>`;
}
function assignmentView() {
  const a = assignments[0];
  const preview = a.groups.map(g => `<section class="welcome-preview-group"><h4>${esc(g.title)}</h4><ul>${g.areas.map(x => `<li>${esc(x)}</li>`).join("")}</ul></section>`).join("") + (a.skills.length ? `<section class="welcome-preview-group"><h4>Top skills</h4><ul>${a.skills.map(x => `<li>${esc(x)}</li>`).join("")}</ul></section>` : "");
  return `<section class="welcome"><div class="detail assign-card"><div class="eyebrow">${esc(a.teamName)}</div><h1 class="title">${esc(a.manager)} has set up a board for you</h1><p class="sub"><b>${esc(a.role)}</b> is ready. Rate yourself 1 to 5 on each focus area and add your own notes. It takes about 20 minutes.</p><label class="check"><input type="checkbox" id="assignShare" checked> Share my 1–5 scores with ${esc(a.manager)}</label>${personalWithContent().length ? `<label class="check"><input type="checkbox" id="assignImport" checked> I have already done a personal self-assessment. Help me bring my answers across (you choose what to copy)</label>` : ""}<p class="hint">Your reflection notes are never shared. You can change this at any time from the board.</p><div class="actions"><button type="button" class="btn primary" data-assign-accept="${esc(a.teamId)}">Start my board</button>${assignments.length > 1 ? `<span class="hint">${assignments.length - 1} more waiting</span>` : ""}<button type="button" class="linklike" data-assign-later>Not now</button></div><details><summary>Preview the board</summary><div class="welcome-preview">${preview}</div></details></div></section>`;
}
function assignedBanner(b) {
  if (!b.assignedTeam) return "";
  const mt = myTeams.find(x => x.teamId === b.assignedTeam.teamId);
  const manager = mt?.manager || b.assignedTeam.managerUsername || "your manager";
  return `<section class="detail assigned-banner"><div><b>Assigned by ${esc(manager)}</b> <small>· team ${esc(b.assignedTeam.teamName || "")}</small></div><p class="hint">This is your team assessment. It is kept separate from your personal boards.</p>${importPanelMarkup(b)}<label class="check"><input type="checkbox" data-my-share="${esc(b.assignedTeam.teamId)}" ${mt?.share !== false ? "checked" : ""}> Share my scores with ${esc(manager)}</label><p class="hint">Only the 1–5 scores are shared, never your reflection notes. Untick to stop sharing.</p><p class="hint">Finished? <button type="button" class="linklike" data-section="team">Submit it to ${esc(manager)} for review from My Team</button>.</p></section>`;
}
function adminLicencesPanel() {
  const rows = adminData.licences;
  if (!rows) return `<div class="empty">Loading licences…</div>`;
  const body = rows.map(r => `<tr><td>${esc(r.name || r.username || "—")}</td><td>${esc(r.email)}${r.notSignedIn ? " <small>(not signed in yet)</small>" : ""}</td><td><label><input type="checkbox" data-lic="team" data-lic-email="${esc(r.email)}" ${r.team ? "checked" : ""}> My Team</label></td><td><label><input type="checkbox" data-lic="recruit" data-lic-email="${esc(r.email)}" ${r.recruit ? "checked" : ""}> Recruit</label></td><td><label><input type="checkbox" data-lic="strategy" data-lic-email="${esc(r.email)}" ${r.strategy ? "checked" : ""}> Strategy</label></td></tr>`).join("");
  return `<section><p class="hint">My Team, Recruit and Strategy are licensed extras. Administrators always have all of them. Tick the boxes to provision people; changes apply immediately.</p><label class="check notify-box"><input type="checkbox" id="licNotify" ${adminNotify ? "checked" : ""}> Email people when I give them new access</label><form class="detail inline-form" id="licGrantForm"><label class="label" for="licEmail">Grant by email</label><input class="text" id="licEmail" name="email" type="email" required placeholder="name@company.com"><label><input type="checkbox" name="team" checked> My Team</label><label><input type="checkbox" name="recruit"> Recruit</label><label><input type="checkbox" name="strategy"> Strategy</label><button class="btn primary" type="submit">Grant</button></form><div class="tmatrix-wrap"><table class="team-table"><thead><tr><th>Name</th><th>Email</th><th>My Team</th><th>Recruit</th><th>Strategy</th></tr></thead><tbody>${body}</tbody></table></div></section>`;
}
document.addEventListener("click", async event => {
  const t = event.target;
  const open = t.closest?.("[data-team-open]");
  if (open) { await openTeam(open.dataset.teamOpen, "people"); render(); window.scrollTo({ top: 0 }); return; }
  if (t.closest?.("[data-team-back]")) { teamOpen = null; teamPerson = ""; await loadTeams(); render(); return; }
  const tab = t.closest?.("[data-team-tab]");
  if (tab) { teamTab = tab.dataset.teamTab; teamPerson = ""; reviewOpen = null; progressMember = ""; fbMember = ""; fbPanelKey = ""; fbReqOpen = false; render(); return; }
  const del = t.closest?.("[data-team-delete]");
  if (del) {
    if (!del.dataset.armed) { del.dataset.armed = "1"; del.textContent = "Click again to delete the team"; return; }
    try { await api("/api/team/delete", { method: "POST", body: JSON.stringify({ teamId: del.dataset.teamDelete }) }); teamOpen = null; showToast("Team deleted. People keep their own boards."); await loadTeams(); render(); } catch (error) { showToast(error.message); }
    return;
  }
  const rm = t.closest?.("[data-member-remove]");
  if (rm && teamOpen) {
    if (!rm.dataset.armed) { rm.dataset.armed = "1"; rm.textContent = "Sure?"; return; }
    try { await api("/api/team/member/remove", { method: "POST", body: JSON.stringify({ teamId: teamOpen.team.id, email: rm.dataset.memberRemove }) }); teamPerson = ""; await openTeam(teamOpen.team.id); render(); } catch (error) { showToast(error.message); }
    return;
  }
  const rb = t.closest?.("[data-tboard-remove]");
  if (rb && teamOpen) {
    if (!rb.dataset.armed) { rb.dataset.armed = "1"; rb.textContent = "Click again to remove"; return; }
    try { await api("/api/team/board/remove", { method: "POST", body: JSON.stringify({ teamId: teamOpen.team.id, boardId: rb.dataset.tboardRemove }) }); await openTeam(teamOpen.team.id); render(); } catch (error) { showToast(error.message); }
    return;
  }
  if (t.closest?.("[data-copy-invite]") && lastInvite && teamOpen) {
    const m = inviteMail(lastInvite.added, lastInvite.tpl, teamOpen.team.name);
    try { await navigator.clipboard.writeText(`Subject: ${m.subject}\n\n${m.body}`); showToast("Invitation copied."); } catch { showToast("Couldn’t copy automatically. Select the text and copy it."); }
    return;
  }
  if (t.closest?.("[data-invite-dismiss]")) { lastInvite = null; render(); return; }
  const accept = t.closest?.("[data-assign-accept]");
  if (accept) {
    accept.disabled = true;
    const wantImport = document.querySelector("#assignImport")?.checked === true;
    try {
      const result = await api("/api/team/accept", { method: "POST", body: JSON.stringify({ teamId: accept.dataset.assignAccept, share: document.querySelector("#assignShare")?.checked !== false }) });
      state = result.state; myTeams = result.myTeams; assignments = result.assignments; normalize();
      view = "assessment"; assessmentStepIndex = 0; screen = "overview"; replaceNextNavigation = false; showToast("Your board is ready. Start with the self-assessment.");
      if (wantImport) {
        const tb = state.boards.find(x => x.assignedTeam?.teamId === accept.dataset.assignAccept);
        const first = personalWithContent()[0];
        if (tb && first) { state.selectedBoardId = tb.id; try { await save(); } catch { /* still opens */ } importPanel = { sourceId: first.id, overwrite: false, rows: [] }; refreshImportRows(tb); }
      } render(); window.scrollTo({ top: 0 });
    } catch (error) { accept.disabled = false; showToast(error.message); }
    return;
  }
  if (t.closest?.("[data-assign-later]")) { assignments = []; render(); }
});
document.addEventListener("submit", async event => {
  const form = event.target;
  if (form.id === "teamCreateForm") {
    event.preventDefault();
    try { const r = await api("/api/team/create", { method: "POST", body: JSON.stringify({ name: new FormData(form).get("name") }) }); await loadTeams(); await openTeam(r.id, "boards"); showToast("Team created. Add a board, then invite people."); render(); } catch (error) { showToast(error.message); }
  } else if (form.id === "teamBoardForm" && teamOpen) {
    event.preventDefault();
    const b = state.boards.find(x => x.id === new FormData(form).get("boardId"));
    if (!b) return;
    try { await api("/api/team/board/add", { method: "POST", body: JSON.stringify({ teamId: teamOpen.team.id, board: b }) }); await openTeam(teamOpen.team.id); showToast("Board added to the team."); render(); } catch (error) { showToast(error.message); }
  } else if (form.id === "inviteForm" && teamOpen) {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(form));
    try {
      const r = await api("/api/team/invite", { method: "POST", body: JSON.stringify({ teamId: teamOpen.team.id, people: data.people, templateId: data.templateId }) });
      const tpl = teamOpen.templates.find(x => x.id === data.templateId)?.role || "";
      lastInvite = r.added.length || r.skipped.length ? { teamId: teamOpen.team.id, added: r.added, skipped: r.skipped, tpl } : null;
      if (lastInvite && !lastInvite.added.length) { showToast("No one was added. See the reasons below."); }
      await openTeam(teamOpen.team.id); render();
    } catch (error) { showToast(error.message); }
  } else if (form.id === "licGrantForm") {
    event.preventDefault();
    const f = new FormData(form);
    if (await adminSetAccess({ email: f.get("email"), team: f.has("team"), recruit: f.has("recruit"), strategy: f.has("strategy") })) await adminRefresh("licences");
  }
});
document.addEventListener("change", async event => {
  const el = event.target;
  if (el.id === "licNotify") { adminNotify = el.checked; return; }
  if (el.dataset?.assignMember !== undefined && teamOpen) {
    try { await api("/api/team/assign", { method: "POST", body: JSON.stringify({ teamId: teamOpen.team.id, email: el.dataset.assignMember, templateId: el.value }) }); await openTeam(teamOpen.team.id); showToast("Board assigned. They’ll be taken to it next time they open Hive."); render(); } catch (error) { showToast(error.message); }
  } else if (el.id === "teamViewTpl") { teamTpl = el.value; render(); }
  else if (el.dataset?.mySharee !== undefined || el.dataset?.myShare !== undefined) {
    try { await api("/api/team/share", { method: "POST", body: JSON.stringify({ teamId: el.dataset.myShare, share: el.checked }) }); const mt = myTeams.find(x => x.teamId === el.dataset.myShare); if (mt) mt.share = el.checked; showToast(el.checked ? "Sharing your scores." : "Stopped sharing. Your earlier shared scores were removed."); } catch (error) { el.checked = !el.checked; showToast(error.message); }
  } else if (el.dataset?.lic) {
    const email = el.dataset.licEmail;
    const row = [...document.querySelectorAll("[data-lic-email]")].filter(x => x.dataset.licEmail === email);
    const has = k => row.find(x => x.dataset.lic === k)?.checked;
    const result = await adminSetAccess({ email, team: !!has("team"), recruit: !!has("recruit"), strategy: !!has("strategy") });
    if (result) { const u = (adminData.users || []).find(x => String(x.email).toLowerCase() === email); if (u) u.licence = { team: !!has("team"), recruit: !!has("recruit"), strategy: !!has("strategy") }; const l = (adminData.licences || []).find(x => x.email === email); if (l) { l.team = !!has("team"); l.recruit = !!has("recruit"); l.strategy = !!has("strategy"); } }
  }
});

async function sendInvites(emails, button) {
  if (!teamOpen || !emails.length) return;
  if (button) { button.disabled = true; button.dataset.label = button.textContent; button.textContent = "Sending…"; }
  try {
    const r = await api("/api/team/invites/send", { method: "POST", body: JSON.stringify({ teamId: teamOpen.team.id, emails }) });
    if (r.sent.length) showToast(r.sent.length === 1 ? "Invitation sent." : r.sent.length + " invitations sent.");
    if (r.failed.length) setTimeout(() => showToast("Not sent to " + r.failed[0].email + ": " + r.failed[0].reason), r.sent.length ? 2600 : 0);
    if (r.sent.length && lastInvite) lastInvite = null;
    await openTeam(teamOpen.team.id); render();
  } catch (error) { showToast(error.message); if (button) { button.disabled = false; button.textContent = button.dataset.label; } }
}
document.addEventListener("click", event => {
  const t = event.target;
  const all = t.closest?.("[data-send-invites]");
  if (all && lastInvite) { sendInvites(lastInvite.added, all); return; }
  const one = t.closest?.("[data-send-one]");
  if (one) { sendInvites([one.dataset.sendOne], one); return; }
  const everyone = t.closest?.("[data-send-all]");
  if (everyone && teamOpen) sendInvites(teamOpen.members.filter(m => !m.accepted).map(m => m.email), everyone);
});

// ---- Bringing a personal self-assessment into a team assessment ----
var importPanel = null;
const IMPORT_STOP = new Set(["and", "of", "the", "a", "an", "to", "for", "with", "in", "on", "across", "your", "our", "by", "as", "at", "or", "from"]);
function importTokens(title) {
  return new Set(String(title || "").toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter(t => t && !IMPORT_STOP.has(t)).map(t => t.replace(/(?:ations?|ments?|ings?|ies|es|ed|s)$/, "")));
}
function importSimilarity(x, y) {
  const a = importTokens(x), b = importTokens(y);
  if (!a.size || !b.size) return 0;
  let shared = 0; for (const t of a) if (b.has(t)) shared++;
  return shared / (a.size + b.size - shared);
}
function importItems(b) {
  const out = [];
  for (const g of b.groups) for (const item of g.activities) out.push({ item, section: g.title });
  for (const item of b.loose || []) out.push({ item, section: "Unsorted" });
  for (const item of b.skills?.items || []) out.push({ item, section: "Top skills" });
  return out;
}
const IMPORT_FIELDS = ["score", "today", "done", "gap"];
const hasAnswer = item => IMPORT_FIELDS.some(f => String(item.notes?.[f] || "").trim());
function personalWithContent() { return state.boards.filter(x => !x.assignedTeam && importItems(x).some(p => hasAnswer(p.item))); }
function buildImportRows(teamBoard, source, overwrite) {
  const sources = importItems(source).filter(p => hasAnswer(p.item)), used = new Set(), rows = [];
  const targets = importItems(teamBoard);
  const matched = new Map();
  const norm = t => [...importTokens(t)].sort().join(" ");
  for (const tg of targets) { const m = sources.find(s => !used.has(s.item.id) && norm(s.item.title) === norm(tg.item.title)); if (m) { used.add(m.item.id); matched.set(tg.item.id, { m, kind: "exact" }); } }
  for (const tg of targets) {
    if (matched.has(tg.item.id)) continue;
    let best = null, score = 0;
    for (const s of sources) { if (used.has(s.item.id)) continue; const sim = importSimilarity(s.item.title, tg.item.title); if (sim > score) { score = sim; best = s; } }
    if (best && score >= 0.5) { used.add(best.item.id); matched.set(tg.item.id, { m: best, kind: "similar" }); }
  }
  for (const tg of targets) {
    const hit = matched.get(tg.item.id); if (!hit) continue;
    const blocked = !overwrite && hasAnswer(tg.item);
    rows.push({ targetId: tg.item.id, targetTitle: tg.item.title, section: tg.section, srcTitle: hit.m.item.title, srcNotes: { ...hit.m.item.notes }, kind: hit.kind, blocked, checked: !blocked && hit.kind === "exact" });
  }
  return rows;
}
function importPanelMarkup(b) {
  const options = personalWithContent();
  if (!options.length && !importPanel) return "";
  if (!importPanel) return `<div class="actions"><button type="button" class="btn" data-import-open>Import from my personal board</button><span class="hint">Copy scores and notes you've already written into this team assessment.</span></div>`;
  const ip = importPanel;
  const src = options.find(x => x.id === ip.sourceId) || options[0];
  const rows = ip.rows.map((r, i) => `<label class="import-row ${r.blocked ? "blocked" : ""}"><input type="checkbox" data-import-row="${i}" ${r.checked ? "checked" : ""} ${r.blocked ? "disabled" : ""}><span><b>${esc(r.targetTitle)}</b> <small>${esc(r.section)}</small><br><small>${r.kind === "exact" ? "Same focus area" : "Similar to"}: ${esc(r.srcTitle)}${r.srcNotes.score ? " · score " + esc(r.srcNotes.score) : ""}${r.blocked ? " · already answered here" : ""}</small></span></label>`).join("");
  const picked = ip.rows.filter(r => r.checked).length;
  return `<div class="detail import-panel"><h3>Import from a personal board</h3><p class="hint">Focus areas are matched by name. Tick the ones to copy. Your personal board is not changed.</p><div class="inline-form"><label class="label" for="importSource">Copy from</label><select class="text" id="importSource" data-import-source>${options.map(x => `<option value="${esc(x.id)}" ${x.id === src.id ? "selected" : ""}>${esc(x.role)}</option>`).join("")}</select><label class="check"><input type="checkbox" data-import-overwrite ${ip.overwrite ? "checked" : ""}> Replace answers I've already given here</label></div>${rows ? `<div class="import-list">${rows}</div>` : '<p class="hint">No matching focus areas found on that board.</p>'}<div class="actions"><button type="button" class="btn primary" data-import-apply ${picked ? "" : "disabled"}>Import ${picked} focus area${picked === 1 ? "" : "s"}</button><button type="button" class="btn" data-import-cancel>Cancel</button></div></div>`;
}
function refreshImportRows(b) {
  const options = personalWithContent();
  const src = options.find(x => x.id === importPanel.sourceId) || options[0];
  if (!src) { importPanel = null; return; }
  importPanel.sourceId = src.id;
  importPanel.rows = buildImportRows(b, src, importPanel.overwrite);
}
document.addEventListener("click", async event => {
  const t = event.target;
  const ws = t.closest?.("[data-workspace]");
  if (ws) {
    const want = ws.dataset.workspace;
    if (want === workspaceOf()) return;
    const target = state.boards.find(x => (want === "team") === !!x.assignedTeam);
    if (!target) { showToast(want === "personal" ? "You don't have a personal board yet. Use “New role map” to create one." : "No team board yet."); return; }
    state.selectedBoardId = target.id; screen = "overview"; assessmentStepIndex = 0; importPanel = null; newFormOpen = false;
    try { await save(); } catch { /* the switch still works for this session */ }
    view = ["framework", "table", "skills", "assessment", "review"].includes(view) ? view : "framework"; render(); return;
  }
  if (t.closest?.("[data-import-open]")) { const b = board(); const first = personalWithContent()[0]; if (!b || !first) return; importPanel = { sourceId: first.id, overwrite: false, rows: [] }; refreshImportRows(b); render(); return; }
  if (t.closest?.("[data-import-cancel]")) { importPanel = null; render(); return; }
  if (t.closest?.("[data-import-apply]") && importPanel) {
    const b = board(); let n = 0;
    for (const r of importPanel.rows) {
      if (!r.checked) continue;
      const target = importItems(b).find(p => p.item.id === r.targetId)?.item; if (!target) continue;
      target.notes = target.notes || {};
      for (const f of IMPORT_FIELDS) { const v = String(r.srcNotes[f] || ""); if (v && (importPanel.overwrite || !String(target.notes[f] || "").trim())) target.notes[f] = v; }
      n++;
    }
    importPanel = null;
    try { await save(); showToast(n + " focus area" + (n === 1 ? "" : "s") + " imported into your team assessment."); } catch (error) { showToast(error.message); }
    render();
  }
});
document.addEventListener("change", event => {
  const el = event.target;
  if (!importPanel) return;
  const b = board();
  if (el.dataset?.importRow !== undefined) { importPanel.rows[Number(el.dataset.importRow)].checked = el.checked; render(); }
  else if (el.dataset?.importSource !== undefined) { importPanel.sourceId = el.value; refreshImportRows(b); render(); }
  else if (el.dataset?.importOverwrite !== undefined) { importPanel.overwrite = el.checked; refreshImportRows(b); render(); }
});

// ---- Team members: their assigned boards, with the full self-assessment, review and reports ----
function memberBoardsPanel() {
  const boards = state.boards.filter(x => x.assignedTeam);
  if (!boards.length) return "";
  const cards = boards.map(x => {
    const items = importItems(x), scored = items.filter(p => /^[1-5]$/.test(String(p.item.notes?.score || ""))).length;
    const mt = myTeams.find(m => m.teamId === x.assignedTeam.teamId);
    return `<article class="group-card joined"><div class="eyebrow">Team assessment · ${esc(x.assignedTeam.teamName || "")}</div><h3>${esc(x.role)}</h3><p class="hint">Assigned by ${esc(mt?.manager || x.assignedTeam.managerUsername || "your manager")} · ${scored} of ${items.length} focus areas scored${mt?.share === false ? " · not sharing scores" : ""}</p><div class="actions"><button type="button" class="btn primary" data-team-go="assessment" data-team-board="${esc(x.id)}">${scored ? "Continue self-assessment" : "Start self-assessment"}</button><button type="button" class="btn" data-team-go="review" data-team-board="${esc(x.id)}">Review &amp; reports</button><button type="button" class="btn" data-team-go="framework" data-team-board="${esc(x.id)}">Framework map</button></div></article>`;
  }).join("");
  return `<section><div class="section-head"><div><h2>Your team assessments</h2><p>Complete the full self-assessment, then review your results and export reports, just like a personal board.</p></div></div><div class="group-grid">${cards}</div></section>${memberReviewsAll()}`;
}
document.addEventListener("click", async event => {
  const go = event.target.closest?.("[data-team-go]");
  if (!go) return;
  state.selectedBoardId = go.dataset.teamBoard; view = go.dataset.teamGo; screen = "overview"; assessmentStepIndex = 0; importPanel = null; newFormOpen = false;
  try { await save(); } catch { /* still open it for this session */ }
  render(); window.scrollTo({ top: 0 });
});


// ---- Recruit: a guided wizard that turns a role map into an interview plan ----
var rPlans = null, rPlan = null, rStep = 1, rSaved = false, rBusy = {}, rShared = null, rReadOnly = false;
const R_STEPS = [["Role", "Choose the role map"], ["Process", "Interviews and timing"], ["Team", "Who interviews"], ["Coverage", "Who assesses what"], ["Questions", "Plan each interview"], ["Review", "Team and briefing"]];
const R_FORMATS = ["Phone screen", "Video call", "On-site", "Panel", "Presentation or case", "Technical exercise"];
const R_MINUTES = [15, 20, 30, 45, 60, 75, 90, 120];
const R_SKILLS = "__skills";
const R_TYPES = [["behavioural", "Behavioural"], ["situational", "Situational"], ["technical", "Technical"], ["motivational", "Motivation and values"]];
const R_KINDS = {
  recruiter: ["Recruiter screen", "Phone screen", 30], hiring: ["Hiring manager interview", "Video call", 60],
  technical: ["Technical or functional deep dive", "Video call", 60], cross: ["Cross-functional stakeholder interview", "Panel", 45],
  presentation: ["Presentation or case", "Presentation or case", 60], leadership: ["Leadership conversation", "Video call", 45],
  exec: ["Executive interview: motivation and vision", "Video call", 45], general: ["Interview", "Video call", 45]
};
const R_KIND_LABEL = { recruiter: "Recruiter screen", hiring: "Hiring manager", technical: "Technical depth", cross: "Cross-functional", presentation: "Presentation or case", leadership: "Leadership", exec: "Executive", general: "General" };
const R_DRIVERS = [["leadership", "More leadership and executive conversations"], ["technical", "More technical or functional depth"], ["cross", "Cross-functional stakeholders need to meet them"], ["presentation", "A presentation or case study"], ["seniority", "The seniority or risk of the role"]];
// The first interview is always a recruiter screen; the last ones are with leaders when there are enough stages.
function rBuildProcess(n, drivers) {
  const d = new Set(drivers || []);
  const out = [R_KINDS.recruiter].map(x => ({ kind: "recruiter", name: x[0], format: x[1], minutes: x[2] }));
  const add = kind => { const x = R_KINDS[kind]; out.push({ kind, name: x[0], format: x[1], minutes: x[2] }); };
  if (n >= 2) add("hiring");
  const slots = Math.max(0, n - 2);
  let leaders = slots >= 1 ? (slots >= 4 && d.has("leadership") ? 2 : 1) : 0;
  if (leaders === 2 && slots >= 5 && d.has("leadership") && d.has("seniority")) leaders = 2;
  const mids = slots - leaders;
  const wanted = ["technical", "cross", "presentation"].filter(k => !d.size || d.has(k));
  const order = wanted.length ? wanted : ["technical", "cross", "presentation"];
  const counts = {};
  for (let i = 0; i < mids; i++) {
    const kind = order[i % order.length]; counts[kind] = (counts[kind] || 0) + 1;
    add(kind);
    if (counts[kind] > 1) out[out.length - 1].name += " " + counts[kind];
  }
  for (let i = 0; i < leaders; i++) add(i === leaders - 1 && leaders > 1 ? "exec" : "leadership");
  return out.slice(0, n);
}
const rCount = minutes => Math.max(1, Math.min(10, Math.floor((minutes - 10) / 10)));
const R_EXTRAS = [
  ["x-screen", "Role fit and logistics", "Headline experience, location, availability, compensation expectations and interest in the role.", true],
  ["x-motivation", "Motivation and drive", "What energises them, why this role and why now, and what they want from their next step.", true],
  ["x-values", "Values and culture fit", "Whether their values and working style match how the team and company operate.", true],
  ["x-leadership", "Leadership presence and influence", "How they inspire, influence and bring others with them, including senior stakeholders.", true],
  ["x-strategic", "Strategic thinking and judgement", "Seeing the bigger picture, weighing trade-offs and deciding well under ambiguity.", true],
  ["x-collab", "Collaboration style and personality", "How they work with others, communicate and handle disagreement.", true],
  ["x-resilience", "Resilience and learning agility", "How they respond to setbacks, feedback and change, and how quickly they learn.", false]
];
const R_EXTRA_PLACE = { "x-screen": ["recruiter"], "x-motivation": ["recruiter", "leadership", "exec"], "x-values": ["hiring", "cross", "exec", "leadership"], "x-leadership": ["leadership", "exec"], "x-strategic": ["leadership", "exec"], "x-collab": ["hiring", "cross", "technical"], "x-resilience": ["hiring", "exec", "leadership"] };
const rDefaultExtras = () => R_EXTRAS.map(([id, title, description, on]) => ({ id, title, description, on }));
const R_ALIGN_HINTS = {
  "x-values": /customer|partner|stakeholder|communic|collab|team|culture|people|relationship/i,
  "x-leadership": /leader|people|team|manag|stakeholder|influence|executive/i,
  "x-strategic": /strateg|plan|vision|business|market|growth|revenue|pipeline|commercial/i,
  "x-collab": /partner|customer|stakeholder|communic|collab|cross|relationship|team/i,
  "x-resilience": /deliver|execut|operat|perform|result|pipeline|quota|forecast/i
};
// Which headers should each personality or motivation trait be explored through? A sensible first guess the user can change.
function rAlignDefault(extra) {
  const top = [...rPlan.headers].sort((a, b) => b.areas.length - a.areas.length).slice(0, 2).map(h => h.id);
  const re = R_ALIGN_HINTS[extra.id];
  const hit = re ? rPlan.headers.filter(h => re.test(h.title)).slice(0, 3).map(h => h.id) : [];
  return hit.length ? hit : top;
}
function rAlignFill(reset) {
  if (reset || !rPlan.align) rPlan.align = {};
  for (const x of rPlan.extras) if (x.id !== "x-screen" && !rPlan.align[x.id]) rPlan.align[x.id] = rAlignDefault(x);
}
function rAlignFor(headerId) {
  return rPlan.extras.filter(e => e.on && e.id !== "x-screen" && (rPlan.align?.[e.id] || []).includes(headerId));
}
function rMemberName(m) { return m.name || m.email || "Unnamed"; }
function rWho(iv) {
  const nm = id => { const m = rPlan.team.find(x => x.id === id); return m ? rMemberName(m) : null; };
  const p = (iv.interviewers || []).map(nm).filter(Boolean), b = (iv.backups || []).map(nm).filter(Boolean);
  if (p.length) return p.join(", ") + (b.length ? ` (backup: ${b.join(", ")})` : "");
  return b.length ? `Backup: ${b.join(", ")}` : "";
}
function rMemberInterviews(m) {
  return rPlan.interviews.map((iv, i) => (iv.interviewers || []).includes(m.id) ? String(i + 1) : (iv.backups || []).includes(m.id) ? `${i + 1} (backup)` : "").filter(Boolean);
}
function rHex() {
  if (!rPlan.headers.length) return "";
  return `<div class="hc-wrap">${honeycombMarkup({ groups: rPlan.headers.map(h => ({ id: h.id, title: h.title, activities: h.areas })) }, true)}</div>`;
}
function rNormalizePlan() {
  rPlan.extras = rPlan.extras?.length ? rPlan.extras : rDefaultExtras();
  rPlan.drivers = rPlan.drivers || []; rPlan.team = rPlan.team || [];
  rPlan.team.forEach(m => { m.id = m.id || makeId(); m.role = m.role || ""; m.email = m.email || ""; m.name = m.name || ""; });
  rPlan.align = rPlan.align || {};
  if (rPlan.headers?.length) rAlignFill();
  for (const i of rPlan.interviews) { i.kind = i.kind || "general"; i.interviewers = i.interviewers || []; i.backups = i.backups || []; }
}
function newRPlan() {
  rPlan = { id: crypto.randomUUID(), name: "", role: "", context: "", boardId: "", headers: [], skills: [], drivers: [], driversNote: "", extras: rDefaultExtras(), align: {}, briefingWhen: "", briefingNotes: "", team: [], interviews: [], step: 1 };
  rStep = 1; rSaved = false; rReadOnly = false;
}
function makeInterview(kind, name, format, minutes) {
  return { id: makeId(), kind, interviewer: "", name, format, minutes, count: rCount(minutes), focus: [], questions: [] };
}
// Re-plan the whole process for n interviews: names, timings, stage types and who assesses what.
function rReplan(n) {
  const old = rPlan.interviews;
  const before = new Map(old.map(i => [i.id, i.kind + "|" + i.focus.join(",")]));
  rPlan.interviews = rBuildProcess(n, rPlan.drivers).map((d, i) => {
    const keep = old[i];
    return { id: keep?.id || makeId(), kind: d.kind, interviewers: keep?.interviewers || [], backups: keep?.backups || [], name: d.name, format: d.format, minutes: d.minutes, count: rCount(d.minutes), focus: [], questions: keep?.questions || [] };
  });
  rAutoBalance();
  let cleared = 0;
  for (const iv of rPlan.interviews) {
    if (before.get(iv.id) !== iv.kind + "|" + iv.focus.join(",") && iv.questions.length) { cleared++; iv.questions = []; }
  }
  return cleared;
}
function rApplyBoard(boardId) {
  const b = state.boards.find(x => x.id === boardId);
  if (!b) return;
  const changed = rPlan.boardId !== boardId;
  rPlan.boardId = boardId; rPlan.role = b.role;
  rPlan.headers = b.groups.filter(g => g.activities.length).map(g => ({ id: g.id, title: g.title, areas: g.activities.map(a => a.title) }));
  rPlan.skills = (b.skills?.items || []).map(s => s.title);
  rAlignFill(true);
  if (!rPlan.name || rPlan.name.endsWith(" interview plan")) rPlan.name = `${b.role} interview plan`;
  if (changed) for (const i of rPlan.interviews) { i.focus = []; i.questions = []; }
}
function rPlaceExtra(x) {
  const list = rPlan.interviews;
  if (!list.length) return;
  const kinds = R_EXTRA_PLACE[x.id] || [];
  let idx = list.map((iv, k) => kinds.includes(iv.kind) ? k : -1).filter(k => k >= 0);
  if (!idx.length) idx = [list.length - 1];
  for (const k of idx) if (!list[k].focus.includes(x.id)) list[k].focus.push(x.id);
}
function rAutoBalance() {
  const list = rPlan.interviews;
  if (!list.length) return;
  list.forEach(i => { i.focus = []; });
  const lead = list.map((iv, k) => ["leadership", "exec"].includes(iv.kind) ? k : -1).filter(k => k >= 0);
  let pool = list.map((iv, k) => ["recruiter", "leadership", "exec"].includes(iv.kind) ? -1 : k).filter(k => k >= 0);
  if (!pool.length) pool = list.map((iv, k) => iv.kind === "recruiter" ? -1 : k).filter(k => k >= 0);
  if (!pool.length) pool = list.map((_, k) => k);
  const load = new Array(list.length).fill(0);
  const strategic = /strateg|leader|people|plan|vision|stakeholder|executive|business|influence/i;
  const rest = [];
  let leadTaken = 0;
  for (const h of [...rPlan.headers].sort((a, b) => b.areas.length - a.areas.length)) {
    if (lead.length && leadTaken < lead.length * 2 && strategic.test(h.title)) {
      const k = lead.reduce((best, c) => load[c] < load[best] ? c : best, lead[0]);
      list[k].focus.push(h.id); load[k] += Math.max(1, h.areas.length); leadTaken++;
    } else rest.push(h);
  }
  for (const h of rest) {
    const weight = Math.max(1, h.areas.length);
    let best = pool[0], bestScore = Infinity;
    for (const k of pool) { const s = (load[k] + weight) / list[k].minutes; if (s < bestScore) { bestScore = s; best = k; } }
    list[best].focus.push(h.id); load[best] += weight;
  }
  if (rPlan.skills.length) list.forEach(i => { if (i.kind !== "recruiter" && (i.minutes >= 45 || list.length === 1)) i.focus.push(R_SKILLS); });
  for (const x of rPlan.extras.filter(e => e.on)) rPlaceExtra(x);
}
function rCompetencies(iv) {
  const out = [];
  for (const id of iv.focus) {
    if (id === R_SKILLS) { if (rPlan.skills.length) out.push({ title: "Top skills", focusAreas: rPlan.skills }); continue; }
    const h = rPlan.headers.find(x => x.id === id);
    if (h) { out.push({ title: h.title, focusAreas: h.areas, alsoProbe: rAlignFor(h.id).map(x => ({ title: x.title, description: x.description })) }); continue; }
    const x = rPlan.extras.find(e => e.id === id && e.on);
    if (x) out.push({ title: x.title, focusAreas: [x.description || x.title], trait: true });
  }
  return out;
}
function rUncovered() {
  const covered = new Set(rPlan.interviews.flatMap(i => i.focus));
  const missing = rPlan.headers.filter(h => !covered.has(h.id)).map(h => h.title);
  if (rPlan.skills.length && !covered.has(R_SKILLS)) missing.push("Top skills");
  for (const x of rPlan.extras.filter(e => e.on)) if (!covered.has(x.id)) missing.push(x.title);
  return missing;
}
function rMaxStep() { return !rPlan?.boardId ? 1 : !rPlan.interviews.length ? 2 : 6; }
function rHours(minutes) { return (minutes / 60).toFixed(1); }
async function loadRShared() {
  try { rShared = (await api("/api/recruit/shared")).plans; } catch { rShared = rShared || []; }
}
async function loadRPlans() {
  rReadOnly = false;
  await loadRShared();
  if (!features.recruit) return;
  try { rPlans = (await api("/api/recruit/plans")).plans; } catch (error) { showToast(error.message); rPlans = rPlans || []; }
}
async function openRPlan(id, step) {
  try {
    rPlan = (await api("/api/recruit/plan/" + encodeURIComponent(id))).plan; rSaved = true; rReadOnly = false; rNormalizePlan();
    const n = parseInt(step, 10);
    rStep = Math.min(rMaxStep(), Math.max(1, Number.isInteger(n) ? n : rPlan.step || 1));
  } catch (error) { showToast(error.message); rPlan = null; }
}
async function openSharedPlan(owner, id) {
  try { rPlan = (await api(`/api/recruit/shared/${encodeURIComponent(owner)}/${encodeURIComponent(id)}`)).plan; rReadOnly = true; rSaved = false; rNormalizePlan(); }
  catch (error) { showToast(error.message); rPlan = null; await loadRShared(); }
}
async function saveRPlan(quiet) {
  rPlan.step = rStep;
  const r = await api("/api/recruit/save", { method: "POST", body: JSON.stringify({ plan: rPlan }) });
  rPlan = { ...r.plan, ownerName: undefined }; rSaved = true; rPlans = null; rNormalizePlan();
  if (!quiet) showToast("Interview plan saved.");
}
function recruitHeader() {
  return `<header class="top hub-top"><div><div class="eyebrow">Recruit</div><h1 class="title">Plan a structured interview process</h1><p class="sub">Turn a role map into an interview framework: the stages, who assesses what, key questions and scorecards, and a briefing pack for your hiring team.</p></div></header>`;
}
function rSharedCards() {
  if (!rShared?.length) return "";
  return `<section><div class="section-head"><div><h2>Shared with me</h2><p class="hint">Interview plans where you are on the hiring team. Read-only.</p></div></div><div class="group-grid">${rShared.map(p => `<article class="group-card"><div class="eyebrow">${esc(p.role)}</div><h3>${esc(p.name)}</h3><p class="hint">Shared by ${esc(p.owner)} · ${plural(p.interviews, "interview")}${p.briefingWhen ? `<br>Briefing call: ${esc(p.briefingWhen)}` : ""}</p><div class="actions"><button type="button" class="btn primary" data-r-shared-open="${esc(p.id)}" data-r-owner="${esc(p.ownerSubject)}">Open briefing</button></div></article>`).join("")}</div></section>`;
}
function rSharedView() {
  const me = String(profile?.email || "").toLowerCase();
  const entry = rPlan.team.find(t => t.email === me);
  const mine = entry ? rPlan.interviews.filter(i => [...(i.interviewers || []), ...(i.backups || [])].includes(entry.id)) : [];
  const total = rPlan.interviews.reduce((n, i) => n + i.minutes, 0);
  const rows = rPlan.interviews.map((iv, i) => `<tr class="${mine.includes(iv) ? "mine" : ""}"><td>${i + 1}</td><td><b>${esc(iv.name)}</b>${mine.includes(iv) ? " <small>(you)</small>" : ""}</td><td>${esc(rWho(iv) || "—")}</td><td>${esc(iv.format)}, ${iv.minutes} min</td><td>${rCompetencies(iv).map(c => esc(c.title)).join(", ") || "—"}</td></tr>`).join("");
  return `<section><button class="back" type="button" data-r-list>← Back to Recruit</button><div class="section-head"><div><div class="eyebrow">Hiring team briefing · shared by ${esc(rPlan.ownerName || "a colleague")}</div><h2>${esc(rPlan.name)}</h2><p class="hint">${esc(rPlan.role)} · ${plural(rPlan.interviews.length, "interview")} · ${total} minutes of candidate time${rPlan.briefingWhen ? ` · Briefing call: <b>${esc(rPlan.briefingWhen)}</b>` : ""}</p></div></div><div class="detail">${rPlan.briefingNotes ? `<h3>Notes for the hiring team</h3><p>${esc(rPlan.briefingNotes).replace(/\n/g, "<br>")}</p>` : ""}<h3>The process</h3><div class="tmatrix-wrap"><table class="team-table"><thead><tr><th>#</th><th>Interview</th><th>Interviewer</th><th>Format</th><th>Competencies assessed</th></tr></thead><tbody>${rows}</tbody></table></div><div class="actions"><button type="button" class="btn primary" data-r-print="briefing">⇩ Print the briefing</button>${mine.length ? `<button type="button" class="btn" data-r-print="mine">⇩ Print my guides and scorecards</button>` : ""}<button type="button" class="btn" data-r-print="all">⇩ Print the full interview pack</button></div><p class="hint">This is a read-only copy. Use the printed guide and scorecard to record evidence and ratings.</p></div></section>`;
}
function recruitView() {
  if (rPlan && rReadOnly) return rSharedView();
  if (!features.recruit) return rSharedCards() + lockedPage("Recruit", "Recruit turns a role map into a guided interview process: stages, timings, competency coverage, questions, scorecards and a hiring team briefing.");
  if (!rPlan) {
    if (!rPlans) return `<div class="empty">Loading your interview plans…</div>`;
    const cards = rPlans.map(p => `<article class="group-card"><div class="eyebrow">${esc(p.role || "Interview plan")}</div><h3>${esc(p.name)}</h3><p class="hint">${plural(p.interviews, "interview")} · ${p.minutes} min in total · ${plural(p.questions, "question")}${p.team ? ` · ${plural(p.team, "team member")}` : ""}<br>Updated ${esc(timeAgo(p.updatedAt))}</p><div class="actions"><button type="button" class="btn primary" data-r-open="${esc(p.id)}">Open</button><button type="button" class="btn danger" data-r-delete="${esc(p.id)}">Delete</button></div></article>`).join("");
    return `<section><div class="section-head"><div><h2>Your interview plans</h2></div><div class="actions"><button type="button" class="btn primary" data-r-new>＋ New interview plan</button></div></div>${cards ? `<div class="group-grid">${cards}</div>` : `<div class="empty">No interview plans yet. Start one from a role map you have built in My Hive.</div>`}</section>${rSharedCards()}`;
  }
  const max = rMaxStep();
  const steps = R_STEPS.map(([name, sub], i) => `<button type="button" class="wstep ${rStep === i + 1 ? "active" : ""} ${i + 1 < rStep ? "done" : ""}" data-r-step="${i + 1}" ${i + 1 > max ? "disabled" : ""}><span class="wnum">${i + 1}</span><span><b>${name}</b><small>${sub}</small></span></button>`).join("");
  const body = [rStep1, rStep2, rStepTeam, rStep3, rStep4, rStep5][rStep - 1]();
  const last = rStep === 6;
  return `<section><button class="back" type="button" data-r-list>← All interview plans</button><div class="section-head"><div><div class="eyebrow">Interview plan</div><h2>${esc(rPlan.name || "New interview plan")}</h2></div></div><nav class="wizard-steps" aria-label="Steps">${steps}</nav>${body}<div class="wizard-foot"><button type="button" class="btn" data-r-prev ${rStep === 1 ? "disabled" : ""}>← Back</button><span class="grow"></span><button type="button" class="btn" data-r-save>Save</button><button type="button" class="btn primary" data-r-next>${last ? "Save and finish" : "Next →"}</button></div></section>`;
}
function rStep1() {
  const boards = state.boards;
  const options = boards.map(b => `<option value="${esc(b.id)}" ${b.id === rPlan.boardId ? "selected" : ""}>${esc(b.role || "Untitled")}${b.assignedTeam ? " (team board)" : ""}</option>`).join("");
  const picked = rPlan.headers.length ? `<p class="hint">The role as mapped on your board. Hive interviews against each of these areas${rPlan.skills.length ? ` and your ${rPlan.skills.length} top skills` : ""}.</p>${rHex()}` : "";
  return `<div class="detail"><h3>Which role are you hiring for?</h3><p class="hint">Hive uses the board's headers, focus areas and top skills as the competencies to interview against. Build or generate the board in My Hive first, then pick it here.</p>${boards.length ? `<div class="rfield"><label class="label" for="rBoard">Role map</label><select class="text" id="rBoard" data-r-board><option value="">— Choose a board —</option>${options}</select></div>` : `<div class="empty">You don't have any boards yet. Create one in My Hive first.</div>`}${picked}</div><div class="detail"><h3>About this plan</h3><div class="rfield"><label class="label" for="rName">Name this plan</label><input class="text" id="rName" data-r-field="name" maxlength="100" value="${esc(rPlan.name)}" placeholder="e.g. Senior Partner Manager, Q3 hire"></div><div class="rfield"><label class="label" for="rContext">Anything else that matters? (optional)</label><textarea class="text" id="rContext" data-r-field="context" rows="4" maxlength="3000" placeholder="Level, location, team context, must-haves, what the last hire lacked…">${esc(rPlan.context)}</textarea></div></div>`;
}
function rStep2() {
  const n = rPlan.interviews.length;
  const total = rPlan.interviews.reduce((s, i) => s + i.minutes, 0);
  const counts = [2, 3, 4, 5, 6, 7, 8].map(c => `<button type="button" class="chip-btn ${n === c ? "active" : ""}" data-r-count="${c}">${c}</button>`).join("");
  const rows = rPlan.interviews.map((iv, idx) => {
    const formats = R_FORMATS.includes(iv.format) ? R_FORMATS : [...R_FORMATS, iv.format];
    const mins = R_MINUTES.includes(iv.minutes) ? R_MINUTES : [...R_MINUTES, iv.minutes].sort((a, b) => a - b);
    return `<div class="iv-block"><div class="iv-row"><span class="iv-num">${idx + 1}</span><input class="text" data-r-iv="${esc(iv.id)}" data-r-prop="name" maxlength="80" value="${esc(iv.name)}" aria-label="Interview ${idx + 1} name"><select class="text" data-r-iv="${esc(iv.id)}" data-r-prop="format" aria-label="Format">${formats.map(f => `<option ${f === iv.format ? "selected" : ""}>${esc(f)}</option>`).join("")}</select><select class="text" data-r-iv="${esc(iv.id)}" data-r-prop="minutes" aria-label="Minutes">${mins.map(m => `<option value="${m}" ${m === iv.minutes ? "selected" : ""}>${m} min</option>`).join("")}</select></div><div class="iv-who"><span class="kind-tag">${esc(R_KIND_LABEL[iv.kind] || "Interview")}${idx === 0 ? " · always first" : ""}</span></div></div>`;
  }).join("");
  const drivers = n > 5 ? `<div class="driver-box"><b>${n} interviews is a long process (${rHours(total)} hours of candidate time).</b><p class="hint">What is driving the extra interviews? Your answer decides how the later stages are named and what they cover.</p><div class="rchips">${R_DRIVERS.map(([k, l]) => `<label class="rchip pick"><input type="checkbox" data-r-driver="${k}" ${rPlan.drivers.includes(k) ? "checked" : ""}> ${esc(l)}</label>`).join("")}</div>${rPlan.drivers.length ? "" : `<p class="warn">Pick at least one so Hive can shape the extra stages.</p>`}<div class="rfield"><label class="label" for="rDriversNote">Anything to add? (optional)</label><input class="text" id="rDriversNote" data-r-field="driversNote" maxlength="200" value="${esc(rPlan.driversNote)}" placeholder="e.g. reports to the CRO, so two executive conversations"></div></div>` : "";
  const stages = `<div class="detail"><h3>How many interviews?</h3><p class="hint">Every process starts with a recruiter screen, and the later stages are usually with leadership. Choosing a number re-plans the stages, timings and who assesses what. You can fine-tune everything afterwards.</p><div class="count-row">${counts}</div>${drivers}${rows ? `<div class="iv-head"><span></span><span>Interview</span><span>Format</span><span>Length</span></div>${rows}<p class="hint">Total candidate time: <b>${total} minutes</b> (${rHours(total)} hours).</p>` : `<div class="empty">Choose a number above to begin.</div>`}</div>`;
  return stages;
}
function rStepTeam() {
  const people = rPlan.team.map(m => `<div class="tm-row"><input class="text" data-r-tm="${esc(m.id)}" data-r-tmp="name" maxlength="80" value="${esc(m.name)}" placeholder="Name" aria-label="Name"><input class="text" data-r-tm="${esc(m.id)}" data-r-tmp="role" maxlength="80" value="${esc(m.role)}" placeholder="Role, e.g. Hiring manager" aria-label="Role"><input class="text" data-r-tm="${esc(m.id)}" data-r-tmp="email" type="email" maxlength="160" value="${esc(m.email)}" placeholder="Email (to give them access)" aria-label="Email"><button type="button" class="linklike" data-r-tm-remove="${esc(m.id)}">Remove</button></div>`).join("");
  const team = `<div class="detail"><h3>Your interview team</h3><p class="hint">Add everyone who could interview, including backups for when someone is unavailable. The team can be larger than the number of interviews. An email address lets you share the plan with them in Hive later; it is optional now.</p>${people || `<p class="hint">No one added yet.</p>`}<div class="actions"><button type="button" class="btn" data-r-tm-add>＋ Add a team member</button></div></div>`;
  const chips = (iv, field, other) => rPlan.team.map(m => {
    const on = (iv[field] || []).includes(m.id);
    return `<label class="rchip pick ${on ? "on" : ""}"><input type="checkbox" data-r-assign="${esc(iv.id)}" data-r-field-name="${field}" data-r-member="${esc(m.id)}" ${on ? "checked" : ""}> <span data-r-member-name="${esc(m.id)}">${esc(rMemberName(m))}</span></label>`;
  }).join("");
  const assign = rPlan.team.length ? rPlan.interviews.map((iv, i) => `<div class="assign-block"><div><span class="iv-num">${i + 1}</span> <b>${esc(iv.name)}</b> <small>${esc(iv.format)}, ${iv.minutes} min</small></div><div class="assign-line"><span class="kind-tag">Interviewer</span><div class="rchips">${chips(iv, "interviewers")}</div></div><div class="assign-line"><span class="kind-tag">Backup</span><div class="rchips">${chips(iv, "backups")}</div></div></div>`).join("") : `<p class="hint">Add your interview team above, then choose who runs each interview here.</p>`;
  const unassigned = rPlan.team.length ? rPlan.interviews.filter(iv => !(iv.interviewers || []).length).map(iv => iv.name) : [];
  const assignPanel = `<div class="detail"><h3>Who runs each interview?</h3><p class="hint">Choose an interviewer for each stage, plus any backups who could cover.</p>${assign}${unassigned.length ? `<p class="warn">⚠ No interviewer yet for: ${unassigned.map(esc).join(", ")}</p>` : ""}</div>`;
  return team + assignPanel;
}
function rStep3() {
  const list = rPlan.interviews;
  const on = rPlan.extras.filter(e => e.on);
  const rows = [...rPlan.headers.map(h => ({ id: h.id, title: h.title, n: h.areas.length })), ...(rPlan.skills.length ? [{ id: R_SKILLS, title: "Top skills", n: rPlan.skills.length }] : []), ...on.map(x => ({ id: x.id, title: x.title, trait: true }))];
  const head = list.map((iv, i) => `<th title="${esc(iv.name)}">${i + 1}<small>${esc(iv.name)}</small></th>`).join("");
  const body = rows.map(r => `<tr class="${r.trait ? "trait-row" : ""}"><td><b>${esc(r.title)}</b> <small>${r.trait ? "personality and motivation" : `${r.n} area${r.n === 1 ? "" : "s"}`}</small></td>${list.map(iv => `<td class="cov"><input type="checkbox" data-r-focus="${esc(iv.id)}" data-r-h="${esc(r.id)}" ${iv.focus.includes(r.id) ? "checked" : ""} aria-label="${esc(r.title)} in ${esc(iv.name)}"></td>`).join("")}</tr>`).join("");
  const missing = rUncovered();
  const empty = list.filter(i => !i.focus.length).map(i => i.name);
  const warn = missing.length ? `<p class="warn">⚠ Not covered by any interview: ${missing.map(esc).join(", ")}</p>` : `<p class="ok-note">✓ Everything is covered.</p>`;
  const warn2 = empty.length ? `<p class="warn">⚠ No competencies yet for: ${empty.map(esc).join(", ")}</p>` : "";
  const extras = rPlan.extras.map(x => `<label class="extra-row"><input type="checkbox" data-r-extra="${esc(x.id)}" ${x.on ? "checked" : ""}><span><b>${esc(x.title)}</b><small>${esc(x.description)}</small></span></label>`).join("");
  const traits = rPlan.extras.filter(e => e.on && e.id !== "x-screen");
  const alignHead = rPlan.headers.map(h => `<th>${esc(h.title)}</th>`).join("");
  const alignBody = traits.map(x => `<tr><td><b>${esc(x.title)}</b></td>${rPlan.headers.map(h => `<td class="cov"><input type="checkbox" data-r-align="${esc(x.id)}" data-r-ah="${esc(h.id)}" ${(rPlan.align[x.id] || []).includes(h.id) ? "checked" : ""} aria-label="${esc(x.title)} within ${esc(h.title)}"></td>`).join("")}</tr>`).join("");
  const align = traits.length ? `<div class="detail"><h3>How these show up in each header</h3><p class="hint">Tick where each trait should be explored. Questions for that header then weave the trait into the real work of the role, for example how someone's motivation shows up in managing partners, rather than asking it in the abstract.</p><div class="tmatrix-wrap"><table class="team-table cov-table"><thead><tr><th>Trait</th>${alignHead}</tr></thead><tbody>${alignBody}</tbody></table></div></div>` : "";
  return `<div class="detail"><h3>The key headers for this role</h3><p class="hint">These are the areas of the role you built on the board. Interviews assess each of them.</p>${rHex()}</div><div class="detail"><h3>Beyond the role: personality and motivation</h3><p class="hint">The board covers experience and results. These add what makes someone the right fit. Leadership stages lean on them, and the recruiter screen checks motivation and fit.</p><div class="extras">${extras}</div><div class="extra-add"><input class="text" id="rExtraNew" maxlength="80" placeholder="Add your own, e.g. Customer empathy"><button type="button" class="btn" data-r-extra-add>Add</button></div></div>${align}<div class="detail"><h3>Who assesses what?</h3><p class="hint">Tick what each interview should assess. Spreading areas gives every interview room to go deep, with the later leadership stages weighted to higher-level competencies and motivation.</p><div class="actions"><button type="button" class="btn" data-r-balance>Balance automatically</button></div><div class="tmatrix-wrap"><table class="team-table cov-table"><thead><tr><th>Area</th>${head}</tr></thead><tbody>${body}</tbody></table></div>${warn}${warn2}</div>`;
}
function rQuestionCard(iv, q, idx) {
  const comps = rCompetencies(iv).map(c => c.title);
  if (q.competency && !comps.includes(q.competency)) comps.push(q.competency);
  const attr = prop => `data-q-iv="${esc(iv.id)}" data-q-id="${esc(q.id)}" data-q-prop="${prop}"`;
  return `<div class="q-card"><div class="q-top"><b>Q${idx + 1}</b><select class="text" ${attr("competency")} aria-label="Competency">${comps.map(c => `<option ${c === q.competency ? "selected" : ""}>${esc(c)}</option>`).join("")}</select><select class="text" ${attr("type")} aria-label="Question type">${R_TYPES.map(([v, l]) => `<option value="${v}" ${v === q.type ? "selected" : ""}>${l}</option>`).join("")}</select><button type="button" class="linklike" data-q-remove data-q-iv="${esc(iv.id)}" data-q-id="${esc(q.id)}">Remove</button></div><textarea class="text" rows="2" ${attr("text")} aria-label="Question">${esc(q.text)}</textarea><details><summary>Follow-ups, good answers and red flags</summary><label class="label">Follow-up probes (one per line)</label><textarea class="text" rows="2" ${attr("followUps")}>${esc(q.followUps.join("\n"))}</textarea><label class="label">What good looks like</label><textarea class="text" rows="2" ${attr("good")}>${esc(q.good.join("\n"))}</textarea><label class="label">Red flags</label><textarea class="text" rows="2" ${attr("redFlags")}>${esc(q.redFlags.join("\n"))}</textarea></details></div>`;
}
function rStep4() {
  const cards = rPlan.interviews.map((iv, idx) => {
    const busy = rBusy[iv.id];
    const comps = rCompetencies(iv);
    return `<section class="detail iv-card"><div class="section-head"><div><div class="eyebrow">Interview ${idx + 1} · ${esc(R_KIND_LABEL[iv.kind] || "Interview")} · ${esc(iv.format)} · ${iv.minutes} min</div><h3>${esc(iv.name)}</h3><p class="hint">${comps.length ? "Covers: " + comps.map(c => esc(c.title)).join(", ") : "No competencies chosen yet. Go back to Coverage."}</p></div><div class="actions"><label class="label" for="cnt-${esc(iv.id)}">Questions</label><input class="text count-input" id="cnt-${esc(iv.id)}" type="number" min="1" max="12" value="${iv.count}" data-r-iv="${esc(iv.id)}" data-r-prop="count"><button type="button" class="btn primary" data-r-generate="${esc(iv.id)}" ${busy || !comps.length ? "disabled" : ""}>${busy ? "Writing questions…" : iv.questions.length ? "Regenerate" : "✨ Generate questions"}</button></div></div>${iv.questions.map((q, i) => rQuestionCard(iv, q, i)).join("") || `<p class="hint">No questions yet. Generate a set, or add your own.</p>`}${iv.questions.length ? fbBox("rq:" + iv.id, "✨ Update these questions", "e.g. Make them more senior, add a scenario about conflict, fewer technical questions") : ""}<div class="actions"><button type="button" class="btn" data-q-add="${esc(iv.id)}" ${comps.length ? "" : "disabled"}>＋ Add my own question</button>${iv.questions.length ? `<span class="hint">About ${Math.round(iv.questions.length * 8 + 10)} min needed for ${iv.questions.length} question${iv.questions.length === 1 ? "" : "s"} (8 min each plus 10 for introductions and the candidate's questions).</span>` : ""}</div></section>`;
  }).join("");
  const any = rPlan.interviews.some(i => !i.questions.length && rCompetencies(i).length);
  return `<div class="detail"><h3>Plan the questions</h3><p class="hint">AI drafts questions tied to each interview's competencies, with follow-ups, what good looks like, and red flags. Leadership stages get higher-level questions about judgement, influence, motivation and values. Edit anything. Questions never ask about protected characteristics.</p>${any ? `<div class="actions"><button type="button" class="btn primary" data-r-generate-all ${Object.keys(rBusy).length ? "disabled" : ""}>✨ Generate every interview's questions</button></div>` : ""}</div>${cards}`;
}
function rReviewIssues() {
  const out = [];
  const missing = rUncovered();
  if (missing.length) out.push(`Not covered by any interview: ${missing.join(", ")}.`);
  for (const iv of rPlan.interviews) {
    if (!iv.questions.length) out.push(`“${iv.name}” has no questions yet.`);
    else if (iv.questions.length * 8 + 10 > iv.minutes + 5) out.push(`“${iv.name}” has ${iv.questions.length} questions, which is more than fits in ${iv.minutes} minutes.`);
  }
  if (rPlan.interviews.length > 5 && !rPlan.drivers.length) out.push("This is a process of more than five interviews, but the reason isn't recorded. Add it in Process so the briefing can explain it.");
  return out;
}
const R_AGENDA = () => {
  const n = rPlan.interviews.length;
  const why = rPlan.drivers.length ? ` Why ${n} interviews: ${rPlan.drivers.map(k => (R_DRIVERS.find(d => d[0] === k) || [0, k])[1].toLowerCase()).join("; ")}.` : "";
  return [
    [5, "Why we are hiring", "The role, what success looks like in the first year, the timeline and the candidate profile."],
    [5, "The process", `${n} stages, who runs each one and the candidate experience.${why}`],
    [8, "What we are assessing", "Walk through the competencies, who owns which, and the personality and motivation traits the later stages test."],
    [7, "How to interview and score", "Same questions for every candidate, evidence-based notes, score before you talk to each other, and bias to avoid."],
    [3, "Debrief and decision", "When scorecards are due, when we meet, and who makes the call."],
    [2, "Questions and actions", "Confirm calendars and anything still open."]
  ];
};
function rStep5() {
  const total = rPlan.interviews.reduce((n, i) => n + i.minutes, 0);
  const rows = rPlan.interviews.map((iv, i) => `<tr><td>${i + 1}</td><td><b>${esc(iv.name)}</b></td><td>${esc(rWho(iv) || "—")}</td><td>${esc(iv.format)}</td><td>${iv.minutes} min</td><td>${rCompetencies(iv).map(c => esc(c.title)).join(", ") || "—"}</td><td>${iv.questions.length}</td><td><button type="button" class="linklike" data-r-print="${esc(iv.id)}">Print guide</button></td></tr>`).join("");
  const issues = rReviewIssues();
  const team = rPlan.team.map(m => `<tr><td><b>${esc(rMemberName(m))}</b>${m.role ? `<br><small>${esc(m.role)}</small>` : ""}</td><td>${m.email ? esc(m.email) : `<small>No email, so no Hive access</small>`}</td><td>${esc(rMemberInterviews(m).join(", ") || "—")}</td></tr>`).join("");
  const agenda = R_AGENDA().map(([m, t, d]) => `<tr><td>${m} min</td><td><b>${esc(t)}</b></td><td>${esc(d)}</td></tr>`).join("");
  const withEmail = rPlan.team.filter(m => m.email).length;
  return `<div class="detail"><h3>Review your interview process</h3><p class="hint"><b>${esc(rPlan.role)}</b> · ${plural(rPlan.interviews.length, "interview")} · ${total} minutes of candidate time.</p>${issues.length ? `<div class="warn-box"><b>Worth a look</b><ul>${issues.map(x => `<li>${esc(x)}</li>`).join("")}</ul></div>` : `<p class="ok-note">✓ Coverage and timing look sound.</p>`}<div class="tmatrix-wrap"><table class="team-table"><thead><tr><th>#</th><th>Interview</th><th>Interviewer</th><th>Format</th><th>Length</th><th>Competencies</th><th>Qs</th><th></th></tr></thead><tbody>${rows}</tbody></table></div><div class="actions"><button type="button" class="btn" data-r-print="all">⇩ Print the full interview pack</button></div><p class="hint">The pack has an overview, then a question guide and a scorecard for every interview.</p></div>
<div class="detail"><h3>Your interview team</h3>${team ? `<div class="tmatrix-wrap"><table class="team-table"><thead><tr><th>Person</th><th>Email</th><th>Interviews</th></tr></thead><tbody>${team}</tbody></table></div>` : `<p class="hint">No team added yet. Add them in the Team step.</p>`}<p class="hint">People with an email address get read-only access to this plan in Hive (Recruit → Shared with me), with the briefing and their own interview guides. They must use your company email domain and be able to sign in to Hive. Change the team in the Team step.</p></div>
<div class="detail"><h3>Hiring team briefing call</h3><p class="hint">Hive packages the plan into a briefing for your hiring team, with a 30-minute call agenda you can run straight from the page.</p><div class="rfield"><label class="label" for="rWhen">When is the briefing call? (optional)</label><input class="text" id="rWhen" data-r-field="briefingWhen" maxlength="120" value="${esc(rPlan.briefingWhen)}" placeholder="e.g. Tuesday 14 October, 10:00 (30 min)"></div><div class="rfield"><label class="label" for="rBNotes">Notes for the hiring team (optional)</label><textarea class="text" id="rBNotes" data-r-field="briefingNotes" rows="3" maxlength="1500" placeholder="Why we are hiring, timeline, decision process, anything sensitive…">${esc(rPlan.briefingNotes)}</textarea></div><div class="tmatrix-wrap"><table class="team-table"><thead><tr><th>Time</th><th>Agenda</th><th>Cover</th></tr></thead><tbody>${agenda}</tbody></table></div><div class="actions"><button type="button" class="btn primary" data-r-print="briefing">⇩ Print / save the briefing pack</button>${features.email && withEmail ? `<button type="button" class="btn" data-r-notify>✉ Email the interview team</button><label class="check"><input type="checkbox" id="rInvite" checked> Also invite anyone not on Hive yet</label>` : ""}</div></div>`;
}
// ---- Printing ----
function rPrintHead(label, title) {
  const date = new Date().toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });
  return `<header class="pr-head"><div class="pr-brand">${hiveLogo()}<div><b>Hive</b><span>Understand the role. Assess yourself. Grow.</span></div>${company ? `<div class="pr-co">${company.logoAt ? `<img src="${esc(coLogoUrl(company))}" alt="">` : ""}<b>${esc(company.name)}</b></div>` : ""}</div><div class="pr-eyebrow">${esc(label)}</div><h1>${esc(title)}</h1><p>${esc(rPlan.role)} · ${esc(date)}</p></header>`;
}
function rBriefingSection() {
  const list = rPlan.interviews;
  const total = list.reduce((n, i) => n + i.minutes, 0);
  const agenda = R_AGENDA().map(([m, t, d]) => `<tr><td>${m} min</td><td><b>${esc(t)}</b></td><td>${esc(d)}</td></tr>`).join("");
  const proc = list.map((iv, i) => `<tr><td>${i + 1}</td><td><b>${esc(iv.name)}</b><br><small>${esc(R_KIND_LABEL[iv.kind] || "")}</small></td><td>${esc(rWho(iv) || "To be confirmed")}</td><td>${esc(iv.format)}, ${iv.minutes} min</td><td>${rCompetencies(iv).map(c => esc(c.title)).join(", ")}</td></tr>`).join("");
  const comps = rPlan.headers.map(h => `<h4>${esc(h.title)}</h4><ul>${h.areas.map(a => `<li>${esc(a)}</li>`).join("")}</ul>${rAlignFor(h.id).length ? `<p class="pr-sub">Also explore here: ${rAlignFor(h.id).map(x => esc(x.title)).join(", ")}</p>` : ""}`).join("");
  const traits = rPlan.extras.filter(e => e.on && e.id !== "x-screen").map(e => `<li><b>${esc(e.title)}.</b> ${esc(e.description)}</li>`).join("");
  const grid = [...rPlan.headers.map(h => [h.id, h.title]), ...(rPlan.skills.length ? [[R_SKILLS, "Top skills"]] : []), ...rPlan.extras.filter(e => e.on).map(e => [e.id, e.title])];
  const cov = `<table class="pr-table"><thead><tr><th>Area</th>${list.map((iv, i) => `<th>${i + 1}</th>`).join("")}</tr></thead><tbody>${grid.map(([id, title]) => `<tr><td>${esc(title)}</td>${list.map(iv => `<td>${iv.focus.includes(id) ? "●" : ""}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
  const why = rPlan.drivers.length ? `<p><b>Why ${list.length} interviews:</b> ${rPlan.drivers.map(k => esc((R_DRIVERS.find(d => d[0] === k) || [0, k])[1].toLowerCase())).join("; ")}.${rPlan.driversNote ? " " + esc(rPlan.driversNote) : ""}</p>` : "";
  const team = rPlan.team.length ? `<h3>Interview team</h3><table class="pr-table"><thead><tr><th>Name</th><th>Role</th><th>Email</th><th>Interviews</th></tr></thead><tbody>${rPlan.team.map(m => `<tr><td>${esc(m.name || "")}</td><td>${esc(m.role || "")}</td><td>${esc(m.email || "")}</td><td>${esc(rMemberInterviews(m).join(", ") || "Not yet assigned")}</td></tr>`).join("")}</tbody></table>` : "";
  return `<section class="pr-sec pr-first">${rPrintHead("Hiring team briefing", `${rPlan.role}: briefing for the hiring team`)}${rPlan.briefingWhen ? `<p><b>Briefing call:</b> ${esc(rPlan.briefingWhen)}</p>` : ""}<h2>Briefing call agenda (30 minutes)</h2><table class="pr-table"><thead><tr><th>Time</th><th>Topic</th><th>Cover</th></tr></thead><tbody>${agenda}</tbody></table><h2>About the role</h2><p>${esc(rPlan.context || "Add context in the plan to describe the role, level and team here.")}</p>${rPlan.briefingNotes ? `<p>${esc(rPlan.briefingNotes).replace(/\n/g, "<br>")}</p>` : ""}<h2>The process</h2><p class="pr-sub">${plural(list.length, "interview")} · ${total} minutes (${rHours(total)} hours) of candidate time. Every process starts with a recruiter screen and the later stages are with leadership.</p>${why}<table class="pr-table"><thead><tr><th>#</th><th>Interview</th><th>Interviewer</th><th>Format</th><th>Assesses</th></tr></thead><tbody>${proc}</tbody></table>${team}</section><section class="pr-sec"><h2>What we are looking for</h2><p>These competencies come from the role's role map: the areas of the job, as they would appear on a job description and in a performance review.</p>${comps}${rPlan.skills.length ? `<h4>Top skills</h4><ul>${rPlan.skills.map(s => `<li>${esc(s)}</li>`).join("")}</ul>` : ""}${traits ? `<h3>Beyond experience: personality and motivation</h3><p>Leadership interviews lean on these, so candidates are assessed on fit and motivation as well as results.</p><ul>${traits}</ul>` : ""}<h3>Who assesses what</h3>${cov}</section><section class="pr-sec"><h2>How to interview and score</h2><ul><li>Ask every candidate the same core questions, in the same order.</li><li>Take notes on evidence (what the candidate said or did), not impressions.</li><li>Score each competency on the 1 to 5 scale before discussing with others: 1 Does not meet, 2 Partly meets, 3 Meets, 4 Exceeds, 5 Outstanding.</li><li>Recruiter screen: confirm fit, motivation and logistics. Do not test deep skills.</li><li>Leadership stages: go higher-level. Explore judgement, influence, motivation and values, and do not repeat what earlier interviews covered.</li><li>Do not ask about age, family, health, religion, nationality or other protected characteristics.</li></ul><h3>After each interview</h3><ul><li>Submit your scorecard within 24 hours, before you discuss the candidate.</li><li>Hold the debrief once every scorecard is in. Discuss evidence, then decide.</li><li>Agree who owns the final decision and when the candidate hears back.</li></ul><h3>Notes from the briefing call</h3><div class="pr-lines"><div></div><div></div><div></div><div></div><div></div></div></section>`;
}
function rOverviewSection() {
  const list = rPlan.interviews;
  const rows = list.map((iv, i) => `<tr><td>${i + 1}</td><td><b>${esc(iv.name)}</b></td><td>${esc(iv.format)}</td><td>${iv.minutes} min</td><td>${rCompetencies(iv).map(c => esc(c.title)).join(", ")}</td></tr>`).join("");
  const grid = [...rPlan.headers.map(h => [h.id, h.title]), ...(rPlan.skills.length ? [[R_SKILLS, "Top skills"]] : []), ...rPlan.extras.filter(e => e.on).map(e => [e.id, e.title])];
  const cov = `<table class="pr-table"><thead><tr><th>Competency area</th>${list.map((iv, i) => `<th>${i + 1}</th>`).join("")}</tr></thead><tbody>${grid.map(([id, title]) => `<tr><td>${esc(title)}</td>${list.map(iv => `<td>${iv.focus.includes(id) ? "●" : ""}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
  return `<section class="pr-sec pr-first">${rPrintHead("Interview process", rPlan.name)}<h2>Process overview</h2><p class="pr-sub">${plural(list.length, "interview")} · ${list.reduce((n, i) => n + i.minutes, 0)} minutes of candidate time</p><table class="pr-table"><thead><tr><th>#</th><th>Interview</th><th>Format</th><th>Length</th><th>Competencies assessed</th></tr></thead><tbody>${rows}</tbody></table><h3>Who assesses what</h3>${cov}<h3>Principles</h3><ul><li>Ask every candidate the same core questions, in the same order.</li><li>Take notes on evidence (what the candidate actually said or did) and score after the interview.</li><li>Score each competency independently against the 1 to 5 scale before discussing with others.</li><li>Do not ask about age, family, health, religion, nationality or other protected characteristics.</li></ul>${rPlan.context ? `<h3>Hiring context</h3><p>${esc(rPlan.context)}</p>` : ""}</section>`;
}
function rGuideSection(iv, idx, first) {
  const comps = rCompetencies(iv);
  const qTime = Math.max(0, iv.minutes - 10);
  const questions = iv.questions.map((q, i) => `<div class="pr-q"><div class="pr-q-head"><b>Q${i + 1}</b> <span class="pr-tag">${esc(q.competency)}</span> <span class="pr-tag light">${esc(q.type)}</span></div><p class="pr-q-text">${esc(q.text)}</p>${q.followUps.length ? `<p><b>Probe:</b></p><ul>${q.followUps.map(x => `<li>${esc(x)}</li>`).join("")}</ul>` : ""}<div class="pr-two">${q.good.length ? `<div><p><b>Good looks like</b></p><ul>${q.good.map(x => `<li>${esc(x)}</li>`).join("")}</ul></div>` : ""}${q.redFlags.length ? `<div><p><b>Red flags</b></p><ul>${q.redFlags.map(x => `<li>${esc(x)}</li>`).join("")}</ul></div>` : ""}</div><div class="pr-lines"><div></div><div></div></div></div>`).join("") || `<p>No questions have been written for this interview yet.</p>`;
  const names = [...new Set([...comps.map(c => c.title)])];
  const scoreRows = names.map(n => `<tr><td>${esc(n)}</td><td class="pr-box">☐ 1</td><td class="pr-box">☐ 2</td><td class="pr-box">☐ 3</td><td class="pr-box">☐ 4</td><td class="pr-box">☐ 5</td><td class="pr-notes"></td></tr>`).join("");
  return `<section class="pr-sec ${first ? "pr-first" : ""}">${first ? rPrintHead("Interview guide", iv.name) : ""}<div class="pr-eyebrow">Interview ${idx + 1} of ${rPlan.interviews.length}</div><h2>${esc(iv.name)}</h2><p class="pr-sub">${esc(iv.format)} · ${iv.minutes} minutes · ${esc(rPlan.role)}${rWho(iv) ? " · " + esc(rWho(iv)) : ""}</p><p><b>Competencies:</b> ${comps.map(c => esc(c.title)).join(", ")}</p><p><b>Suggested timing:</b> 5 min introduction · ${qTime} min questions (${iv.questions.length}) · 5 min for the candidate's questions and close.</p><h3>Questions</h3>${questions}</section><section class="pr-sec"><div class="pr-eyebrow">Scorecard</div><h2>${esc(iv.name)}</h2><p class="pr-sub">Interviewer ______________________ &nbsp; Candidate ______________________ &nbsp; Date ____________</p><p class="pr-scale"><b>Scale:</b> 1 Does not meet · 2 Partly meets · 3 Meets · 4 Exceeds · 5 Outstanding</p><table class="pr-table"><thead><tr><th>Competency</th><th colspan="5">Rating</th><th>Evidence and notes</th></tr></thead><tbody>${scoreRows}</tbody></table><h3>Overall recommendation</h3><p class="pr-box">☐ Strong hire &nbsp;&nbsp; ☐ Hire &nbsp;&nbsp; ☐ No hire &nbsp;&nbsp; ☐ Strong no hire</p><h3>Summary and concerns</h3><div class="pr-lines"><div></div><div></div><div></div><div></div></div></section>`;
}
function rPrint(which) {
  const all = () => rPlan.interviews.map((iv, i) => rGuideSection(iv, i, false)).join("");
  let html = "";
  if (which === "all") html = rOverviewSection() + all();
  else if (which === "briefing") html = rBriefingSection();
  else if (which === "mine") {
    const me = String(profile?.email || "").toLowerCase();
    const entry = rPlan.team.find(t => t.email && t.email === me);
    const ids = entry ? rPlan.interviews.filter(i => [...(i.interviewers || []), ...(i.backups || [])].includes(entry.id)).map(i => i.id) : [];
    html = rPlan.interviews.map((iv, i) => ids.length && !ids.includes(iv.id) ? "" : rGuideSection(iv, i, false)).join("");
    html = `<section class="pr-sec pr-first">${rPrintHead("My interview guides", rPlan.name)}<p>Your interview guides and scorecards follow.</p></section>` + html;
  } else { const i = rPlan.interviews.findIndex(x => x.id === which); html = i < 0 ? "" : rGuideSection(rPlan.interviews[i], i, true); }
  if (!html) return;
  document.getElementById("printRoot")?.remove();
  const el = document.createElement("div"); el.id = "printRoot"; el.innerHTML = html; document.body.append(el);
  const oldTitle = document.title; document.title = `${rPlan.name} - ${which === "briefing" ? "hiring team briefing" : which === "all" ? "interview pack" : "interview guide"}`;
  document.body.classList.add("printing");
  const done = () => { document.body.classList.remove("printing"); el.remove(); document.title = oldTitle; window.removeEventListener("afterprint", done); };
  window.addEventListener("afterprint", done);
  showToast("In the print window, choose “Save as PDF”.");
  setTimeout(() => window.print(), 300);
}
async function rGenerate(iv, feedback = "") {
  const competencies = rCompetencies(iv);
  if (!competencies.length) { showToast("Choose the competencies for this interview first."); return false; }
  rBusy[iv.id] = true; render();
  try {
    const r = await api("/api/recruit/generate", { method: "POST", body: JSON.stringify({ role: rPlan.role, context: rPlan.context, stage: { name: iv.name, kind: iv.kind, format: iv.format, minutes: iv.minutes }, competencies: competencies.map(c => ({ title: c.title, focusAreas: c.focusAreas, alsoProbe: c.alsoProbe })), count: iv.count, ...(feedback ? { feedback, previous: iv.questions.map(q => ({ competency: q.competency, type: q.type, text: q.text })) } : {}) }) });
    iv.questions = r.questions.map(q => ({ id: makeId(), competency: q.competency, type: q.type, text: q.text, followUps: q.followUps || [], good: q.good || [], redFlags: q.redFlags || [] }));
    return true;
  } catch (error) { showToast(error.message); return false; }
  finally { delete rBusy[iv.id]; render(); }
}
function rReplanNow(n) {
  const cleared = rReplan(n);
  showToast(`Re-planned for ${n} interviews.${cleared ? ` Questions were cleared for ${plural(cleared, "interview")} whose coverage changed; generate them again in step 5.` : ""}`);
}
document.addEventListener("click", async event => {
  const t = event.target;
  if (t.closest?.("[data-r-new]")) { newRPlan(); render(); window.scrollTo({ top: 0 }); return; }
  const open = t.closest?.("[data-r-open]");
  if (open) { await openRPlan(open.dataset.rOpen); render(); window.scrollTo({ top: 0 }); return; }
  const sharedOpen = t.closest?.("[data-r-shared-open]");
  if (sharedOpen) { await openSharedPlan(sharedOpen.dataset.rOwner, sharedOpen.dataset.rSharedOpen); render(); window.scrollTo({ top: 0 }); return; }
  if (t.closest?.("[data-r-list]")) { rPlan = null; rSaved = false; await loadRPlans(); render(); return; }
  const del = t.closest?.("[data-r-delete]");
  if (del) {
    if (!del.dataset.armed) { del.dataset.armed = "1"; del.textContent = "Click again to delete"; return; }
    try { await api("/api/recruit/delete", { method: "POST", body: JSON.stringify({ id: del.dataset.rDelete }) }); showToast("Interview plan deleted."); await loadRPlans(); render(); } catch (error) { showToast(error.message); }
    return;
  }
  if (!rPlan || view !== "recruit") return;
  const pr = t.closest?.("[data-r-print]");
  if (pr) { rPrint(pr.dataset.rPrint); return; }
  if (rReadOnly) return;
  const stepBtn = t.closest?.("[data-r-step]");
  if (stepBtn) { rStep = Number(stepBtn.dataset.rStep); render(); window.scrollTo({ top: 0 }); return; }
  if (t.closest?.("[data-r-prev]")) { rStep = Math.max(1, rStep - 1); render(); window.scrollTo({ top: 0 }); return; }
  if (t.closest?.("[data-r-save]")) { try { await saveRPlan(false); render(); } catch (error) { showToast(error.message); } return; }
  if (t.closest?.("[data-r-next]")) {
    if (rStep === 1 && !rPlan.boardId) { showToast("Choose a role map to continue."); return; }
    if (rStep === 1 && !rPlan.name.trim()) rPlan.name = `${rPlan.role} interview plan`;
    if (rStep === 1 && !rPlan.interviews.length) rReplan(4);
    if (rStep === 2 && !rPlan.interviews.length) { showToast("Choose how many interviews there will be."); return; }
    if (rStep === 2 && rPlan.interviews.every(i => !i.focus.length)) rAutoBalance();
    try {
      if (rStep === 6) { await saveRPlan(true); showToast("Interview plan saved."); rPlan = null; rSaved = false; await loadRPlans(); }
      else { rStep += 1; await saveRPlan(true); }
      render(); window.scrollTo({ top: 0 });
    } catch (error) { if (rStep > 1 && rStep <= 6) rStep -= 1; showToast(error.message); render(); }
    return;
  }
  const count = t.closest?.("[data-r-count]");
  if (count) { rReplanNow(Number(count.dataset.rCount)); render(); return; }
  if (t.closest?.("[data-r-balance]")) { rAutoBalance(); render(); return; }
  const addExtra = t.closest?.("[data-r-extra-add]");
  if (addExtra) {
    const input = document.getElementById("rExtraNew");
    const title = String(input?.value || "").replace(/\s+/g, " ").trim().slice(0, 80);
    if (!title) { showToast("Type a name first."); return; }
    if (rPlan.extras.length >= 14) { showToast("That's the most you can add."); return; }
    const x = { id: "x-" + makeId(), title, description: title, on: true };
    rPlan.extras.push(x); rAlignFill(); rPlaceExtra(x); render(); return;
  }
  const gen = t.closest?.("[data-r-generate]");
  if (gen) { const iv = rPlan.interviews.find(x => x.id === gen.dataset.rGenerate); if (iv) { await rGenerate(iv); try { await saveRPlan(true); } catch { /* saved on next step */ } } return; }
  if (t.closest?.("[data-r-generate-all]")) {
    for (const iv of rPlan.interviews) if (!iv.questions.length && rCompetencies(iv).length) { if (!await rGenerate(iv)) break; }
    try { await saveRPlan(true); } catch { /* saved on next step */ }
    return;
  }
  const add = t.closest?.("[data-q-add]");
  if (add) { const iv = rPlan.interviews.find(x => x.id === add.dataset.qAdd); if (iv && iv.questions.length < 12) { iv.questions.push({ id: makeId(), competency: rCompetencies(iv)[0]?.title || "", type: "behavioural", text: "New question", followUps: [], good: [], redFlags: [] }); render(); } return; }
  const rem = t.closest?.("[data-q-remove]");
  if (rem) { const iv = rPlan.interviews.find(x => x.id === rem.dataset.qIv); if (iv) { iv.questions = iv.questions.filter(q => q.id !== rem.dataset.qId); render(); } return; }
  if (t.closest?.("[data-r-tm-add]")) { if (rPlan.team.length >= 16) { showToast("That's the most people you can add."); return; } rPlan.team.push({ id: makeId(), name: "", role: "", email: "" }); render(); return; }
  const tmRemove = t.closest?.("[data-r-tm-remove]");
  if (tmRemove) { const id = tmRemove.dataset.rTmRemove; rPlan.team = rPlan.team.filter(m => m.id !== id); rPlan.interviews.forEach(i => { i.interviewers = i.interviewers.filter(x => x !== id); i.backups = i.backups.filter(x => x !== id); }); render(); return; }
  if (t.closest?.("[data-r-notify]")) {
    const inviteToo = document.getElementById("rInvite")?.checked;
    try {
      await saveRPlan(true);
      const r = await api("/api/recruit/notify-team", { method: "POST", body: JSON.stringify({ planId: rPlan.id, emails: rPlan.team.map(m => m.email) }) });
      showToast(r.failed.length ? `Emailed ${r.sent.length}. ${r.failed[0].email}: ${r.failed[0].reason}` : `Emailed ${r.sent.length} ${r.sent.length === 1 ? "person" : "people"} on the hiring team.`);
      if (inviteToo) api("/api/invites/also", { method: "POST", body: JSON.stringify({ kind: "recruit", emails: rPlan.team.map(m => m.email).filter(Boolean) }) }).then(x => { if (x.count) setTimeout(() => showToast(`Also invited ${plural(x.count, "person", "people")} to Hive.`), 2000); }).catch(() => {});
    } catch (error) { showToast(error.message); }
    render();
  }
});
document.addEventListener("change", async event => {
  const el = event.target;
  if (!rPlan || view !== "recruit" || rReadOnly) return;
  if (el.dataset?.rBoard !== undefined) { if (el.value) rApplyBoard(el.value); render(); return; }
  if (el.dataset?.rField) { rPlan[el.dataset.rField] = el.value; if (el.dataset.rField === "name") document.querySelector(".section-head h2").textContent = el.value || "New interview plan"; return; }
  if (el.dataset?.rDriver) {
    const k = el.dataset.rDriver;
    rPlan.drivers = el.checked ? [...new Set([...rPlan.drivers, k])] : rPlan.drivers.filter(x => x !== k);
    rReplanNow(rPlan.interviews.length); render(); return;
  }
  if (el.dataset?.rExtra) {
    const x = rPlan.extras.find(e => e.id === el.dataset.rExtra);
    if (x) { x.on = el.checked; if (el.checked) { rAlignFill(); rPlaceExtra(x); } else rPlan.interviews.forEach(i => { i.focus = i.focus.filter(f => f !== x.id); }); }
    render(); return;
  }
  if (el.dataset?.rTm) {
    const m = rPlan.team.find(x => x.id === el.dataset.rTm);
    if (m) {
      m[el.dataset.rTmp] = el.value.trim();
      if (el.dataset.rTmp === "name" || el.dataset.rTmp === "email") document.querySelectorAll(`[data-r-member-name="${m.id}"]`).forEach(n => { n.textContent = rMemberName(m); });
    }
    return;
  }
  if (el.dataset?.rAssign) {
    const iv = rPlan.interviews.find(x => x.id === el.dataset.rAssign);
    const field = el.dataset.rFieldName, id = el.dataset.rMember;
    if (iv && (field === "interviewers" || field === "backups")) {
      const other = field === "interviewers" ? "backups" : "interviewers";
      iv[field] = el.checked ? [...new Set([...(iv[field] || []), id])] : (iv[field] || []).filter(x => x !== id);
      if (el.checked) iv[other] = (iv[other] || []).filter(x => x !== id);
      render();
    }
    return;
  }
  if (el.dataset?.rAlign) {
    const list = rPlan.align[el.dataset.rAlign] || [];
    rPlan.align[el.dataset.rAlign] = el.checked ? [...new Set([...list, el.dataset.rAh])] : list.filter(x => x !== el.dataset.rAh);
    return;
  }
  if (el.dataset?.rIv && el.dataset.rProp) {
    const iv = rPlan.interviews.find(x => x.id === el.dataset.rIv);
    if (!iv) return;
    const prop = el.dataset.rProp;
    if (prop === "minutes") { iv.minutes = Number(el.value); iv.count = rCount(iv.minutes); render(); }
    else if (prop === "count") iv.count = Math.min(12, Math.max(1, Number(el.value) || 1));
    else iv[prop] = el.value;
    return;
  }
  if (el.dataset?.rFocus !== undefined) {
    const iv = rPlan.interviews.find(x => x.id === el.dataset.rFocus);
    if (!iv) return;
    const id = el.dataset.rH;
    iv.focus = el.checked ? [...new Set([...iv.focus, id])] : iv.focus.filter(x => x !== id);
    render(); return;
  }
  if (el.dataset?.qProp) {
    const iv = rPlan.interviews.find(x => x.id === el.dataset.qIv);
    const q = iv?.questions.find(x => x.id === el.dataset.qId);
    if (!q) return;
    const prop = el.dataset.qProp;
    q[prop] = ["followUps", "good", "redFlags"].includes(prop) ? el.value.split("\n").map(s => s.trim()).filter(Boolean) : el.value;
  }
});
// ---- Companies: a branded Hive for each corporate customer ----
var company = null, companyData = null, adminCoOpen = null;
const CO_DEFAULT = { primary: "#f6821f", ink: "#32170f" };
function mixHex(a, b, t) {
  const p = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
  const x = p(a), y = p(b);
  return "#" + x.map((v, i) => Math.round(v * (1 - t) + y[i] * t).toString(16).padStart(2, "0")).join("");
}
const coHex = (v, d) => /^#[0-9a-f]{6}$/i.test(String(v || "")) ? String(v).toLowerCase() : d;
function themeVars(t) {
  const primary = coHex(t?.primary, CO_DEFAULT.primary), ink = coHex(t?.ink, CO_DEFAULT.ink);
  return `--orange:${primary};--ink:${ink};--peach:${mixHex(primary, "#ffffff", 0.9)};--orange-deep:${mixHex(primary, "#000000", 0.35)}`;
}
function applyTheme(c) {
  const s = document.documentElement.style;
  const t = c?.theme;
  if (!t || (t.primary === CO_DEFAULT.primary && t.ink === CO_DEFAULT.ink)) { for (const p of ["--orange", "--ink", "--peach", "--orange-deep"]) s.removeProperty(p); return; }
  for (const decl of themeVars(t).split(";")) { const [k, v] = decl.split(":"); s.setProperty(k, v); }
}
const coLogoUrl = c => `/api/company/logo/${encodeURIComponent(c.id)}?v=${c.logoAt}`;
function companyBadge() {
  if (!company) return "";
  return `<span class="co-badge">${company.logoAt ? `<img class="co-logo" src="${esc(coLogoUrl(company))}" alt="" height="36">` : ""}<span class="co-name">${esc(company.name)}</span></span>`;
}
async function loadCompany() {
  try { companyData = await api("/api/company"); } catch (error) { showToast(error.message); companyData = null; }
}
function coContrast(hex) {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(v => v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  return 1.05 / (0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05);
}
function companyEditor(c) {
  const t = c.theme || CO_DEFAULT;
  const logo = c.logoAt ? `<img class="co-logo-lg" src="${esc(coLogoUrl(c))}" alt="${esc(c.name)} logo">` : `<div class="co-logo-empty">No logo yet</div>`;
  return `<div class="co-box" data-co-box data-co-id="${esc(c.id)}"><div class="detail"><h3>Company branding</h3><div class="rfield"><label class="label">Company name</label><input class="text" data-co-field="name" maxlength="60" value="${esc(c.name)}"></div><div class="rfield"><label class="label">Logo</label><div class="co-logo-row">${logo}<div class="actions"><button type="button" class="btn" data-co-logo-pick>${c.logoAt ? "Replace logo" : "Upload logo"}</button>${c.logoAt ? `<button type="button" class="btn danger" data-co-logo-remove>Remove</button>` : ""}<input type="file" accept="image/png,image/jpeg" data-co-logo-file hidden></div></div><p class="hint">PNG or JPEG. A wide logo on a transparent or white background works best. It appears in the top bar and on printed interview packs.</p></div><div class="rfield"><label class="label">Colours</label><div class="co-colours"><label class="co-swatch"><input type="color" data-co-field="primary" value="${esc(coHex(t.primary, CO_DEFAULT.primary))}"><span><b>Main colour</b><small>Buttons, highlights and links</small></span></label><label class="co-swatch"><input type="color" data-co-field="ink" value="${esc(coHex(t.ink, CO_DEFAULT.ink))}"><span><b>Text colour</b><small>Headings and body text</small></span></label></div><p class="hint">Choose a main colour dark enough for white text on buttons.</p></div><div class="co-preview" data-style="${esc(themeVars(t))}"><div class="eyebrow">Preview</div><h4>Senior Partner Manager</h4><p class="hint">This is how headings, buttons and chips will look.</p><button type="button" class="btn primary">Primary button</button> <span class="rchip">Chip</span></div><div class="actions"><button type="button" class="btn primary" data-co-save>Save branding</button><button type="button" class="btn" data-co-reset>Reset to Hive colours</button></div></div></div>`;
}
function companyView() {
  if (!company?.canEdit) return `<section><div class="empty">Only company administrators can open this page.</div></section>`;
  if (!companyData) return `<div class="empty">Loading your company…</div>`;
  const c = companyData.company, members = companyData.members;
  const rows = members.map(m => `<tr><td>${avatarMarkup(m.username, m.avatarAt, "sm")} <b>${esc(m.name || m.username || "—")}</b></td><td>${esc(m.email)}${m.admin ? " <small>(administrator)</small>" : ""}</td></tr>`).join("");
  return `<section><div class="section-head"><div><div class="eyebrow">Company</div><h2>${esc(c.name)}</h2><p class="hint">Your company's own Hive. People who sign in with ${c.domains.map(d => "@" + esc(d)).join(", ")} belong to it automatically and still take part in the global Hive community.</p></div></div><div class="detail"><h3>What's included</h3><p class="hint">My Team: <b>${c.features.team ? "included" : "not included"}</b> · Recruit: <b>${c.features.recruit ? "included" : "not included"}</b> · Strategy: <b>${c.features.strategy ? "included" : "not included"}</b>. Ask your Hive administrator to change this.</p></div>${c.canEdit ? corpEditor(c) : ""}${companyEditor(c)}<div class="detail"><h3>People (${members.length})</h3><p class="hint">Administrators: ${c.admins.length ? c.admins.map(esc).join(", ") : "none set"}.</p>${rows ? `<div class="tmatrix-wrap"><table class="team-table"><thead><tr><th>Username</th><th>Name</th><th>Email</th></tr></thead><tbody>${rows}</tbody></table></div>` : `<p class="hint">No one from your company has created a profile yet.</p>`}</div></section>`;
}
function adminCompaniesPanel() {
  const list = adminData.companies;
  if (!list) return `<div class="empty">Loading companies…</div>`;
  const form = (c, idx) => `<form class="co-form" data-co-admin-form data-co-id="${esc(c?.id || "")}"><div class="rfield"><label class="label">Company name</label><input class="text" name="name" required maxlength="60" value="${esc(c?.name || "")}" placeholder="Acme Inc."></div><div class="rfield"><label class="label">Email domains (comma separated)</label><input class="text" name="domains" required value="${esc((c?.domains || []).join(", "))}" placeholder="acme.com"></div><div class="rfield"><label class="label">Company administrators (emails, comma separated)</label><input class="text" name="admins" value="${esc((c?.admins || []).join(", "))}" placeholder="hr.lead@acme.com"></div><div class="actions"><label><input type="checkbox" name="team" ${c?.team ? "checked" : ""}> My Team for everyone at the company</label><label><input type="checkbox" name="recruit" ${c?.recruit ? "checked" : ""}> Recruit for everyone at the company</label><label><input type="checkbox" name="strategy" ${c?.strategy ? "checked" : ""}> Strategy for everyone at the company</label><label><input type="checkbox" name="cfReport" ${c?.cfReport ? "checked" : ""}> Cloudflare self-assessment summary</label></div><div class="actions"><button class="btn primary" type="submit">${c ? "Save details" : "Create company"}</button></div></form>`;
  const cards = list.map(c => `<details class="detail co-card" ${adminCoOpen === c.id ? "open" : ""}><summary>${c.logoAt ? `<img class="co-logo-sm" src="${esc(coLogoUrl(c))}" alt="">` : ""}<b>${esc(c.name)}</b> <small>${c.domains.map(esc).join(", ")} · ${plural(c.members, "person").replace("persons", "people")} · ${c.team ? "My Team" : ""}${c.team && c.recruit ? " + " : ""}${c.recruit ? "Recruit" : ""}${c.strategy ? (c.team || c.recruit ? " + " : "") + "Strategy" : ""}${!c.team && !c.recruit && !c.strategy ? "no extras" : ""}</small></summary>${form(c)}${companyEditor(c)}<div class="actions"><button type="button" class="btn danger" data-co-delete="${esc(c.id)}">Delete company</button></div></details>`).join("");
  return `<section><p class="hint">Each company is its own branded Hive: its own logo and colours, with My Team and Recruit switched on for everyone on its email domain. Company people still use the global Hive community. Personal email domains such as gmail.com can't be companies.</p><div class="detail"><h3>Add a company</h3>${form(null)}</div>${cards || `<div class="empty">No companies yet.</div>`}</section>`;
}
function coSaved(patch) {
  if (company && company.id === patch.id) { company = { ...company, ...patch }; applyTheme(company); }
  if (companyData?.company?.id === patch.id) companyData.company = { ...companyData.company, ...patch };
  const row = adminData.companies?.find(x => x.id === patch.id);
  if (row) Object.assign(row, patch);
}
async function coResizeLogo(file) {
  const bitmap = await createImageBitmap(file);
  let scale = Math.min(1, 480 / bitmap.width, 160 / bitmap.height);
  for (let attempt = 0; attempt < 4; attempt++) {
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale)); canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const data = canvas.toDataURL("image/png");
    if (data.length < 200000) return data;
    scale *= 0.7;
  }
  throw new Error("That logo is too detailed. Try a simpler or smaller image.");
}
document.addEventListener("click", async event => {
  const t = event.target;
  const box = t.closest?.("[data-co-box]");
  if (box) {
    const id = box.dataset.coId;
    const field = name => box.querySelector(`[data-co-field="${name}"]`);
    if (t.closest("[data-co-logo-pick]")) { box.querySelector("[data-co-logo-file]").click(); return; }
    if (t.closest("[data-co-logo-remove]")) {
      try { await api("/api/company/logo/remove", { method: "POST", body: JSON.stringify({ companyId: id }) }); coSaved({ id, logoAt: null }); showToast("Logo removed."); render(); } catch (error) { showToast(error.message); }
      return;
    }
    if (t.closest("[data-co-reset]")) {
      field("primary").value = CO_DEFAULT.primary; field("ink").value = CO_DEFAULT.ink;
      for (const decl of themeVars(CO_DEFAULT).split(";")) { const [k, v] = decl.split(":"); box.querySelector(".co-preview").style.setProperty(k, v); }
      return;
    }
    if (t.closest("[data-co-save]")) {
      try {
        const r = await api("/api/company/branding", { method: "POST", body: JSON.stringify({ companyId: id, name: field("name").value, primary: field("primary").value, ink: field("ink").value }) });
        coSaved(r.company); showToast("Branding saved."); adminCoOpen = id; render();
      } catch (error) { showToast(error.message); }
      return;
    }
  }
  const del = t.closest?.("[data-co-delete]");
  if (del) {
    if (!del.dataset.armed) { del.dataset.armed = "1"; del.textContent = "Click again to delete"; return; }
    try { await api("/api/admin/company/delete", { method: "POST", body: JSON.stringify({ id: del.dataset.coDelete }) }); showToast("Company deleted."); adminCoOpen = null; await adminRefresh("companies"); } catch (error) { showToast(error.message); }
  }
});
document.addEventListener("change", async event => {
  const el = event.target;
  if (el.dataset?.coLogoFile === undefined) return;
  const box = el.closest("[data-co-box]");
  const file = el.files?.[0];
  if (!box || !file) return;
  try {
    const image = await coResizeLogo(file);
    const r = await api("/api/company/logo", { method: "POST", body: JSON.stringify({ companyId: box.dataset.coId, image }) });
    coSaved({ id: box.dataset.coId, logoAt: r.logoAt }); adminCoOpen = box.dataset.coId; showToast("Logo saved."); render();
  } catch (error) { showToast(error.message || "That logo could not be used."); }
  el.value = "";
});
document.addEventListener("input", event => {
  const el = event.target;
  if (el.dataset?.coField !== "primary" && el.dataset?.coField !== "ink") return;
  const box = el.closest("[data-co-box]");
  const preview = box?.querySelector(".co-preview");
  if (!preview) return;
  const primary = box.querySelector('[data-co-field="primary"]').value, ink = box.querySelector('[data-co-field="ink"]').value;
  for (const decl of themeVars({ primary, ink }).split(";")) { const [k, v] = decl.split(":"); preview.style.setProperty(k, v); }
});
document.addEventListener("submit", async event => {
  const form = event.target.closest?.("[data-co-admin-form]");
  if (!form) return;
  event.preventDefault();
  const f = new FormData(form);
  const body = { id: form.dataset.coId || undefined, name: f.get("name"), domains: f.get("domains"), admins: f.get("admins"), team: f.has("team"), recruit: f.has("recruit"), strategy: f.has("strategy"), cfReport: f.has("cfReport") };
  try {
    const r = await api("/api/admin/company/save", { method: "POST", body: JSON.stringify(body) });
    adminCoOpen = r.company.id; showToast(body.id ? "Company saved." : "Company created."); await adminRefresh("companies");
  } catch (error) { showToast(error.message); }
});

// ---- Cloudflare review: drafts answers for the Cloudflare self-assessment questionnaire ----
var CF_NAMES = ["Communicate clearly, directly and transparently", "Do the right thing", "Get your work across the finish line", "Lead with empathy and assume good intentions", "Be curious to learn and grow", "Embrace diversity to make Cloudflare better"];
var CF_RATING_LABEL = { strength: "Strength", solid: "On track", develop: "Develop", none: "No evidence yet" };
var CF_QUESTIONS = [
  ["q1", "1. Overall impact", "Describe this individual's overall impact for the year, including their key contributions."],
  ["q2", "2. Key strengths", "What are the key strengths of this individual? Please provide specific examples and use the Cloudflare Capabilities as your reference."],
  ["q3", "3. Development", "Where do they have opportunities to develop? Please provide specific examples and use the Cloudflare Capabilities as your reference."],
  ["q4", "4. Anything else", "Open-ended: Anything else you would like to share?"]
];
var cfRec = null, cfBoardId = null, cfLoading = false, cfBusy = false, cfTrack = "P", cfLevel = "3", cfUseFb = true;
function cfCapClass(name) { const i = CF_NAMES.indexOf(name); return i < 0 ? "" : `cap${i + 1}`; }
function cfCapChip(name) { return name ? `<span class="cap-chip ${cfCapClass(name)}">${esc(name)}</span>` : ""; }
async function cfLoad(boardId) {
  if (cfLoading) return;
  cfLoading = true;
  try {
    const r = await api(`/api/cf-report?boardId=${encodeURIComponent(boardId)}`);
    cfRec = r.record || null; cfBoardId = boardId;
    if (cfRec) { cfTrack = cfRec.track; cfLevel = cfRec.level; }
  } catch (error) { cfBoardId = boardId; cfRec = null; showToast(error.message); }
  cfLoading = false;
  if (view === "cloudflare") render();
}
function cfReadiness(b) {
  const areas = allAreas(b).concat(b.skills?.items || []);
  const scored = areas.filter(a => isRated(a)).length;
  const outcomes = areas.filter(a => String(a.notes?.done || "").trim()).length;
  return { total: areas.length, scored, outcomes };
}
function cfResults(r, m) {
  const rep = r.report, A = m ? "data-cfm-" : "data-cf-";
  const cap = rep.capabilities.map(c => `<tr><td>${cfCapChip(c.name)}</td><td><span class="cf-rate ${esc(c.rating)}">${esc(CF_RATING_LABEL[c.rating] || c.rating)}</span></td><td>${esc(c.note)}${c.evidence?.length ? `<br><small>Evidence: ${c.evidence.map(esc).join("; ")}</small>` : ""}</td></tr>`).join("");
  const answerCard = ([key, label, question]) => {
    const q = rep[key];
    const extra = key === "q1" && q.contributions?.length ? `<h4>Key contributions</h4><ul>${q.contributions.map(x => `<li>${esc(x)}</li>`).join("")}</ul>`
      : key === "q2" && q.strengths?.length ? `<h4>Strengths to mention</h4><ul class="cf-items">${q.strengths.map(s => `<li>${cfCapChip(s.capability)} <b>${esc(s.headline)}</b>${s.evidence ? `<br><small>${esc(s.evidence)}</small>` : ""}</li>`).join("")}</ul>`
      : key === "q3" && q.areas?.length ? `<h4>Development areas</h4><ul class="cf-items">${q.areas.map(s => `<li>${cfCapChip(s.capability)} <b>${esc(s.headline)}</b>${s.nextLevel ? `<br><small><b>Next level:</b> ${esc(s.nextLevel)}</small>` : ""}${s.action ? `<br><small><b>Action:</b> ${esc(s.action)}</small>` : ""}</li>`).join("")}</ul>` : "";
    return `<section class="detail cf-q"><div class="cf-qhead"><div><span class="eyebrow">${esc(label)}</span><p class="cf-question">${esc(question)}</p></div><button class="btn small" type="button" ${A}copy="${key}">Copy answer</button></div><textarea class="text cf-answer" rows="9" maxlength="2500" ${A}answer="${key}" aria-label="${esc(label)} draft answer">${esc(q.answer)}</textarea><p class="hint"><span ${A}count="${key}">${q.answer.split(/\s+/).filter(Boolean).length}</span> words. Edit freely; changes save automatically. Replace anything in [square brackets] with your real detail.</p>${extra}</section>`;
  };
  return `${!m && r.feedbackReplies ? `<p class="hint">Includes feedback from ${plural(r.feedbackReplies, "colleague", "colleagues")}.</p>` : ""}${r.by ? `<p class="hint">Drafted by: ${esc(r.by === "workers-ai" ? "backup model (Llama), so quality may be lower" : "Claude")}.${r.q4Note ? ` ${esc(r.q4Note)}` : ""}</p>` : ""}<section class="detail"><h3>${m ? "How their role maps to the level" : "How your role maps to the level"}</h3><p>${esc(rep.levelMap)}</p></section>
  <section class="detail"><h3>Cloudflare Capabilities snapshot</h3><div class="table-wrap"><table class="cf-table"><thead><tr><th>Capability</th><th>${m ? "Evidence" : "Your evidence"}</th><th>${m ? "How it compares with their level" : "How it compares with your level"}</th></tr></thead><tbody>${cap}</tbody></table></div></section>
  ${CF_QUESTIONS.map(answerCard).join("")}
  ${rep.gaps?.length ? `<section class="detail"><h3>${m ? "Before you submit: check these" : "Before you submit: strengthen your evidence"}</h3><ul>${rep.gaps.map(g => `<li>${esc(g)}</li>`).join("")}</ul></section>` : ""}
  ${m ? fbBox("cfm", "✨ Update the draft", "e.g. Make question 3 more direct, keep it shorter, say more about how they lead the team") : fbBox("cf", "✨ Update my drafts", "e.g. Make question 2 more about influence, shorter overall, add my work on the migration")}
  <div class="actions"><button class="btn primary" type="button" ${A}print>Print / save as PDF</button><button class="btn" type="button" ${A}generate>${(m ? cfmBusy : cfBusy) ? "Writing…" : "Regenerate drafts"}</button></div>
  <p class="hint">Regenerating replaces any edits you've made to the drafts.</p>`;
}
function cloudflareView(b) {
  if (!features.cfReport) return lockedPage("Cloudflare review", "The Cloudflare self-assessment summary isn't switched on for your account.");
  if (cfBoardId !== b.id && !cfLoading) cfLoad(b.id);
  const rd = cfReadiness(b);
  const levels = ["1", "2", "3", "4", "5", "6", "VP"].map(l => `<option value="${l}" ${cfLevel === l ? "selected" : ""}>${l === "VP" ? "VP" : "Level " + l}</option>`).join("");
  const note = rd.scored < Math.min(5, rd.total) || rd.outcomes < 2 ? `<p class="hint cf-warn">You've scored ${rd.scored} of ${rd.total} areas and noted outcomes for ${rd.outcomes}. The drafts are only as good as the evidence you give them, so fill in the Self-assessment first.</p>` : `<p class="hint">Scored ${rd.scored} of ${rd.total} areas; outcomes noted for ${rd.outcomes}.</p>`;
  return `<section class="detail cf-intro"><h2>Cloudflare self-assessment summary</h2><p>Hive reads your self-assessment for <b>${esc(b.role)}</b>, maps it to the Cloudflare Capabilities for your track and level, and drafts answers to the four questions in the Cloudflare questionnaire, using only what you've written. Review and edit every draft before you paste it in.</p>${note}
  <div class="cf-controls"><div class="rfield"><label class="label" for="cfTrack">Your track</label><select class="select" id="cfTrack"><option value="P" ${cfTrack === "P" ? "selected" : ""}>Professional (individual contributor)</option><option value="M" ${cfTrack === "M" ? "selected" : ""}>Manager</option></select></div><div class="rfield"><label class="label" for="cfLevel">Your level</label><select class="select" id="cfLevel">${levels}</select></div><label class="check"><input type="checkbox" id="cfUseFb" ${cfUseFb ? "checked" : ""}> Include the feedback I’ve received from colleagues</label><button class="btn primary" type="button" data-cf-generate ${cfBusy ? "disabled" : ""}>${cfBusy ? "Writing your drafts…" : cfRec ? "Regenerate drafts" : "Draft my answers"}</button></div>${cfBusy ? `<p class="hint">This can take up to a minute.</p>` : ""}</section>
  ${cfRec ? cfResults(cfRec) : (cfLoading ? `<div class="empty">Loading…</div>` : "")}`;
}
async function cfSaveEdits() {
  if (!cfRec) return;
  try { cfRec = (await api("/api/cf-report/save", { method: "POST", body: JSON.stringify({ boardId: cfBoardId, track: cfRec.track, level: cfRec.level, report: cfRec.report }) })).record; }
  catch (error) { showToast(error.message); }
}
function cfPrint() {
  const b = board();
  if (!b || !cfRec) return;
  const rep = cfRec.report;
  const date = new Date().toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });
  const head = `<header class="pr-head"><div class="pr-brand">${hiveLogo()}<div><b>Hive</b><span>Understand the role. Assess yourself. Grow.</span></div>${company ? `<div class="pr-co">${company.logoAt ? `<img src="${esc(coLogoUrl(company))}" alt="">` : ""}<b>${esc(company.name)}</b></div>` : ""}</div><div class="pr-eyebrow">Cloudflare self-assessment summary</div><h1>${esc(b.role)}</h1><p>${esc(viewer?.email || "")} · ${esc(date)} · ${cfRec.track === "M" ? "Manager track" : "Professional track"}, ${cfRec.level === "VP" ? "VP" : "Level " + esc(cfRec.level)}</p></header>`;
  const paras = t => String(t || "").split(/\n+/).filter(Boolean).map(x => `<p>${esc(x)}</p>`).join("");
  const cap = rep.capabilities.map(c => `<tr><td>${esc(c.name)}</td><td>${esc(CF_RATING_LABEL[c.rating] || c.rating)}</td><td>${esc(c.note)}</td></tr>`).join("");
  const qs = CF_QUESTIONS.map(([key, label, question]) => `<h3 class="pr-group">${esc(label)}</h3><p class="pr-note"><b>${esc(question)}</b></p>${paras(rep[key].answer)}`).join("");
  const html = `<section class="pr-sec pr-first">${head}<h3 class="pr-group">How your role maps to the level</h3>${paras(rep.levelMap)}<h3 class="pr-group">Cloudflare Capabilities snapshot</h3><table class="pr-table"><thead><tr><th>Capability</th><th>Rating</th><th>Comparison with your level</th></tr></thead><tbody>${cap}</tbody></table></section><section class="pr-sec">${qs}${rep.gaps?.length ? `<h3 class="pr-group">Before you submit</h3><ul>${rep.gaps.map(g => `<li>${esc(g)}</li>`).join("")}</ul>` : ""}</section>`;
  document.getElementById("printRoot")?.remove();
  const el = document.createElement("div"); el.id = "printRoot"; el.innerHTML = html; document.body.append(el);
  const oldTitle = document.title; document.title = `${b.role} - Cloudflare self-assessment summary`;
  document.body.classList.add("printing");
  const done = () => { document.body.classList.remove("printing"); el.remove(); document.title = oldTitle; window.removeEventListener("afterprint", done); };
  window.addEventListener("afterprint", done);
  showToast("In the print window, choose “Save as PDF”.");
  setTimeout(() => window.print(), 300);
}
document.addEventListener("click", async event => {
  const t = event.target;
  const gen = t.closest?.("[data-cf-generate]");
  if (gen) {
    if (cfBusy) return;
    const b = board(); if (!b) return;
    cfBusy = true; render();
    try { cfRec = (await api("/api/cf-report/generate", { method: "POST", body: JSON.stringify({ boardId: b.id, track: cfTrack, level: cfLevel }) })).record; cfBoardId = b.id; showToast("Drafts ready. Review and edit them."); }
    catch (error) { showToast(error.message); }
    cfBusy = false; render(); return;
  }
  const copy = t.closest?.("[data-cf-copy]");
  if (copy && cfRec) {
    const text = cfRec.report[copy.dataset.cfCopy]?.answer || "";
    try { await navigator.clipboard.writeText(text); showToast("Copied. Paste it into the Cloudflare form."); }
    catch { showToast("Copy didn't work here. Select the text and copy it manually."); }
    return;
  }
  if (t.closest?.("[data-cf-print]")) cfPrint();
});
document.addEventListener("change", event => {
  const el = event.target;
  if (el.id === "cfTrack") cfTrack = el.value === "M" ? "M" : "P";
  else if (el.id === "cfLevel") cfLevel = el.value;
  else if (el.dataset?.cfAnswer && cfRec) { cfRec.report[el.dataset.cfAnswer].answer = el.value; cfSaveEdits(); }
});
document.addEventListener("input", event => {
  const el = event.target;
  if (!el.dataset?.cfAnswer) return;
  const c = document.querySelector(`[data-cf-count="${el.dataset.cfAnswer}"]`);
  if (c) c.textContent = el.value.split(/\s+/).filter(Boolean).length;
});

// ---- Hive progress: a friendly progress bar for the slow AI jobs ----
var HP_KINDS = [
  [/^\/api\/eval\/insight/, "evaluation", "Reading your time picture", ["Counting the hours in the comb…", "Seeing who you buzzed with…", "Comparing time with your role map…", "Looking for what stands out…"]],
  [/^\/api\/pathways\/(?:generate|revise)/, "flight", "Mapping the conditions", ["Watching the bees scout the routes…", "Working out what has to be true first…", "Sorting the stages into order…", "Checking what can happen in any order…", "Laying out the foundations…"]],
  [/^\/api\/flight\/(?:generate|suggest|revise)/, "flight", "Mapping the whole journey", ["Watching the bees leave the hive…", "Plotting the flight path…", "Working out what has to happen first…", "Charting the action itself…", "Thinking about the trip home…", "Counting what needs restocking…"]],
  [/^\/api\/strategy\/(?:generate|condense|baseline)/, "strategy", "Shaping your strategy", ["Surveying the meadow for where to play…", "Asking the hive how to win…", "Weighing capabilities against the comb…", "Stress-testing the honey stores…", "Aligning the pillars of the hive…", "Polishing the roof…"]],
  [/^\/api\/generate-board/, "board", "Building your honeycomb", ["Surveying the meadow for your role…", "Gathering nectar from job descriptions…", "Sorting competencies into cells…", "Colouring each hexagon…", "Checking nothing overlaps in the comb…", "Adding the finishing wax…"]],
  [/^\/api\/generate-skills/, "skills", "Finding your top skills", ["Listening to the buzz around your role…", "Picking out the soft skills that cut across everything…", "Calibrating for your seniority…", "Polishing the ten best…"]],
  [/^\/api\/cf-report\/generate/, "cf", "Drafting your Cloudflare answers", ["Reading your self-assessment cell by cell…", "Matching your evidence to the Cloudflare Capabilities…", "Mapping your role to the right level…", "Drafting question 1: your overall impact…", "Drafting question 2: your key strengths…", "Drafting question 3: where you can grow…", "Drafting question 4: the things worth shouting about…", "Checking every claim comes from your own notes…", "Smoothing out the wax…"]],
  [/^\/api\/periodic\/generate/, "periodic", "Mapping the skills", ["Laying out the periodic table…", "Reading every header and focus area…", "Working out which skills the role really needs…", "Weighing core against nice-to-have…", "Lighting up the tiles…"]],
  [/^\/api\/feedback\/cf\/generate/, "cf", "Drafting your review response", ["Reading the self-assessment…", "Weighing what colleagues said…", "Setting your own review beside it…", "Noting where the views differ…", "Matching it to the Cloudflare Capabilities…", "Drafting your four answers…"]],
  [/^\/api\/feedback\/summarise/, "feedback", "Reading the feedback", ["Gathering every reply from around the hive…", "Reading the scores cell by cell…", "Looking for what several people agree on…", "Comparing how you see it with how others do…", "Picking out the strengths worth celebrating…", "Choosing questions for the conversation…"]],
  [/^\/api\/recruit\/generate/, "recruit", "Writing interview questions", ["Briefing the hive on the role…", "Matching questions to competencies…", "Adding a few follow-up probes…", "Balancing the interview so no cell is left empty…"]]
];
var HP_JOKES = ["Why do bees have sticky hair? They use honeycombs.", "Working like a busy bee. Please do not disturb the queen.", "Bee-lieve in yourself. We do.", "Our best ideas are un-bee-lievable.", "This won't take long. It's just a bee-t.", "Honey, we're almost there…", "What do you call a bee that can't make up its mind? A maybe.", "Don't worry, no bees were stung in the making of this answer.", "Pollinating ideas…", "Waggle dancing the details to the rest of the hive…", "Keeping the hive at a steady 35 °C…", "A single bee makes about a twelfth of a teaspoon of honey in its life. We're quicker."];
var hpActive = null;
function hpStart(path) {
  const hit = HP_KINDS.find(k => k[0].test(String(path)));
  if (!hit) return null;
  hpStop(hpActive);
  const box = document.createElement("div");
  box.className = "hp"; box.setAttribute("role", "status"); box.setAttribute("aria-live", "polite");
  box.innerHTML = `<div class="hp-card"><div class="hp-hex" aria-hidden="true">${hiveLogo()}</div><div class="hp-body"><b class="hp-title">${esc(hit[2])}</b><p class="hp-msg"></p><div class="hp-track"><div class="hp-bar"></div></div><small class="hp-joke"></small></div></div>`;
  document.body.append(box);
  const msg = box.querySelector(".hp-msg"), bar = box.querySelector(".hp-bar"), joke = box.querySelector(".hp-joke");
  const token = { box, pct: 4, step: 0, tick: 0, timer: null };
  const setBar = () => { bar.style.width = token.pct.toFixed(1) + "%"; };
  const next = () => {
    msg.textContent = hit[3][Math.min(token.step, hit[3].length - 1)];
    token.step++;
    if (token.step % 2 === 0 || token.step === 1) joke.textContent = HP_JOKES[Math.floor(Math.random() * HP_JOKES.length)];
  };
  next(); setBar();
  token.timer = setInterval(() => {
    token.tick++;
    token.pct += (92 - token.pct) * 0.035;
    setBar();
    if (token.tick % 6 === 0) next();
  }, 600);
  hpActive = token;
  return token;
}
function hpStop(token) {
  if (!token) return;
  clearInterval(token.timer);
  const bar = token.box.querySelector(".hp-bar");
  if (bar) bar.style.width = "100%";
  token.box.querySelector(".hp-msg").textContent = "Done. Fresh from the hive!";
  if (hpActive === token) hpActive = null;
  setTimeout(() => token.box.remove(), 700);
}

// ---- Team reviews: submit to the manager, manager feedback, and progress over time ----
var reviewsMine = null, teamReviews = [], reviewOpen = null, progressMember = "", rvViewId = "", rvSaveTimer = null, rvSaving = false;
async function loadReviewsMine() {
  try { reviewsMine = (await api("/api/team/reviews/mine")).reviews; } catch (error) { reviewsMine = reviewsMine || []; }
}
async function loadTeamReviews(tid) {
  try { teamReviews = (await api(`/api/team/reviews?teamId=${encodeURIComponent(tid)}`)).reviews; } catch (error) { teamReviews = []; showToast(error.message); }
}
const rvDate = iso => iso ? new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) : "";
function rvDefaultLabel() { return "Review " + new Date().toLocaleDateString("en-GB", { month: "long", year: "numeric" }); }
function rvSections(rec) { return (rec.structure || []).map((s, i) => (s.id ? s : { ...s, id: "s" + i })); }
const rvS = (rec, id) => rec?.items?.[id]?.score || "";
const rvM = (rec, id) => rec?.mgr?.[id]?.score || "";
function rvAvg(rec, section, fn) {
  const v = section.areas.map(a => Number(fn(rec, a.id))).filter(n => n >= 1);
  return v.length ? v.reduce((x, y) => x + y, 0) / v.length : null;
}
function rvChips(areaId, current) {
  return [1, 2, 3, 4, 5].map(v => `<button type="button" class="rv-chip lv${v} ${String(current) === String(v) ? "sel" : ""}" data-rv-score="${esc(areaId)}" data-v="${v}" aria-pressed="${String(current) === String(v)}" title="${["Developing", "Building", "Competent", "Strong", "Expert"][v - 1]}">${v}</button>`).join("");
}
function rvPill(v) { return v ? `<span class="rv-pill lv${v}">${v}</span>` : `<span class="rv-pill none">·</span>`; }
function rvStatusPill(rec) {
  return rec.status === "returned" ? `<span class="pill ok">Returned ${esc(rvDate(rec.returnedAt))}</span>` : `<span class="pill wait">Awaiting manager</span>`;
}
// A table of every review cycle for one person: self score / manager score, with movement since the last cycle.
function rvProgress(records, who) {
  const cycles = [...records].sort((a, b) => String(a.submittedAt).localeCompare(String(b.submittedAt)));
  if (!cycles.length) return "";
  const latest = cycles[cycles.length - 1], prev = cycles[cycles.length - 2];
  const head = `<tr><th>Focus area</th>${cycles.map(c => `<th title="${esc(rvDate(c.submittedAt))}">${esc(c.label)}<br><small>${esc(rvDate(c.submittedAt))}</small></th>`).join("")}</tr>`;
  const arrow = (c, i, id) => {
    const p = cycles[i - 1], a = Number(rvS(c, id)), b = Number(rvS(p, id));
    if (!p || !a || !b || a === b) return "";
    return a > b ? `<span class="rv-up"> ▲${a - b}</span>` : `<span class="rv-down"> ▼${b - a}</span>`;
  };
  const cell = (c, i, id) => {
    const s = rvS(c, id), m = rvM(c, id);
    if (!s && !m) return `<td class="tcell none">·</td>`;
    return `<td class="tcell lv${s || m}">${s || "–"}${m ? `<small class="rv-mgrscore"> / ${m}</small>` : ""}${arrow(c, i, id)}</td>`;
  };
  const body = rvSections(latest).map(sec => {
    const avgs = cycles.map(c => { const a = rvAvg(c, sec, rvS); return `<td class="tavg">${a ? a.toFixed(1) : "–"}</td>`; }).join("");
    return `<tr class="tsection"><td>${esc(sec.title)} <small>(average)</small></td>${avgs}</tr>` + sec.areas.map(a => `<tr><td>${esc(a.title)}</td>${cycles.map((c, i) => cell(c, i, a.id)).join("")}</tr>`).join("");
  }).join("");
  let movers = "";
  if (prev) {
    const moves = rvSections(latest).flatMap(sec => sec.areas.map(a => ({ title: a.title, d: Number(rvS(latest, a.id)) - Number(rvS(prev, a.id)), ok: rvS(latest, a.id) && rvS(prev, a.id) }))).filter(x => x.ok && x.d !== 0);
    const up = moves.filter(x => x.d > 0).sort((a, b) => b.d - a.d).slice(0, 4), down = moves.filter(x => x.d < 0).sort((a, b) => a.d - b.d).slice(0, 4);
    movers = `<div class="insight-grid"><div class="detail"><h3>Moved up since ${esc(prev.label)}</h3><ul>${up.map(x => `<li><b>${esc(x.title)}</b> <small>+${x.d}</small></li>`).join("") || "<li>No increases.</li>"}</ul></div><div class="detail"><h3>Moved down since ${esc(prev.label)}</h3><ul>${down.map(x => `<li><b>${esc(x.title)}</b> <small>${x.d}</small></li>`).join("") || "<li>No decreases.</li>"}</ul></div></div>`;
  }
  return `<h3>Progress over time${who ? ` · ${esc(who)}` : ""}</h3><p class="hint">Each column is one review. The big number is the self-score${cycles.some(c => Object.keys(c.mgr || {}).length) ? ", the smaller one after the slash is the manager's score" : ""}. Arrows show movement in the self-score since the review before.</p>${movers}<div class="tmatrix-wrap"><table class="team-table matrix"><thead>${head}</thead><tbody>${body}</tbody></table></div>`;
}
// ---- Manager side ----
function memberDisplayName(t, email) { const m = t.members.find(x => x.email === email); return m?.name || m?.username || email; }
function teamReviewsPanel(t) {
  if (reviewOpen) return reviewEditor(t);
  if (progressMember) {
    const recs = teamReviews.filter(r => r.memberEmail === progressMember);
    return `<section><button class="back" type="button" data-rv-back>← All reviews</button>${recs.length ? rvProgress(recs, memberDisplayName(t, progressMember)) : `<div class="empty">No reviews yet.</div>`}</section>`;
  }
  const people = t.members.filter(m => m.accepted);
  const rows = people.map(m => {
    const recs = teamReviews.filter(r => r.memberEmail === m.email), pending = recs.find(r => r.status === "submitted");
    const last = [...recs].reverse().find(r => r.status === "returned");
    const status = pending ? `<span class="pill wait">Awaiting your review</span><br><small>${esc(pending.label)} · submitted ${esc(rvDate(pending.submittedAt))}</small>` : last ? `<span class="pill ok">Up to date</span><br><small>${esc(last.label)} returned ${esc(rvDate(last.returnedAt))}</small>` : `<span class="pill">No review yet</span>`;
    return `<tr><td>${esc(m.name || m.username || m.email)}${m.name || m.username ? `<br><small>${esc(m.email)}</small>` : ""}</td><td>${status}</td><td>${recs.length}</td><td class="actions">${pending ? `<button type="button" class="btn primary small" data-rv-open="${esc(pending.id)}">Review now</button>` : last ? `<button type="button" class="btn small" data-rv-open="${esc(last.id)}">Edit your review</button>` : ""}${recs.length ? `<button type="button" class="btn small" data-rv-progress="${esc(m.email)}">Progress over time</button>` : ""}</td></tr>`;
  }).join("");
  return `<section><p class="hint">When someone submits their self-assessment, you'll get an email. Add your own score and a comment on each competency, then return it to them. Each review is kept, so you can both see how things change.</p>${people.length ? `<div class="tmatrix-wrap"><table class="team-table"><thead><tr><th>Person</th><th>Status</th><th>Reviews</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : `<div class="empty">No one has started their team assessment yet.</div>`}</section>`;
}
function rvSecBox(sec, store, first, pre) {
  const sb = (store || {})[sec.id] || {};
  const box = (field, cls, label, ph) => '<div class="rv-secfb-c ' + cls + '"><label class="label">' + label + '</label><textarea class="text" rows="3" maxlength="700" data-' + pre + '-sec="' + esc(sec.id) + '" data-' + pre + '-field="' + field + '" placeholder="' + ph + '">' + esc(sb[field] || "") + '</textarea></div>';
  return '<div class="rv-secfb">' + box("well", "good", "What " + esc(first) + " does well in " + esc(sec.title), "Strengths you see in this area (optional)") + box("improve", "grow", "What " + esc(first) + " could improve in " + esc(sec.title), "Where they could develop in this area (optional)") + '</div>';
}
function rvSecView(sec, store) {
  const sb = (store || {})[sec.id];
  if (!sb || (!sb.well && !sb.improve)) return "";
  return '<div class="rv-secfb">' + (sb.well ? '<div class="rv-secfb-c good"><b>What they do well</b><p>' + esc(sb.well) + '</p></div>' : "") + (sb.improve ? '<div class="rv-secfb-c grow"><b>What could improve</b><p>' + esc(sb.improve) + '</p></div>' : "") + '</div>';
}
function reviewEditor(t) {
  const rec = reviewOpen, name = memberDisplayName(t, rec.memberEmail), coll = rvColl(t, rec);
  const earlier = teamReviews.filter(r => r.memberEmail === rec.memberEmail && r.status === "returned" && r.id !== rec.id && String(r.submittedAt) < String(rec.submittedAt)).pop();
  const sections = rvSections(rec).map(sec => `<h3 class="rv-sec">${esc(sec.title)}</h3>` + sec.areas.map(a => {
    const it = rec.items[a.id] || {}, mg = rec.mgr[a.id] || {};
    const notes = [["Outcomes and successes", it.done], ["Where they are today", it.today], ["Gap left to fill", it.gap]].filter(n => n[1]).map(n => `<p class="rv-note"><b>${n[0]}</b> ${esc(n[1])}</p>`).join("");
    const hist = earlier ? `<small class="rv-last">Last time: self ${rvS(earlier, a.id) || "–"}${rvM(earlier, a.id) ? `, you ${rvM(earlier, a.id)}` : ""}</small>` : "";
    return `<div class="rv-row"><div class="rv-title"><b>${esc(a.title)}</b><span class="rv-self">Self-score ${rvPill(it.score)}</span>${coll.map[a.id] ? `<span class="rv-self">Colleagues ${fbChip(coll.map[a.id].avg)} <small>(${coll.map[a.id].n})</small></span>` : ""}${hist}</div>${notes}<div class="rv-mgr"><span class="label">Your score</span><div class="rv-chips" data-rv-chips="${esc(a.id)}">${rvChips(a.id, mg.score || "")}</div><textarea class="text" rows="2" maxlength="700" data-rv-comment="${esc(a.id)}" placeholder="Your perspective on this competency (optional)">${esc(mg.comment || "")}</textarea></div></div>`;
  }).join("") + rvSecBox(sec, rec.mgrSections, String(name).split(" ")[0], "rv")).join("");
  const scored = Object.values(rec.mgr).filter(v => v.score).length, total = Object.keys(rec.items).length;
  return `<section class="rv-editor"><button class="back" type="button" data-rv-back>← All reviews</button><div class="section-head"><div><div class="eyebrow">${esc(rec.label)} · submitted ${esc(rvDate(rec.submittedAt))}</div><h2>${esc(name)}</h2><p>${esc(rec.role)}</p></div></div>${rec.note ? `<div class="detail"><b>Their note to you</b><p>${esc(rec.note)}</p></div>` : ""}${rvCollBar(coll, name)}<p class="hint">${rec.status === "returned" ? `This review has been shared with ${esc(name)}. Any changes you make now save automatically as a private draft, so you can keep updating it as often as you like. ${esc(name)} keeps seeing the version you last shared until you choose “Share update”.` : `Their scores and reflections are shown first. Add your own 1–5 score and an optional comment on each competency. Your changes save automatically and ${esc(name)} sees nothing until you return the review.`}</p>${sections}<div class="detail"><h3>Overall comment</h3><textarea class="text" rows="4" maxlength="1500" data-rv-summary placeholder="Your overall perspective, themes and suggested next steps (optional)">${esc(rec.mgrSummary || "")}</textarea></div>${rvFinalSection(rec, name)}<div class="actions"><button type="button" class="btn primary" data-rv-return="${esc(rec.id)}">${rec.status === "returned" ? "Share update with " + esc(name) : "Return to " + esc(name)}</button><button type="button" class="btn" data-rv-save>Save draft</button>${rec.status === "returned" ? `<label class="check"><input type="checkbox" id="rvNotify"> Email ${esc(name)} too</label><span class="pill ${rec.unshared ? "wait" : "ok"}" data-rv-shared>${rec.unshared ? "Unshared changes" : "Shared version is up to date"}</span>` : ""}<span class="hint" data-rv-status>${scored} of ${total} scored by you</span></div></section>`;
}
function rvMarkUnshared() {
  if (!reviewOpen || reviewOpen.status !== "returned") return;
  reviewOpen.unshared = true;
  const p = document.querySelector("[data-rv-shared]");
  if (p) { p.className = "pill wait"; p.textContent = "Unshared changes"; }
}
async function rvPersist(returnIt) {
  if (!reviewOpen || !teamOpen) return null;
  const body = { teamId: teamOpen.team.id, id: reviewOpen.id, mgr: reviewOpen.mgr, summary: reviewOpen.mgrSummary || "", sections: reviewOpen.mgrSections || {}, final: reviewOpen.final ? { ...reviewOpen.final, scores: rvFinalScores(reviewOpen) } : null, notify: !!document.getElementById("rvNotify")?.checked };
  return api(returnIt ? "/api/team/review/return" : "/api/team/review/save", { method: "POST", body: JSON.stringify(body) });
}
function rvQueueSave() {
  clearTimeout(rvSaveTimer);
  const label = document.querySelector("[data-rv-status]");
  if (label) label.textContent = "Saving…";
  rvSaveTimer = setTimeout(async () => {
    try { await rvPersist(false); const s = Object.values(reviewOpen.mgr).filter(v => v.score).length; const l = document.querySelector("[data-rv-status]"); if (l) l.textContent = `Saved as a draft · ${s} of ${Object.keys(reviewOpen.items).length} scored by you`; rvMarkUnshared(); }
    catch (error) { showToast(error.message); const l = document.querySelector("[data-rv-status]"); if (l) l.textContent = "Not saved"; }
  }, 900);
}
// ---- Team member side ----
function reviewReadOnly(rec) {
  const sections = rvSections(rec).map(sec => `<h3 class="rv-sec">${esc(sec.title)}</h3>` + sec.areas.map(a => {
    const it = rec.items[a.id] || {}, mg = rec.mgr[a.id] || {};
    return `<div class="rv-row"><div class="rv-title"><b>${esc(a.title)}</b><span class="rv-self">You ${rvPill(it.score)}</span><span class="rv-self">${esc(rec.manager)} ${rvPill(mg.score)}</span></div>${mg.comment ? `<p class="rv-comment">${esc(mg.comment)}</p>` : ""}</div>`;
  }).join("") + rvSecView(sec, rec.mgrSections)).join("");
  return `<section class="detail"><button class="back" type="button" data-rv-back>← Back</button><div class="eyebrow">${esc(rec.label)} · returned ${esc(rvDate(rec.returnedAt))}</div><h3>Feedback from ${esc(rec.manager)}</h3>${rvFinalView(rec)}${rec.mgrSummary ? `<div class="rv-summary"><b>Overall comment</b><p>${esc(rec.mgrSummary)}</p></div>` : ""}${sections}${(rec.watchers || []).map(w => `<h3 class="rv-sec">Feedback from ${esc(w.name)} <small>(watcher)</small></h3>${w.summary ? `<div class="rv-summary"><b>Overall comment</b><p>${esc(w.summary)}</p></div>` : ""}` + rvSections(rec).map(sec => sec.areas.filter(a => w.mgr?.[a.id]?.score || w.mgr?.[a.id]?.comment).map(a => `<div class="rv-row"><div class="rv-title"><b>${esc(a.title)}</b><span class="rv-self">${esc(w.name)} ${rvPill(w.mgr[a.id].score)}</span></div>${w.mgr[a.id].comment ? `<p class="rv-comment">${esc(w.mgr[a.id].comment)}</p>` : ""}</div>`).join("") + rvSecView(sec, w.sections)).join("")).join("")}</section>`;
}
function memberReviewsPanel(mt) {
  const mine = (reviewsMine || []).filter(r => r.teamId === mt.teamId);
  const pending = mine.find(r => r.status === "submitted");
  const viewing = mine.find(r => r.id === rvViewId && r.status === "returned");
  if (viewing) return reviewReadOnly(viewing);
  const form = pending ? `<div class="detail"><b>Submitted ${esc(rvDate(pending.submittedAt))}:</b> ${esc(pending.label)}<p class="hint">Waiting for ${esc(mt.manager)} to add their scores and comments. You'll get an email when it's returned.</p><button type="button" class="btn small" data-rv-withdraw="${esc(pending.id)}" data-team-id="${esc(mt.teamId)}">Withdraw this submission</button></div>`
    : `<form class="detail" data-rv-submit data-team-id="${esc(mt.teamId)}"><h3>Submit to ${esc(mt.manager)}</h3><p class="hint">Finish your self-assessment, then submit it for ${esc(mt.manager)} to review. This sends them your scores <b>and your reflection notes</b> as they are now, and they'll get an email. It's a snapshot, so you can keep editing afterwards, and each submission is kept so you can see how you change over time.</p><div class="rfield"><label class="label" for="rvLabel-${esc(mt.teamId)}">Name this review</label><input class="text" id="rvLabel-${esc(mt.teamId)}" name="label" maxlength="60" value="${esc(rvDefaultLabel())}" placeholder="e.g. H1 2026"></div><div class="rfield"><label class="label">Note to ${esc(mt.manager)} (optional)</label><textarea class="text" name="note" rows="2" maxlength="800" placeholder="Anything you'd like them to focus on"></textarea></div><div class="actions"><button class="btn primary" type="submit">Submit for review</button></div></form>`;
  const list = mine.length ? `<ul class="rv-list">${[...mine].reverse().map(r => `<li><b>${esc(r.label)}</b> <small>${esc(rvDate(r.submittedAt))}</small> ${rvStatusPill(r)} ${r.status === "returned" ? `<button type="button" class="btn small" data-rv-view="${esc(r.id)}">See feedback</button>` : ""}</li>`).join("")}</ul>` : "";
  const progress = mine.length ? `<div class="rv-progress">${rvProgress(mine, "")}</div>` : "";
  return `<section><div class="section-head"><div><h2>Review with ${esc(mt.manager)}</h2><p>Team ${esc(mt.teamName)}</p></div></div>${form}${list}${progress}</section>`;
}
function memberReviewsAll() {
  if (!myTeams.length || !state.boards.some(b => b.assignedTeam)) return "";
  if (!reviewsMine) return `<div class="empty">Loading your reviews…</div>`;
  return myTeams.filter(mt => state.boards.some(b => b.assignedTeam?.teamId === mt.teamId && (mt.templateId || true))).map(memberReviewsPanel).join("");
}
document.addEventListener("click", async event => {
  const t = event.target;
  const open = t.closest?.("[data-rv-open]");
  if (open && teamOpen) {
    try { reviewOpen = (await api(`/api/team/review?teamId=${encodeURIComponent(teamOpen.team.id)}&id=${encodeURIComponent(open.dataset.rvOpen)}`)).review; render(); window.scrollTo({ top: 0 }); } catch (error) { showToast(error.message); }
    return;
  }
  const prog = t.closest?.("[data-rv-progress]");
  if (prog) { progressMember = prog.dataset.rvProgress; render(); window.scrollTo({ top: 0 }); return; }
  if (t.closest?.("[data-rv-back]")) { reviewOpen = null; progressMember = ""; rvViewId = ""; render(); return; }
  const view = t.closest?.("[data-rv-view]");
  if (view) { rvViewId = view.dataset.rvView; render(); window.scrollTo({ top: 0 }); return; }
  const chip = t.closest?.("[data-rv-score]");
  if (chip && reviewOpen) {
    const id = chip.dataset.rvScore, v = chip.dataset.v;
    const cur = reviewOpen.mgr[id] || (reviewOpen.mgr[id] = { score: "", comment: "" });
    cur.score = cur.score === v ? "" : v;
    for (const b of chip.parentElement.children) { const on = b.dataset.v === cur.score; b.classList.toggle("sel", on); b.setAttribute("aria-pressed", String(on)); }
    rvQueueSave(); return;
  }
  if (t.closest?.("[data-rv-save]")) {
    clearTimeout(rvSaveTimer);
    try { await rvPersist(false); fbPanelKey = ""; rvMarkUnshared(); showToast(reviewOpen?.status === "returned" ? "Draft saved. It has not been shared with them yet." : "Draft saved."); } catch (error) { showToast(error.message); }
    return;
  }
  const ret = t.closest?.("[data-rv-return]");
  if (ret && reviewOpen) {
    if (!ret.dataset.armed) { ret.dataset.armed = "1"; ret.dataset.label = ret.textContent; ret.textContent = reviewOpen.status === "returned" ? "Click again to share the update" : "Click again to return it"; return; }
    clearTimeout(rvSaveTimer);
    try {
      const r = await rvPersist(true);
      showToast(r.emailed ? "Shared. They've been emailed." : r.emailNote ? `Shared. ${r.emailNote}` : "Shared with them. They were not emailed.");
      const tid = teamOpen.team.id; reviewOpen = null; await loadTeamReviews(tid); render(); window.scrollTo({ top: 0 });
    } catch (error) { showToast(error.message); ret.dataset.armed = ""; ret.textContent = ret.dataset.label || "Return"; }
    return;
  }
  const wd = t.closest?.("[data-rv-withdraw]");
  if (wd) {
    if (!wd.dataset.armed) { wd.dataset.armed = "1"; wd.textContent = "Click again to withdraw"; return; }
    try { await api("/api/team/review/withdraw", { method: "POST", body: JSON.stringify({ teamId: wd.dataset.teamId, id: wd.dataset.rvWithdraw }) }); showToast("Submission withdrawn."); await loadReviewsMine(); render(); } catch (error) { showToast(error.message); }
  }
});
document.addEventListener("input", event => {
  const el = event.target;
  if (!reviewOpen) return;
  if (el.dataset?.rvComment) { const cur = reviewOpen.mgr[el.dataset.rvComment] || (reviewOpen.mgr[el.dataset.rvComment] = { score: "", comment: "" }); cur.comment = el.value; rvQueueSave(); }
  else if (el.dataset?.rvSec) { if (!reviewOpen.mgrSections) reviewOpen.mgrSections = {}; const cur = reviewOpen.mgrSections[el.dataset.rvSec] || (reviewOpen.mgrSections[el.dataset.rvSec] = { well: "", improve: "" }); cur[el.dataset.rvField === "improve" ? "improve" : "well"] = el.value; rvQueueSave(); }
  else if (el.dataset && el.dataset.rvFin) { if (!reviewOpen.final) reviewOpen.final = {}; const k = el.dataset.rvFin; reviewOpen.final[k] = (k === "headline" || k === "overview") ? el.value : el.value.split("\n"); rvMarkUnshared(); rvQueueSave(); }
  else if (el.dataset && "rvSummary" in el.dataset) { reviewOpen.mgrSummary = el.value; rvQueueSave(); }
});
document.addEventListener("submit", async event => {
  const form = event.target.closest?.("[data-rv-submit]");
  if (!form) return;
  event.preventDefault();
  const f = new FormData(form), btn = form.querySelector('[type="submit"]');
  btn.disabled = true; btn.textContent = "Submitting…";
  try {
    const r = await api("/api/team/review/submit", { method: "POST", body: JSON.stringify({ teamId: form.dataset.teamId, label: f.get("label"), note: f.get("note") }) });
    showToast(r.emailed ? "Submitted. Your manager has been emailed." : `Submitted. ${r.emailNote || "Your manager was not emailed."}`);
    await loadReviewsMine(); render();
  } catch (error) { showToast(error.message); btn.disabled = false; btn.textContent = "Submit for review"; }
});

// ---- Skills periodic table: every core skill as a tile, lit up for what the role needs ----
var pdRec = null, pdCat = null, pdBoardId = null, pdLoading = false, pdBusy = false, pdSel = "", pdOnly = false;
var PD_LEVEL = ["", "Helpful", "Important", "Core"];
async function pdLoad(boardId) {
  if (pdLoading) return;
  pdLoading = true;
  try {
    const r = await api(`/api/periodic?boardId=${encodeURIComponent(boardId)}`);
    pdCat = r.catalogue; pdRec = r.record || null; pdPub = r.published || null; pdBoardId = boardId; pdSel = "";
  } catch (error) { pdBoardId = boardId; pdRec = null; showToast(error.message); }
  pdLoading = false;
  if (view === "periodic" || view === "skills" || view === "review") render();
}
function pdStats() {
  const items = pdRec?.items || {};
  const all = pdCat.flatMap(c => c.skills);
  const have = all.filter(s => items[s.id]);
  return { total: all.length, have: have.length, core: have.filter(s => items[s.id].level === 3).length, important: have.filter(s => items[s.id].level === 2).length, helpful: have.filter(s => items[s.id].level === 1).length };
}
function pdGrid(readonly) {
  const items = pdRec?.items || {};
  return `<div class="pt-wrap"><div class="pt-grid">${pdCat.map((c, ci) => {
    const tiles = c.skills.filter(s => !pdOnly || items[s.id] || readonly).map(s => {
      const lv = items[s.id]?.level || 0;
      return `<button type="button" class="pt c${ci + 1} ${lv ? "on l" + lv : "off"} ${pdSel === s.id ? "sel" : ""}" ${readonly ? "" : `data-pd-sel="${esc(s.id)}"`} data-tip="${esc(s.name)}${lv ? " (" + PD_LEVEL[lv] + ")" : ""}: ${esc(s.desc || "")}" aria-label="${esc(s.name)}"><span class="pt-n">${s.n}</span><span class="pt-s">${esc(s.symbol)}</span><span class="pt-name">${esc(s.name)}</span><span class="pt-dots">${lv ? "●".repeat(lv) : ""}</span></button>`;
    }).join("");
    return `<div class="pt-col"><div class="pt-head c${ci + 1}">${esc(c.title)}</div>${tiles}</div>`;
  }).join("")}</div></div>`;
}
function pdSummary() {
  const s = pdStats(), items = pdRec.items;
  const cats = pdCat.map((c, ci) => { const n = c.skills.filter(x => items[x.id]).length; return `<div class="pd-cat"><span class="pd-dot c${ci + 1}"></span><span>${esc(c.title)}</span><b>${n}/${c.skills.length}</b></div>`; }).join("");
  return `<div class="pd-sum"><div class="pd-big"><b>${s.have}</b><span>of ${s.total} skills</span></div><div class="pd-split"><span><b>${s.core}</b> core</span><span><b>${s.important}</b> important</span><span><b>${s.helpful}</b> helpful</span></div></div><div class="pd-cats">${cats}</div>`;
}
function pdDone(b) {
  return !!(b && pdBoardId === b.id && pdCat && pdRec && Object.keys(pdRec.items || {}).length);
}
function pdReviewSection(b) {
  if (!pdDone(b)) return "";
  const s = pdStats();
  const keep = pdSel, onlyKeep = pdOnly; pdSel = ""; pdOnly = false;
  const grid = pdGrid(true); pdSel = keep; pdOnly = onlyKeep;
  return `<section class="detail review-pd"><div class="eyebrow">Skills periodic table</div><h3>The skills this role needs</h3><p class="hint"><b>${s.have} of ${s.total} skills</b>: ${s.core} core, ${s.important} important and ${s.helpful} helpful. Brighter tiles matter more. Edit them on the Skills table tab.</p>${grid}</section>`;
}
function secPeriodic(b) {
  if (!pdDone(b)) return "";
  const items = pdRec.items, s = pdStats(), all = pdCat.flatMap(c => c.skills);
  const keep = pdSel, onlyKeep = pdOnly; pdSel = ""; pdOnly = false;
  const grid = pdGrid(true); pdSel = keep; pdOnly = onlyKeep;
  const core = all.filter(x => items[x.id]?.level === 3).sort((x, y) => x.n - y.n);
  return `<section class="pr-sec pr-wide"><h2>Skills periodic table</h2><p class="pr-sub">${esc(b.role)}</p><p><b>${s.have} of ${s.total} skills</b> are needed in this role: ${s.core} core, ${s.important} important and ${s.helpful} helpful.</p>${grid}${core.length ? `<h3 class="pr-group">Core skills</h3>${core.map(x => `<p class="pr-note"><b>${esc(x.name)}</b>${items[x.id].why ? ` — ${esc(items[x.id].why)}` : ""}</p>`).join("")}` : ""}</section>`;
}
function periodicView(b) {
  if (pdBoardId !== b.id && !pdLoading) pdLoad(b.id);
  const label = pdBusy ? "Mapping the skills…" : pdRec ? "↻ Re-map this role" : "✨ Map the skills for this role";
  const head = `<div class="section-head"><div><div class="eyebrow">Skills periodic table</div><h2>How many skills does this role need?</h2><p>Every core skill sits in one table, grouped by family. Hive reads <b>${esc(b.role)}</b> and lights up the skills it genuinely requires: <b>core</b> (●●●), <b>important</b> (●●) and <b>helpful</b> (●).</p></div><div class="actions"><button type="button" class="btn ${pdRec ? "" : "primary"}" data-pd-generate ${pdBusy ? "disabled" : ""}>${label}</button></div></div>`;
  if (!pdCat) return head + `<div class="empty">Loading…</div>`;
  if (!pdRec) return head + `<div class="empty"><h2>Not mapped yet</h2><p>Click “Map the skills for this role” and Hive will build the table from your headers and focus areas.</p></div><p class="hint">Or build it yourself: click a tile to add a skill, click again to raise it, and a third time for core.</p>${pdGrid(false)}`;
  const items = pdRec.items, all = pdCat.flatMap(c => c.skills);
  const sel = all.find(s => s.id === pdSel);
  const detail = sel ? `<div class="detail pd-detail"><div class="eyebrow">#${sel.n} · ${esc(pdCat.find(c => c.skills.includes(sel)).title)}</div><h3>${esc(sel.name)} <small>${items[sel.id] ? esc(PD_LEVEL[items[sel.id].level]) : "Not needed for this role"}</small></h3>${items[sel.id]?.why ? `<p>${esc(items[sel.id].why)}</p>` : items[sel.id]?.mine ? `<p class="hint">You added this skill.</p>` : `<p class="hint">Click the tile to add it to this role.</p>`}</div>` : `<p class="hint">Click any tile to see why it is, or isn't, needed.</p>`;
  const ranked = all.filter(s => items[s.id]).sort((a, b) => items[b.id].level - items[a.id].level || a.n - b.n);
  const list = ranked.map(s => `<li><span class="pt-mini c${pdCat.findIndex(c => c.skills.includes(s)) + 1}">${esc(s.symbol)}</span><div><b>${esc(s.name)}</b> <small>${PD_LEVEL[items[s.id].level]}</small>${items[s.id].why ? `<br><small>${esc(items[s.id].why)}</small>` : ""}</div></li>`).join("");
  return `${head}${pdSummary()}<label class="check"><input type="checkbox" data-pd-only ${pdOnly ? "checked" : ""}> Show only the skills this role needs</label><p class="hint">Click a tile to add or change a skill: once for ● helpful, again for ●● important, again for ●●● core, and once more to remove it. Changes save automatically.</p>${pdGrid(false)}${detail}${pdCommunityPanel()}<details class="detail"><summary>All ${ranked.length} skills, ranked</summary><ul class="pd-list">${list}</ul></details><div class="actions"><button type="button" class="btn" data-pd-print>Print / save as PDF</button><button type="button" class="btn" data-view="skillstable">Compare with the community skills table</button></div><p class="hint">Mapped ${esc(new Date(pdRec.generatedAt).toLocaleDateString())}${pdRec.by ? " · " + esc(pdRec.by) : ""}. This is an AI estimate from your headers and focus areas, so re-map after you change the board.</p>`;
}
function pdPrint() {
  const b = board();
  if (!b || !pdRec || !pdCat) return;
  const date = new Date().toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });
  const head = `<header class="pr-head"><div class="pr-brand">${hiveLogo()}<div><b>Hive</b><span>Understand the role. Assess yourself. Grow.</span></div>${company ? `<div class="pr-co">${company.logoAt ? `<img src="${esc(coLogoUrl(company))}" alt="">` : ""}<b>${esc(company.name)}</b></div>` : ""}</div><div class="pr-eyebrow">Skills periodic table</div><h1>${esc(b.role)}</h1>${myFullName() ? `<p class="pr-for">Prepared for <b>${esc(myFullName())}</b></p>` : ""}<p>${esc(viewer?.email || "")} · ${esc(date)}</p></header>`;
  const items = pdRec.items, all = pdCat.flatMap(c => c.skills), s = pdStats();
  const keep = pdSel, onlyKeep = pdOnly; pdSel = ""; pdOnly = false;
  const grid = pdGrid(true); pdSel = keep; pdOnly = onlyKeep;
  const ranked = all.filter(x => items[x.id]).sort((a, c) => items[c.id].level - items[a.id].level || a.n - c.n);
  const html = `<section class="pr-sec pr-first pr-wide">${head}<p><b>${s.have} of ${s.total} skills</b> are needed in this role: ${s.core} core, ${s.important} important and ${s.helpful} helpful.</p>${grid}</section><section class="pr-sec"><h3 class="pr-group">Skills this role needs</h3>${ranked.map(x => `<p class="pr-note"><b>${esc(x.name)}</b> (${PD_LEVEL[items[x.id].level]})${items[x.id].why ? ` — ${esc(items[x.id].why)}` : ""}</p>`).join("")}</section>`;
  document.getElementById("printRoot")?.remove();
  const el = document.createElement("div"); el.id = "printRoot"; el.innerHTML = html; document.body.append(el);
  const oldTitle = document.title; document.title = `${b.role} - Skills periodic table`;
  document.body.classList.add("printing");
  const done = () => { document.body.classList.remove("printing"); el.remove(); document.title = oldTitle; window.removeEventListener("afterprint", done); };
  window.addEventListener("afterprint", done);
  showToast("In the print window, choose “Save as PDF”.");
  setTimeout(() => window.print(), 300);
}
document.addEventListener("click", async event => {
  const t = event.target;
  const sel = t.closest?.("[data-pd-sel]");
  if (sel) { pdCycle(sel.dataset.pdSel); return; }
  if (t.closest?.("[data-pd-print]")) { pdPrint(); return; }
  if (t.closest?.("[data-pd-generate]")) {
    const b = board(); if (!b || pdBusy) return;
    const edited = pdRec && Object.values(pdRec.items).some(x => x.mine);
    const gbtn = t.closest("[data-pd-generate]");
    if (edited && !gbtn.dataset.armed) { gbtn.dataset.armed = "1"; gbtn.textContent = "Click again: this replaces your changes"; return; }
    pdBusy = true; render();
    try { pdRec = (await api("/api/periodic/generate", { method: "POST", body: JSON.stringify({ boardId: b.id }) })).record; pdBoardId = b.id; pdSel = ""; showToast("Skills table ready."); }
    catch (error) { showToast(error.message); }
    pdBusy = false; render();
  }
});
document.addEventListener("change", event => {
  if (event.target.dataset?.pdOnly !== undefined) { pdOnly = event.target.checked; render(); }
});

// ---- Community skills table: the whole catalogue, heat-mapped across shared roles ----
var scData = null, scRole = "", scSel = "", scLoading = false;
async function loadSkillsCommunity() {
  scLoading = true;
  try { scData = await api("/api/periodic/community"); if (!pdCat) pdCat = scData.catalogue; } catch (error) { showToast(error.message); scData = scData || { catalogue: [], boards: [], counts: {}, totalPublic: 0 }; }
  scLoading = false;
}
function scHeat(share) { return share >= 0.6 ? 4 : share >= 0.4 ? 3 : share >= 0.2 ? 2 : share > 0 ? 1 : 0; }
function skillsCommunityView() {
  if (!scData) { if (!scLoading) loadSkillsCommunity().then(() => { if (view === "skillstable") render(); }); return `<div class="empty">Loading the skills table…</div>`; }
  const cat = scData.catalogue, boards = scData.boards, mapped = boards.length;
  const role = boards.find(x => x.id === scRole);
  const all = cat.flatMap(c => c.skills);
  const picker = `<div class="inline-form"><label class="label" for="scRole">Show</label><select class="text" id="scRole"><option value="">All shared roles (heat map)</option>${boards.map(x => `<option value="${esc(x.id)}" ${x.id === scRole ? "selected" : ""}>${esc(x.role)} · ${esc(x.author)}</option>`).join("")}</select></div>`;
  const grid = `<div class="pt-wrap"><div class="pt-grid">${cat.map((c, ci) => `<div class="pt-col"><div class="pt-head c${ci + 1}">${esc(c.title)}</div>${c.skills.map(s => {
    let cls, extra = "";
    if (role) { const lv = role.levels[s.id] || 0; cls = lv ? `c${ci + 1} on l${lv}` : "off"; extra = lv ? "●".repeat(lv) : ""; }
    else { const n = scData.counts[s.id]?.n || 0, share = mapped ? n / mapped : 0; cls = n ? `heat h${scHeat(share)}` : "off"; extra = n ? Math.round(share * 100) + "%" : ""; }
    return `<button type="button" class="pt ${cls} ${scSel === s.id ? "sel" : ""}" data-sc-sel="${esc(s.id)}" data-tip="${esc(s.name)}: ${esc(s.desc || "")}" aria-label="${esc(s.name)}"><span class="pt-n">${s.n}</span><span class="pt-s">${esc(s.symbol)}</span><span class="pt-name">${esc(s.name)}</span><span class="pt-dots">${extra}</span></button>`;
  }).join("")}</div>`).join("")}</div></div>`;
  let summary, detail = "";
  if (role) {
    const n = Object.keys(role.levels).length, core = Object.values(role.levels).filter(v => v === 3).length;
    summary = `<div class="pd-sum"><div class="pd-big"><b>${n}</b><span>of ${all.length} skills for ${esc(role.role)}</span></div><div class="pd-split"><span><b>${core}</b> core</span></div></div>`;
    const s = all.find(x => x.id === scSel);
    if (s) detail = `<div class="detail pd-detail"><h3>${esc(s.name)} <small>${role.levels[s.id] ? esc(PD_LEVEL[role.levels[s.id]]) : "Not needed for this role"}</small></h3></div>`;
  } else {
    const top = all.filter(s => scData.counts[s.id]).sort((a, b) => scData.counts[b.id].n - scData.counts[a.id].n || a.n - b.n).slice(0, 10);
    summary = `<div class="pd-sum"><div class="pd-big"><b>${mapped}</b><span>shared ${mapped === 1 ? "role" : "roles"} mapped, of ${scData.totalPublic} in the library</span></div></div>${top.length ? `<p class="hint"><b>Most in-demand skills:</b> ${top.map(s => `${esc(s.name)} (${scData.counts[s.id].n})`).join(", ")}</p>` : ""}`;
    const s = all.find(x => x.id === scSel);
    if (s) {
      const c = scData.counts[s.id] || { n: 0, core: 0 };
      const core = boards.filter(x => x.levels[s.id] === 3).slice(0, 8);
      detail = `<div class="detail pd-detail"><h3>${esc(s.name)}</h3><p>Needed by <b>${c.n}</b> of ${mapped} mapped roles, and core to <b>${c.core}</b>.</p>${core.length ? `<p class="hint">Core for: ${core.map(x => esc(x.role)).join(", ")}</p>` : ""}</div>`;
    }
  }
  const mine = pdRec ? "" : "";
  return `<div class="section-head"><div><div class="eyebrow">Skills periodic table</div><h2>Every core skill in one table</h2><p>${mapped ? "Darker tiles are needed by more of the roles people have shared. Pick a role to see exactly which skills it needs." : "No shared roles have been mapped yet."} To add your own role, open a board, go to its <b>Skills table</b> tab and map it, then share the board. Mapped boards that are already shared count automatically.</p></div></div>${picker}${summary}${grid}${detail || `<p class="hint">Click any tile for detail.</p>`}${mine}<div class="actions"><button type="button" class="btn" data-section="jobs">Open my skills table</button></div>`;
}
document.addEventListener("click", event => {
  const s = event.target.closest?.("[data-sc-sel]");
  if (s) { scSel = scSel === s.dataset.scSel ? "" : s.dataset.scSel; render(); return; }
  if (event.target.closest?.("[data-section=\"mine\"]") && event.target.closest("[data-pd-community-link]")) return;
});
document.addEventListener("change", event => {
  if (event.target.id === "scRole") { scRole = event.target.value; scSel = ""; render(); }
});

function liLink(url) {
  return typeof url === "string" && url.startsWith("https://www.linkedin.com/in/") ? ` <a class="li-link" href="${esc(url)}" target="_blank" rel="noopener noreferrer" title="Open LinkedIn profile">in&nbsp;LinkedIn ↗</a>` : "";
}

var pdSaveTimer = null;
function pdQueueSave() {
  clearTimeout(pdSaveTimer);
  const boardId = pdBoardId || board()?.id;
  pdSaveTimer = setTimeout(async () => {
    if (!pdRec || !boardId) return;
    try { await api("/api/periodic/save", { method: "POST", body: JSON.stringify({ boardId, items: pdRec.items }) }); }
    catch (error) { showToast(error.message || "Your changes couldn't be saved."); }
  }, 700);
}
function pdCycle(id) {
  const b = board();
  if (!b) return;
  if (!pdRec) pdRec = { boardId: b.id, items: {}, by: "Edited by you", generatedAt: new Date().toISOString() };
  pdBoardId = b.id;
  const cur = pdRec.items[id]?.level || 0, next = (cur + 1) % 4;
  if (next === 0) delete pdRec.items[id]; else pdRec.items[id] = { ...(pdRec.items[id] || {}), level: next, mine: true };
  pdSel = id;
  render();
  pdQueueSave();
}

var pdPub = null, pdCatLoading = false;
function pdCommunityPanel() {
  const p = pdPub;
  if (!p) return "";
  if (!p.shared) return `<div class="detail pd-pub"><h3>Community</h3><p>This board isn't shared with the community yet. Share it first (Framework map, then Share), then come back here to publish its skills table.</p><div class="actions"><button type="button" class="btn small" data-view="framework">Go to the Framework map</button></div></div>`;
  const mine = pdRec?.items || {}, lv = p.levels;
  const same = lv && Object.keys(mine).length === Object.keys(lv).length && Object.keys(mine).every(k => lv[k] === mine[k].level);
  const empty = !Object.keys(mine).length;
  let text, buttons;
  if (!lv) { text = "Your shared board doesn't show a skills table yet. Publish it so others can see the skills this role needs and so it counts in the community table."; buttons = `<button type="button" class="btn primary" data-pd-publish ${empty ? "disabled" : ""}>Publish skills table</button>`; }
  else if (same) { text = `Your published skills table is up to date${p.at ? " (published " + esc(new Date(p.at).toLocaleDateString()) + ")" : ""}. It's shown on your public board and counted in the community table.`; buttons = `<button type="button" class="btn" data-pd-unpublish>Remove from community</button>`; }
  else { text = "You've changed the table since you published it. The community still sees the older version."; buttons = `<button type="button" class="btn primary" data-pd-publish ${empty ? "disabled" : ""}>Update published skills</button><button type="button" class="btn" data-pd-unpublish>Remove from community</button>`; }
  return `<div class="detail pd-pub"><h3>Community</h3><p>${text}</p><div class="actions">${buttons}</div></div>`;
}
function pubSkillMap(pb) {
  if (!pb.skillMap) return "";
  if (!pdCat) {
    if (!pdCatLoading) { pdCatLoading = true; api("/api/periodic?boardId=-").then(r => { pdCat = r.catalogue; }).catch(() => {}).finally(() => { pdCatLoading = false; if (view === "public") render(); }); }
    return `<div class="empty">Loading the skills table…</div>`;
  }
  const lv = pb.skillMap, n = Object.keys(lv).length, core = Object.values(lv).filter(x => x === 3).length;
  const grid = `<div class="pt-wrap"><div class="pt-grid">${pdCat.map((c, ci) => `<div class="pt-col"><div class="pt-head c${ci + 1}">${esc(c.title)}</div>${c.skills.map(s => { const l = lv[s.id] || 0; return `<span class="pt c${ci + 1} ${l ? "on l" + l : "off"}" data-tip="${esc(s.name)}${l ? " (" + PD_LEVEL[l] + ")" : ""}: ${esc(s.desc || "")}"><span class="pt-n">${s.n}</span><span class="pt-s">${esc(s.symbol)}</span><span class="pt-name">${esc(s.name)}</span><span class="pt-dots">${l ? "●".repeat(l) : ""}</span></span>`; }).join("")}</div>`).join("")}</div></div>`;
  return `<section class="pub-skills"><h3>Skills this role needs</h3><p class="hint"><b>${n} of ${pdCat.reduce((t, c) => t + c.skills.length, 0)} skills</b>, ${core} of them core. ●●● core, ●● important, ● helpful.</p>${grid}</section>`;
}
document.addEventListener("click", async event => {
  const t = event.target;
  const pub = t.closest?.("[data-pd-publish]"), unpub = t.closest?.("[data-pd-unpublish]");
  if (!pub && !unpub) return;
  const b = board(); if (!b) return;
  try {
    if (pub) {
      clearTimeout(pdSaveTimer);
      await api("/api/periodic/save", { method: "POST", body: JSON.stringify({ boardId: b.id, items: pdRec?.items || {} }) });
    }
    const r = await api("/api/periodic/publish", { method: "POST", body: JSON.stringify({ boardId: b.id, remove: !!unpub }) });
    pdPub = r.published;
    showToast(unpub ? "Removed from the community." : "Skills table published to your public board.");
    render();
  } catch (error) { showToast(error.message); }
});

// ---- Strategy: Playing to Win, one page as VSEM or Strategy House ----
var stRec = null, stBoards = [], stLoaded = false, stShared = [], stOpenShared = null, stSharedLayout = "vsem";
var stStep = "context", stBusy = "", stArmed = "", stTimer = null, stAlts = [];
var ST_STEPS_UI = [["context", "Context"], ["aspiration", "Aspiration"], ["where", "Where to play"], ["how", "How to win"], ["capabilities", "Capabilities"], ["themes", "Priorities"], ["systems", "Systems"], ["stress", "Stress test"], ["onepage", "One page"]];
var ST_META = {
  context: { q: "What is the context for your team?", g: ["Pick the role map that describes your job. Hive uses its headers, strengths and development areas as context for every draft.", "This is a strategy for your team, not the whole company. Say who the team serves and how it contributes to company priorities. Add last year's results so Hive knows your starting point."] },
  aspiration: { q: "What does winning look like for your team?", g: ["Describe the difference your team makes to the people it serves: stakeholders, internal customers or the business. It should stretch the team without being a slogan.", "A number is not an aspiration. Metrics come later, under management systems."] },
  where: { q: "Where will your team focus, and what will it say no to?", g: ["A team doesn't pick markets, it picks where to spend scarce time: who it serves first, what it delivers, where it operates, how it delivers and which part of the process it owns.", "Saying no, to requests, stakeholders and work that isn't yours, is where team strategy really lives."] },
  how: { q: "Why will stakeholders choose, back and keep relying on your team?", g: ["Inside a company your alternatives are other teams, outside vendors, tools, doing it themselves, or doing nothing. Your edge is being clearly better, faster or easier to work with, or the only team that can do something.", "Pick one route: stand out for expertise, quality or insight, or win on speed, efficiency and cost to serve. Trying to be both is the 'and trap'."] },
  capabilities: { q: "What must your team be great at?", g: ["List the few capabilities (up to 7) that make your edge real: skills, ways of working, relationships, tools. They should reinforce each other.", "Link each one to your role map: a strength to build on, or a development gap to close."] },
  themes: { q: "What are your team's 3 to 5 priorities?", g: ["Each priority is a theme that cuts across the team, not a person's job or a sub-team. They should ladder up to company priorities.", "These become the pillars of the Strategy House and the initiative columns of VSEM."] },
  systems: { q: "What makes the strategy real?", g: ["Describe how you plan and review, where time and budget go, what you recognise and how you communicate.", "Add a few measures with targets and owners so you can tell if you are winning. Last year's baseline helps set realistic targets."] },
  stress: { q: "What would have to be true?", g: ["Work backwards: for this strategy to succeed, what must be true about demand from stakeholders, the alternatives to your team, your capabilities and your budget?", "Mark each as OK, weak or unknown. Unknowns are the things to test first."] },
};
var ST_CATS = { demand: "Customer demand", competition: "Competitive response", capability: "Capability", financial: "Financial", other: "Other" };
var ST_STATUS = { ok: "✓ OK", weak: "! Weak", unknown: "? Unknown" };

function stBlank() {
  return { id: "", boardId: (state && state.selectedBoardId) || "", unit: "", period: String(new Date().getFullYear()), serves: "", constraints: "", myValues: [], layout: "vsem", ladder: "", baseline: { summary: "", fileName: "", metrics: [] }, order: { vsem: ["v", "s", "e", "m"], houseBand: ["where", "how"], houseBase: ["values", "capabilities", "systems"] }, page: null, briefing: null, aspiration: { text: "", customer: "" }, where: { geography: "", products: "", segments: "", channels: "", valueChain: "", wontPlay: "" }, how: { approach: "", proposition: "", advantage: "", sustain: "" }, capabilities: [], themes: [], systems: { planning: "", resources: "", incentives: "", communication: "", measures: [] }, stress: [], challenges: {}, sharedWith: [] };
}
function stMerge(s) {
  const b = stBlank();
  const out = { ...b, ...s };
  for (const k of ["aspiration", "where", "how", "systems"]) out[k] = { ...b[k], ...(s[k] || {}) };
  for (const k of ["capabilities", "themes", "stress", "myValues", "sharedWith"]) out[k] = Array.isArray(s[k]) ? s[k] : [];
  out.systems.measures = Array.isArray(out.systems.measures) ? out.systems.measures : [];
  out.challenges = s.challenges || {};
  out.baseline = { ...b.baseline, ...(s.baseline || {}) };
  out.baseline.metrics = Array.isArray(out.baseline.metrics) ? out.baseline.metrics : [];
  out.order = { ...b.order, ...(s.order || {}) };
  return out;
}
async function loadStrategy() {
  stLoaded = false; stOpenShared = null;
  try { stShared = (await api("/api/strategy/shared")).shared || []; } catch { stShared = []; }
  if (features?.strategy) {
    try { const r = await api("/api/strategy"); stRec = r.strategy ? stMerge(r.strategy) : null; stBoards = r.boards || []; }
    catch (error) { showToast(error.message); }
  }
  stLoaded = true;
}
async function stOpenSharedFn(id) {
  try { stOpenShared = await api("/api/strategy/shared/" + encodeURIComponent(id)); stSharedLayout = ["house", "brief"].includes(stOpenShared.strategy.layout) ? stOpenShared.strategy.layout : "vsem"; return true; }
  catch (error) { showToast(error.message); stOpenShared = null; return false; }
}

// ----- paths, saving -----
function stGet(path) { return path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), stRec); }
function stSet(path, value) {
  const parts = path.split("."); let o = stRec;
  for (let i = 0; i < parts.length - 1; i++) o = o[parts[i]];
  o[parts[parts.length - 1]] = value;
}
function stStatus(text) { const el = document.getElementById("stSaved"); if (el) el.textContent = text; }
function stQueue() { stStatus("Saving…"); clearTimeout(stTimer); stTimer = setTimeout(stSaveNow, 900); }
async function stSaveNow() {
  clearTimeout(stTimer); stTimer = null;
  if (!stRec) return true;
  try { const r = await api("/api/strategy/save", { method: "POST", body: JSON.stringify(stRec) }); stStatus("Saved ✓"); return r; }
  catch (error) { stStatus("Not saved"); showToast(error.message); return false; }
}
function stHasData(k) {
  const v = stRec[k];
  if (Array.isArray(v)) return v.length > 0;
  if (k === "systems") return !!(v.planning || v.resources || v.incentives || v.communication || v.measures.length);
  return Object.values(v).some(Boolean);
}
function stDone(k) {
  if (k === "context") return !!stRec.unit;
  if (k === "onepage") return false;
  return stHasData(k);
}

// ----- role context (from the leader's own board) -----
function stBoard() { return (state?.boards || []).find(b => b.id === stRec?.boardId) || null; }
function stRoleCtx() {
  const b = stBoard(); if (!b) return null;
  const groups = b.groups || [];
  const scored = groups.flatMap(g => (g.activities || []).map(a => ({ title: a.title, score: Number(a.notes?.score) || 0 }))).filter(a => a.score);
  return {
    role: b.role, headers: groups.length, areas: groups.reduce((n, g) => n + (g.activities || []).length, 0), assessed: scored.length,
    strengths: scored.filter(a => a.score >= 4).sort((x, y) => y.score - x.score).slice(0, 5).map(a => a.title),
    gaps: scored.filter(a => a.score <= 2).sort((x, y) => x.score - y.score).slice(0, 5).map(a => a.title),
    skills: (b.skills?.items || []).map(s => s.title),
  };
}
function stRoleBox() {
  const r = stRoleCtx();
  if (!r) return `<p class="hint">No role map selected. Hive will use what you write here instead.</p>`;
  const chips = (label, list) => list.length ? `<p class="hint"><b>${label}:</b> ${list.map(esc).join(" · ")}</p>` : "";
  return `<div class="st-role"><b>${esc(r.role)}</b><p class="hint">${plural(r.headers, "header")}, ${plural(r.areas, "focus area")}, ${r.assessed} assessed.</p>${chips("Strengths", r.strengths)}${chips("Development areas", r.gaps)}${chips("Top skills", r.skills)}</div>`;
}
function stValues(s, corp) {
  const out = (corp || []).map(v => ({ name: v.name, text: v.text || "" }));
  for (const n of s.myValues || []) if (n && !out.some(v => v.name.toLowerCase() === n.toLowerCase())) out.push({ name: n, text: "" });
  return out;
}

// ----- field helpers -----
function stTa(path, label, rows, ph, hint) {
  return `<div class="rfield"><label class="label">${esc(label)}</label><textarea class="text st-ta" data-st="${path}" rows="${rows}" placeholder="${esc(ph || "")}">${esc(stGet(path) || "")}</textarea>${hint ? `<p class="hint">${esc(hint)}</p>` : ""}</div>`;
}
function stIn(path, label, ph) {
  return `<div class="rfield"><label class="label">${esc(label)}</label><input class="text st-in" data-st="${path}" value="${esc(stGet(path) || "")}" placeholder="${esc(ph || "")}"></div>`;
}
function stLinesTa(path, label, rows, ph) {
  return `<div class="rfield"><label class="label">${esc(label)}</label><textarea class="text st-ta" data-st="${path}" data-st-lines="1" rows="${rows}" placeholder="${esc(ph || "")}">${esc((stGet(path) || []).join("\n"))}</textarea></div>`;
}

// ----- local challenges (instant, rule-based) -----
function stLocalChallenges(k) {
  const out = [], s = stRec;
  if (k === "aspiration" && /\d|%|\$|£|€/.test(s.aspiration.text)) out.push("That reads like a metric. What does winning feel like for the customer?");
  if (k === "aspiration" && s.aspiration.text && !s.aspiration.customer) out.push("Who exactly is the customer here?");
  if (k === "where" && stHasData("where") && !s.where.wontPlay) out.push("You haven't said where you will NOT play. Without a no, it isn't a choice.");
  if (k === "how" && s.how.proposition && /cheap|lowest cost|low cost/i.test(s.how.proposition) && /premium|best[- ]in[- ]class|superior/i.test(s.how.proposition)) out.push("Cheapest and premium in the same breath is the 'and trap'. Which one is it?");
  if (k === "capabilities" && s.capabilities.length > 5) out.push("More than 5 capabilities rarely stay focused. Which would you drop?");
  if (k === "capabilities" && s.capabilities.some(c => !c.link) && stBoard()) out.push("Some capabilities aren't linked to your role map. Is that a strength to build on or a gap to close?");
  if (k === "themes" && s.themes.length && (s.themes.length < 3 || s.themes.length > 5)) out.push("Aim for 3 to 5 priorities.");
  if (k === "systems" && stHasData("systems") && !s.systems.measures.length) out.push("How will you know you're winning? Add at least one measure.");
  if (k === "stress" && s.stress.some(x => x.status !== "ok")) out.push("Pick the weakest or unknown item and decide the cheapest way to test it.");
  return out;
}
function stChallengeBox(k) {
  const list = [...(stRec.challenges[k] || []), ...stLocalChallenges(k)];
  if (!list.length) return "";
  return `<div class="st-challenge"><b>Worth a second look</b><ul>${list.map(c => `<li>${esc(c)}</li>`).join("")}</ul></div>`;
}
function stDraftBar(k) {
  const busy = stBusy === k, armed = stArmed === k;
  return `<div class="actions st-draft"><button type="button" class="btn primary" data-st-draft="${k}" ${stBusy ? "disabled" : ""}>${busy ? "Drafting…" : armed ? "Replace what I've written?" : "✨ Draft with Hive"}</button><span class="hint">${armed ? "Click again to replace this step with a new draft." : "Hive drafts from your role map and company values. You edit."}</span></div>${stHasData(k) ? fbBox("st:" + k, "✨ Update this step", "e.g. Make this more specific to our customers, shorter, with less jargon") : ""}`;
}

// ----- steps -----
function stStepper() {
  return `<nav class="st-steps" aria-label="Strategy steps">${ST_STEPS_UI.map(([k, label], i) => `<button type="button" class="st-step ${stStep === k ? "active" : ""} ${stDone(k) ? "done" : ""}" data-st-step="${k}"><span class="dot">${stDone(k) ? "✓" : i + 1}</span>${esc(label)}</button>`).join("")}</nav>`;
}
function stNav(k) {
  const i = ST_STEPS_UI.findIndex(x => x[0] === k);
  const prev = ST_STEPS_UI[i - 1], next = ST_STEPS_UI[i + 1];
  return `<div class="actions st-nav">${prev ? `<button type="button" class="btn" data-st-step="${prev[0]}">← ${esc(prev[1])}</button>` : ""}${next ? `<button type="button" class="btn primary" data-st-step="${next[0]}">${esc(next[1])} →</button>` : ""}<span class="hint" id="stSaved">Saved ✓</span></div>`;
}
function stIntro(k) {
  const m = ST_META[k];
  return `<div class="st-guide"><div class="eyebrow">Step ${ST_STEPS_UI.findIndex(x => x[0] === k) + 1} of ${ST_STEPS_UI.length}</div><h2>${esc(m.q)}</h2>${m.g.map(t => `<p>${esc(t)}</p>`).join("")}</div>`;
}
var stBaseText = "";
function stContextStep() {
  const boards = (state?.boards || []).filter(b => !b.assignedTeam);
  const corp = company?.corp;
  const hasCorp = corp && (corp.mission || corp.values?.length || corp.priorities?.length);
  const corpBox = hasCorp
    ? `<div class="st-role"><b>From ${esc(company.name)}</b>${corp.mission ? `<p>${esc(corp.mission)}</p>` : ""}${corp.values?.length ? `<p class="hint"><b>Values:</b> ${corp.values.map(v => esc(v.name)).join(" · ")}</p>` : ""}${corp.priorities?.length ? `<p class="hint"><b>Priorities:</b> ${corp.priorities.map(esc).join(" · ")}</p>` : ""}<p class="hint">These carry through to the foundation of your one page.</p></div>`
    : company
      ? `<p class="hint">${esc(company.name)} hasn't added its mission and values yet.${company.canEdit ? ` <button type="button" class="linkish" data-section="company">Add them on the Company page</button>.` : " A company administrator can add them on the Company page."}</p>`
      : "";
  const bl = stRec.baseline;
  const metrics = bl.metrics.length ? `<div class="st-chips">${bl.metrics.map((m, i) => `<span class="st-chip"><b>${esc(m.name)}</b> ${esc(m.value)}${m.trend ? ` <small>${esc(m.trend)}</small>` : ""}<button type="button" data-st-del="baseline.metrics.${i}" aria-label="Remove">✕</button></span>`).join("")}</div>` : "";
  const baseline = `<div class="detail"><h3>Where you are today (baseline)</h3><p class="hint">Summarise last year in your own words, or upload or paste a full-year dashboard and let Hive summarise it. Hive uses this to keep drafts and targets realistic.</p>${stTa("baseline.summary", "Baseline summary", 5, "What went well, what fell short, the numbers that matter")}${metrics}<div class="rfield"><label class="label">Upload last year's dashboard</label><input type="file" data-st-file="1" accept=".pptx,.pdf,.xlsx,.xls,.docx,.ods,.csv,.tsv,.txt,.md,.json,.png,.jpg,.jpeg,.webp">${stBaseFile ? `<p class="hint">Ready: ${esc(stBaseFile.name)} (${(stBaseFile.size / 1048576).toFixed(1)} MB). Choose “Summarise with Hive”.</p>` : bl.fileName ? `<p class="hint">Last file: ${esc(bl.fileName)}</p>` : ""}<p class="hint">Works with PowerPoint (.pptx), PDF, Excel, Word, CSV, text and images, up to 9 MB. For Google Slides use File, Download, then PowerPoint or PDF. Hive reads the text, tables and chart values. Pictures of charts are only described roughly, so check any numbers that come from them.</p></div><div class="rfield"><label class="label">Or paste numbers or a table</label><textarea class="text st-ta" id="stBaseText" rows="4" placeholder="Paste numbers or a table here">${esc(stBaseText)}</textarea></div><div class="actions"><button type="button" class="btn primary" data-st-baseline="1" ${stBusy ? "disabled" : ""}>${stBusy === "baseline" ? "Reading…" : "✨ Summarise with Hive"}</button><span class="hint">The raw data isn't stored, only the summary.</span></div></div>`;
  return `${stIntro("context")}
<div class="rfield"><label class="label">Role map</label><select class="select" data-st="boardId"><option value="">No role map</option>${boards.map(b => `<option value="${esc(b.id)}" ${b.id === stRec.boardId ? "selected" : ""}>${esc(b.role)}</option>`).join("")}</select></div>${stRoleBox()}
${stIn("unit", "Team or unit", "e.g. Partner Solutions, EMEA")}${stIn("period", "Period", "e.g. FY27")}
${stTa("serves", "Who does your team serve?", 3, "The stakeholders and internal customers who depend on you")}
${stTa("ladder", "How does the team contribute to company priorities?", 3, "The part of the company's goals your team is responsible for")}
${stTa("constraints", "Constraints and context", 3, "Budget, headcount, deadlines, dependencies")}
${corpBox}
${stLinesTa("myValues", hasCorp ? "Your team's own values (optional, one per line)" : "Values to guide this strategy (one per line)", 3, "e.g. Customer first")}
${baseline}
${stNav("context")}`;
}
function stAspirationStep() {
  const alts = stAlts.length ? `<div class="st-alts"><b>Other wordings</b>${stAlts.map((t, i) => `<button type="button" class="st-alt" data-st-alt="${i}">${esc(t)}</button>`).join("")}</div>` : "";
  return `${stIntro("aspiration")}${stDraftBar("aspiration")}${stTa("aspiration.text", "Our team's winning aspiration", 3, "e.g. The team every product group asks for first")}${stIn("aspiration.customer", "Who does the team serve most?", "Stakeholders, internal customers")}${alts}${stChallengeBox("aspiration")}${stNav("aspiration")}`;
}
function stWhereStep() {
  return `${stIntro("where")}${stDraftBar("where")}${stTa("where.segments", "Who we serve first (stakeholders and customers)", 2, "Which stakeholders get most of your attention")}${stTa("where.products", "What the team delivers (services and outputs)", 2, "")}${stTa("where.channels", "How we deliver (channels and ways of working)", 2, "")}${stTa("where.geography", "Where (regions, sites or business units)", 2, "")}${stTa("where.valueChain", "What we own in the process, and what we leave to others", 2, "")}${stTa("where.wontPlay", "What we will say NO to", 3, "Requests, stakeholders or work the team will deliberately not take on")}${stChallengeBox("where")}${stNav("where")}`;
}
function stHowStep() {
  const a = stRec.how.approach;
  const radio = (v, label, hint) => `<label class="st-radio"><input type="radio" name="st-approach" data-st="how.approach" value="${v}" ${a === v ? "checked" : ""}><span><b>${label}</b><small>${hint}</small></span></label>`;
  return `${stIntro("how")}${stDraftBar("how")}<div class="rfield"><label class="label">Our route</label><div class="st-radios">${radio("differentiation", "Stand out", "Be the team stakeholders choose for expertise, quality or insight")}${radio("cost", "Be the most efficient", "Be the fastest, simplest and cheapest team to work with")}</div></div>${stTa("how.proposition", "The value we give stakeholders that they can't easily get elsewhere", 3, "")}${stTa("how.advantage", "Our edge over the alternatives (other teams, vendors, doing it themselves)", 3, "")}${stTa("how.sustain", "Why that edge lasts (skills, relationships, data, trust)", 3, "")}${stChallengeBox("how")}${stNav("how")}`;
}
function stCapabilitiesStep() {
  const r = stRoleCtx();
  const hint = r && (r.strengths.length || r.gaps.length) ? `<p class="hint">From your role map. Strengths: ${r.strengths.map(esc).join(", ") || "none yet"}. Gaps: ${r.gaps.map(esc).join(", ") || "none yet"}.</p>` : "";
  const rows = stRec.capabilities.map((c, i) => `<div class="st-row"><div class="st-row-head"><b>Capability ${i + 1}</b><button type="button" class="btn danger" data-st-del="capabilities.${i}">Remove</button></div>${stIn(`capabilities.${i}.name`, "Name", "e.g. Stakeholder trust")}${stTa(`capabilities.${i}.why`, "Why it makes our edge real", 2, "")}${stIn(`capabilities.${i}.link`, "Where it shows up in your role map", "A header, skill or gap")}</div>`).join("");
  return `${stIntro("capabilities")}${stDraftBar("capabilities")}${hint}${rows}${stRec.capabilities.length < 7 ? `<div class="actions"><button type="button" class="btn" data-st-add="capabilities">+ Add a capability</button></div>` : ""}${stChallengeBox("capabilities")}${stNav("capabilities")}`;
}
function stThemesStep() {
  const rows = stRec.themes.map((t, i) => `<div class="st-row"><div class="st-row-head"><b>Priority ${i + 1}</b><button type="button" class="btn danger" data-st-del="themes.${i}">Remove</button></div>${stIn(`themes.${i}.title`, "Theme", "e.g. Make onboarding effortless")}${stLinesTa(`themes.${i}.goals`, "Goals (one per line, up to 3)", 3, "")}${stLinesTa(`themes.${i}.initiatives`, "Initiatives (one per line, up to 3)", 3, "")}</div>`).join("");
  return `${stIntro("themes")}${stDraftBar("themes")}${rows}${stRec.themes.length < 5 ? `<div class="actions"><button type="button" class="btn" data-st-add="themes">+ Add a priority</button></div>` : ""}${stChallengeBox("themes")}${stNav("themes")}`;
}
function stSystemsStep() {
  const rows = stRec.systems.measures.map((m, i) => `<div class="st-measure"><input class="text" data-st="systems.measures.${i}.name" value="${esc(m.name)}" placeholder="Measure"><input class="text" data-st="systems.measures.${i}.target" value="${esc(m.target)}" placeholder="Target"><input class="text" data-st="systems.measures.${i}.owner" value="${esc(m.owner)}" placeholder="Owner"><button type="button" class="btn danger" data-st-del="systems.measures.${i}" aria-label="Remove measure">✕</button></div>`).join("");
  return `${stIntro("systems")}${stDraftBar("systems")}${stTa("systems.planning", "Planning and review rhythm", 2, "e.g. Quarterly review")}${stTa("systems.resources", "Resources", 2, "People, budget, tools")}${stTa("systems.incentives", "Incentives and recognition", 2, "")}${stTa("systems.communication", "Communication", 2, "")}<div class="rfield"><label class="label">Measures</label>${rows}${stRec.systems.measures.length < 6 ? `<div class="actions"><button type="button" class="btn" data-st-add="systems.measures">+ Add a measure</button></div>` : ""}</div>${stChallengeBox("systems")}${stNav("systems")}`;
}
function stStressStep() {
  const rows = stRec.stress.map((x, i) => `<div class="st-row"><div class="st-row-head"><select class="select" data-st="stress.${i}.category">${Object.entries(ST_CATS).map(([k, l]) => `<option value="${k}" ${x.category === k ? "selected" : ""}>${l}</option>`).join("")}</select><select class="select" data-st="stress.${i}.status">${Object.entries(ST_STATUS).map(([k, l]) => `<option value="${k}" ${x.status === k ? "selected" : ""}>${l}</option>`).join("")}</select><button type="button" class="btn danger" data-st-del="stress.${i}">Remove</button></div>${stIn(`stress.${i}.question`, "What must be true?", "")}${stTa(`stress.${i}.answer`, "What we know so far", 2, "")}</div>`).join("");
  return `${stIntro("stress")}${stDraftBar("stress")}${rows}${stRec.stress.length < 8 ? `<div class="actions"><button type="button" class="btn" data-st-add="stress">+ Add an item</button></div>` : ""}${stChallengeBox("stress")}${stNav("stress")}`;
}

// ----- one page -----
function stPara(t) { return esc(t).replace(/\n/g, "<br>"); }
function stUl(list) { return list?.length ? `<ul>${list.map(x => `<li>${esc(x)}</li>`).join("")}</ul>` : ""; }
function stWhereItems(w) { return [["Geography", w.geography], ["Offer", w.products], ["Customers", w.segments], ["Channels", w.channels], ["Value chain", w.valueChain]].filter(x => x[1]); }
function stHead(s, o) {
  return `<header class="sx-head"><div class="sx-brand">${hiveLogo()}<div><b>Hive</b><span>Understand the role. Assess yourself. Grow.</span></div></div>${o.company ? `<div class="sx-co">${o.company.logoAt ? `<img src="${esc(coLogoUrl(o.company))}" alt="">` : ""}<b>${esc(o.company.name)}</b></div>` : ""}<div class="sx-title"><span>Strategy</span><h2>${esc(s.unit || "Untitled strategy")}${s.period ? ` · ${esc(s.period)}` : ""}</h2><small>${esc(o.owner)}</small></div></header>`;
}
function stFoot(s, o) {
  return o.values.length ? `<footer class="sx-foot"><b>Values</b> ${o.values.map(v => esc(v.name)).join(" · ")}</footer>` : "";
}
function stMust(s) {
  const order = { weak: 0, unknown: 1, ok: 2 };
  return [...s.stress].filter(x => x.question).sort((a, b) => order[a.status] - order[b.status]).slice(0, 4);
}
function stRhythm(s) {
  return [["Planning", s.systems.planning], ["Resources", s.systems.resources], ["Incentives", s.systems.incentives], ["Communication", s.systems.communication]].filter(x => x[1]).map(([l, t]) => `<p><b>${l}:</b> ${esc(t)}</p>`).join("");
}
function stMeasureTable(s) {
  return s.systems.measures.length ? `<table class="sx-table"><thead><tr><th>Measure</th><th>Target</th><th>Owner</th></tr></thead><tbody>${s.systems.measures.map(m => `<tr><td>${esc(m.name)}</td><td>${esc(m.target)}</td><td>${esc(m.owner)}</td></tr>`).join("")}</tbody></table>` : "";
}
function stSig(s) {
  const themes = [...s.themes].sort((a, b) => String(a.title).localeCompare(String(b.title)));
  const src = JSON.stringify([s.unit, s.aspiration, s.where, s.how, s.capabilities, themes, s.systems, s.stress, s.baseline?.summary]);
  let h = 5381;
  for (let i = 0; i < src.length; i++) h = ((h << 5) + h + src.charCodeAt(i)) | 0;
  return String(h);
}
function stStale(kind) { const p = stRec?.[kind]; return !!(p && p.sig !== stSig(stRec)); }
function stFirst(t, n) {
  const x = String(t || "").trim().split(/(?<=[.!?])\s|\n/)[0] || "";
  return x.length > n ? x.slice(0, n - 1).trim() + "…" : x;
}
function stPlayItems(w) { return [["Serves", w.segments], ["Delivers", w.products], ["How", w.channels], ["Where", w.geography], ["Owns", w.valueChain]].filter(x => x[1]); }
function stPageFallback(s) {
  return {
    vision: s.aspiration.text, forWhom: s.aspiration.customer,
    play: stPlayItems(s.where).slice(0, 4).map(([l, t]) => `${l}: ${stFirst(t, 70)}`),
    wontPlay: String(s.where.wontPlay || "").split(/\n|;/).map(x => stFirst(x, 70)).filter(Boolean).slice(0, 3),
    win: [s.how.proposition, s.how.advantage, s.how.sustain].filter(Boolean).map(x => stFirst(x, 100)),
    capabilities: s.capabilities.slice(0, 5).map(c => ({ name: c.name, line: stFirst(c.why, 70) })),
    themes: s.themes.map(t => ({ title: t.title, goal: t.goals[0] || "", initiatives: t.initiatives })),
    measures: s.systems.measures.map(m => ({ name: m.name, target: m.target })),
    rhythm: [s.systems.planning, s.systems.communication].filter(Boolean).map(x => stFirst(x, 80)),
    mustBeTrue: [...s.stress].filter(x => x.question && x.status !== "ok").slice(0, 3).map(x => x.question),
  };
}
function stPageOf(s) { return s.page || stPageFallback(s); }
function stBullets(list) { return list?.length ? `<ul>${list.map(x => `<li>${esc(x)}</li>`).join("")}</ul>` : ""; }
function stCapStrip(p) {
  return p.capabilities.length ? `<div class="sx-caps">${p.capabilities.map(c => `<span class="sx-cap"><b>${esc(c.name)}</b>${c.line ? ` ${esc(c.line)}` : ""}</span>`).join("")}</div>` : "";
}
function stMeasuresTable(p) {
  return p.measures.length ? `<table class="sx-table"><thead><tr><th>Measure</th><th>Target</th></tr></thead><tbody>${p.measures.map(m => `<tr><td>${esc(m.name)}</td><td>${esc(m.target)}</td></tr>`).join("")}</tbody></table>` : "";
}
function stVsem(s, o) {
  const p = stPageOf(s);
  const cols = p.themes.map(t => `<div class="sx-col"><h4>${esc(t.title)}</h4>${t.goal ? `<p class="sx-goal">${esc(t.goal)}</p>` : ""}${stBullets(t.initiatives)}</div>`).join("");
  const rows = {
    v: `<div class="sx-row sx-v"><div class="sx-label">Vision</div><div class="sx-cell"><p class="sx-big">${stPara(p.vision || "Add your winning aspiration")}</p>${p.forWhom ? `<p class="sx-sub">For ${esc(p.forWhom)}</p>` : ""}</div></div>`,
    s: `<div class="sx-row sx-s"><div class="sx-label">Strategy</div><div class="sx-cell sx-two"><div><h4>Where we focus</h4>${stBullets(p.play)}${p.wontPlay.length ? `<p class="sx-not"><b>We say no to</b></p>${stBullets(p.wontPlay)}` : ""}</div><div><h4>How we win</h4>${stBullets(p.win)}</div></div></div>`,
    e: `<div class="sx-row sx-e"><div class="sx-label">Execution</div><div class="sx-cell">${stCapStrip(p)}<div class="sx-cols">${cols || `<p class="hint">Add your priorities to see initiative columns.</p>`}</div></div></div>`,
    m: `<div class="sx-row sx-m"><div class="sx-label">Metrics</div><div class="sx-cell sx-two"><div>${stMeasuresTable(p)}${stBullets(p.rhythm)}</div><div>${p.mustBeTrue.length ? `<h4>What must be true</h4>${stBullets(p.mustBeTrue)}` : ""}</div></div></div>`,
  };
  return `<div class="sx-sheet sx-vsem">${stHead(s, o)}${(s.order?.vsem || ["v", "s", "e", "m"]).map(k => rows[k]).join("")}${stFoot(s, o)}</div>`;
}
function stHouse(s, o) {
  const p = stPageOf(s);
  const band = {
    where: `<div><h4>Where we focus</h4>${stBullets(p.play)}${p.wontPlay.length ? `<p class="sx-not"><b>We say no to</b></p>${stBullets(p.wontPlay)}` : ""}</div>`,
    how: `<div><h4>How we win</h4>${stBullets(p.win)}</div>`,
  };
  const base = {
    values: `<div><h4>Values</h4>${stBullets(o.values.map(v => v.name))}</div>`,
    capabilities: `<div><h4>Capabilities</h4>${p.capabilities.length ? `<ul>${p.capabilities.map(c => `<li><b>${esc(c.name)}</b>${c.line ? ` ${esc(c.line)}` : ""}</li>`).join("")}</ul>` : ""}</div>`,
    systems: `<div><h4>Management systems</h4>${stBullets(p.rhythm)}${p.measures.length ? `<p><b>Measures:</b> ${p.measures.map(m => esc(m.name + (m.target ? " (" + m.target + ")" : ""))).join("; ")}</p>` : ""}</div>`,
  };
  const pillars = p.themes.map(t => `<div class="sx-pillar"><h4>${esc(t.title)}</h4>${t.goal ? `<p class="sx-goal">${esc(t.goal)}</p>` : ""}${stBullets(t.initiatives)}</div>`).join("") || `<div class="sx-pillar"><h4>Add your priorities</h4></div>`;
  return `<div class="sx-sheet sx-house">${stHead(s, o)}<div class="sx-roof"><span class="sx-k">Winning aspiration</span><p>${stPara(p.vision || "Add your winning aspiration")}</p></div><div class="sx-band">${(s.order?.houseBand || ["where", "how"]).map(k => band[k]).join("")}</div><div class="sx-pillars">${pillars}</div><div class="sx-base">${(s.order?.houseBase || ["values", "capabilities", "systems"]).map(k => base[k]).join("")}</div></div>`;
}
function stBrief(s, o) {
  const b = s.briefing;
  if (!b) return `<div class="sx-sheet sb"><p class="hint">No briefing yet. Choose “Write the briefing” and Hive will turn your strategy into an executive summary.</p></div>`;
  const list = (title, items) => items?.length ? `<section><h4>${title}</h4>${stBullets(items)}</section>` : "";
  const prio = b.priorities.length ? `<section><h4>Priorities and expected outcomes</h4><table class="sx-table"><thead><tr><th>Priority</th><th>Outcome</th><th>Key actions</th></tr></thead><tbody>${b.priorities.map(t => `<tr><td><b>${esc(t.title)}</b></td><td>${esc(t.outcome)}</td><td>${t.actions.map(esc).join("<br>")}</td></tr>`).join("")}</tbody></table></section>` : "";
  const meas = b.measures.length ? `<section><h4>How we will measure it</h4><table class="sx-table"><thead><tr><th>Measure</th><th>Target</th><th>Owner</th></tr></thead><tbody>${b.measures.map(m => `<tr><td>${esc(m.name)}</td><td>${esc(m.target)}</td><td>${esc(m.owner)}</td></tr>`).join("")}</tbody></table></section>` : "";
  return `<div class="sx-sheet sb">${stHead(s, o)}<h3 class="sb-title">${esc(b.title || s.unit)}</h3><p class="sb-headline">${esc(b.headline)}</p><section><h4>Executive summary</h4>${String(b.summary || "").split("\n").filter(Boolean).map(t => `<p>${esc(t)}</p>`).join("")}</section><div class="sb-grid">${list("Where we are today", b.baseline)}<section><h4>Our aspiration</h4><p>${esc(b.aspiration)}</p></section>${list("Where we focus", b.play)}${list("We say no to", b.wontPlay)}${list("How we win", b.win)}</div>${prio}${meas}<div class="sb-grid">${list("Risks and what must be true", b.risks)}${list("Decisions and support needed", b.asks)}${list("Next 90 days", b.next90)}</div></div>`;
}
function stOnePage(s, o, layout) { return layout === "house" ? stHouse(s, o) : layout === "brief" ? stBrief(s, o) : stVsem(s, o); }
function stArrange() {
  const L = { v: "Vision", s: "Strategy", e: "Execution", m: "Metrics", where: "Where we focus", how: "How we win", values: "Values", capabilities: "Capabilities", systems: "Management systems" };
  const row = (key, labels, title) => labels.length < 2 ? "" : `<div class="st-ar"><span class="label">${title}</span><div class="st-chips">${labels.map((l, i) => `<span class="st-chip">${i > 0 ? `<button type="button" data-st-move="${key}:${i}:-1" aria-label="Move earlier">◀</button>` : ""}<b>${esc(l || "Untitled")}</b>${i < labels.length - 1 ? `<button type="button" data-st-move="${key}:${i}:1" aria-label="Move later">▶</button>` : ""}</span>`).join("")}</div></div>`;
  const themes = stRec.themes.map(t => t.title);
  if (stRec.layout === "house") return `<div class="detail st-arrange"><h3>Arrange the page</h3>${row("houseBand", stRec.order.houseBand.map(k => L[k]), "Roof band")}${row("themes", themes, "Pillars")}${row("houseBase", stRec.order.houseBase.map(k => L[k]), "Foundation")}</div>`;
  return `<div class="detail st-arrange"><h3>Arrange the page</h3>${row("vsem", stRec.order.vsem.map(k => L[k]), "Sections, top to bottom")}${row("themes", themes, "Initiative columns")}</div>`;
}
function stOnePageStep() {
  const fmt = stRec.layout, kind = fmt === "brief" ? "briefing" : "page", has = !!stRec[kind];
  const btn = (k, l) => `<button type="button" class="btn ${fmt === k ? "primary" : ""}" data-st-layout="${k}">${l}</button>`;
  const note = !has ? (kind === "page" ? "This page shows your answers trimmed to fit. Use “Condense with Hive” for a sharper summary without repetition." : "") : stStale(kind) ? "Your answers have changed since this was written. Refresh it to bring it up to date." : "";
  const label = kind === "page" ? (has ? "↻ Condense again" : "✨ Condense with Hive") : (has ? "↻ Rewrite the briefing" : "✨ Write the briefing");
  const checks = stChecks(stRec);
  return `<div class="st-guide"><div class="eyebrow">Step 9 of 9</div><h2>Your one page</h2><p>Pick a format. VSEM and Strategy House are one-page views, and the briefing is a short executive summary of the whole plan. All use the same answers.</p></div>
<div class="actions st-layouts">${btn("vsem", "VSEM")}${btn("house", "Strategy House")}${btn("brief", "Executive briefing")}</div>
<div class="actions"><button type="button" class="btn primary" data-st-condense="${kind}" ${stBusy ? "disabled" : ""}>${stBusy === kind ? "Writing…" : label}</button><button type="button" class="btn" data-st-print="1">Print / Save as PDF</button>${note ? `<span class="hint">${esc(note)}</span>` : ""}</div>
${stRec[kind] ? fbBox("st:" + kind, "✨ Update the page", "e.g. Sharpen the vision, cut the third priority, make the measures more concrete") : ""}
<ul class="st-checks">${checks.map(([l, ok]) => `<li class="${ok ? "ok" : ""}">${ok ? "✓" : "○"} ${esc(l)}</li>`).join("")}</ul>
${fmt === "brief" ? "" : stArrange()}
<div class="sx-wrap">${stOnePage(stRec, stOwnOpts(), fmt)}</div>
<div class="detail"><h3>Share with your team</h3><p class="hint">Private by default. Colleagues you list here (same company email domain) can view all three formats, read-only. Your baseline stays private.</p><textarea class="text st-ta" id="stShareBox" rows="3" placeholder="name@company.com, one per line">${esc((stRec.sharedWith || []).join("\n"))}</textarea><label class="check"><input type="checkbox" id="stShareInvite" checked> Also invite anyone who isn't on Hive yet</label><div class="actions"><button type="button" class="btn primary" data-st-share-save="1">Save sharing</button></div></div>
<div class="actions"><button type="button" class="btn danger" data-st-delete="1">${stArmed === "delete" ? "Click again to delete this strategy" : "Delete this strategy"}</button></div>
${stNav("onepage")}`;
}
function stSharedView() {
  const s = stOpenShared.strategy;
  const b = (k, l) => `<button type="button" class="btn ${stSharedLayout === k ? "primary" : ""}" data-st-slayout="${k}">${l}</button>`;
  return `<section><div class="actions"><button type="button" class="btn" data-st-shared-back="1">← Back</button>${b("vsem", "VSEM")}${b("house", "Strategy House")}${b("brief", "Executive briefing")}<button type="button" class="btn" data-st-sprint="1">Print / Save as PDF</button></div><div class="sx-wrap">${stOnePage(s, stSharedOpts(), stSharedLayout)}</div></section>`;
}
async function stCondense(kind, feedback = "") {
  if (stBusy) return false;
  await stSaveNow(); stBusy = kind; render();
  let ok = false;
  try {
    const r = await api("/api/strategy/condense", { method: "POST", body: JSON.stringify({ kind, feedback }) });
    stRec[kind] = { ...r, sig: stSig(stRec) };
    await stSaveNow();
    showToast(kind === "page" ? "Page updated." : "Briefing updated.");
    ok = true;
  } catch (error) { showToast(error.message); }
  stBusy = ""; render();
  return ok;
}
var stBaseFile = null;
async function stBaseline() {
  if (stBusy) return;
  const text = stBaseText.trim();
  if (!stBaseFile && text.length < 20) { showToast("Upload a dashboard or paste the numbers first."); return; }
  stBusy = "baseline"; render();
  try {
    const r = stBaseFile
      ? await api("/api/strategy/baseline-file", { method: "POST", body: JSON.stringify({ name: stBaseFile.name, data: stBaseFile.data }) })
      : await api("/api/strategy/baseline", { method: "POST", body: JSON.stringify({ text }) });
    stRec.baseline.summary = r.summary; stRec.baseline.metrics = r.metrics || []; stBaseText = ""; stBaseFile = null;
    await stSaveNow(); showToast(r.note ? `Baseline summarised (${r.note}). Edit it as you like.` : "Baseline summarised. Edit it as you like.");
  } catch (error) { showToast(error.message); }
  stBusy = ""; render();
}
document.addEventListener("input", e => { if (e.target.id === "stBaseText") stBaseText = e.target.value; });
document.addEventListener("change", async e => {
  const el = e.target.closest?.("[data-st-file]");
  if (!el || !el.files?.[0] || !stRec) return;
  const f = el.files[0];
  el.value = "";
  if (/\.(csv|tsv|txt|md|json)$/i.test(f.name) || /^text\//.test(f.type)) {
    const t = await f.text();
    stBaseFile = null; stBaseText = t.slice(0, 45000); stRec.baseline.fileName = f.name.slice(0, 120);
    if (t.length > 45000) showToast("Large file: Hive will read the first part.");
    stQueue(); render(); return;
  }
  if (!/\.(pptx|pdf|xlsx|xls|xlsm|docx|ods|odt|png|jpe?g|webp)$/i.test(f.name)) { showToast("Hive can read PowerPoint (.pptx), PDF, Excel, Word, CSV, text and image files. For Google Slides use File, Download, then PowerPoint or PDF."); return; }
  if (f.size > 9000000) { showToast("That file is over 9 MB. Export fewer slides or pages, or paste the key numbers."); return; }
  const bytes = new Uint8Array(await f.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  stBaseFile = { name: f.name.slice(0, 120), data: btoa(bin), size: f.size };
  stBaseText = ""; stRec.baseline.fileName = f.name.slice(0, 120);
  stQueue(); render();
});
document.addEventListener("click", event => {
  const t = event.target, q = sel => t.closest?.(sel);
  let el;
  if ((el = q("[data-st-move]"))) {
    const [key, i, d] = el.dataset.stMove.split(":"), a = Number(i), j = a + Number(d);
    const swap = arr => { if (j >= 0 && j < arr.length) [arr[a], arr[j]] = [arr[j], arr[a]]; };
    if (key === "themes") { swap(stRec.themes); if (stRec.page?.themes?.length === stRec.themes.length) swap(stRec.page.themes); }
    else swap(stRec.order[key]);
    stQueue(); render(); return;
  }
  if ((el = q("[data-st-condense]"))) { stCondense(el.dataset.stCondense); return; }
  if (q("[data-st-baseline]")) { stBaseline(); }
});
function stOwnerName() { return [profile?.firstNames, profile?.surname].filter(Boolean).join(" ") || viewer?.email || ""; }
function stOwnOpts() { return { company, owner: stOwnerName(), values: stValues(stRec, company?.corp?.values) }; }
function stSharedOpts() { const d = stOpenShared; return { company: d.company, owner: d.owner, values: stValues(d.strategy, d.company?.values) }; }
function stChecks(s) {
  return [["Team and context", s.unit], ["Winning aspiration", s.aspiration.text], ["Where to play and where not", s.where.segments && s.where.wontPlay], ["How to win", s.how.proposition || s.how.advantage], ["At least one capability", s.capabilities.length], ["3 to 5 priorities", s.themes.length >= 3], ["At least one measure", s.systems.measures.length], ["Stress test started", s.stress.length]];
}
function stPrint(s, o, layout) {
  const html = `<section class="pr-sec pr-first${layout === "brief" ? "" : " pr-wide"}">${stOnePage(s, o, layout)}</section>`;
  document.getElementById("printRoot")?.remove();
  const el = document.createElement("div"); el.id = "printRoot"; el.innerHTML = html; document.body.append(el);
  const oldTitle = document.title; document.title = `Strategy - ${s.unit || "Hive"}`;
  document.body.classList.add("printing");
  const done = () => { document.body.classList.remove("printing"); el.remove(); document.title = oldTitle; window.removeEventListener("afterprint", done); };
  window.addEventListener("afterprint", done);
  setTimeout(() => window.print(), 300);
}

// ----- page -----
function strategyHeader() {
  return `<header class="top"><div><div class="eyebrow">Strategy</div><h1 class="title">Build your team's strategy on one page</h1><p class="sub">Work through the Playing to Win choices with your role and company as context, then print a one-page VSEM or Strategy House.</p></div></header>`;
}
function stSharedCards() {
  if (!stShared.length) return "";
  return `<section><div class="section-head"><div><h2>Shared with me</h2><p class="hint">Strategies colleagues have shared with you. Read-only.</p></div></div><div class="group-grid">${stShared.map(p => `<article class="group-card"><div class="eyebrow">${esc(p.period || "Strategy")}</div><h3>${esc(p.unit || "Untitled strategy")}</h3><p class="hint">Shared by ${esc(p.owner)}</p><div class="actions"><button type="button" class="btn primary" data-st-shared-open="${esc(p.id)}">Open</button></div></article>`).join("")}</div></section>`;
}
function stStart() {
  return `${stSharedCards()}<section class="detail"><h2>Start your strategy</h2><p>Hive walks you through the five Playing to Win choices (winning aspiration, where to play, how to win, capabilities and management systems), adds a simple stress test, and turns the answers into one page.</p><p class="hint">One strategy per leader. Private until you share it.</p><div class="actions"><button type="button" class="btn primary" data-st-start="1">Start my strategy</button></div></section>`;
}
function strategyView() {
  if (stOpenShared) return stSharedView();
  if (!features?.strategy) return stSharedCards() + lockedPage("Strategy", "Strategy guides a team leader through the Playing to Win choices and produces a one-page VSEM or Strategy House.");
  if (!stLoaded) return `<div class="empty">Loading…</div>`;
  if (!stRec) return stStart();
  const bodies = { context: stContextStep, aspiration: stAspirationStep, where: stWhereStep, how: stHowStep, capabilities: stCapabilitiesStep, themes: stThemesStep, systems: stSystemsStep, stress: stStressStep, onepage: stOnePageStep };
  return `${stSharedCards()}<div class="st-wrap">${stStepper()}<div class="st-main">${(bodies[stStep] || stContextStep)()}</div></div>`;
}

// ----- events -----
var ST_BLANKS = { capabilities: () => ({ name: "", why: "", link: "" }), themes: () => ({ title: "", goals: [], initiatives: [] }), "systems.measures": () => ({ name: "", target: "", owner: "" }), stress: () => ({ category: "demand", question: "", answer: "", status: "unknown" }) };
var ST_MAX = { capabilities: 7, themes: 5, "systems.measures": 6, stress: 8 };
async function stDraft(k, feedback = "") {
  if (stBusy) return false;
  if (!feedback && stHasData(k) && stArmed !== k) { stArmed = k; render(); return false; }
  await stSaveNow();
  stBusy = k; stArmed = ""; render();
  let ok = false;
  try {
    const r = await api("/api/strategy/generate", { method: "POST", body: JSON.stringify({ step: k, feedback }) });
    stRec[k] = k === "stress" || k === "capabilities" || k === "themes" ? r.draft : { ...stRec[k], ...r.draft };
    stRec.challenges[k] = r.challenges || [];
    if (k === "aspiration") stAlts = r.alternatives || [];
    await stSaveNow();
    showToast(feedback ? "Step updated. Edit anything, it's yours." : "Draft ready. Edit anything, it's yours.");
    ok = true;
  } catch (error) { showToast(error.message); }
  stBusy = ""; render();
  return ok;
}
document.addEventListener("input", event => {
  const el = event.target.closest?.("[data-st]");
  if (!el || !stRec) return;
  stSet(el.dataset.st, el.dataset.stLines ? el.value.split("\n") : el.value);
  stQueue();
});
document.addEventListener("change", event => {
  const el = event.target.closest?.("[data-st]");
  if (el && stRec && el.dataset.st === "boardId") render();
});
document.addEventListener("click", async event => {
  const t = event.target, q = sel => t.closest?.(sel);
  let el;
  if ((el = q("[data-st-start]"))) { stRec = stBlank(); stStep = "context"; await stSaveNow(); render(); return; }
  if ((el = q("[data-st-step]"))) { await stSaveNow(); stStep = el.dataset.stStep; stArmed = ""; render(); syncUrl(); window.scrollTo({ top: 0 }); return; }
  if ((el = q("[data-st-add]"))) {
    const path = el.dataset.stAdd, list = stGet(path);
    if (list.length < ST_MAX[path]) { list.push(ST_BLANKS[path]()); stQueue(); render(); }
    return;
  }
  if ((el = q("[data-st-del]"))) {
    const parts = el.dataset.stDel.split("."), i = Number(parts.pop());
    stGet(parts.join(".")).splice(i, 1); stQueue(); render(); return;
  }
  if ((el = q("[data-st-draft]"))) { await stDraft(el.dataset.stDraft); return; }
  if ((el = q("[data-st-alt]"))) { stRec.aspiration.text = stAlts[Number(el.dataset.stAlt)] || stRec.aspiration.text; stQueue(); render(); return; }
  if ((el = q("[data-st-layout]"))) { stRec.layout = el.dataset.stLayout; stQueue(); render(); return; }
  if (q("[data-st-print]")) { stPrint(stRec, stOwnOpts(), stRec.layout); return; }
  if (q("[data-st-share-save]")) {
    const lines = document.getElementById("stShareBox").value.split("\n"), inviteToo = document.getElementById("stShareInvite")?.checked;
    try { const r = await api("/api/strategy/save", { method: "POST", body: JSON.stringify({ ...stRec, sharedWith: lines }) }); stRec.sharedWith = r.saved.sharedWith || [];
      if (inviteToo && stRec.sharedWith.length) api("/api/invites/also", { method: "POST", body: JSON.stringify({ kind: "strategy", emails: stRec.sharedWith }) }).then(x => { if (x.count) setTimeout(() => showToast(`Also invited ${plural(x.count, "person", "people")} to Hive.`), 2000); }).catch(() => {}); showToast(stRec.sharedWith.length ? `Shared with ${stRec.sharedWith.length} ${stRec.sharedWith.length === 1 ? "person" : "people"}.` : "Not shared with anyone."); render(); }
    catch (error) { showToast(error.message); }
    return;
  }
  if (q("[data-st-delete]")) {
    if (stArmed !== "delete") { stArmed = "delete"; render(); return; }
    try { await api("/api/strategy/delete", { method: "POST", body: "{}" }); stRec = null; stStep = "context"; stArmed = ""; showToast("Strategy deleted."); render(); syncUrl(); }
    catch (error) { showToast(error.message); }
    return;
  }
  if ((el = q("[data-st-shared-open]"))) { if (await stOpenSharedFn(el.dataset.stSharedOpen)) { render(); syncUrl(); window.scrollTo({ top: 0 }); } return; }
  if (q("[data-st-shared-back]")) { stOpenShared = null; render(); syncUrl(); return; }
  if ((el = q("[data-st-slayout]"))) { stSharedLayout = el.dataset.stSlayout; render(); return; }
  if (q("[data-st-sprint]")) { stPrint(stOpenShared.strategy, stSharedOpts(), stSharedLayout); return; }
  if ((el = q("[data-corp-save]"))) {
    const box = el.closest("[data-corp-box]"), val = k => box.querySelector(`[data-corp="${k}"]`).value;
    const values = val("values").split("\n").map(l => l.trim()).filter(Boolean).map(l => { const i = l.indexOf(":"); return i > 0 ? { name: l.slice(0, i).trim(), text: l.slice(i + 1).trim() } : { name: l, text: "" }; });
    try {
      const r = await api("/api/company/corporate", { method: "POST", body: JSON.stringify({ companyId: box.dataset.coId, mission: val("mission"), values, priorities: val("priorities").split("\n") }) });
      coSaved(r.company); showToast("Corporate context saved."); render();
    } catch (error) { showToast(error.message); }
  }
});
function corpEditor(c) {
  const k = c.corp || {};
  const vals = (k.values || []).map(v => v.text ? `${v.name}: ${v.text}` : v.name).join("\n");
  return `<div class="detail" data-corp-box data-co-id="${esc(c.id)}"><h3>Corporate context for Strategy</h3><p class="hint">Hive pulls this into every team leader's strategy: values form the foundation of the one page, and the mission and priorities guide the drafts. Add to it as you go.</p><div class="rfield"><label class="label">Mission or purpose</label><textarea class="text" data-corp="mission" rows="2" maxlength="400">${esc(k.mission || "")}</textarea></div><div class="rfield"><label class="label">Company values (one per line, optionally "Name: what it means")</label><textarea class="text" data-corp="values" rows="5">${esc(vals)}</textarea></div><div class="rfield"><label class="label">Strategic priorities this year (one per line)</label><textarea class="text" data-corp="priorities" rows="4">${esc((k.priorities || []).join("\n"))}</textarea></div><div class="actions"><button type="button" class="btn primary" data-corp-save="1">Save corporate context</button></div></div>`;
}

// ---- Flight Path: process boards (power verbs across, short prompts beneath) ----
var FP_NAME = "Flight Path";
var FP_MAX_VERBS = 9, FP_MAX_ITEMS = 8;
var FP_CATS = {
  life: ["Home", "Family", "Health", "Food", "Travel", "Leisure", "Money", "Learning", "Other"],
  work: ["Operations", "Customer", "Product", "People", "Finance", "Technology", "Risk & compliance", "Change", "Other"],
};
var FP_TRY = ["Move house", "Play golf", "Cook dinner", "Launch a new product"];
var fpTab = "mine", fpBoards = [], fpCorporate = false, fpLoaded = false, fpBoard = null, fpNew = false, fpQuery = "", fpCat = "";
var fpLib = null, fpLibQ = "", fpLibCat = "", fpLibMode = "", fpLibOpen = null, fpTimer = null, fpLibTimer = null, fpArm = "", fpSug = null, fpDirty = false;

function fpMerge(b) {
  const verbs = (b?.verbs || []).map(v => ({ name: String(v.name || ""), items: (v.items || []).map(String) }));
  return { id: b.id, title: b.title || "", mode: b.mode === "work" ? "work" : "life", kind: b.kind === "challenge" ? "challenge" : "process", category: b.category || "Other", core: Number.isInteger(b.core) ? Math.min(Math.max(b.core, 0), Math.max(verbs.length - 1, 0)) : 0, verbs, publishedId: b.publishedId || "", ownerName: b.ownerName || "", starter: !!b.starter, uses: b.uses || 0, fromId: b.fromId || "", pathway: b.pathway || null };
}
async function loadFlight() {
  fpLoaded = false;
  try { const r = await api("/api/flight"); fpBoards = r.boards || []; fpCorporate = !!r.corporate; }
  catch (error) { showToast(error.message); }
  fpLoaded = true;
}
async function fpOpenBoard(id) {
  try { fpBoard = fpMerge((await api("/api/flight/board/" + encodeURIComponent(id))).board); fpSug = null; fpArm = ""; fpPrev = null; return true; }
  catch (error) { showToast(error.message); fpBoard = null; return false; }
}
async function loadFpLib() {
  try { fpLib = await api(`/api/flight/library?q=${encodeURIComponent(fpLibQ)}&category=${encodeURIComponent(fpLibCat)}&mode=${encodeURIComponent(fpLibMode)}`); }
  catch (error) { showToast(error.message); fpLib = fpLib || { boards: [], categories: [], total: 0 }; }
}
async function fpOpenLib(id) {
  try { fpLibOpen = fpMerge((await api("/api/flight/library/" + encodeURIComponent(id))).board); return true; }
  catch (error) { showToast(error.message); fpLibOpen = null; return false; }
}
function fpPath() {
  if (fpTab === "library") return fpLibOpen ? "/library/" + encodeURIComponent(fpLibOpen.id) : "/library";
  return fpBoard ? "/b/" + encodeURIComponent(fpBoard.id) : "";
}
function fpStatus(text) { const el = document.getElementById("fpStatus"); if (el) el.textContent = text; }
function fpQueue() { fpDirty = true; fpStatus("Saving…"); clearTimeout(fpTimer); fpTimer = setTimeout(fpSaveNow, 900); }
async function fpSaveNow() {
  clearTimeout(fpTimer); fpTimer = null;
  if (!fpBoard || !fpDirty) return true;
  fpDirty = false;
  try {
    const r = await api("/api/flight/save", { method: "POST", body: JSON.stringify({ id: fpBoard.id, title: fpBoard.title, mode: fpBoard.mode, kind: fpBoard.kind, category: fpBoard.category, core: fpBoard.core, verbs: fpBoard.verbs, fromId: fpBoard.fromId }) });
    if (Number.isInteger(r.saved?.core)) fpBoard.core = r.saved.core;
    fpStatus("Saved ✓"); return true;
  } catch (error) { fpDirty = true; fpStatus("Not saved"); showToast(error.message); return false; }
}
function fpCompact() {
  if (!fpBoard) return;
  fpBoard.verbs.forEach(v => { v.items = v.items.filter(x => String(x).trim()); });
}
function fpColour(i) { return "fp-c" + (i % 9); }

// ----- views -----
function fpHeader() {
  return `<header class="top"><div><div class="eyebrow">${FP_NAME}</div><h1 class="title">See the whole journey, not just the task</h1><p class="sub">Name any process or problem and Hive maps it as a row of power verbs with a short prompt beneath each. It starts well before the action and runs on after it. One page, and a stack of your own to keep.</p><div class="fp-brand"><div class="fp-tag">AI tells you what to do. <b>Hive teaches you how to think.</b></div><p>An AI plan is only part of the answer. Without the context behind each step you cannot judge it, adapt it, or spot what is missing. Each prompt here is a question to weigh, so you understand the why as well as the what.</p></div></div></header>`;
}
function fpTabs() {
  return `<nav class="fp-tabs" aria-label="${FP_NAME}"><button type="button" class="fp-tab ${fpTab === "mine" ? "active" : ""}" data-fp-tab="mine">My boards</button><button type="button" class="fp-tab ${fpTab === "library" ? "active" : ""}" data-fp-tab="library">Library</button></nav>`;
}
function flightView() {
  if (!fpLoaded) return `<div class="empty">Loading…</div>`;
  let body;
  if (fpTab === "library") body = fpLibOpen ? fpLibPreview() : fpLibraryView();
  else if (fpBoard) body = fpBoardView();
  else body = fpMine();
  return fpTabs() + body;
}
function fpTable(b, editable) {
  const n = b.verbs.length;
  const lead = b.core, after = n - b.core - 1;
  const bands = `<tr class="fp-bands">${lead > 0 ? `<th colspan="${lead}" class="fp-band">Getting there</th>` : ""}<th class="fp-band fp-band-core">The action</th>${after > 0 ? `<th colspan="${after}" class="fp-band">Afterwards</th>` : ""}</tr>`;
  const head = b.verbs.map((v, i) => editable
    ? `<th class="fp-v ${fpColour(i)} ${i === b.core ? "fp-core" : ""}"><textarea class="fp-vin" rows="1" maxlength="28" data-fp-verb="${i}" aria-label="Verb ${i + 1}">${esc(v.name)}</textarea><div class="fp-vtools noprint"><button type="button" data-fp-move="${i}:-1" title="Move left" ${i === 0 ? "disabled" : ""}>◀</button><button type="button" data-fp-core="${i}" class="${i === b.core ? "on" : ""}" title="Mark this as the action itself">★</button><button type="button" data-fp-move="${i}:1" title="Move right" ${i === n - 1 ? "disabled" : ""}>▶</button><button type="button" data-fp-vdel="${i}" title="Remove this verb">${fpArm === "v" + i ? "Sure?" : "✕"}</button></div></th>`
    : `<th class="fp-v ${fpColour(i)} ${i === b.core ? "fp-core" : ""}">${esc(v.name)}</th>`).join("");
  const rows = Math.max(0, ...b.verbs.map(v => v.items.length)) + (editable && b.verbs.some(v => v.items.length < FP_MAX_ITEMS) ? 1 : 0);
  let body = "";
  for (let j = 0; j < rows; j++) {
    body += "<tr>" + b.verbs.map((v, i) => {
      const cls = `${fpColour(i)} ${i === b.core ? "fp-core" : ""}`;
      if (j < v.items.length) return editable
        ? `<td class="fp-td ${cls}"><div class="fp-box"><textarea class="fp-cell" rows="1" maxlength="48" data-fp-box="${i}:${j}" aria-label="${esc(v.name)} prompt ${j + 1}">${esc(v.items[j])}</textarea><button type="button" class="fp-x noprint" data-fp-bdel="${i}:${j}" title="Remove">✕</button></div></td>`
        : `<td class="fp-td ${cls}"><div class="fp-box fp-static">${esc(v.items[j])}</div></td>`;
      if (editable && j === v.items.length && v.items.length < FP_MAX_ITEMS) return `<td class="fp-td fp-addcell ${fpColour(i)}"><button type="button" class="fp-add" data-fp-badd="${i}" title="Add a prompt">＋</button></td>`;
      return `<td class="fp-td fp-blank"></td>`;
    }).join("") + "</tr>";
  }
  return `<table class="fp-table"><thead>${bands}<tr class="fp-verbs">${head}</tr></thead><tbody>${body}</tbody></table>`;
}
function fpSugPanel() {
  if (!fpSug) return "";
  const items = [
    ...fpSug.add.map((s, i) => `<button type="button" class="fp-chip" data-fp-accept="a:${i}">＋ ${esc(s.label)} <small>in ${esc(s.verb)}</small></button>`),
    ...fpSug.verbs.map((s, i) => `<button type="button" class="fp-chip fp-chip-verb" data-fp-accept="v:${i}">＋ New verb: ${esc(s.name)} <small>${s.afterName ? "after " + esc(s.afterName) : "at the start"}</small></button>`),
  ];
  return `<section class="detail fp-sug"><h3>What you might be missing</h3>${items.length ? `<div class="fp-chips">${items.join("")}</div><p class="hint">Click a suggestion to add it. Nothing changes until you do.</p>` : `<p>Nothing obvious. Your board looks well covered.</p>`}<div class="actions"><button type="button" class="btn" data-fp-dismiss="1">Close</button></div></section>`;
}
function fpBoardView() {
  const b = fpBoard;
  const cats = FP_CATS[b.mode].includes(b.category) ? FP_CATS[b.mode] : [...FP_CATS[b.mode], b.category];
  return `<div class="fp-bar"><button type="button" class="btn" data-fp-back="1">← My boards</button><span class="fp-status" id="fpStatus">Saved ✓</span></div>
<section class="detail fp-head"><input class="text fp-title" data-fp-title="1" maxlength="80" value="${esc(b.title)}" aria-label="Board title" placeholder="Name this board">
<div class="fp-meta"><label>Category <select data-fp-cat="1">${cats.map(c => `<option ${c === b.category ? "selected" : ""}>${esc(c)}</option>`).join("")}</select></label><span class="pill ok">${b.mode === "work" ? "Work" : "Personal"}${b.kind === "challenge" ? " · Challenge" : ""}</span>${b.publishedId ? `<span class="pill ok">Shared in the library</span>` : ""}</div>
${b.pathway ? `<p class="pw-from">🌱 Part of the pathway <button type="button" class="linklike" data-fp-topw="${esc(b.pathway.id)}">${esc(b.pathway.title)}</button> · stage: <b>${esc(b.pathway.stage)}</b></p>` : ""}
<p class="hint">Each box is a prompt, not an answer: ask yourself what sits behind it. Edit anything. Use ◀ ▶ to reorder, ★ to mark the action itself, and ＋ to add a prompt (up to ${FP_MAX_ITEMS} per verb).</p>
<div class="actions"><button type="button" class="btn primary" data-fp-suggest="1">✨ What am I missing?</button><button type="button" class="btn" data-fp-print="1">🖨 One-page print / PDF</button>${b.publishedId ? `<button type="button" class="btn" data-fp-publish="1">Update shared copy</button><button type="button" class="btn" data-fp-unpublish="1">Stop sharing</button>` : `<button type="button" class="btn" data-fp-publish="1">Share to the library</button>`}<button type="button" class="btn" data-fp-dup="1">Copy board</button><button type="button" class="btn danger" data-fp-del="1">${fpArm === "board" ? "Click again to delete" : "Delete"}</button></div></section>
${fbBox("fp", "✨ Update the board", "e.g. Add more about travel, split Prepare into two verbs, make the prompts less technical", fpPrev ? `<button type="button" class="btn" data-fp-undo="1">↶ Undo last update</button>` : "")}
${fpSugPanel()}
<div class="fp-wrap">${fpTable(b, true)}</div>
<div class="actions fp-addverb">${b.verbs.length < FP_MAX_VERBS ? `<button type="button" class="btn" data-fp-vadd="1">＋ Add a verb</button>` : `<span class="hint">A board holds up to ${FP_MAX_VERBS} verbs.</span>`}</div>`;
}
function fpNewForm() {
  const kind = `<div class="fp-opts"><span class="label">It is a…</span><label><input type="radio" name="kind" value="process" checked> Process or task</label><label><input type="radio" name="kind" value="challenge"> Challenge or problem to solve</label></div>`;
  const mode = fpCorporate ? `<input type="hidden" name="mode" value="work">` : `<div class="fp-opts"><span class="label">It is for…</span><label><input type="radio" name="mode" value="life" checked> Personal life</label><label><input type="radio" name="mode" value="work"> Work</label></div>`;
  return `<form class="detail fp-new" data-fp-form="1"><h2>What do you want to think through?</h2>
<p class="hint">Type a process, task or problem. Hive drafts the board, starting before the action and carrying on after it. Then you make it yours.</p>
<label class="label">Process, task or problem<input class="text" name="statement" maxlength="120" placeholder="${fpCorporate ? "e.g. Onboard a new enterprise customer" : "e.g. Move house"}" required></label>
<div class="fp-tries">${FP_TRY.map(t => `<button type="button" class="fp-chip" data-fp-try="${esc(t)}">${esc(t)}</button>`).join("")}</div>
${mode}${kind}
<label class="label">Anything Hive should know? (optional)<textarea class="text" name="context" rows="2" maxlength="300" placeholder="e.g. Moving abroad with two children"></textarea></label>
<div class="actions"><button type="submit" class="btn primary">✨ Build my board</button>${fpBoards.length ? `<button type="button" class="btn" data-fp-cancel="1">Cancel</button>` : ""}</div></form>`;
}
function fpMine() {
  const q = fpQuery.toLowerCase();
  const cats = [...new Set(fpBoards.map(b => b.category))].sort();
  const list = fpBoards.filter(b => (!fpCat || b.category === fpCat) && (!q || (b.title + " " + b.category + " " + b.verbs.join(" ")).toLowerCase().includes(q)));
  const cards = list.map(b => `<article class="group-card fp-card"><div class="eyebrow">${esc(b.category)} · ${b.mode === "work" ? "Work" : "Personal"}${b.kind === "challenge" ? " · Challenge" : ""}</div><h3>${esc(b.title || "Untitled")}</h3><p class="fp-verbline">${b.verbs.map(esc).join(" › ")}</p><p class="hint">${plural(b.boxes, "prompt")}${b.published ? " · shared" : ""} · ${esc(timeAgo(b.updatedAt))}</p><div class="actions"><button type="button" class="btn primary" data-fp-open="${esc(b.id)}">Open</button></div></article>`).join("");
  const filters = fpBoards.length > 3 ? `<div class="fp-filters"><input class="text" type="search" data-fp-q="1" placeholder="Search my boards" value="${esc(fpQuery)}" aria-label="Search my boards"><div class="fp-chips"><button type="button" class="fp-chip ${fpCat ? "" : "on"}" data-fp-catf="">All</button>${cats.map(c => `<button type="button" class="fp-chip ${fpCat === c ? "on" : ""}" data-fp-catf="${esc(c)}">${esc(c)}</button>`).join("")}</div></div>` : "";
  const showNew = fpNew || !fpBoards.length;
  return `${showNew ? fpNewForm() : ""}<section><div class="section-head"><div><h2>My boards</h2><p class="hint">Your stack of process boards. Private to you unless you share one to the library.</p></div>${showNew ? "" : `<div class="actions"><button type="button" class="btn primary" data-fp-new="1">＋ New board</button></div>`}</div>${filters}${fpBoards.length ? `<div class="group-grid">${cards || `<p class="hint">No boards match.</p>`}</div>` : `<p class="hint">Nothing here yet. Describe a process above, or pick a ready-made one from the <button type="button" class="linklike" data-fp-tab="library">Library</button>.</p>`}</section>`;
}
function fpLibCards(boards) {
  if (!boards.length) return `<p class="hint">No boards match. Try fewer words, or build your own.</p>`;
  return `<div class="group-grid">${boards.map(b => `<article class="group-card fp-card"><div class="eyebrow">${esc(b.category)} · ${b.mode === "work" ? "Work" : "Personal"}${b.kind === "challenge" ? " · Challenge" : ""}</div><h3>${esc(b.title)}</h3><p class="fp-verbline">${b.verbs.map(esc).join(" › ")}</p><p class="hint">${b.starter ? "Hive starter board" : "By " + esc(b.ownerName)} · used ${plural(b.uses, "time")}</p><div class="actions"><button type="button" class="btn primary" data-fp-lopen="${esc(b.id)}">Preview</button></div></article>`).join("")}</div>`;
}
function fpLibraryView() {
  const L = fpLib || { boards: [], categories: [], total: 0 };
  const catChips = `<button type="button" class="fp-chip ${fpLibCat ? "" : "on"}" data-fp-lcat="">All</button>${L.categories.map(c => `<button type="button" class="fp-chip ${fpLibCat === c.name ? "on" : ""}" data-fp-lcat="${esc(c.name)}">${esc(c.name)} <small>${c.count}</small></button>`).join("")}`;
  const modes = [["", "All"], ["life", "Personal"], ["work", "Work"]].map(([v, l]) => `<button type="button" class="fp-chip ${fpLibMode === v ? "on" : ""}" data-fp-lmode="${v}">${l}</button>`).join("");
  return `<section><div class="section-head"><div><h2>Library</h2><p class="hint">Boards other people have shared, plus Hive starter boards. Preview one, then copy it into your stack and make it your own.</p></div></div>
<div class="fp-filters"><input class="text" type="search" data-fp-lq="1" placeholder="Search by process, verb or prompt" value="${esc(fpLibQ)}" aria-label="Search the library"><div class="fp-chips">${modes}</div><div class="fp-chips" id="fpLibCats">${catChips}</div></div>
<div id="fpLibResults">${fpLibCards(L.boards)}</div></section>`;
}
function fpLibPreview() {
  const b = fpLibOpen;
  return `<div class="fp-bar"><button type="button" class="btn" data-fp-lback="1">← Library</button></div>
<section class="detail fp-head"><div class="eyebrow">${esc(b.category)} · ${b.mode === "work" ? "Work" : "Personal"}${b.kind === "challenge" ? " · Challenge" : ""}</div><h2>${esc(b.title)}</h2><p class="hint">${b.starter ? "Hive starter board" : "Shared by " + esc(b.ownerName)} · used ${plural(b.uses, "time")}</p>
<div class="actions"><button type="button" class="btn primary" data-fp-use="${esc(b.id)}">Use this board</button></div></section>
<div class="fp-wrap">${fpTable(b, false)}</div><p class="hint">“Use this board” copies it into your stack, where you can change anything.</p>`;
}
function fpRefreshLib() {
  const res = document.getElementById("fpLibResults"); if (res) res.innerHTML = fpLibCards((fpLib || {}).boards || []);
  const cats = document.getElementById("fpLibCats");
  if (cats && fpLib) cats.innerHTML = `<button type="button" class="fp-chip ${fpLibCat ? "" : "on"}" data-fp-lcat="">All</button>${fpLib.categories.map(c => `<button type="button" class="fp-chip ${fpLibCat === c.name ? "on" : ""}" data-fp-lcat="${esc(c.name)}">${esc(c.name)} <small>${c.count}</small></button>`).join("")}`;
}
function fpPrint(b) {
  const html = `<section class="pr-sec pr-first pr-wide"><div class="pr-head"><div class="pr-eyebrow">Hive · ${FP_NAME} · ${esc(b.category)}</div><div class="pr-tag">AI tells you what to do. Hive teaches you how to think.</div><h1>${esc(b.title)}</h1><p>${b.mode === "work" ? "Work" : "Personal"}${b.kind === "challenge" ? " challenge" : " process"} · the whole journey on one page</p></div>${fpTable(b, false).replace("fp-table", "fp-table fp-ptable")}</section>`;
  document.getElementById("printRoot")?.remove();
  const el = document.createElement("div"); el.id = "printRoot"; el.innerHTML = html; document.body.append(el);
  const oldTitle = document.title; document.title = `${FP_NAME} - ${b.title || "Hive"}`;
  document.body.classList.add("printing");
  const done = () => { document.body.classList.remove("printing"); el.remove(); document.title = oldTitle; window.removeEventListener("afterprint", done); };
  window.addEventListener("afterprint", done);
  setTimeout(() => window.print(), 300);
}
function fpGrow() { document.querySelectorAll("textarea[data-fp-box], textarea[data-fp-verb]").forEach(autoGrow); }

// ----- events -----
document.addEventListener("input", event => {
  const el = event.target;
  if (view !== "flight") return;
  if (el.matches?.("[data-fp-q]")) { fpQuery = el.value; render(); const qi = document.querySelector("[data-fp-q]"); if (qi) { qi.focus(); qi.setSelectionRange(qi.value.length, qi.value.length); } return; }
  if (el.matches?.("[data-fp-lq]")) {
    fpLibQ = el.value; clearTimeout(fpLibTimer);
    fpLibTimer = setTimeout(async () => { await loadFpLib(); fpRefreshLib(); }, 250);
    return;
  }
  if (!fpBoard) return;
  if (el.dataset?.fpBox !== undefined) { const [i, j] = el.dataset.fpBox.split(":").map(Number); if (fpBoard.verbs[i]) fpBoard.verbs[i].items[j] = el.value; }
  else if (el.dataset?.fpVerb !== undefined) { const v = fpBoard.verbs[Number(el.dataset.fpVerb)]; if (v) v.name = el.value; }
  else if (el.dataset?.fpTitle !== undefined) fpBoard.title = el.value;
  else return;
  if (el.tagName === "TEXTAREA") { el.value = el.value.replace(/\n/g, " "); autoGrow(el); }
  fpQueue();
});
document.addEventListener("change", event => {
  const el = event.target;
  if (view !== "flight" || !fpBoard) return;
  if (el.dataset?.fpCat !== undefined) { fpBoard.category = el.value; fpQueue(); }
});
document.addEventListener("focusout", event => {
  if (view === "flight" && fpBoard && fpDirty && event.target.matches?.("[data-fp-box],[data-fp-verb],[data-fp-title]")) fpSaveNow();
});
document.addEventListener("keydown", event => {
  const el = event.target;
  if (event.key !== "Enter" || !el.matches?.("[data-fp-box],[data-fp-verb]")) return;
  event.preventDefault();
  if (el.dataset.fpBox !== undefined) {
    const [i, j] = el.dataset.fpBox.split(":").map(Number);
    const next = document.querySelector(`[data-fp-box="${i}:${j + 1}"]`);
    if (next) next.focus(); else el.blur();
  } else el.blur();
});
document.addEventListener("submit", async event => {
  const form = event.target.closest?.("[data-fp-form]");
  if (!form) return;
  event.preventDefault();
  const f = new FormData(form);
  const statement = String(f.get("statement") || "").trim();
  if (statement.length < 3) { showToast("Describe the process or problem in a few words."); return; }
  try {
    const r = await api("/api/flight/generate", { method: "POST", body: JSON.stringify({ statement, context: f.get("context") || "", mode: f.get("mode") || "life", kind: f.get("kind") || "process" }) });
    fpBoard = fpMerge(r.board); fpNew = false; fpSug = null; fpArm = ""; fpDirty = false;
    await loadFlight(); render(); syncUrl(); window.scrollTo({ top: 0 }); fpGrow();
  } catch (error) { showToast(error.message); }
});
document.addEventListener("click", async event => {
  if (view !== "flight") return;
  const q = sel => event.target.closest?.(sel);
  let el;
  const redraw = () => { render(); fpGrow(); };
  if ((el = q("[data-fp-tab]"))) {
    await fpSaveNow(); fpTab = el.dataset.fpTab; fpBoard = null; fpLibOpen = null; fpNew = false; fpSug = null; fpArm = "";
    if (fpTab === "library") await loadFpLib(); else await loadFlight();
    render(); syncUrl(); window.scrollTo({ top: 0 }); return;
  }
  if (q("[data-fp-new]")) { fpNew = true; render(); window.scrollTo({ top: 0 }); return; }
  if (q("[data-fp-cancel]")) { fpNew = false; render(); return; }
  if ((el = q("[data-fp-try]"))) { const input = document.querySelector('[data-fp-form] [name="statement"]'); if (input) { input.value = el.dataset.fpTry; input.focus(); } return; }
  if ((el = q("[data-fp-open]"))) { if (await fpOpenBoard(el.dataset.fpOpen)) { redraw(); syncUrl(); window.scrollTo({ top: 0 }); } return; }
  if (q("[data-fp-back]")) { await fpSaveNow(); fpBoard = null; fpSug = null; fpArm = ""; await loadFlight(); render(); syncUrl(); window.scrollTo({ top: 0 }); return; }
  if ((el = q("[data-fp-catf]"))) { fpCat = el.dataset.fpCatf; render(); return; }
  if (!fpBoard && fpTab === "library") {
    if ((el = q("[data-fp-lcat]"))) { fpLibCat = el.dataset.fpLcat; await loadFpLib(); fpRefreshLib(); return; }
    if ((el = q("[data-fp-lmode]"))) { fpLibMode = el.dataset.fpLmode; await loadFpLib(); render(); return; }
    if ((el = q("[data-fp-lopen]"))) { if (await fpOpenLib(el.dataset.fpLopen)) { render(); syncUrl(); window.scrollTo({ top: 0 }); } return; }
    if (q("[data-fp-lback]")) { fpLibOpen = null; render(); syncUrl(); return; }
    if ((el = q("[data-fp-use]"))) {
      try { const r = await api("/api/flight/use", { method: "POST", body: JSON.stringify({ id: el.dataset.fpUse }) }); fpBoard = fpMerge(r.board); fpTab = "mine"; fpLibOpen = null; await loadFlight(); redraw(); syncUrl(); window.scrollTo({ top: 0 }); showToast("Added to your boards."); }
      catch (error) { showToast(error.message); }
      return;
    }
    return;
  }
  if (!fpBoard) return;
  const b = fpBoard;
  if ((el = q("[data-fp-move]"))) {
    const [i, d] = el.dataset.fpMove.split(":").map(Number), k = i + d;
    if (k < 0 || k >= b.verbs.length) return;
    fpCompact(); [b.verbs[i], b.verbs[k]] = [b.verbs[k], b.verbs[i]];
    if (b.core === i) b.core = k; else if (b.core === k) b.core = i;
    fpArm = ""; fpQueue(); redraw(); return;
  }
  if ((el = q("[data-fp-core]"))) { b.core = Number(el.dataset.fpCore); fpQueue(); redraw(); return; }
  if ((el = q("[data-fp-vdel]"))) {
    const i = Number(el.dataset.fpVdel);
    if (b.verbs.length <= 1) { showToast("A board needs at least one verb."); return; }
    if (b.verbs[i].items.some(x => String(x).trim()) && fpArm !== "v" + i) { fpArm = "v" + i; redraw(); return; }
    fpCompact(); b.verbs.splice(i, 1);
    if (b.core > i) b.core--; else if (b.core === i) b.core = Math.min(b.core, b.verbs.length - 1);
    fpArm = ""; fpQueue(); redraw(); return;
  }
  if ((el = q("[data-fp-badd]"))) {
    const i = Number(el.dataset.fpBadd); fpCompact();
    if (b.verbs[i].items.length < FP_MAX_ITEMS) { b.verbs[i].items.push(""); fpArm = ""; redraw(); document.querySelector(`[data-fp-box="${i}:${b.verbs[i].items.length - 1}"]`)?.focus(); }
    return;
  }
  if ((el = q("[data-fp-bdel]"))) { const [i, j] = el.dataset.fpBdel.split(":").map(Number); fpCompact(); b.verbs[i].items.splice(j, 1); fpQueue(); redraw(); return; }
  if (q("[data-fp-vadd]")) {
    if (b.verbs.length >= FP_MAX_VERBS) return;
    fpCompact(); b.verbs.push({ name: "", items: [] }); fpQueue(); redraw(); document.querySelector(`[data-fp-verb="${b.verbs.length - 1}"]`)?.focus(); return;
  }
  if (q("[data-fp-suggest]")) {
    await fpSaveNow(); fpCompact();
    try {
      const r = await api("/api/flight/suggest", { method: "POST", body: JSON.stringify({ id: b.id }) });
      fpSug = { add: (r.add || []).map(s => ({ verb: b.verbs[s.col]?.name || "", label: s.label })).filter(s => s.verb), verbs: (r.verbs || []).map(s => ({ afterName: s.after >= 0 ? b.verbs[s.after]?.name || "" : "", name: s.name, items: s.items || [], atStart: s.after < 0 })) };
      redraw();
    } catch (error) { showToast(error.message); }
    return;
  }
  if (q("[data-fp-dismiss]")) { fpSug = null; redraw(); return; }
  if ((el = q("[data-fp-accept]"))) {
    const [kind, idx] = el.dataset.fpAccept.split(":"), i = Number(idx);
    if (kind === "a") {
      const s = fpSug.add[i], col = b.verbs.find(v => v.name === s?.verb);
      if (col && col.items.length < FP_MAX_ITEMS) { fpCompact(); col.items.push(s.label); fpQueue(); } else showToast("That column is full.");
      fpSug.add.splice(i, 1);
    } else {
      const s = fpSug.verbs[i];
      if (b.verbs.length >= FP_MAX_VERBS) { showToast("A board holds up to 9 verbs."); return; }
      fpCompact();
      const at = s.atStart ? 0 : b.verbs.findIndex(v => v.name === s.afterName) + 1;
      b.verbs.splice(at, 0, { name: s.name, items: (s.items || []).slice(0, FP_MAX_ITEMS) });
      if (at <= b.core) b.core++;
      fpSug.verbs.splice(i, 1); fpQueue();
    }
    redraw(); return;
  }
  if (q("[data-fp-print]")) { fpCompact(); fpPrint(b); return; }
  if (q("[data-fp-publish]")) {
    await fpSaveNow();
    try { const r = await api("/api/flight/publish", { method: "POST", body: JSON.stringify({ id: b.id, category: b.category }) }); b.publishedId = r.id; showToast("Shared to the library."); redraw(); }
    catch (error) { showToast(error.message); }
    return;
  }
  if (q("[data-fp-unpublish]")) {
    try { await api("/api/flight/unpublish", { method: "POST", body: JSON.stringify({ id: b.id }) }); b.publishedId = ""; showToast("No longer shared."); redraw(); }
    catch (error) { showToast(error.message); }
    return;
  }
  if (q("[data-fp-dup]")) {
    await fpSaveNow();
    try {
      const copy = { ...b, id: makeId(), title: ("Copy of " + b.title).slice(0, 80), publishedId: "", verbs: b.verbs.map(v => ({ name: v.name, items: [...v.items] })) };
      await api("/api/flight/save", { method: "POST", body: JSON.stringify(copy) });
      fpBoard = fpMerge(copy); await loadFlight(); redraw(); syncUrl(); window.scrollTo({ top: 0 }); showToast("Copied. You're now editing the copy.");
    } catch (error) { showToast(error.message); }
    return;
  }
  if (q("[data-fp-del]")) {
    if (fpArm !== "board") { fpArm = "board"; redraw(); return; }
    try { await api("/api/flight/delete", { method: "POST", body: JSON.stringify({ id: b.id }) }); fpBoard = null; fpArm = ""; fpDirty = false; await loadFlight(); render(); syncUrl(); showToast("Board deleted."); }
    catch (error) { showToast(error.message); }
    return;
  }
});

// ---- Feedback boxes: tell Hive what to change, then update ----
var fbText = {}, fpPrev = null;
function fbBox(key, button, hint, extra) {
  return `<div class="fb-box"><label class="label" for="fb-${esc(key)}">Tell Hive what to change</label><textarea class="text" id="fb-${esc(key)}" data-fb="${esc(key)}" rows="2" maxlength="600" placeholder="${esc(hint)}">${esc(fbText[key] || "")}</textarea><div class="actions"><button type="button" class="btn primary" data-fb-go="${esc(key)}">${esc(button)}</button>${extra || ""}<span class="hint">Hive starts from what is already there and applies your note.</span></div></div>`;
}
async function fpRevise(text) {
  if (!fpBoard) return false;
  await fpSaveNow();
  const before = JSON.parse(JSON.stringify(fpBoard));
  try {
    const r = await api("/api/flight/revise", { method: "POST", body: JSON.stringify({ id: fpBoard.id, feedback: text }) });
    fpPrev = before; fpBoard = fpMerge(r.board); fpSug = null; fpArm = ""; fpDirty = false;
    render(); fpGrow(); showToast("Board updated. Use Undo if you prefer the earlier version.");
    return true;
  } catch (error) { showToast(error.message); return false; }
}
async function cfRegenerate(feedback) {
  if (cfBusy) return false;
  const b = board(); if (!b) return false;
  cfBusy = true; render();
  let ok = false;
  try { cfRec = (await api("/api/cf-report/generate", { method: "POST", body: JSON.stringify({ boardId: b.id, track: cfTrack, level: cfLevel, feedback, useFeedback: cfUseFb }) })).record; cfBoardId = b.id; showToast("Drafts updated. Review and edit them."); ok = true; }
  catch (error) { showToast(error.message); }
  cfBusy = false; render();
  return ok;
}
document.addEventListener("input", event => {
  const el = event.target;
  if (el.matches?.("textarea[data-fb]")) { fbText[el.dataset.fb] = el.value; autoGrow(el); }
});
document.addEventListener("click", async event => {
  const undo = event.target.closest?.("[data-fp-undo]");
  if (undo && fpPrev && fpBoard) {
    fpBoard = fpMerge(fpPrev); fpPrev = null; fpDirty = true; await fpSaveNow(); render(); fpGrow(); showToast("Restored the earlier version.");
    return;
  }
  const el = event.target.closest?.("[data-fb-go]");
  if (!el) return;
  const key = el.dataset.fbGo, text = String(fbText[key] || "").trim();
  if (text.length < 3) { showToast("Tell Hive what you'd like to change first."); return; }
  let ok = false;
  if (key === "fp") ok = await fpRevise(text);
  else if (key === "pw") ok = await pwRevise(text);
  else if (key === "cf") ok = await cfRegenerate(text);
  else if (key === "fbs") ok = await fbSummarise(text);
  else if (key === "cfm") ok = await cfmGenerate(text);
  else if (key === "evi") ok = await evInsight(text);
  else if (key.startsWith("st:")) { const k = key.slice(3); ok = (k === "page" || k === "briefing") ? await stCondense(k, text) : await stDraft(k, text); }
  else if (key.startsWith("rq:")) {
    const iv = rPlan?.interviews?.find(x => x.id === key.slice(3));
    if (iv) { ok = await rGenerate(iv, text); if (ok) { try { await saveRPlan(true); } catch { /* saved on next step */ } } }
  }
  if (ok) { delete fbText[key]; render(); }
});

// ---- My Hive home, 360 feedback requests, and the feedback form ----
var hiveData = null, hiveLoading = false;
var fbPanelData = null, fbPanelKey = "", fbPanelUrl = "", fbLoading = false, fbReqOpen = false, fbMember = "";
var giveData = null, giveDraft = null, giveDone = false, giveId = "";
var FB_RELS = ["Manager", "Peer", "Direct report", "Stakeholder", "Mentor", "Friend or family", "Other"];
var FB_SCALE = ["Developing", "Building", "Competent", "Strong", "Expert"];

// ----- My Hive -----
function hiveEnsure() {
  if (hiveData || hiveLoading) return;
  hiveLoading = true;
  api("/api/hive").then(d => { hiveData = d; }).catch(e => { hiveData = { error: e.message }; }).finally(() => { hiveLoading = false; if (view === "hive") render(); });
}
function myFullName() { return [String(profile?.firstNames || "").trim(), String(profile?.surname || "").trim()].filter(Boolean).join(" "); }
function myFirstName() { return String(profile?.firstNames || "").trim().split(/\s+/)[0] || ""; }
function hiveHeader() {
  return `<header class="top hub-top"><div><div class="eyebrow">My Hive</div><h1 class="title">Welcome back${myFirstName() ? ", " + esc(myFirstName()) : ""}</h1><p class="sub">Everything you have built in Hive, in one place. Pick up where you left off, or start something new.</p></div></header>`;
}
function hiveCard(icon, title, stat, body, actions) {
  return `<article class="hive-card"><div class="hive-card-head"><span class="hive-ico" aria-hidden="true">${icon}</span><div><h3>${esc(title)}</h3><small>${stat}</small></div></div><div class="hive-card-body">${body}</div><div class="actions">${actions}</div></article>`;
}
function hiveView() {
  hiveEnsure();
  const d = hiveData;
  if (!d) return `<div class="empty">Opening your hive…</div>`;
  if (d.error) return `<div class="empty">${esc(d.error)}</div>`;
  const corp = !!features.corporate;
  const boards = state.boards.slice();
  const rows = boards.slice(0, 4).map(b => {
    const areas = allAreas(b), n = areas.filter(a => /^[1-5]$/.test(String(a.notes?.score || ""))).length;
    return `<button type="button" class="hive-row" data-hive-board="${esc(b.id)}"><b>${esc(b.role || "Untitled role")}</b><small>${b.assignedTeam ? "Team board · " : ""}${n} of ${areas.length} scored</small></button>`;
  }).join("");
  const fpRows = d.flight.recent.map(x => `<button type="button" class="hive-row" data-hive-fp="${esc(x.id)}"><b>${esc(x.title)}</b><small>${esc(x.category || "")} · ${esc(timeAgo(x.updatedAt))}</small></button>`).join("");
  const todo = d.feedback.toGive.length ? `<section class="detail hive-todo"><h2>Feedback people have asked you for</h2><p class="hint">Takes about ten minutes. Your name and relationship are shown with what you write.</p>${d.feedback.toGive.map(t => `<div class="hive-todo-row"><span><b>${esc(t.ownerName)}</b> · ${esc(t.role)}<small> asked by ${esc(t.requesterName)} ${esc(timeAgo(t.createdAt))}</small></span><button type="button" class="btn primary small" data-give-open="${esc(t.id)}">Give feedback</button></div>`).join("")}</section>` : "";
  const cards = [
    hiveCard("🧩", "Role Map", plural(boards.length, "map"), rows || `<p class="hint">Map what a job really involves, then score yourself honestly against it.</p>`, `<button type="button" class="btn primary" data-section="jobs">${boards.length ? "Open Role Maps" : "Start your first Role Map"}</button>${boards.length ? `<button type="button" class="btn" data-hive-new>＋ New</button>` : ""}`),
    hiveCard("💬", "Feedback", `${plural(d.feedback.received, "reply", "replies")} received${d.feedback.waiting ? ` · ${d.feedback.waiting} waiting` : ""}`, `<p class="hint">Ask people who see you work how you are doing in a role, then turn their replies into one report for a proper review.</p>`, boards.length ? `<button type="button" class="btn primary" data-section="feedback">Open feedback</button>` : `<span class="hint">Create a role map first.</span>`),
    hiveCard("🐝", FP_NAME, plural(d.flight.count, "board"), fpRows || `<p class="hint">Map any process, from taking out the bins to launching a product, and see the whole journey on one page.</p>`, `<button type="button" class="btn primary" data-section="flight">${d.flight.count ? "Open " + FP_NAME : "Map your first process"}</button>${d.flight.count ? `<button type="button" class="btn" data-hive-fp="">＋ New</button>` : ""}`)
  ];
  { const pd = d.pathways || { count: 0, recent: [] }; const pwRows = pd.recent.map(x => `<button type="button" class="hive-row" data-hive-pw="${esc(x.id)}"><b>${esc(x.title)}</b><small>${esc(timeAgo(x.updatedAt))}</small></button>`).join("");
    cards.push(hiveCard("🌱", "Pathways", plural(pd.count, "pathway"), pwRows || `<p class="hint">Name a big ambition, such as becoming a CEO, and see the routes to it and the conditions that need to be true.</p>`, `<button type="button" class="btn primary" data-hive-pw="">${pd.count ? "Open Pathways" : "Map an ambition"}</button>${pd.count ? `<button type="button" class="btn" data-hive-pw="new">＋ New</button>` : ""}`)); }
  if (corp || myTeams.length) cards.push(hiveCard("👥", "My Team", features.team ? plural(d.teams, "team") + (myTeams.length ? ` · member of ${myTeams.length}` : "") : myTeams.length ? `member of ${myTeams.length}` : "🔒 Not enabled", `<p class="hint">${features.team ? "Set up a team, assign role maps and run review cycles." : myTeams.length ? "Your team assessments and reviews are here." : "Ask your Hive administrator to switch this on for you."}</p>`, `<button type="button" class="btn ${features.team || myTeams.length ? "primary" : ""}" data-section="team">Open My Team</button>`));
  if (corp) {
    cards.push(hiveCard("🧭", "Strategy", features.strategy ? (d.strategy ? "In progress · updated " + esc(timeAgo(d.strategy.updatedAt)) : "Not started") : "🔒 Not enabled", `<p class="hint">${features.strategy ? (d.strategy ? esc(d.strategy.unit || "Your team strategy") : "Build a one-page team strategy with Playing to Win.") : "Ask your Hive administrator to switch this on for you."}</p>`, `<button type="button" class="btn ${features.strategy ? "primary" : ""}" data-section="strategy">${d.strategy ? "Continue strategy" : "Open Strategy"}</button>`));
    cards.push(hiveCard("🎯", "Recruit", features.recruit ? plural(d.recruit, "interview plan") : "🔒 Not enabled", `<p class="hint">${features.recruit ? "Design the whole interview process from a role map." : "Ask your Hive administrator to switch this on for you."}</p>`, `<button type="button" class="btn ${features.recruit ? "primary" : ""}" data-section="recruit">Open Recruit</button>`));
  }
  if (d.watching?.length) cards.push(hiveCard("👁", "People you watch or mentor", plural(d.watching.length, "person", "people"), d.watching.map(x => `<button type="button" class="hive-row" data-section="watching"><b>${esc(x.name)}</b><small>${esc(x.role || x.teamName)}</small></button>`).join(""), `<button type="button" class="btn primary" data-section="watching">Open</button>`));
  return `${offerBanner()}${todo}<div class="hive-grid">${cards.join("")}</div><section class="detail hive-invite"><div><h2>Invite people to Hive</h2><p class="hint">Know someone who would benefit? Send them an invitation to create their own profile.</p></div><button type="button" class="btn primary" data-section="invite">Invite people</button></section>`;
}

// ----- shared panel loading -----
function fbEnsure(key, url) {
  if (fbPanelKey === key || fbLoading) return;
  fbLoading = true; fbPanelKey = key; fbPanelUrl = url; fbPanelData = null;
  api(url).then(d => { if (fbPanelKey === key) fbPanelData = d; }).catch(e => { if (fbPanelKey === key) fbPanelData = { error: e.message }; }).finally(() => { fbLoading = false; render(); });
}
async function fbRefresh() {
  try { fbPanelData = await api(fbPanelUrl); } catch (error) { showToast(error.message); }
  render();
}
function fbScopeBody() {
  const k = fbPanelKey.split(":");
  return k[0] === "mt" ? { boardId: k.slice(2).join(":"), owner: k[1], mentor: true } : k[0] === "m" ? { teamId: k[1], member: k.slice(2).join(":") } : k[0] === "w" ? { teamId: k[1], member: k.slice(2).join(":"), watch: true } : { boardId: k[1] };
}
const fbChip = (n, cls = "") => n ? `<span class="fb-pt fb-s${Math.min(5, Math.max(1, Math.round(n)))} on ${cls}" title="${esc(FB_SCALE[Math.round(n) - 1] || "")}">${Number.isInteger(n) ? n : n.toFixed(1)}</span>` : `<span class="fb-pt none">·</span>`;

// ----- the requester's page -----
function feedbackView(b) {
  fbEnsure("o:" + b.id, "/api/feedback/panel?boardId=" + encodeURIComponent(b.id));
  return fbPanelView();
}
function fbPanelView(opt) {
  const d = fbPanelData;
  if (!d) return `<div class="empty">Loading feedback…</div>`;
  if (d.error) return `<div class="empty">${esc(d.error)}</div>`;
  if (d.mentor) return mentorIntro(d) + fbReport(d);
  if (d.watcher) return `<section class="detail fb-intro"><h2>Feedback on ${esc(d.ownerName)}${d.boardRole ? " · " + esc(d.boardRole) : ""}</h2><p class="hint">You are watching this review. You can see the replies and the manager's review, build your own summary and add your own report (see “Your report”). You can't request, remove or change anything else.</p>${watchersNote(d)}</section>` + fbReport(d);
  if (opt?.split) return fbIntro(d) + watchersNote(d) + mentorsSection(d) + fbRequestForm(d) + fbRequestList(d) + fbHighlightsSection(d);
  return fbIntro(d) + watchersNote(d) + watchersSection(d) + mentorsSection(d) + fbRequestForm(d) + fbRequestList(d) + fbReport(d);
}
function fbHighlightsSection(d) {
  const first = String(d.ownerName || "them").split(" ")[0];
  if (!d.report.responders) return '<section class="detail fb-report"><h3>Highlights from reviewers</h3><p class="hint">Once someone replies, Hive pulls out the strengths, development themes and the highest and lowest rated areas here.</p></section>';
  return '<section class="detail fb-report"><div class="section-head"><div><h2>Highlights from reviewers</h2><p>A quick read of what the ' + plural(d.report.responders, "reply", "replies") + ' say about ' + esc(first) + '.</p></div><div class="actions"><button type="button" class="btn primary" data-tp-tab="report">Open the combined report</button><button type="button" class="btn" data-tp-tab="review">Go to My Review</button></div></div>' + fbWho(d, "fbw-") + fbAreaTable(d) + fbSummaryBlock(d) + fbHighlights(d) + "</section>" + fbIndividual(d);
}
function fbIntro(d) {
  const owner = d.role === "owner";
  const team = d.team ? (owner ? `<p class="hint">This is a team board. When you or ${esc(d.team.managerName)} ask for feedback, the person giving it chooses whether you, ${esc(d.team.managerName)} or both can read it.</p>` : `<p class="hint">${esc(d.ownerName)} can see that you have asked. Anything shared with you is the giver's choice, and some people will share only with ${esc(d.ownerName.split(" ")[0])}.</p>`) : "";
  return `<section class="detail fb-intro"><h2>${owner ? "Feedback on " + esc(d.boardRole) : "Feedback on " + esc(d.ownerName) + (d.boardRole ? " · " + esc(d.boardRole) : "")}</h2><p>${owner ? "Ask people who see you work how you are doing in this role. They score each competency from 1 to 5, say what you do well and could improve in each section, and add an overall summary. When the replies are in, Hive builds them into one report for a proper review." : "Ask colleagues, stakeholders and others for feedback on this role. When the replies are in, build them into one report for your review conversation."}</p>${team}${owner && features.cfReport ? `<p class="hint">Once replies are in, your Cloudflare self-assessment can draw on them. Tick “Include the feedback I’ve received” on the Cloudflare review tab.</p>` : ""}</section>`;
}
var fbPeople = null, fbMsg = "", fbHeads = [], fbAll = [], fbCtx = {}, fbOpenDet = new Set();
function fbOpenForm(d) {
  fbPeople = [{ name: "", email: "", rel: "Peer" }];
  fbAll = d.headers || []; fbHeads = fbAll.map(h => h.id); fbCtx = {}; fbOpenDet = new Set();
  fbMsg = d.role === "manager"
    ? `Hi, I'm gathering feedback on ${d.ownerName} in their role as ${d.boardRole}, and I'd value your honest view. It takes about ten minutes.`
    : `Hi, I'd really value your honest feedback on how I'm doing as ${d.boardRole}. It takes about ten minutes, and what you tell me will help me grow.`;
}
function fbRequestForm(d) {
  if (!d.ready) return `<section class="detail"><p class="hint">${d.role === "manager" ? "You can ask for feedback once this person has joined Hive and started their team board." : "This board isn't available."}</p></section>`;
  if (!fbReqOpen) return `<div class="actions fb-ask"><button type="button" class="btn primary" data-fb-req-toggle>＋ Ask for feedback</button></div>`;
  if (!fbPeople) fbOpenForm(d);
  const heads = d.headers || fbAll, ng = Math.max(1, heads.filter(h => h.id !== "loose").length);
  const chips = heads.map((h, i) => { const on = fbHeads.includes(h.id); return `<button type="button" class="fb-chip ${on ? "on" : ""}" data-fbh="${esc(h.id)}" aria-pressed="${on}" data-style="${hexColors(h.id === "loose" ? ng - 0.5 : i, ng)}">${on ? "✓ " : ""}${esc(h.title)} <small>${plural(h.areas.length, "area")}</small></button>`; }).join("");
  const guide = heads.filter(h => fbHeads.includes(h.id)).map(h => `<details class="fb-guide-d" data-fbd="${esc(h.id)}" ${fbOpenDet.has(h.id) ? "open" : ""}><summary>${esc(h.title)}</summary><label class="label" for="fbg-${esc(h.id)}">What should reviewers keep in mind for this header?</label><textarea class="text" id="fbg-${esc(h.id)}" data-fbc="g:${esc(h.id)}" rows="2" maxlength="300" placeholder="For example: think about how I handled the reorganisation this year.">${esc(fbCtx["g:" + h.id] || "")}</textarea><p class="hint">Or add a note on a single focus area:</p>${h.areas.map(x => `<div class="fb-aline"><span>${esc(x.title)}</span><input class="text" data-fbc="a:${esc(x.id)}" maxlength="200" value="${esc(fbCtx["a:" + x.id] || "")}" placeholder="Optional" aria-label="Guidance for ${esc(x.title)}"></div>`).join("")}</details>`).join("");
  const rows = fbPeople.map((p, i) => `<div class="fb-prow"><input class="text fb-pname" data-fbp="name:${i}" value="${esc(p.name)}" maxlength="60" placeholder="Name" aria-label="Name of person ${i + 1}"><input class="text fb-pemail" type="email" data-fbp="email:${i}" value="${esc(p.email)}" maxlength="120" placeholder="name@company.com" aria-label="Email of person ${i + 1}"><select class="select fb-prel" data-fbp="rel:${i}" aria-label="Relationship of person ${i + 1}">${FB_RELS.map(r => `<option ${r === p.rel ? "selected" : ""}>${esc(r)}</option>`).join("")}</select><button type="button" class="btn small fb-pdel" data-fbp-del="${i}" title="Remove this person" aria-label="Remove person ${i + 1}" ${fbPeople.length === 1 ? "disabled" : ""}>✕</button></div>`).join("");
  return `<form class="detail fb-form" id="fbRequestForm">
<div class="fb-step"><span class="fb-stepno">1</span><div><h3>What would you like feedback on?</h3><p class="hint">Choose all of your headers, some of them, or just one. Everyone you ask will be asked about the same headers.</p></div></div>
<div class="fb-chips">${chips}</div>
<div class="actions"><button type="button" class="btn small" data-fbh-all>Select all</button><button type="button" class="btn small" data-fbh-none>Clear</button><span class="hint">${plural(fbHeads.length, "header")} chosen</span></div>
${guide ? `<div class="fb-guide-wrap"><h4>Guide your reviewers <span class="hint">(optional)</span></h4><p class="hint">Add context for a header, or for a specific focus area, so people know what to look at. They see it next to the question.</p>${guide}</div>` : ""}
<div class="fb-step"><span class="fb-stepno">2</span><div><h3>Who would you like to hear from?</h3><p class="hint">Add each person and choose how you work with them. Everyone can have a different relationship.</p></div></div>
<div class="fb-people"><div class="fb-prow fb-phead"><span>Name</span><span>Email</span><span>They are my…</span><span></span></div>${rows}</div>
<div class="actions"><button type="button" class="btn" data-fbp-add>＋ Add another person</button></div>
<details class="fb-paste"><summary>Paste a list of email addresses instead</summary><textarea class="text" id="fbPaste" rows="3" placeholder="alex@example.com, sam@example.com&#10;pat@example.com"></textarea><button type="button" class="btn small" data-fbp-paste>Add these to the list</button></details>
<div class="fb-step"><span class="fb-stepno">3</span><div><h3>Your message to them</h3><p class="hint">Hive adds the link and explains how the form works. Say why their view matters to you.</p></div></div>
<textarea class="text fb-msg" data-fbp-msg rows="5" maxlength="600" aria-label="Your message">${esc(fbMsg)}</textarea>
<p class="hint">They will create a free Hive profile before giving feedback, and their name and relationship are shown with what they write. ${d.mailReady ? "" : "Email sending isn't set up yet, so copy each link from the list afterwards and send it yourself."}</p>
<label class="check"><input type="checkbox" name="send" ${d.mailReady ? "checked" : ""}> Email them the request now</label>
<label class="check"><input type="checkbox" name="invite" checked> Also invite anyone who isn't on Hive yet to join it</label>
<div class="actions"><button class="btn primary" type="submit">Send requests</button><button class="btn" type="button" data-fb-req-toggle>Cancel</button></div></form>`;
}
document.addEventListener("input", event => {
  const el = event.target;
  if (el.dataset?.fbc) { fbCtx[el.dataset.fbc] = el.value; return; }
  if (!fbPeople) return;
  if (el.dataset?.fbp) { const [f, i] = el.dataset.fbp.split(":"); if (fbPeople[Number(i)]) fbPeople[Number(i)][f] = el.value; }
  else if (el.dataset?.fbpMsg !== undefined) fbMsg = el.value;
});
document.addEventListener("change", event => {
  const el = event.target;
  if (fbPeople && el.dataset?.fbp?.startsWith("rel:")) fbPeople[Number(el.dataset.fbp.split(":")[1])].rel = el.value;
});
document.addEventListener("toggle", event => {
  const el = event.target, id = el?.dataset?.fbd;
  if (id) { if (el.open) fbOpenDet.add(id); else fbOpenDet.delete(id); }
}, true);
document.addEventListener("click", event => {
  const t = event.target;
  const hb = t.closest?.("[data-fbh]");
  if (hb && fbPeople) { const id = hb.dataset.fbh; fbHeads = fbHeads.includes(id) ? fbHeads.filter(x => x !== id) : fbAll.map(h => h.id).filter(x => x === id || fbHeads.includes(x)); render(); return; }
  if (t.closest?.("[data-fbh-all]") && fbPeople) { fbHeads = fbAll.map(h => h.id); render(); return; }
  if (t.closest?.("[data-fbh-none]") && fbPeople) { fbHeads = []; render(); return; }
  if (t.closest?.("[data-fbp-add]") && fbPeople) {
    if (fbPeople.length >= 15) { showToast("You can ask up to 15 people at once."); return; }
    fbPeople.push({ name: "", email: "", rel: fbPeople[fbPeople.length - 1]?.rel || "Peer" }); render();
    document.querySelector(`[data-fbp="name:${fbPeople.length - 1}"]`)?.focus(); return;
  }
  const del = t.closest?.("[data-fbp-del]");
  if (del && fbPeople && fbPeople.length > 1) { fbPeople.splice(Number(del.dataset.fbpDel), 1); render(); return; }
  if (t.closest?.("[data-fbp-paste]") && fbPeople) {
    const box = document.getElementById("fbPaste");
    const found = [...String(box?.value || "").matchAll(/[^\s,;<>]+@[^\s,;<>]+/g)].map(m => m[0].toLowerCase());
    if (!found.length) { showToast("No email addresses found in that text."); return; }
    const rel = fbPeople[fbPeople.length - 1]?.rel || "Peer";
    fbPeople = fbPeople.filter(p => p.name.trim() || p.email.trim());
    let added = 0;
    for (const email of found) if (fbPeople.length < 15 && !fbPeople.some(p => p.email.trim().toLowerCase() === email)) { fbPeople.push({ name: "", email, rel }); added++; }
    if (!fbPeople.length) fbPeople.push({ name: "", email: "", rel });
    render(); showToast(`${plural(added, "person", "people")} added. Check each relationship.`);
  }
});
function fbContextBody() {
  const groups = {}, areas = {};
  for (const h of fbAll) {
    if (!fbHeads.includes(h.id)) continue;
    const g = String(fbCtx["g:" + h.id] || "").trim();
    if (g) groups[h.id] = g;
    for (const x of h.areas) { const t = String(fbCtx["a:" + x.id] || "").trim(); if (t) areas[x.id] = t; }
  }
  return { groups, areas };
}
function fbRequestList(d) {
  if (!d.requests.length) return "";
  const other = d.role === "owner" ? (d.team ? d.team.managerName : "someone else") : "them";
  const rows = d.requests.map(r => {
    const status = r.status === "pending" ? `<span class="pill wait">Waiting</span>` : r.hidden ? `<span class="pill">Replied · shared with ${esc(other)}</span>` : `<span class="pill ok">Received</span>`;
    const actions = r.status === "pending" ? `<button type="button" class="btn small" data-fb-copy="${esc(r.id)}">Copy link</button>${r.mine && d.mailReady ? `<button type="button" class="btn small" data-fb-remind="${esc(r.id)}">Remind</button>` : ""}${r.mine ? `<button type="button" class="btn small danger" data-fb-cancel="${esc(r.id)}">Cancel</button>` : ""}` : r.mine ? `<button type="button" class="btn small danger" data-fb-delete="${esc(r.id)}">Delete feedback</button>` : "";
    return `<tr><td>${esc(r.invitee.name || r.invitee.email)}${r.invitee.name ? `<br><small>${esc(r.invitee.email)}</small>` : ""}</td><td>${esc(r.invitee.relationship)}${r.heads && d.allHeaders && r.heads.length < d.allHeaders ? `<br><small>Asked about: ${esc(r.heads.join(", "))}</small>` : ""}</td><td>${status}${r.remindedAt ? `<br><small>Reminded ${esc(timeAgo(r.remindedAt))}</small>` : ""}</td><td>${r.mine ? "You" : esc(r.requesterName)}<br><small>${esc(timeAgo(r.createdAt))}</small></td><td class="actions">${actions}</td></tr>`;
  }).join("");
  return `<section class="detail"><h3>Requests</h3><div class="tmatrix-wrap"><table class="team-table"><thead><tr><th>Who</th><th>Relationship</th><th>Status</th><th>Asked by</th><th></th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
}
function fbHighlights(d) {
  const r = d.report, rated = r.groups.flatMap(g => g.areas.filter(a => a.avg !== null));
  if (rated.length < 4) return "";
  const sorted = [...rated].sort((a, b) => b.avg - a.avg);
  const list = arr => arr.map(a => `<li>${esc(a.title)} <b>${a.avg.toFixed(1)}</b></li>`).join("");
  let gaps = "";
  if (fbHasSelf(d)) {
    const diff = rated.filter(a => a.self).map(a => ({ a, d: a.avg - a.self }));
    const up = diff.filter(x => x.d >= 1).sort((x, y) => y.d - x.d).slice(0, 4), down = diff.filter(x => x.d <= -1).sort((x, y) => x.d - y.d).slice(0, 4);
    if (up.length || down.length) gaps = `<div><h4>${d.role === "owner" ? "Others rate you higher" : "Reviewers rate them higher"}</h4><ul>${up.map(x => `<li>${esc(x.a.title)} <small>${d.role === "owner" ? "you" : "self"} ${x.a.self}, others ${x.a.avg.toFixed(1)}</small></li>`).join("") || "<li><small>None</small></li>"}</ul></div><div><h4>${d.role === "owner" ? "Others rate you lower" : "Reviewers rate them lower"}</h4><ul>${down.map(x => `<li>${esc(x.a.title)} <small>${d.role === "owner" ? "you" : "self"} ${x.a.self}, others ${x.a.avg.toFixed(1)}</small></li>`).join("") || "<li><small>None</small></li>"}</ul></div>`;
  }
  return `<div class="fb-high"><div><h4>Highest rated</h4><ul>${list(sorted.slice(0, 3))}</ul></div><div><h4>Lowest rated</h4><ul>${list(sorted.slice(-3).reverse())}</ul></div>${gaps}</div>`;
}
function fbSummaryBlock(d) {
  const s = d.summary;
  const ul = (title, arr) => arr?.length ? `<h4>${title}</h4><ul>${arr.map(x => `<li>${esc(x)}</li>`).join("")}</ul>` : "";
  if (!s) return `<p class="hint">Hive can read every reply and pick out the strengths, the development themes and the questions worth discussing.</p><div class="actions"><button type="button" class="btn primary" data-fb-sum>✨ Summarise with Hive</button></div>`;
  return `<div class="fb-sum"><p class="fb-headline">${esc(s.headline)}</p>${s.stale ? `<p class="hint">New replies have arrived since this summary was written. Use “Update the summary” to include them.</p>` : ""}<div class="fb-sum-cols"><div>${ul("Strengths", s.strengths)}</div><div>${ul("Development", s.development)}</div></div>${ul("Perception gaps", s.gaps)}${ul("Questions for the review conversation", s.questions)}</div>${fbBox("fbs", "✨ Update the summary", "e.g. Focus more on leadership, keep it shorter, be more direct about the development areas")}`;
}
function fbHasSelf(d) { return d.report.groups.some(g => g.areas.some(a => a.self)); }
function fbDiffs(d, anon) {
  const owner = d.role === "owner" && !anon, first = String(d.ownerName || "They").split(" ")[0], out = [];
  for (const g of d.report.groups) for (const a of g.areas) {
    const tags = []; let sev = 0;
    const vals = a.scores.map(s => s.score);
    if (vals.length >= 2) {
      const hi = Math.max(...vals), lo = Math.min(...vals);
      if (hi - lo >= 2) {
        const nm = arr => arr.map(s => anon ? s.rel : String(s.who).split(" ")[0] + " (" + s.rel + ")").join(", ");
        tags.push({ kind: "split", text: "Reviewers disagree: " + nm(a.scores.filter(s => s.score === lo)) + " gave " + lo + ", " + nm(a.scores.filter(s => s.score === hi)) + " gave " + hi });
        sev = Math.max(sev, hi - lo);
      }
    }
    if (a.self && a.avg !== null) {
      const dl = a.self - a.avg;
      if (Math.abs(dl) >= 1) {
        const who = owner ? "You" : first, selfWord = owner ? "yourself" : "themself";
        tags.push({ kind: dl > 0 ? "high" : "low", text: who + " rated " + selfWord + " " + a.self + "; reviewers average " + a.avg.toFixed(1) + (dl > 0 ? " (self-rating is higher)" : " (self-rating is lower)") });
        sev = Math.max(sev, Math.abs(dl));
      }
    }
    if (tags.length) out.push({ g, a, tags, sev });
  }
  return out.sort((x, y) => y.sev - x.sev);
}
var FB_DIFF_LABEL = { split: "Reviewers split", high: "Self-rating higher", low: "Self-rating lower" };
function fbdTrack(x, hasSelf, cls, pre) {
  const a = x.a, seen = {};
  const dots = a.scores.map(s => { const k = seen[s.score] = (seen[s.score] || 0) + 1; return `<span class="${pre}dot ${pre}c${fbpBand(s.score)} ${pre}x${fbpPos(s.score)} ${pre}o${Math.min(k - 1, 3)}" title="${esc(s.who)} · ${esc(s.rel)}: ${s.score}"></span>`; }).join("");
  return `<div class="${pre}track">${a.avg !== null ? `<span class="${pre}bar ${pre}c${fbpBand(a.avg)} ${pre}w${fbpW(a.avg)}"></span>` : ""}${dots}${hasSelf && a.self ? `<span class="${pre}self ${pre}x${fbpPos(a.self)}" title="Self-assessment: ${a.self}"></span>` : ""}</div><div class="${pre}scale"><span>1</span><span>2</span><span>3</span><span>4</span><span>5</span></div>`;
}
function fbDiffPanel(d) {
  const diffs = fbDiffs(d), hasSelf = fbHasSelf(d), manager = d.role === "manager";
  const note = manager && !d.selfShared ? `<p class="hint">${esc(String(d.ownerName).split(" ")[0])} has chosen not to share their self-assessment scores with you, so only disagreements between the replies are shown.</p>` : manager && !hasSelf ? `<p class="hint">${esc(String(d.ownerName).split(" ")[0])} has not scored themself yet, so there is no self-assessment to compare with.</p>` : "";
  if (!diffs.length) return `<section class="fb-diff ok"><h3>Where views differ</h3><p>No big disagreements${hasSelf ? " between the replies, or between the replies and the self-assessment" : " between the replies"}.</p>${note}</section>`;
  const cards = diffs.slice(0, 10).map(x => {
    const kind = x.tags[0].kind, sev = Math.round(x.sev * 10) / 10;
    return `<article class="dfc dfc-${kind}"><div class="dfc-top"><div><b>${esc(x.a.title)}</b><small>${esc(x.g.title)}</small></div><span class="dfc-gap" title="Size of the difference">${sev}<small>pt${sev === 1 ? "" : "s"}</small></span></div><div class="dfc-tags">${x.tags.map(t => `<span class="fb-tag ${t.kind}">${FB_DIFF_LABEL[t.kind]}</span>`).join(" ")}</div>${fbdTrack(x, hasSelf, "", "dfc-")}<ul class="dfc-why">${x.tags.map(t => `<li>${esc(t.text)}</li>`).join("")}</ul></article>`;
  }).join("");
  return `<section class="fb-diff fb-diff-v"><div class="dfc-head"><h3><span class="dfc-ico">⚠</span> Where views differ</h3><span class="dfc-count">${diffs.length} area${diffs.length === 1 ? "" : "s"} worth discussing</span></div>${note}<div class="dfc-legend"><span><i class="dfc-kdot"></i> Each reply</span>${hasSelf ? '<span><i class="dfc-kself"></i> Self-assessment</span>' : ""}<span><i class="dfc-kbar"></i> Average from others</span></div><div class="dfc-grid">${cards}</div>${diffs.length > 10 ? `<p class="hint">And ${diffs.length - 10} more. Switch to Side by side to see every area.</p>` : ""}</section>`;
}
function fbMatrix(g, d) {
  const owner = d.role === "owner", hasSelf = fbHasSelf(d), revs = d.report.reviewers || [];
  const head = `<tr><th>Competency</th>${hasSelf ? `<th class="c">${owner ? "You" : "Self"}</th>` : ""}${revs.map(rv => `<th class="c fb-rv" title="${esc(rv.who)} · ${esc(rv.rel)}">${esc(String(rv.who).split(" ")[0])}<small>${esc(rv.rel)}</small></th>`).join("")}<th class="c">Avg</th><th>Flag</th></tr>`;
  const rows = g.areas.map(a => {
    const cells = revs.map(rv => {
      const sc = a.scores.find(x => x.who === rv.who && x.rel === rv.rel);
      if (sc) return `<td class="c ${a.self && Math.abs(sc.score - a.self) >= 2 ? "fb-cell-diff" : ""}">${fbChip(sc.score)}</td>`;
      return `<td class="c">${(a.unsure || []).some(u => u.who === rv.who && u.rel === rv.rel) ? `<span class="fb-mini fb-mini-unsure" title="Not sure how to review this">?</span>` : "<span class='fb-pt none'>·</span>"}</td>`;
    }).join("");
    const flags = fbDiffs({ ...d, report: { ...d.report, groups: [{ ...g, areas: [a] }] } })[0];
    const flag = flags ? flags.tags.map(t => `<span class="fb-tag ${t.kind}" title="${esc(t.text)}">${t.kind === "split" ? "Split" : t.kind === "high" ? "Self high" : "Self low"}</span>`).join(" ") : "";
    return `<tr><td>${esc(a.title)}</td>${hasSelf ? `<td class="c">${fbChip(a.self)}</td>` : ""}${cells}<td class="c">${fbChip(a.avg)}</td><td>${flag}</td></tr>`;
  }).join("");
  return `<div class="tmatrix-wrap"><table class="team-table fb-matrix"><thead>${head}</thead><tbody>${rows}</tbody></table></div>`;
}
function fbWho(d, pre) {
  const revs = d.report.reviewers || [];
  if (!revs.length) return "";
  const chips = revs.map((rv, i) => '<span class="' + pre + 'chip"><i class="' + pre + 'ini ' + pre + 'h' + (i % 6) + '">' + esc(String(rv.who || "?").trim().charAt(0).toUpperCase()) + '</i><b>' + esc(rv.who) + '</b><small>' + esc(rv.rel) + '</small></span>').join("");
  return '<section class="' + pre + 'who"><h3>Who gave feedback <small>' + revs.length + '</small></h3><div class="' + pre + 'chips">' + chips + '</div></section>';
}
function fbReport(d) {
  const r = d.report;
  if (!r.responders) return `<section class="detail"><h3>Combined report</h3><p class="hint">Once someone replies, their scores and comments are built into a report here. ${d.role === "owner" ? "Your own self-assessment scores sit alongside theirs." : ""}</p></section>`;
  const owner = d.role === "owner", hasSelf = fbHasSelf(d);
  const groups = r.groups.map(g => {
    const rows = g.areas.map(a => `<tr><td>${esc(a.title)}</td>${hasSelf ? `<td class="c">${fbChip(a.self)}</td>` : ""}<td class="c">${fbChip(a.avg)}</td><td>${a.scores.map(s => `<span class="fb-mini" title="${esc(s.who)} · ${esc(s.rel)}">${s.score}</span>`).join("")}${(a.unsure || []).map(u => `<span class="fb-mini fb-mini-unsure" title="${esc(u.who)} · ${esc(u.rel)}: not sure how to review this">?</span>`).join("")}</td></tr>`).join("");
    const simple = `<div class="tmatrix-wrap"><table class="team-table"><thead><tr><th>Competency</th>${hasSelf ? `<th class="c">${owner ? "You" : "Self"}</th>` : ""}<th class="c">Others</th><th>Each reply</th></tr></thead><tbody>${rows}</tbody></table></div>`;
    const quotes = (title, arr) => arr.length ? `<h4>${title}</h4><ul class="fb-quotes">${arr.map(x => `<li>${esc(x.text)}<small> ${esc(x.who)} · ${esc(x.rel)}</small></li>`).join("")}</ul>` : "";
    return `<section class="fb-sec"><div class="fb-sec-head"><h3>${esc(g.title)}</h3>${g.avg !== null ? `<span>Average ${fbChip(g.avg)}</span>` : ""}</div>${fbCompare ? fbMatrix(g, d) : simple}${quotes("What they do well", g.well)}${quotes("What could improve", g.improve)}</section>`;
  }).join("");
  const overall = r.overall.length ? `<section class="fb-sec"><h3>Overall summaries</h3><ul class="fb-quotes">${r.overall.map(x => `<li>${esc(x.text)}<small> ${esc(x.who)} · ${esc(x.rel)}</small></li>`).join("")}</ul></section>` : "";
  return `<section class="detail fb-report"><div class="section-head"><div><h2>Combined report</h2><p>${plural(r.responders, "reply", "replies")}. Scores run from 1 (developing) to 5 (expert).${r.groups.some(g => g.areas.some(x => (x.unsure || []).length)) ? " A ? means that person was not sure how to review that area." : ""}${hasSelf ? (owner ? " “You” is your own self-assessment." : " “Self” is their own self-assessment.") : ""}${d.managerReview ? ` Includes the manager review “${esc(d.managerReview.label)}”${d.managerReview.status === "submitted" ? " (not yet returned)" : ""}.` : ""}</p></div><div class="actions"><button type="button" class="btn" data-fb-compare>${fbCompare ? "Simple table" : "Side by side"}</button>${fbIsMgr(d) ? "" : `<button type="button" class="btn primary" data-fb-share>Summary to share (PDF)</button><button type="button" class="btn" data-fb-copysum>Copy summary</button>`}<button type="button" class="btn" data-fb-print>Full report (PDF)</button></div></div>${fbWho(d, "fbw-")}${fbIsMgr(d) ? "" : fbSummaryBlock(d) + fbHighlights(d)}${groups}${fbDiffPanel(d)}${overall}</section>`;
}
var fbCompare = true;
document.addEventListener("click", event => { if (event.target.closest?.("[data-fb-compare]")) { fbCompare = !fbCompare; render(); } });
async function fbSummarise(feedback = "") {
  try {
    const r = await api("/api/feedback/summarise", { method: "POST", body: JSON.stringify({ ...fbScopeBody(), feedback }) });
    fbPanelData.summary = r.summary; showToast("Summary ready."); render(); return true;
  } catch (error) { showToast(error.message); return false; }
}

// ----- the manager's tab inside My Team -----
function teamCfPanel(t) {
  if (fbMember) {
    fbEnsure(`m:${t.team.id}:${fbMember}`, `/api/feedback/panel?teamId=${encodeURIComponent(t.team.id)}&member=${encodeURIComponent(fbMember)}`);
    const d = fbPanelData;
    return `<section><button class="back" type="button" data-fb-back>← Everyone</button>${!d ? '<div class="empty">Loading…</div>' : d.error ? `<div class="empty">${esc(d.error)}</div>` : cfmSection(d)}</section>`;
  }
  const people = t.members.filter(m => m.accepted);
  if (!people.length) return `<section class="detail"><p class="hint">Once people have accepted their team board you can draft your Cloudflare review responses here.</p></section>`;
  return `<section><div class="section-head"><div><h2>Cloudflare review</h2><p>Draft your answers to the four Cloudflare review questions for anyone in your team. Hive reads their self-assessment, the feedback from colleagues and your own team review together.</p></div></div><div class="group-grid">${people.map(m => `<article class="group-card"><h3>${esc(m.name || m.username || m.email)}</h3><p class="hint">${esc(m.email)}</p><div class="actions"><button type="button" class="btn primary" data-fb-member="${esc(m.email)}">Open Cloudflare review</button></div></article>`).join("")}</div></section>`;
}
function teamFeedbackPanel(t) {
  if (fbMember) {
    fbEnsure(`m:${t.team.id}:${fbMember}`, `/api/feedback/panel?teamId=${encodeURIComponent(t.team.id)}&member=${encodeURIComponent(fbMember)}`);
    return `<section><button class="back" type="button" data-fb-back>← Everyone</button>${fbPanelView()}</section>`;
  }
  const people = t.members.filter(m => m.accepted);
  if (!people.length) return `<section class="detail"><p class="hint">Once people have accepted their team board you can ask others for feedback about them here.</p></section>`;
  if (fbOvTid !== t.team.id && !fbOvLoading) fbOvLoad(t.team.id);
  const ov = fbOvTid === t.team.id && fbOv ? fbOv : null;
  const byEmail = Object.fromEntries((ov || []).map(x => [x.email, x]));
  return `<section><div class="section-head"><div><h2>Feedback</h2><p>Where everyone stands. Open a person to see the full report, ask for more feedback or add watchers. Each giver chooses whether to share with you, with the person or with both.</p></div></div>${ov ? fbOvStrip(ov) : `<p class="hint">Loading the overview…</p>`}${fbOvTable(people, ov, byEmail)}</section>`;
}

// ----- giving feedback -----
async function loadGive(id) {
  giveId = id || ""; giveData = null; giveDone = false; giveDraft = null;
  try {
    giveData = await api("/api/feedback/give?id=" + encodeURIComponent(giveId));
    const r = giveData.response;
    giveDraft = { scores: { ...(r?.scores || {}) }, unsure: Object.fromEntries((r?.unsure || []).map(x => [x, true])), sections: JSON.parse(JSON.stringify(r?.sections || {})), overall: r?.overall || "", share: r?.share || giveData.request.defaultShare };
  } catch (error) { giveData = { error: error.message }; }
}
function giveBanner() {
  const r = giveData?.request;
  return `<section class="detail give-banner"><h2>${r ? esc(r.requesterName) + " has asked for your feedback" : "You've been asked for feedback"}</h2><p>${r ? `It is about <b>${esc(r.ownerName)}</b> as ${esc(r.role)}. ` : ""}First create your free Hive profile, which takes a minute. You'll go straight to the feedback form afterwards.</p></section>`;
}
function giveView() {
  if (!giveData) return `<div class="empty">Opening the request…</div>`;
  if (giveData.error) return `<section class="detail"><h2>This request isn't available</h2><p>${esc(giveData.error)}</p><div class="actions"><button type="button" class="btn primary" data-section="mine">Go to My Hive</button></div></section>`;
  const r = giveData.request, first = r.ownerName.split(" ")[0], rfirst = r.requesterName.split(" ")[0];
  if (giveDone) return `<section class="detail give-thanks"><h2>Thank you</h2><p>Your feedback on <b>${esc(r.ownerName)}</b> has been sent. You can reopen the link to change it.</p><p>Hive helps people understand their role, assess themselves and grow. You now have a profile, so why not map your own role?</p><div class="actions"><button type="button" class="btn primary" data-section="mine">Go to My Hive</button></div></section>`;
  const d = giveDraft;
  const sections = r.structure.map(g => {
    const s = d.sections[g.id] || {};
    return `<section class="detail fb-group"><div class="fb-ghead"><h3>${esc(g.title)}</h3><button type="button" class="btn small fb-hunsure ${g.areas.every(x => d.unsure[x.id]) ? "on" : ""}" data-g-hunsure="${esc(g.id)}">${g.areas.every(x => d.unsure[x.id]) ? "✓ " : ""}Not sure how to review this area</button></div>${g.context ? `<p class="fb-guide"><b>${esc(rfirst)} asks you to consider:</b> ${esc(g.context)}</p>` : ""}${g.areas.map(a => `<div class="fb-row ${d.unsure[a.id] ? "unsure" : ""}" data-g-row="${esc(a.id)}"><span class="fb-area">${esc(a.title)}${a.context ? `<small class="fb-aguide">${esc(a.context)}</small>` : ""}</span><span class="fb-scale" role="group" aria-label="Score for ${esc(a.title)}">${[1, 2, 3, 4, 5].map(n => `<button type="button" class="fb-pt fb-s${n} ${d.scores[a.id] === n ? "on" : ""}" data-g-score="${esc(a.id)}:${n}" aria-pressed="${d.scores[a.id] === n}" title="${FB_SCALE[n - 1]}">${n}</button>`).join("")}<button type="button" class="fb-unsure ${d.unsure[a.id] ? "on" : ""}" data-g-unsure="${esc(a.id)}" aria-pressed="${!!d.unsure[a.id]}" title="Choose this if you are not sure how to review them here">Not sure</button></span></div>`).join("")}<label class="label" for="gw-${esc(g.id)}">What does ${esc(first)} do well in this area?</label><textarea class="text" id="gw-${esc(g.id)}" data-g-well="${esc(g.id)}" rows="4" maxlength="800">${esc(s.well || "")}</textarea><label class="label" for="gi-${esc(g.id)}">What could ${esc(first)} improve?</label><textarea class="text" id="gi-${esc(g.id)}" data-g-improve="${esc(g.id)}" rows="4" maxlength="800">${esc(s.improve || "")}</textarea></section>`;
  }).join("");
  const mgr = r.team?.managerName || "the manager";
  const shareBox = r.team ? `<section class="detail fb-share"><h3>Who can read your feedback?</h3>${[["both", `${esc(first)} and ${esc(mgr)}`], ["manager", `Only ${esc(mgr)}`], ["person", `Only ${esc(first)}`]].map(([v, l]) => `<label class="check"><input type="radio" name="gshare" value="${v}" ${d.share === v ? "checked" : ""}> ${l}</label>`).join("")}<p class="hint">${r.requestedBy === "manager" ? esc(mgr) + " asked for this feedback." : esc(first) + " asked for this feedback."} Your name and relationship are shown with it either way. Anyone watching the review for the manager sees what the manager sees.</p></section>` : `<section class="detail fb-share"><h3>Who can read your feedback?</h3>${[["person", `Only ${esc(first)}`], ["both", `${esc(first)} and any mentors they have chosen`]].map(([v, l]) => `<label class="check"><input type="radio" name="gshare" value="${v}" ${(d.share || "person") === v ? "checked" : ""}> ${l}</label>`).join("")}<p class="hint">Your name and relationship are shown with it either way.</p></section>`;
  return `<header class="top"><div><div class="eyebrow">Feedback for ${esc(r.ownerName)}</div><h1 class="title">${esc(r.role)}</h1><p class="sub">${esc(r.requesterName)} ${r.requestedBy === "manager" ? "is gathering feedback on " + esc(first) : "has asked how you see them in this role"}. Score each competency, add a few comments, then finish with an overall summary.</p></div></header>${r.note ? `<section class="detail"><p>“${esc(r.note)}”<br><small>${esc(r.requesterName)}</small></p></section>` : ""}${r.headerCount && r.structure.length < r.headerCount ? `<section class="detail"><p>${esc(r.requesterName)} has asked about ${r.structure.length} of ${r.headerCount} areas: <b>${r.structure.map(g => esc(g.title)).join("</b>, <b>")}</b>.</p></section>` : ""}<section class="detail fb-legend"><b>Score from 1 to 5:</b> ${FB_SCALE.map((l, i) => `<span><span class="fb-pt fb-s${i + 1} on">${i + 1}</span> ${l}</span>`).join("")}<p class="hint">Not sure how to judge an area, or haven't seen it? Choose “Not sure” so ${esc(first)} knows it wasn't just skipped. You can also leave it blank. You are giving feedback as their ${esc(r.relationship)}. Your answers are kept only when you press send.</p></section>${sections}<section class="detail fb-group"><h3>Overall summary</h3><label class="label" for="gOverall">Anything else you'd like ${esc(first)} to hear? A summary of how you see them in this role.</label><textarea class="text" id="gOverall" data-g-overall rows="7" maxlength="1500">${esc(d.overall)}</textarea></section>${shareBox}<div class="actions fb-send"><button type="button" class="btn primary big" data-g-submit>${giveData.response ? "Update my feedback" : "Send feedback"}</button><span class="hint" id="gMsg"></span></div>`;
}

// ----- events -----
function giveSyncUnsure() {
  const d = giveDraft;
  if (!d) return;
  document.querySelectorAll("[data-g-row]").forEach(row => {
    const id = row.dataset.gRow, un = !!d.unsure[id];
    row.classList.toggle("unsure", un);
    const b = row.querySelector("[data-g-unsure]");
    if (b) { b.classList.toggle("on", un); b.setAttribute("aria-pressed", String(un)); }
    row.querySelectorAll("[data-g-score]").forEach(p => { const k = p.dataset.gScore, i = k.lastIndexOf(":"), on = d.scores[k.slice(0, i)] === Number(k.slice(i + 1)); p.classList.toggle("on", on); p.setAttribute("aria-pressed", String(on)); });
  });
  document.querySelectorAll("[data-g-hunsure]").forEach(btn => {
    const grp = giveData?.request?.structure?.find(x => x.id === btn.dataset.gHunsure), all = !!grp && grp.areas.every(x => d.unsure[x.id]);
    btn.classList.toggle("on", all);
    btn.textContent = (all ? "✓ " : "") + "Not sure how to review this area";
  });
}
document.addEventListener("input", event => {
  const el = event.target;
  if (view !== "give" || !giveDraft) return;
  const d = giveDraft, sec = id => (d.sections[id] = d.sections[id] || { well: "", improve: "" });
  if (el.dataset?.gWell !== undefined) sec(el.dataset.gWell).well = el.value;
  else if (el.dataset?.gImprove !== undefined) sec(el.dataset.gImprove).improve = el.value;
  else if (el.dataset?.gOverall !== undefined) d.overall = el.value;
  else return;
  autoGrow(el);
});
document.addEventListener("change", event => {
  const el = event.target;
  if (view === "give" && giveDraft && el.name === "gshare") giveDraft.share = el.value;
});
document.addEventListener("submit", async event => {
  if (event.target.id !== "fbRequestForm") return;
  event.preventDefault();
  const form = new FormData(event.target), button = event.target.querySelector('[type="submit"]');
  const filled = (fbPeople || []).filter(p => p.email.trim() || p.name.trim());
  if (!filled.length) { showToast("Add at least one person first."); return; }
  if (!fbHeads.length) { showToast("Choose at least one header to ask about."); return; }
  const bad = filled.find(p => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(p.email.trim()));
  if (bad) { showToast(bad.name.trim() ? "Add an email address for " + bad.name.trim() + "." : "One of the email addresses isn't valid."); return; }
  fbPeople = filled.map(p => ({ name: p.name.trim(), email: p.email.trim(), rel: p.rel }));
  button.disabled = true;
  try {
    const r = await api("/api/feedback/request", { method: "POST", body: JSON.stringify({ ...fbScopeBody(), people: fbPeople, note: fbMsg, send: form.has("send"), invite: form.has("invite"), headers: fbHeads, context: fbContextBody() }) });
    const failed = (r.emails || []).filter(e => !e.sent), skipped = r.skipped || [];
    fbReqOpen = false; fbPeople = null; fbHeads = []; fbCtx = {};
    showToast(`${plural(r.created.length, "request")} created${r.invited ? ` (and ${r.invited} invited to Hive)` : ""}${r.created.length && form.has("send") ? (failed.length ? `. ${failed.length} email${failed.length === 1 ? "" : "s"} couldn't be sent (${failed[0].reason}). Use “Copy link”.` : ", emails sent") : ""}${skipped.length ? `. Skipped: ${skipped.map(s => s.email + " (" + s.reason + ")").join("; ")}` : ""}`);
    await fbRefresh();
  } catch (error) { showToast(error.message); button.disabled = false; }
});
document.addEventListener("click", async event => {
  const t = event.target;
  const sc = t.closest?.("[data-g-score]");
  if (sc && giveDraft) {
    const i = sc.dataset.gScore.lastIndexOf(":"), id = sc.dataset.gScore.slice(0, i), n = Number(sc.dataset.gScore.slice(i + 1));
    if (giveDraft.scores[id] === n) delete giveDraft.scores[id]; else giveDraft.scores[id] = n;
    delete giveDraft.unsure[id];
    sc.parentElement.querySelectorAll(".fb-pt").forEach(b => { const on = giveDraft.scores[id] === Number(b.dataset.gScore.slice(b.dataset.gScore.lastIndexOf(":") + 1)); b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on)); });
    giveSyncUnsure();
    return;
  }
  const un = t.closest?.("[data-g-unsure]");
  if (un && giveDraft) {
    const id = un.dataset.gUnsure;
    if (giveDraft.unsure[id]) delete giveDraft.unsure[id]; else { giveDraft.unsure[id] = true; delete giveDraft.scores[id]; }
    giveSyncUnsure(); return;
  }
  const hu = t.closest?.("[data-g-hunsure]");
  if (hu && giveDraft) {
    const grp = giveData?.request?.structure?.find(x => x.id === hu.dataset.gHunsure);
    if (!grp) return;
    const all = grp.areas.every(x => giveDraft.unsure[x.id]);
    for (const x of grp.areas) { if (all) delete giveDraft.unsure[x.id]; else { giveDraft.unsure[x.id] = true; delete giveDraft.scores[x.id]; } }
    giveSyncUnsure(); return;
  }
  if (t.closest?.("[data-g-submit]")) {
    const msg = document.getElementById("gMsg");
    if (!Object.keys(giveDraft.scores).length && !Object.keys(giveDraft.unsure).length) { if (msg) msg.textContent = "Score at least one competency, or mark the areas you are not sure about, first."; return; }
    try {
      await api("/api/feedback/submit", { method: "POST", body: JSON.stringify({ id: giveId, scores: giveDraft.scores, unsure: Object.keys(giveDraft.unsure), sections: giveDraft.sections, overall: giveDraft.overall, share: giveDraft.share }) });
      giveDone = true; render(); window.scrollTo({ top: 0 });
    } catch (error) { if (msg) msg.textContent = error.message; showToast(error.message); }
    return;
  }
  const open = t.closest?.("[data-give-open]");
  if (open) { location.assign("/give/" + encodeURIComponent(open.dataset.giveOpen)); return; }
  const hb = t.closest?.("[data-hive-board]");
  if (hb) { state.selectedBoardId = hb.dataset.hiveBoard; view = "framework"; screen = "overview"; activeGroupId = null; try { await save(); } catch { /* opens anyway */ } render(); window.scrollTo({ top: 0 }); return; }
  if (t.closest?.("[data-hive-new]")) { view = "framework"; screen = "overview"; newFormOpen = true; render(); window.scrollTo({ top: 0 }); return; }
  const hp = t.closest?.("[data-hive-pw]");
  if (hp) {
    view = "pathways"; pwBoard = null; pwNew = false; await loadPathways();
    const w = hp.dataset.hivePw;
    if (w === "new") pwNew = true; else if (w) await pwOpenBoard(w); else if (!pwBoards.length) pwNew = true;
    render(); window.scrollTo({ top: 0 }); return;
  }
  const hf = t.closest?.("[data-hive-fp]");
  if (hf) {
    view = "flight"; fpTab = "mine"; fpBoard = fpLibOpen = null; fpNew = false; await loadFlight();
    if (hf.dataset.hiveFp) await fpOpenBoard(hf.dataset.hiveFp); else fpNew = true;
    render(); window.scrollTo({ top: 0 }); return;
  }
  if (t.closest?.("[data-fb-req-toggle]")) { fbReqOpen = !fbReqOpen; fbPeople = null; render(); return; }
  const cp = t.closest?.("[data-fb-copy]");
  if (cp) {
    const link = location.origin + "/give/" + cp.dataset.fbCopy;
    try { await navigator.clipboard.writeText(link); showToast("Link copied."); }
    catch { const ta = document.createElement("textarea"); ta.value = link; document.body.append(ta); ta.select(); try { document.execCommand("copy"); showToast("Link copied."); } catch { showToast(link); } ta.remove(); }
    return;
  }
  const rm = t.closest?.("[data-fb-remind]");
  if (rm) {
    rm.disabled = true;
    try { const r = await api("/api/feedback/remind", { method: "POST", body: JSON.stringify({ id: rm.dataset.fbRemind }) }); showToast(r.sent ? "Reminder sent." : "Couldn't send: " + (r.reason || "email isn't set up") + ". Use “Copy link”."); await fbRefresh(); }
    catch (error) { showToast(error.message); rm.disabled = false; }
    return;
  }
  const cn = t.closest?.("[data-fb-cancel]");
  if (cn) {
    if (!cn.dataset.armed) { cn.dataset.armed = "1"; cn.textContent = "Click again to cancel"; return; }
    try { await api("/api/feedback/cancel", { method: "POST", body: JSON.stringify({ id: cn.dataset.fbCancel }) }); showToast("Request cancelled."); await fbRefresh(); }
    catch (error) { showToast(error.message); }
    return;
  }
  const dl = t.closest?.("[data-fb-delete]");
  if (dl) {
    if (!dl.dataset.armed) { dl.dataset.armed = "1"; dl.textContent = "Click again to delete for good"; return; }
    try { await api("/api/feedback/delete", { method: "POST", body: JSON.stringify({ id: dl.dataset.fbDelete }) }); showToast("Feedback deleted."); await fbRefresh(); }
    catch (error) { showToast(error.message); }
    return;
  }
  if (t.closest?.("[data-fb-sum]")) { await fbSummarise(""); return; }
  if (t.closest?.("[data-fb-print]")) { fbPrint(); return; }
  const fm = t.closest?.("[data-fb-member]");
  if (fm) { fbMember = fm.dataset.fbMember; fbPanelKey = ""; fbReqOpen = false; render(); return; }
  if (t.closest?.("[data-fb-back]")) { fbMember = ""; fbPanelKey = ""; fbReqOpen = false; fbOvTid = ""; render(); return; }
});

// ---- Hive Evaluation: where your time goes (corporate) ----
var evData = null, evKey = "", evLoading = false, evRunning = false, evDays = 90, evBusy = false, evArm = false;
var EV_LABELS = {
  reports: ["Your team", "Your direct reports"],
  peers: ["Your peers", "People who report to the same manager as you"],
  manager: ["Your manager", "The person you report to"],
  senior: ["Senior leaders", "People above your manager, or VP level and higher"],
  colleagues: ["Other colleagues", "Everyone else at the company"],
  external: ["Outside the company", "Customers, partners and anyone with a non-company address"]
};
var EV_ORDER = ["reports", "peers", "manager", "senior", "colleagues", "external"];
var EV_STAGES = { directory: "Reading the company directory", confirm: "Checking who is on your team", calendar: "Reading your calendar", mail: "Reading email headers", analysing: "Matching your time to your role map" };
function evSleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function evEnsure(b) {
  if (evKey === b.id || evLoading) return;
  evLoading = true; evKey = b.id; evData = null;
  api("/api/eval/status?boardId=" + encodeURIComponent(b.id))
    .then(d => { if (evKey === b.id) evData = d; })
    .catch(e => { evData = { error: e.message }; })
    .finally(() => { evLoading = false; render(); evResume(); });
}
function evResume() {
  const j = evData?.job;
  if (j && ["directory", "calendar", "mail", "analysing"].includes(j.status) && !evRunning && view === "evaluation") evRun();
}
async function evRun() {
  if (evRunning) return;
  evRunning = true;
  let fails = 0;
  try {
    while (view === "evaluation" && evData?.job && ["directory", "calendar", "mail", "analysing"].includes(evData.job.status)) {
      try {
        const r = await api("/api/eval/step", { method: "POST", body: "{}" });
        evData.job = r.job;
        fails = r.retry ? fails + 1 : 0;
        if (fails > 8) { evData.job = { ...evData.job, status: "error", error: "Google kept asking Hive to slow down. Please try again in a few minutes." }; break; }
        render();
        if (r.retry) await evSleep(3000);
      } catch (e) {
        fails++;
        if (fails > 5) { evData.job = { ...evData.job, status: "error", error: e.message }; break; }
        await evSleep(3000);
      }
    }
  } finally { evRunning = false; }
  if (evData?.job?.status === "done") {
    try { const d = await api("/api/eval/status?boardId=" + encodeURIComponent(evData.job.boardId)); evData = d; } catch { /* shown on reload */ }
  }
  render();
}
async function evInsight(feedback = "") {
  const b = board();
  try {
    const r = await api("/api/eval/insight", { method: "POST", body: JSON.stringify({ boardId: b.id, feedback }) });
    if (evData?.result) evData.result.insight = r.insight;
    showToast("Reading updated."); render(); return true;
  } catch (e) { showToast(e.message); return false; }
}
document.addEventListener("click", async (event) => {
  const el = event.target.closest?.("[data-ev]");
  if (!el || view !== "evaluation") return;
  const act = el.dataset.ev, b = board();
  if (!b || evBusy) return;
  evBusy = true;
  try {
    if (act === "connect") {
      const r = await api("/api/eval/connect?boardId=" + encodeURIComponent(b.id));
      location.href = r.url; return;
    }
    if (act === "run") {
      const r = await api("/api/eval/start", { method: "POST", body: JSON.stringify({ boardId: b.id, days: evDays }) });
      evData.job = r.job; evData.result = null; render(); evResume();
    }
    if (act === "confirm") {
      const r = await api("/api/eval/confirm", { method: "POST", body: JSON.stringify({ manager: document.getElementById("evManager")?.value || "" }) });
      evData.job = r.job; render(); evResume();
    }
    if (act === "again") { evData.job = null; evData.result = null; render(); }
    if (act === "disconnect") {
      if (!evArm) { evArm = true; render(); return; }
      await api("/api/eval/disconnect", { method: "POST", body: "{}" });
      evArm = false; evData = { configured: true, connected: false, googleEmail: "", job: null, result: null };
      showToast("Disconnected. Your Google access and results were deleted."); render();
    }
  } catch (e) { showToast(e.message); }
  finally { evBusy = false; }
});
document.addEventListener("change", (event) => {
  if (event.target?.id === "evDays") evDays = Number(event.target.value) || 90;
});
function evFmt(n) { return (Math.round(n * 10) / 10).toLocaleString(undefined, { maximumFractionDigits: 1 }); }
function evBar(pct) { return `<span class="ev-bar"><span class="ev-fill" data-style="width:${Math.max(0, Math.min(100, pct))}%"></span></span>`; }
function evResults(r) {
  const t = r.t, weeks = Math.max(1, r.days / 7), total = t.meetH || 0;
  const pct = h => total ? Math.round(h / total * 100) : 0;
  const stat = (n, l) => `<div class="ev-stat"><b>${esc(n)}</b><span>${esc(l)}</span></div>`;
  const rows = EV_ORDER.map(c => {
    const k = t.cats[c], [name, sub] = EV_LABELS[c];
    return `<tr><td><b>${esc(name)}</b><br><span class="hint">${esc(sub)}</span></td><td>${evBar(pct(k.meetH))}<span class="ev-num">${evFmt(k.meetH)} h · ${pct(k.meetH)}%</span></td><td>${evFmt(k.oneH)} h</td><td>${k.sent}</td><td>${k.recv}</td></tr>`;
  }).join("");
  const months = Object.keys(t.months).sort();
  const mrows = months.map(m => { const v = t.months[m]; return `<tr><td>${esc(m)}</td><td>${evFmt(v.meetH)} h</td>${EV_ORDER.map(c => `<td>${evFmt(v.c[c] || 0)}</td>`).join("")}<td>${v.sent}</td><td>${v.recv}</td></tr>`; }).join("");
  let heads = "";
  if (r.headers) {
    const mapped = r.titleHours?.mapped || 0, top = Math.max(1, ...r.headers.map(h => h.hours));
    heads = `<h3>Your calendar against your role map</h3><p class="hint">Hive matched your meeting and calendar-block titles to the headers of this role map (${evFmt(mapped)} of ${evFmt(r.titleHours?.total || 0)} calendar hours matched).</p><div class="team-table-wrap"><table class="team-table"><thead><tr><th>Header</th><th>Calendar time</th><th>Your average self-score</th></tr></thead><tbody>${r.headers.map(h => `<tr><td><b>${esc(h.title)}</b></td><td>${evBar(h.hours / top * 100)}<span class="ev-num">${evFmt(h.hours)} h</span></td><td>${h.avg == null ? "Not scored yet" : esc(h.avg) + " / 5"}</td></tr>`).join("")}</tbody></table></div>`;
  } else heads = `<p class="hint">Hive couldn't match your calendar to the headers this time, so that comparison is left out.</p>`;
  const i = r.insight;
  const insight = i
    ? `<div class="ev-insight"><h3>${esc(i.headline)}</h3><ul>${i.observations.map(o => `<li>${esc(o)}</li>`).join("")}</ul><h4>Questions to reflect on</h4><ul>${i.questions.map(o => `<li>${esc(o)}</li>`).join("")}</ul></div>${fbBox("evi", "✨ Update", "e.g. focus on how much time I spend with my team")}`
    : `<div class="actions"><button type="button" class="btn primary" data-fb-go="evi">✨ Read this picture for me</button><span class="hint">Hive suggests what stands out and what to reflect on.</span></div>`;
  const c = r.context || {};
  return `
    <p class="hint">${esc(new Date(r.from).toLocaleDateString())} to ${esc(new Date(r.to).toLocaleDateString())}${c.manager ? ` · reporting to ${esc(c.manager.name || c.manager.email)}` : ""}${c.found ? "" : " · you weren't found in the company directory"}</p>
    <div class="ev-stats">${stat(evFmt(total) + " h", "in meetings with others")}${stat(evFmt(total / weeks) + " h", "meetings per week")}${stat(evFmt(t.soloH) + " h", "booked on your own")}${stat(t.sent, "emails you sent")}${stat(t.recv, "emails you received")}</div>
    <h3>Who your time was with</h3>
    <div class="team-table-wrap"><table class="team-table ev-table"><thead><tr><th>Group</th><th>Meeting time</th><th>One-to-one</th><th>Emails sent to</th><th>Emails received from</th></tr></thead><tbody>${rows}</tbody></table></div>
    <p class="hint">A meeting with people from several groups counts in each, so the groups add up to more than the total. Meetings of 25 or more people (${evFmt(t.largeH)} h) are left out of the groups. Emails are counted, not timed; newsletters, notifications and mailing lists are ignored.${r.coverage.capped ? ` Very busy mailbox: Hive read the most recent ${r.coverage.sent} sent and ${r.coverage.inbox} received emails.` : ""}</p>
    ${mrows ? `<h3>Month by month</h3><div class="team-table-wrap"><table class="team-table"><thead><tr><th>Month</th><th>Meetings</th>${EV_ORDER.map(k => `<th>${esc(EV_LABELS[k][0])}</th>`).join("")}<th>Sent</th><th>Received</th></tr></thead><tbody>${mrows}</tbody></table></div>` : ""}
    ${heads}
    <h3>What stands out</h3>${insight}`;
}
function evaluationView(b) {
  const head = `<section class="detail ev"><div class="section-head"><div><p class="eyebrow">Hive Evaluation</p><h2>Where does your time actually go?</h2><p class="hint">Compare your calendar and email with the role map you built for ${esc(b.role)}.</p></div></div>`;
  if (!features?.corporate) return lockedPage("Hive Evaluation", "Hive Evaluation is part of the corporate plan.");
  evEnsure(b);
  const d = evData;
  if (!d) return `${head}<p class="hint">Loading…</p></section>`;
  if (d.error) return `${head}<p class="empty">${esc(d.error)}</p></section>`;
  if (!d.configured) return `${head}<p class="empty">Hive Evaluation isn’t set up for your organisation yet. An administrator needs to add the Google connection first.</p></section>`;
  const j = d.job;
  if (j && ["directory", "calendar", "mail", "analysing"].includes(j.status)) {
    const detail = j.status === "directory" ? `${j.people.toLocaleString()} people so far` : j.status === "calendar" ? `${j.events.toLocaleString()} meetings so far` : j.status === "mail" ? `${j.sent.toLocaleString()} sent and ${j.inbox.toLocaleString()} received emails so far` : "";
    return `${head}<div class="ev-progress" role="status"><b>${esc(EV_STAGES[j.status])}…</b><div class="ev-track"><span class="ev-fill" data-style="width:${j.pct}%"></span></div><p class="hint">${esc(detail)} Keep this page open. If you leave, Hive picks up where it stopped when you come back.</p></div></section>`;
  }
  if (j && j.status === "confirm") {
    const c = j.confirm || {};
    return `${head}<div class="ev-confirm"><h3>Is this you?</h3><p>${c.found ? `<b>${esc(c.meName)}</b>${c.meTitle ? ` · ${esc(c.meTitle)}` : ""}` : "Hive couldn’t find you in the company directory."}</p>
      <p class="hint">Hive found ${c.reports} direct report${c.reports === 1 ? "" : "s"}, ${c.peers} peer${c.peers === 1 ? "" : "s"} and ${c.senior} senior leader${c.senior === 1 ? "" : "s"} (from ${c.directory.toLocaleString()} people).${c.hasManagerData ? "" : " The directory doesn’t seem to list managers, so team and peer groups may be empty unless you enter your manager below."}</p>
      <label class="label" for="evManager">Your manager’s work email</label><input class="text" id="evManager" type="email" value="${esc(c.manager?.email || "")}" placeholder="manager@company.com">
      <p class="hint">${c.manager ? `Hive thinks your manager is ${esc(c.manager.name || c.manager.email)}${c.manager.title ? ` (${esc(c.manager.title)})` : ""}. Correct it if that’s wrong; peers are everyone with the same manager.` : "Without a manager, Hive can’t tell your peers or who is senior to you."}</p>
      <div class="actions"><button type="button" class="btn primary" data-ev="confirm">Looks right, read my calendar and email</button></div></div></section>`;
  }
  const err = j && j.status === "error" ? `<p class="empty">${esc(j.error || "Something went wrong.")}</p>` : "";
  const disc = `<div class="actions"><button type="button" class="btn ${evArm ? "danger" : ""}" data-ev="disconnect">${evArm ? "Yes, disconnect and delete everything" : "Disconnect Google and delete my results"}</button>${evArm ? `<span class="hint">This revokes Hive’s access and removes your saved results.</span>` : ""}</div>`;
  if (!d.connected) {
    return `${head}${err}<div class="ev-explain"><h3>Connect your Google account</h3>
      <ul><li>Hive reads <b>who</b> you emailed and met with, and <b>when</b> — never the subject or text of an email, or attachments.</li><li>It reads the titles and times of your calendar events to match them to your role map.</li><li>It uses the company directory to tell your manager, team, peers and senior leaders from everyone else.</li><li>Only totals are saved. Nothing is shared with your manager or company. You can disconnect any time and everything is deleted.</li></ul>
      <label class="label" for="evDays">Look back</label><select class="select" id="evDays"><option value="30" ${evDays === 30 ? "selected" : ""}>1 month</option><option value="90" ${evDays === 90 ? "selected" : ""}>3 months</option><option value="180" ${evDays === 180 ? "selected" : ""}>6 months</option></select>
      <div class="actions"><button type="button" class="btn primary" data-ev="connect">Connect Google</button><span class="hint">You’ll be asked to allow calendar, email headers and directory access. Please leave all three ticked.</span></div></div></section>`;
  }
  const res = d.result;
  if (res) {
    return `${head}${err}${evResults(res)}<div class="actions"><button type="button" class="btn" data-ev="again">Run it again</button></div>${disc}</section>`;
  }
  return `${head}${err}<div class="ev-explain"><p>Connected as <b>${esc(d.googleEmail)}</b>.</p>
    <label class="label" for="evDays">Look back</label><select class="select" id="evDays"><option value="30" ${evDays === 30 ? "selected" : ""}>1 month</option><option value="90" ${evDays === 90 ? "selected" : ""}>3 months</option><option value="180" ${evDays === 180 ? "selected" : ""}>6 months</option></select>
    <p class="hint">A busy mailbox can take a few minutes. Keep this page open while it runs.</p>
    <div class="actions"><button type="button" class="btn primary" data-ev="run">Run my evaluation</button></div></div>${disc}</section>`;
}

// ---- Invite people to create a Hive profile ----
var invLink = null, inviteRef = "", invData = null, invLoading = false, invText = "", invNote = "", invBusy = false, invResults = null, inviteInfo = null;
function invEnsure() {
  if (invData || invLoading) return;
  invLoading = true;
  Promise.all([api("/api/invites"), api("/api/invites/link").catch(() => null)]).then(([d, l]) => { invData = d; invLink = l; }).catch(e => { invData = { error: e.message, invites: [] }; }).finally(() => { invLoading = false; if (view === "invite") render(); });
}
function invParse(text) {
  const out = [], seen = new Set();
  for (const part of String(text || "").split(/[\n,;]+/)) {
    const raw = part.trim();
    if (!raw) continue;
    const m = raw.match(/^(.*?)<\s*([^<>\s]+)\s*>$/);
    const email = (m ? m[2] : raw).trim().toLowerCase(), name = m ? m[1].replace(/["']/g, "").trim() : "";
    if (seen.has(email)) continue;
    seen.add(email); out.push({ email, name });
  }
  return out.slice(0, 10);
}
function invitePanel() {
  invEnsure();
  const d = invData;
  const rows = (d?.invites || []).map(i => `<div class="inv-row"><span class="inv-who"><b>${esc(i.name || i.email)}</b>${i.name ? `<small>${esc(i.email)}</small>` : ""}<small>${i.offer ? "Role Map: " + esc(i.offer) + " · " : ""}Invited ${esc(timeAgo(i.invitedAt))}${i.status === "waiting" && i.sends > 1 ? ` · reminded ${esc(timeAgo(i.lastSentAt))}` : ""}</small></span><span class="pill ${i.status === "joined" ? "ok" : "wait"}">${i.status === "joined" ? "Joined" : "Waiting"}</span>${i.status === "waiting" ? `<button type="button" class="btn small" data-inv="remind" data-id="${esc(i.id)}">Remind</button><button type="button" class="btn small" data-inv="cancel" data-id="${esc(i.id)}">Remove</button>` : ""}</div>`).join("");
  const res = invResults ? `<ul class="inv-results">${invResults.map(r => `<li class="${r.status === "skipped" ? "bad" : "ok"}"><b>${esc(r.email)}</b> · ${esc(r.message)}${r.url ? ` <button type="button" class="btn small" data-inv="copy" data-url="${esc(r.url)}">Copy link</button>` : ""}</li>`).join("")}</ul>` : "";
  return `<section class="detail inv"><h3>Invite by email</h3><p class="hint">Send a colleague or friend an email inviting them to create their own free Hive profile. Their role maps and scores stay private to them.</p>
    <label class="label" for="invEmails">Email addresses</label><textarea class="text" id="invEmails" rows="3" maxlength="1200" placeholder="One per line, or separated by commas. Up to 10 at a time.">${esc(invText)}</textarea>
    <label class="label" for="invNote">A short note (optional)</label><textarea class="text" id="invNote" rows="2" maxlength="400" placeholder="Why you think Hive would help them">${esc(invNote)}</textarea>
    ${invOfferMarkup()}
    <div class="actions"><button type="button" class="btn primary" data-inv="send">Send invitations</button><span class="hint">Emails come from Hive and replies reach you.</span></div>${res}${linkPanel()}
    ${d?.error ? `<p class="empty">${esc(d.error)}</p>` : rows ? `<h3>Your invitations</h3><div class="inv-list">${rows}</div>` : ""}</section>`;
}
function linkPanel() {
  const l = invLink;
  if (!l) return "";
  const body = l.active
    ? `<p class="hint">Anyone with this link can create a Hive profile. Share it in a message, chat or document.</p><input class="text inv-link" type="text" readonly value="${esc(l.url)}" aria-label="Your registration link"><div class="actions"><button type="button" class="btn primary" data-inv="copy" data-url="${esc(l.url)}">Copy link</button><button type="button" class="btn" data-inv="linkreset">Make a new link</button><button type="button" class="btn" data-inv="linkoff">Turn off</button></div><p class="hint">${l.joined ? plural(l.joined, "person") + " joined through your link." : "Nobody has joined through your link yet."} A new link stops the old one working.</p>`
    : `<p class="hint">Create a link that anyone can use to register for Hive, to share in a message, chat or document. You can turn it off at any time.${l.joined ? " " + plural(l.joined, "person") + " joined through your last link." : ""}</p><div class="actions"><button type="button" class="btn primary" data-inv="linkcreate">Create a link</button></div>`;
  return `<h3>Or share a link</h3>${body}`;
}
function inviteHeader() {
  return `<header class="top hub-top"><div><button type="button" class="back" data-section="mine">← My Hive</button><div class="eyebrow">My Hive</div><h1 class="title">Invite people to Hive</h1><p class="sub">Invite colleagues or friends to create their own free profile, and see who has joined.</p></div></header>`;
}
function inviteBanner() {
  return `<section class="detail give-banner"><h2>${inviteInfo?.inviterName ? esc(inviteInfo.inviterName) + " has invited you to Hive" : "You've been invited to Hive"}</h2><p>Hive helps you understand your role, assess yourself honestly and plan how to grow. Create your free profile to get started. It takes about a minute.</p></section>`;
}
document.addEventListener("input", (event) => {
  if (event.target?.id === "invEmails") invText = event.target.value;
  else if (event.target?.id === "invNote") invNote = event.target.value;
});
document.addEventListener("click", async (event) => {
  const el = event.target.closest?.("[data-inv]");
  if (!el || invBusy) return;
  const act = el.dataset.inv;
  if (act === "copy") {
    const url = el.dataset.url || "";
    try { await navigator.clipboard.writeText(url); showToast("Link copied."); } catch { showToast(url); }
    return;
  }
  invBusy = true;
  try {
    if (act === "send") {
      const people = invParse(invText);
      if (!people.length) { showToast("Add at least one email address."); return; }
      const mine = state.boards.filter(x => !x.assignedTeam && x.groups?.length);
      let offer = null;
      if (invOffer.kind === "share") offer = { kind: "share", boardId: invOffer.boardId || mine[0]?.id || "" };
      else if (invOffer.kind === "create") { if (invOffer.role.trim().length < 3) { showToast("Give the job title for the role map you want to create."); return; } offer = { kind: "create", role: invOffer.role.trim() }; }
      const r = await api("/api/invites/send", { method: "POST", body: JSON.stringify({ people, note: invNote, offer }) });
      if (r.results.some(x => x.status !== "skipped")) invOffer = { kind: "", boardId: "", role: "" };
      invResults = r.results; invData = r.list;
      invText = r.results.filter(x => x.status === "skipped").map(x => x.email).join("\n");
      const n = r.results.filter(x => x.status === "sent").length;
      showToast(n ? `${plural(n, "invitation")} sent.` : "Nothing was sent. See the notes below.");
      render();
    } else if (act === "remind") {
      const r = await api("/api/invites/remind", { method: "POST", body: JSON.stringify({ id: el.dataset.id }) });
      invData = r.list; showToast(r.message); if (r.url) { try { await navigator.clipboard.writeText(r.url); showToast(r.message + " The link was copied instead."); } catch { /* shown above */ } }
      render();
    } else if (act === "linkcreate" || act === "linkreset" || act === "linkoff") {
      const r = await api("/api/invites/link", { method: "POST", body: JSON.stringify({ action: act === "linkcreate" ? "create" : act === "linkreset" ? "reset" : "off" }) });
      invLink = r.link; showToast(act === "linkoff" ? "Link turned off." : "Link ready."); render();
    } else if (act === "cancel") {
      const r = await api("/api/invites/cancel", { method: "POST", body: JSON.stringify({ id: el.dataset.id }) });
      invData = r.list; render();
    }
  } catch (error) { showToast(error.message); }
  finally { invBusy = false; }
});

// ---- Mobile: keep the active tab in view when a screen is redrawn ----
var mobileMQ = window.matchMedia("(max-width: 720px)"), mobileTick = 0;
function mobileCenter() {
  if (!mobileMQ.matches) return;
  document.querySelectorAll(".tabs .tab.active, .mainnav .navlink.active").forEach(el => {
    const p = el.parentElement;
    if (p && p.scrollWidth > p.clientWidth + 2) p.scrollLeft = el.offsetLeft - (p.clientWidth - el.offsetWidth) / 2;
  });
}
new MutationObserver(() => { cancelAnimationFrame(mobileTick); mobileTick = requestAnimationFrame(mobileCenter); }).observe(root, { childList: true });

// ---- Pathways: the conditions that have to be true for a future ambition ----
var pwBoards = [], pwLoaded = false, pwBoard = null, pwNew = false, pwArm = "";
var PW_TRY = ["Become a CEO", "Become a parent", "Buy a first home", "Run a marathon", "Change careers"];
var PW_ICON = { none: "○", progress: "◐", done: "●" };
var PW_NEXT = { none: "progress", progress: "done", done: "none" };
var PW_LABEL = { none: "Not started", progress: "In progress", done: "In place" };
async function loadPathways() {
  pwLoaded = false;
  try { pwBoards = (await api("/api/pathways")).boards || []; }
  catch (error) { showToast(error.message); }
  pwLoaded = true;
}
async function pwOpenBoard(id) {
  try { pwBoard = (await api("/api/pathways/" + encodeURIComponent(id))).board; return true; }
  catch (error) { showToast(error.message); pwBoard = null; return false; }
}
function pwPath() { return pwBoard ? "/" + encodeURIComponent(pwBoard.id) : ""; }
function pwAll(b) {
  return [...b.foundations, ...b.before.flatMap(s => s.conditions), ...b.after.flatMap(s => s.conditions), ...b.routes.flatMap(r => r.stages.flatMap(s => s.conditions))];
}
function pwPctOf(list) {
  if (!list.length) return 0;
  return Math.round(100 * list.reduce((n, c) => n + (c.status === "done" ? 1 : c.status === "progress" ? 0.5 : 0), 0) / list.length);
}
function pwRoutePct(b, r) {
  return pwPctOf([...b.foundations, ...b.before.flatMap(s => s.conditions), ...b.after.flatMap(s => s.conditions), ...r.stages.flatMap(s => s.conditions)]);
}
function pwFindStage(b, id) {
  return [...b.before, ...b.after, ...b.routes.flatMap(r => r.stages)].find(s => s.id === id) || null;
}
function pwHeader() {
  return `<header class="top"><div><div class="eyebrow">Pathways</div><h1 class="title">Set up the conditions for what you want to become</h1><p class="sub">Name a significant ambition, such as becoming a CEO or a parent. Hive finds the different routes to it, then breaks each into stages and the conditions that need to be true, in the right order. Mark where you are today and see what to build next.</p><div class="fp-brand"><div class="fp-tag">Big ambitions are built from <b>conditions</b>.</div><p>Start with what has to be true. Then take each stage into a Flight Path to think it through in depth.</p></div></div></header>`;
}
function pwChip(c) {
  return `<button type="button" class="pw-c pw-s-${c.status}" data-pw-cond="${esc(c.id)}" title="${esc(PW_LABEL[c.status])}. Click to change."><span class="pw-ic" aria-hidden="true">${PW_ICON[c.status]}</span><span>${esc(c.text)}</span><span class="pw-sr">${esc(PW_LABEL[c.status])}</span></button>`;
}
function pwStageCard(s) {
  const done = s.conditions.filter(c => c.status === "done").length;
  return `<div class="pw-stage"><h4>${esc(s.name)}</h4><div class="pw-count">${done} of ${s.conditions.length} in place</div>${s.conditions.map(pwChip).join("")}<button type="button" class="linklike pw-plan" data-pw-plan="${esc(s.id)}">${s.flightId ? "Open its Flight Path ↗" : "Plan this in Flight Path ↗"}</button></div>`;
}
function pwRow(stages) {
  const steps = [...new Set(stages.map(s => s.step))].sort((a, b) => a - b);
  return `<div class="pw-row">${steps.map((st, i) => {
    const col = stages.filter(s => s.step === st);
    return `${i ? `<span class="pw-arrow" aria-hidden="true">→</span>` : ""}<div class="pw-col">${col.length > 1 ? `<span class="pw-any">${col.length} stages, any order</span>` : ""}${col.map(pwStageCard).join("")}</div>`;
  }).join("")}</div>`;
}
function pwBoardView() {
  const b = pwBoard;
  const routes = b.routes.map((r, i) => `<section class="detail pw-route pw-r${i % 4}"><div class="pw-rhead"><div><h3>${esc(r.name)}</h3>${r.summary ? `<p class="hint">${esc(r.summary)}</p>` : ""}</div><div class="pw-pct"><b>${pwRoutePct(b, r)}%</b><small>in place</small></div></div>${pwRow(r.stages)}</section>`).join("");
  const split = b.routes.length > 1;
  return `<div class="fp-bar"><button type="button" class="btn" data-pw-back="1">← My pathways</button></div>
<section class="detail fp-head"><input class="text fp-title" data-pw-title="1" maxlength="80" value="${esc(b.title)}" aria-label="Pathway title" placeholder="Name this pathway">
<p class="pw-amb">Ambition: <b>${esc(b.ambition)}</b>${b.context ? ` · <span class="hint">${esc(b.context)}</span>` : ""}</p>
${b.summary ? `<p>${esc(b.summary)}</p>` : ""}
<p class="hint">Click a condition to move it from ○ not started, to ◐ in progress, to ● in place. Stages in the same column can be done in any order. Pathways are private to you.</p>
<div class="pw-ready">${b.routes.map((r, i) => `<span class="pw-rd pw-r${i % 4}"><b>${esc(r.name)}</b> ${pwRoutePct(b, r)}%</span>`).join("")}</div>
<div class="actions"><button type="button" class="btn" data-pw-print="1">🖨 Print / PDF</button><button type="button" class="btn danger" data-pw-del="1">${pwArm === "del" ? "Click again to delete" : "Delete"}</button></div></section>
${fbBox("pw", "✨ Update the pathway", "e.g. Add a route through acquisition, split finances into two stages, make the conditions more specific")}
<section class="detail pw-found"><h3>Foundations <small>true whichever route you take</small></h3><div class="pw-grid">${b.foundations.map(pwChip).join("")}</div></section>
${b.before.length ? `<section class="detail pw-route"><div class="pw-rhead"><div><h3>Where every route starts</h3></div></div>${pwRow(b.before)}</section>` : ""}
${split ? `<p class="pw-split">Then choose a route ⤵</p>` : ""}
${routes}
${b.after.length ? `<p class="pw-split">${split ? "The routes come together ⤵" : "Then ⤵"}</p><section class="detail pw-route"><div class="pw-rhead"><div><h3>${split ? "Where the routes meet" : "Finally"}</h3></div></div>${pwRow(b.after)}</section>` : ""}`;
}
function pwNewForm() {
  return `<form class="detail fp-new" data-pw-form="1"><h2>What do you want to become or achieve?</h2>
<p class="hint">Something significant that needs the right conditions to be true. Hive finds the routes to it and sets out what each needs, in order.</p>
<label class="label">Your ambition<input class="text" name="ambition" maxlength="120" placeholder="e.g. Become a CEO" required></label>
<div class="fp-tries">${PW_TRY.map(t => `<button type="button" class="fp-chip" data-pw-try="${esc(t)}">${esc(t)}</button>`).join("")}</div>
<label class="label">Where are you starting from? Anything Hive should know? (optional)<textarea class="text" name="context" rows="2" maxlength="400" placeholder="e.g. Ten years in marketing, now a director, in my late thirties"></textarea></label>
<div class="actions"><button type="submit" class="btn primary">✨ Map my pathway</button>${pwBoards.length ? `<button type="button" class="btn" data-pw-cancel="1">Cancel</button>` : ""}</div></form>`;
}
function pwListView() {
  const showNew = pwNew || !pwBoards.length;
  const cards = pwBoards.map(b => `<article class="group-card fp-card"><div class="eyebrow">Pathway</div><h3>${esc(b.title || "Untitled")}</h3>${b.routes.map(r => `<p class="pw-mini"><span>${esc(r.name)}</span><b>${r.pct}%</b></p>`).join("")}<p class="hint">${esc(timeAgo(b.updatedAt))}</p><div class="actions"><button type="button" class="btn primary" data-pw-open="${esc(b.id)}">Open</button></div></article>`).join("");
  return `${showNew ? pwNewForm() : ""}<section><div class="section-head"><div><h2>My pathways</h2><p class="hint">Your ambitions, each broken into routes, stages and conditions. Private to you.</p></div>${showNew ? "" : `<div class="actions"><button type="button" class="btn primary" data-pw-new="1">＋ New pathway</button></div>`}</div>${pwBoards.length ? `<div class="group-grid">${cards}</div>` : `<p class="hint">Nothing here yet. Describe an ambition above to begin.</p>`}</section>`;
}
function pathwaysView() {
  if (!pwLoaded) return `<div class="empty">Loading…</div>`;
  return pwBoard ? pwBoardView() : pwListView();
}
async function pwRevise(text) {
  if (!pwBoard) return false;
  try {
    const r = await api("/api/pathways/revise", { method: "POST", body: JSON.stringify({ id: pwBoard.id, feedback: text }) });
    pwBoard = r.board; render(); showToast("Pathway updated. Your progress on unchanged conditions is kept.");
    return true;
  } catch (error) { showToast(error.message); return false; }
}
function pwPrint(b) {
  const list = cs => `<ul class="pw-pl">${cs.map(c => `<li>${PW_ICON[c.status]} ${esc(c.text)}</li>`).join("")}</ul>`;
  const grid = stages => `<div class="pw-pgrid">${stages.map(s => `<div class="pw-pst"><h4>${esc(s.name)} <small>step ${s.step}</small></h4>${list(s.conditions)}</div>`).join("")}</div>`;
  const html = `<section class="pr-sec pr-first"><div class="pr-head"><div class="pr-eyebrow">Hive · Pathways</div><h1>${esc(b.title)}</h1><p>Ambition: ${esc(b.ambition)} · ○ not started · ◐ in progress · ● in place · stages with the same step number can be done in any order</p></div>
<h2>Foundations <small>true whichever route you take</small></h2>${list(b.foundations)}
${b.before.length ? `<h2>Where every route starts</h2>${grid(b.before)}` : ""}
${b.routes.map(r => `<h2>${esc(r.name)} <small>${pwRoutePct(b, r)}% in place</small></h2>${r.summary ? `<p>${esc(r.summary)}</p>` : ""}${grid(r.stages)}`).join("")}
${b.after.length ? `<h2>${b.routes.length > 1 ? "Where the routes meet" : "Finally"}</h2>${grid(b.after)}` : ""}</section>`;
  document.getElementById("printRoot")?.remove();
  const el = document.createElement("div"); el.id = "printRoot"; el.innerHTML = html; document.body.append(el);
  const oldTitle = document.title; document.title = `Pathways - ${b.title || "Hive"}`;
  document.body.classList.add("printing");
  const done = () => { document.body.classList.remove("printing"); el.remove(); document.title = oldTitle; window.removeEventListener("afterprint", done); };
  window.addEventListener("afterprint", done);
  setTimeout(() => window.print(), 300);
}
document.addEventListener("click", async event => {
  const el = event.target.closest?.("[data-fp-topw]");
  if (!el) return;
  await fpSaveNow();
  view = "pathways"; pwNew = false; pwBoard = null; await loadPathways(); await pwOpenBoard(el.dataset.fpTopw);
  render(); syncUrl(); window.scrollTo({ top: 0 });
});
document.addEventListener("submit", async event => {
  const form = event.target.closest?.("[data-pw-form]");
  if (!form) return;
  event.preventDefault();
  const f = new FormData(form);
  const ambition = String(f.get("ambition") || "").trim();
  if (ambition.length < 3) { showToast("Say what you want to become or achieve, in a few words."); return; }
  try {
    const r = await api("/api/pathways/generate", { method: "POST", body: JSON.stringify({ ambition, context: f.get("context") || "" }) });
    pwBoard = r.board; pwNew = false; pwArm = "";
    await loadPathways(); render(); syncUrl(); window.scrollTo({ top: 0 });
  } catch (error) { showToast(error.message); }
});
document.addEventListener("change", async event => {
  const el = event.target;
  if (view !== "pathways" || !pwBoard || !el.matches?.("[data-pw-title]")) return;
  const title = el.value.trim();
  if (!title) { el.value = pwBoard.title; return; }
  try { await api("/api/pathways/rename", { method: "POST", body: JSON.stringify({ id: pwBoard.id, title }) }); pwBoard.title = title; showToast("Saved."); }
  catch (error) { showToast(error.message); el.value = pwBoard.title; }
});
document.addEventListener("click", async event => {
  if (view !== "pathways") return;
  const q = sel => event.target.closest?.(sel);
  let el;
  if ((el = q("[data-pw-try]"))) { const i = document.querySelector("[data-pw-form] [name=ambition]"); if (i) { i.value = el.dataset.pwTry; i.focus(); } return; }
  if (q("[data-pw-new]")) { pwNew = true; render(); window.scrollTo({ top: 0 }); return; }
  if (q("[data-pw-cancel]")) { pwNew = false; render(); return; }
  if ((el = q("[data-pw-open]"))) { if (await pwOpenBoard(el.dataset.pwOpen)) { pwArm = ""; render(); syncUrl(); window.scrollTo({ top: 0 }); } return; }
  if (q("[data-pw-back]")) { pwBoard = null; pwArm = ""; await loadPathways(); render(); syncUrl(); window.scrollTo({ top: 0 }); return; }
  if (q("[data-pw-print]") && pwBoard) { pwPrint(pwBoard); return; }
  if (q("[data-pw-del]") && pwBoard) {
    if (pwArm !== "del") { pwArm = "del"; render(); return; }
    try { await api("/api/pathways/delete", { method: "POST", body: JSON.stringify({ id: pwBoard.id }) }); pwBoard = null; pwArm = ""; await loadPathways(); render(); syncUrl(); showToast("Pathway deleted."); }
    catch (error) { showToast(error.message); }
    return;
  }
  if ((el = q("[data-pw-cond]")) && pwBoard) {
    const c = pwAll(pwBoard).find(x => x.id === el.dataset.pwCond);
    if (!c) return;
    c.status = PW_NEXT[c.status];
    const y = window.scrollY; render(); window.scrollTo(0, y);
    try { await api("/api/pathways/status", { method: "POST", body: JSON.stringify({ id: pwBoard.id, cond: c.id, status: c.status }) }); }
    catch (error) { showToast(error.message); await pwOpenBoard(pwBoard.id); render(); }
    return;
  }
  if ((el = q("[data-pw-plan]")) && pwBoard) {
    const s = pwFindStage(pwBoard, el.dataset.pwPlan);
    if (!s) return;
    if (s.flightId) {
      if (await fpOpenBoard(s.flightId)) { view = "flight"; fpTab = "mine"; fpNew = false; fpLibOpen = null; render(); syncUrl(); window.scrollTo({ top: 0 }); fpGrow(); return; }
      s.flightId = "";
    }
    try {
      const r = await api("/api/flight/generate", { method: "POST", body: JSON.stringify({ pathway: { id: pwBoard.id, stageId: s.id }, statement: (s.name + ": " + pwBoard.ambition).slice(0, 120), context: ("Conditions to establish: " + s.conditions.map(c => c.text).join("; ")).slice(0, 300), mode: "life", kind: "challenge" }) });
      s.flightId = r.board.id;
      view = "flight"; fpTab = "mine"; fpBoard = fpMerge(r.board); fpNew = false; fpLibOpen = null; fpSug = null; fpArm = ""; fpDirty = false;
      await loadFlight(); render(); syncUrl(); window.scrollTo({ top: 0 }); fpGrow();
      showToast("Flight Path board created for this stage.");
    } catch (error) { showToast(error.message); }
    return;
  }
});


// ---- Offers: a Role Map an inviter has set up for a new member ----
var offers = [], invOffer = { kind: "", boardId: "", role: "" };
function invOfferMarkup() {
  const mine = state.boards.filter(x => !x.assignedTeam && x.groups?.length);
  const boardId = invOffer.boardId || mine[0]?.id || "";
  return `<fieldset class="inv-offer"><legend>Start them with a Role Map (optional)</legend>
<label class="check"><input type="radio" name="invOfferKind" data-inv-offer="kind" value="" ${invOffer.kind === "" ? "checked" : ""}> No, just invite them</label>
${mine.length ? `<label class="check"><input type="radio" name="invOfferKind" data-inv-offer="kind" value="share" ${invOffer.kind === "share" ? "checked" : ""}> Share one of my Role Maps <select class="text" data-inv-offer="board" aria-label="Role Map to share">${mine.map(x => `<option value="${esc(x.id)}" ${x.id === boardId ? "selected" : ""}>${esc(x.role || "Untitled")}</option>`).join("")}</select></label>` : ""}
<label class="check"><input type="radio" name="invOfferKind" data-inv-offer="kind" value="create" ${invOffer.kind === "create" ? "checked" : ""}> Create one for them <input class="text" type="text" maxlength="80" data-inv-offer="role" placeholder="Job title, e.g. Partner Manager" value="${esc(invOffer.role)}"></label>
<p class="hint">It is waiting for them the first time they sign in, and they choose whether to add it. A shared map is a fresh copy of your headers and focus areas, with none of your scores or notes.</p></fieldset>`;
}
function offerBanner() {
  if (!offers?.length) return "";
  return offers.map(o => {
    const sh = o.offer.kind === "share", n = sh ? o.offer.snapshot.groups.reduce((t, g) => t + g.areas.length, 0) : 0;
    return `<section class="detail give-banner offer-banner"><h2>${esc(o.inviterName || "Someone")} ${o.offer.direct ? "has shared a Role Map with you" : "has set up a Role Map for you"}</h2><p><b>${esc(o.offer.role)}</b>${sh ? ` · ${plural(o.offer.snapshot.groups.length, "header")}, ${plural(n, "focus area")}` : " · Hive will build it for you"}. Add it to start mapping the role and scoring yourself.</p>${o.offer.note ? `<p class="hint">“${esc(o.offer.note)}”</p>` : ""}<div class="actions"><button type="button" class="btn primary" data-offer-take="${esc(o.id)}">${sh ? "Add it to my Role Maps" : "Build it for me"}</button><button type="button" class="linklike" data-offer-dismiss="${esc(o.id)}">No thanks</button></div></section>`;
  }).join("");
}
document.addEventListener("change", event => {
  const el = event.target, k = el.dataset?.invOffer;
  if (k === undefined) return;
  if (k === "kind") invOffer.kind = el.value;
  else if (k === "board") { invOffer.boardId = el.value; invOffer.kind = "share"; }
  else return;
  render();
});
document.addEventListener("input", event => {
  const el = event.target;
  if (el.dataset?.invOffer !== "role") return;
  invOffer.role = el.value;
  if (invOffer.kind !== "create") { invOffer.kind = "create"; const r = document.querySelector('[data-inv-offer="kind"][value="create"]'); if (r) r.checked = true; }
});
document.addEventListener("click", async event => {
  const take = event.target.closest?.("[data-offer-take]"), no = event.target.closest?.("[data-offer-dismiss]");
  if (!take && !no) return;
  const id = (take || no).dataset.offerTake || (take || no).dataset.offerDismiss;
  const o = offers.find(x => x.id === id);
  if (!o) return;
  if (take) {
    take.disabled = true;
    try {
      if (o.offer.kind === "share") {
        const sn = o.offer.snapshot;
        const src = { role: sn.role, groups: sn.groups.map(g => ({ title: g.title, activities: g.areas.map(t => ({ title: t })) })), loose: [], ...(sn.skills?.length ? { skills: { items: sn.skills } } : {}), ...(typeof sn.managesPeople === "boolean" ? { managesPeople: sn.managesPeople } : {}) };
        const copy = cloneBoard(src, sn.role);
        const result = await api("/api/state", { method: "PUT", body: JSON.stringify({ ...state, boards: [...state.boards, copy], selectedBoardId: copy.id, welcomeComplete: true }) });
        state = result.state;
      } else {
        await generateAndSaveBoard(o.offer.role, o.offer.context || "", o.offer.role);
        if (state.welcomeComplete === false) await finishWelcome(state.selectedBoardId);
      }
      try { await api("/api/invites/offer", { method: "POST", body: JSON.stringify({ id }) }); } catch { /* it will be offered again */ }
      offers = offers.filter(x => x.id !== id);
      view = "framework"; screen = "overview"; newFormOpen = false; hiveData = null;
      render(); window.scrollTo({ top: 0 }); showToast("Role Map added. Start by scoring yourself.");
    } catch (error) { take.disabled = false; showToast(error.message); }
    return;
  }
  try { await api("/api/invites/offer", { method: "POST", body: JSON.stringify({ id }) }); } catch (error) { showToast(error.message); return; }
  offers = offers.filter(x => x.id !== id); render();
});


// ---- Sending a private copy of a role map to a person ----
var personShareOpen = false, personShareText = "", personShareNote = "", personShareResults = null;
function personShareForm(b) {
  const res = personShareResults ? `<ul class="inv-results">${personShareResults.map(r => `<li class="${r.status === "skipped" ? "bad" : "ok"}"><b>${esc(r.email)}</b> · ${esc(r.message)}</li>`).join("")}</ul>` : "";
  return `<div class="detail inline-form person-share"><h3>Send a copy to a person</h3><p class="hint">This is private: only the people you name get it, and it does not go to the community. They receive a fresh copy of the headers and focus areas${b.skills?.items?.length ? " and Top skills" : ""}, with none of your scores or notes, and choose whether to add it. If they are not on Hive yet, tick the box below and we will invite them, with the Role Map waiting for them.</p>
<label class="label" for="psEmails">Their email address (up to 5, one per line)</label><textarea class="text" id="psEmails" rows="2" maxlength="600" placeholder="name@company.com">${esc(personShareText)}</textarea>
<label class="label" for="psNote">A short note (optional)</label><textarea class="text" id="psNote" rows="2" maxlength="300" placeholder="Why you are sharing it">${esc(personShareNote)}</textarea>
<label class="check"><input type="checkbox" id="psInvite" ${personShareInvite ? "checked" : ""}> Also invite anyone who isn't on Hive yet</label>
<div class="actions"><button type="button" class="btn primary" data-sendp-go>Send</button><button type="button" class="btn" data-sendp-close>Close</button></div>${res}</div>`;
}
document.addEventListener("input", event => {
  if (event.target?.id === "psEmails") personShareText = event.target.value;
  else if (event.target?.id === "psNote") personShareNote = event.target.value;
});
document.addEventListener("click", async event => {
  const t = event.target;
  if (t.closest?.("[data-sendp-toggle]")) { personShareOpen = !personShareOpen; personShareResults = null; render(); document.querySelector("#psEmails")?.focus(); return; }
  if (t.closest?.("[data-sendp-close]")) { personShareOpen = false; render(); return; }
  const go = t.closest?.("[data-sendp-go]");
  if (!go) return;
  const b = board(), people = invParse(personShareText);
  if (!b || !people.length) { showToast("Add at least one email address."); return; }
  go.disabled = true;
  try {
    const r = await api("/api/invites/share-board", { method: "POST", body: JSON.stringify({ boardId: b.id, people, note: personShareNote, invite: personShareInvite }) });
    personShareResults = r.results;
    personShareText = r.results.filter(x => x.status === "skipped").map(x => x.email).join("\n");
    const n = r.results.filter(x => x.status === "sent").length;
    if (n) { personShareNote = ""; showToast("Role Map sent to " + plural(n, "person", "people") + "."); }
    render();
  } catch (error) { go.disabled = false; showToast(error.message); }
});

// ---- Manager's Cloudflare review response, and the shareable feedback summary ----
var cfmRec = null, cfmKey = "", cfmLoading = false, cfmBusy = false, cfmTrack = "P", cfmLevel = "3";
function cfmQuery() { const b = fbScopeBody(); return `teamId=${encodeURIComponent(b.teamId)}&member=${encodeURIComponent(b.member)}${b.watch ? "&watch=1" : ""}`; }
async function cfmLoad() {
  if (cfmLoading) return;
  cfmLoading = true;
  const key = fbPanelKey;
  try {
    const r = await api(`/api/feedback/cf?${cfmQuery()}`);
    if (fbPanelKey === key) { cfmRec = r.record || null; cfmKey = key; if (cfmRec) { cfmTrack = cfmRec.track; cfmLevel = cfmRec.level; } }
  } catch (error) { cfmKey = key; cfmRec = null; }
  cfmLoading = false;
  render();
}
async function cfmGenerate(feedback = "") {
  if (cfmBusy) return false;
  cfmBusy = true; render();
  let ok = false;
  try {
    cfmRec = (await api("/api/feedback/cf/generate", { method: "POST", body: JSON.stringify({ ...fbScopeBody(), track: cfmTrack, level: cfmLevel, feedback }) })).record;
    cfmKey = fbPanelKey; showToast("Draft ready. Review and edit it before you use it."); ok = true;
  } catch (error) { showToast(error.message); }
  cfmBusy = false; render();
  return ok;
}
async function cfmSaveEdits() {
  if (!cfmRec) return;
  try { cfmRec = (await api("/api/feedback/cf/save", { method: "POST", body: JSON.stringify({ ...fbScopeBody(), report: cfmRec.report }) })).record; }
  catch (error) { showToast(error.message); }
}
function cfmSection(d) {
  if (d.role !== "manager" || !d.ready) return "";
  if (cfmKey !== fbPanelKey && !cfmLoading) cfmLoad();
  const first = esc(String(d.ownerName || "them").split(" ")[0]);
  if (!d.report.responders) return `<section class="detail cf-intro"><h2>Your Cloudflare review response</h2><p class="hint">Once there is at least one reply, or you have scored ${first}'s team review, Hive can draft your answers to the four Cloudflare review questions from everything together.</p></section>`;
  const levels = ["1", "2", "3", "4", "5", "6", "VP"].map(l => `<option value="${l}" ${cfmLevel === l ? "selected" : ""}>${l === "VP" ? "VP" : "Level " + l}</option>`).join("");
  const ready = cfmKey === fbPanelKey;
  const b = cfmRec?.basedOn;
  const stale = ready && cfmRec && b && b.replies !== d.report.responders ? `<p class="hint cf-warn">The views have changed since this draft was written. Use Regenerate to include them.</p>` : "";
  const used = `Using ${d.report.responders === 1 ? "1 view" : d.report.responders + " views"}${fbHasSelf(d) ? ", including their self-assessment" : ", without a self-assessment to compare"}${d.managerReview ? " and your team review" : ""}.`;
  const intro = `<section class="detail cf-intro"><h2>Your Cloudflare review response for ${first}</h2><p>Hive uses the same approach as the self-assessment summary. It reads ${first}'s self-assessment, the colleague feedback and your own review together, maps them to the Cloudflare Capabilities, and drafts <b>your</b> answers to the four review questions, written about ${first}. Where views disagree, it says so constructively. Edit every draft before you use it.</p><p class="hint">${esc(used)}</p>${stale}
  <div class="cf-controls"><div class="rfield"><label class="label" for="cfmTrack">Their track</label><select class="select" id="cfmTrack"><option value="P" ${cfmTrack === "P" ? "selected" : ""}>Professional (individual contributor)</option><option value="M" ${cfmTrack === "M" ? "selected" : ""}>Manager</option></select></div><div class="rfield"><label class="label" for="cfmLevel">Their level</label><select class="select" id="cfmLevel">${levels}</select></div><button class="btn primary" type="button" data-cfm-generate ${cfmBusy ? "disabled" : ""}>${cfmBusy ? "Writing the draft…" : cfmRec ? "Regenerate draft" : "Draft my response"}</button></div>${cfmBusy ? `<p class="hint">This can take up to a minute.</p>` : ""}</section>`;
  return intro + (ready ? (cfmRec ? cfResults(cfmRec, true) : "") : `<div class="empty">Loading…</div>`);
}
function cfmPrint() {
  const d = fbPanelData;
  if (!d || !cfmRec) return;
  const rep = cfmRec.report;
  const date = new Date().toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });
  const head = `<header class="pr-head"><div class="pr-brand">${hiveLogo()}<div><b>Hive</b><span>Understand the role. Assess yourself. Grow.</span></div></div><div class="pr-eyebrow">Manager response · Cloudflare review</div><h1>${esc(d.ownerName)}</h1><p>${esc(d.boardRole)} · ${esc(date)} · ${cfmRec.track === "M" ? "Manager track" : "Professional track"}, ${cfmRec.level === "VP" ? "VP" : "Level " + esc(cfmRec.level)}</p></header>`;
  const paras = t => String(t || "").split(/\n+/).filter(Boolean).map(x => `<p>${esc(x)}</p>`).join("");
  const cap = rep.capabilities.map(c => `<tr><td>${esc(c.name)}</td><td>${esc(CF_RATING_LABEL[c.rating] || c.rating)}</td><td>${esc(c.note)}</td></tr>`).join("");
  const qs = CF_QUESTIONS.map(([key, label, question]) => `<h3 class="pr-group">${esc(label)}</h3><p class="pr-note"><b>${esc(question)}</b></p>${paras(rep[key].answer)}`).join("");
  const html = `<section class="pr-sec pr-first">${head}<h3 class="pr-group">How their role maps to the level</h3>${paras(rep.levelMap)}<h3 class="pr-group">Cloudflare Capabilities snapshot</h3><table class="pr-table"><thead><tr><th>Capability</th><th>Rating</th><th>Comparison with their level</th></tr></thead><tbody>${cap}</tbody></table></section><section class="pr-sec">${qs}</section>`;
  fbPrintHtml(html, `${d.ownerName} - Manager response`);
}
function fbPrintHtml(html, title) {
  document.getElementById("printRoot")?.remove();
  const el = document.createElement("div"); el.id = "printRoot"; el.innerHTML = html; document.body.append(el);
  const oldTitle = document.title; document.title = title;
  document.body.classList.add("printing");
  const done = () => { document.body.classList.remove("printing"); el.remove(); document.title = oldTitle; window.removeEventListener("afterprint", done); };
  window.addEventListener("afterprint", done);
  showToast("In the print window, choose “Save as PDF”.");
  setTimeout(() => window.print(), 300);
}
function fbShareModel(d) {
  const r = d.report, s = d.summary;
  const rated = r.groups.flatMap(g => g.areas.filter(a => a.avg !== null));
  const sorted = [...rated].sort((a, b) => b.avg - a.avg);
  const avgOf = arr => arr.length ? arr.reduce((x, y) => x + y, 0) / arr.length : null;
  const headers = r.groups.map(g => ({
    title: g.title,
    self: avgOf(g.areas.map(a => a.self).filter(Boolean)),
    others: avgOf(g.areas.flatMap(a => a.scores.filter(x => !/ review$/.test(x.rel)).map(x => x.score))),
    manager: avgOf(g.areas.flatMap(a => a.scores.filter(x => x.rel === "Manager review" || x.rel === "Watcher review").map(x => x.score)))
  }));
  return {
    name: String(d.ownerName || "").trim(), role: d.boardRole, replies: r.responders, headers, summarised: !!s,
    hasSelf: fbHasSelf(d), hasMgr: headers.some(h => h.manager !== null),
    headline: s?.headline || "",
    strengths: s?.strengths?.length ? s.strengths : sorted.filter(a => a.avg >= 4).slice(0, 4).map(a => `${a.title} (${a.avg.toFixed(1)})`),
    development: s?.development?.length ? s.development : sorted.slice(-3).reverse().filter(a => a.avg < 4).map(a => `${a.title} (${a.avg.toFixed(1)})`),
    gaps: s?.gaps || [], questions: s?.questions || [],
    differ: fbDiffs(d, true).slice(0, 8).map(x => `${x.a.title}: ${x.tags.map(t => t.text).join("; ")}`)
  };
}
function fbShareText(m) {
  const f = n => n === null ? "-" : n.toFixed(1);
  const list = (t, a) => a.length ? `\n${t}\n${a.map(x => "- " + x).join("\n")}\n` : "";
  return `Feedback summary: ${m.name}${m.role ? " (" + m.role + ")" : ""}\n${m.replies} view${m.replies === 1 ? "" : "s"}, scored 1 (developing) to 5 (expert). Individual comments and reviewer names are not included.\n${m.headline ? "\n" + m.headline + "\n" : ""}\nBy header${m.hasSelf ? " (self / colleagues" : " (colleagues"}${m.hasMgr ? " / manager)" : ")"}\n${m.headers.map(h => `- ${h.title}: ${[m.hasSelf ? f(h.self) : null, f(h.others), m.hasMgr ? f(h.manager) : null].filter(x => x !== null).join(" / ")}`).join("\n")}\n${list("Strengths", m.strengths)}${list("Development", m.development)}${list("Where views differ", m.differ)}${list("Questions for the review conversation", m.questions)}`;
}
// ---- Printed feedback reports (PDF): banner, score tiles, dot-plot rows, coloured boxes ----
function fbpBand(v) { return Math.min(5, Math.max(1, Math.round(Number(v) || 1))); }
function fbpPos(v) { return Math.max(0, Math.min(100, Math.round((Number(v) - 0.5) * 20))); }
function fbpW(v) { return Math.max(0, Math.min(100, Math.round(Number(v) * 20))); }
function fbpFmt(v) { return v === null || v === undefined ? "·" : Number.isInteger(v) ? String(v) : v.toFixed(1); }
function fbpDate() { return new Date().toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" }); }
function fbpBanner(eyebrow, title, line, note) {
  return `<div class="prv-banner"><div class="prv-eyebrow">${esc(eyebrow)}</div><h1>${esc(title)}</h1><p>${esc(line)}</p>${note ? `<p class="prv-note">${esc(note)}</p>` : ""}</div>`;
}
function fbpTiles(list) {
  return `<div class="prv-tiles">${list.filter(Boolean).map(([big, label, cls]) => `<div class="prv-tile"><b class="${cls || ""}">${esc(String(big))}</b><span>${esc(label)}</span></div>`).join("")}</div>`;
}
function fbpBox(title, arr, cls) {
  return arr && arr.length ? `<div class="prv-box ${cls}"><h3>${esc(title)}</h3><ul>${arr.map(x => `<li>${esc(x)}</li>`).join("")}</ul></div>` : "";
}
function fbpLegend(hasSelf, owner) {
  return `<div class="prv-legend"><span><i class="prv-k prv-kbar"></i>Average from others</span><span><i class="prv-k prv-kdot"></i>Each reply</span>${hasSelf ? `<span><i class="prv-k prv-kself"></i>${owner ? "You" : "Self-assessment"}</span>` : ""}<span class="prv-kscale">1 Developing · 5 Expert</span></div>`;
}
function fbpTrack(a, hasSelf) {
  const seen = {};
  const dots = a.scores.map(s => { const k = seen[s.score] = (seen[s.score] || 0) + 1; return `<span class="prv-dot prv-c${fbpBand(s.score)} prv-x${fbpPos(s.score)} prv-o${Math.min(k - 1, 3)}"></span>`; }).join("");
  return `<div class="prv-track">${a.avg !== null ? `<span class="prv-bar prv-c${fbpBand(a.avg)} prv-w${fbpW(a.avg)}"></span>` : ""}${dots}${hasSelf && a.self ? `<span class="prv-self prv-x${fbpPos(a.self)}"></span>` : ""}</div>`;
}
function fbpRole(d) {
  const hs = (d.headers && d.headers.length) ? d.headers : d.report.groups.map(g => ({ id: g.id, title: g.title, areas: g.areas.map(x => ({ id: x.id, title: x.title })) }));
  const n = hs.reduce((t, h) => t + h.areas.length, 0);
  const cards = hs.map((h, i) => `<div class="prv-card prv-g${i % 6}"><h3>${esc(h.title)}</h3><ul>${h.areas.map(x => `<li>${esc(x.title)}</li>`).join("")}</ul></div>`).join("");
  return `<section class="prv-role"><div class="prv-sec-head"><h2>The role at a glance</h2><span class="prv-sub">${plural(hs.length, "header", "headers")} · ${plural(n, "focus area", "focus areas")}</span></div><div class="prv-cards">${cards}</div></section>`;
}
function fbpCompare(m) {
  const bar = (label, v, cls) => v === null || v === undefined ? "" : `<div class="prv-hb"><span>${label}</span><div class="prv-hbt"><i class="${cls} prv-w${fbpW(v)}"></i></div><b>${fbpFmt(v)}</b></div>`;
  const gap = h => {
    if (!m.hasSelf || h.self === null || h.others === null) return "";
    const x = Math.round((h.self - h.others) * 10) / 10;
    return Math.abs(x) < 0.5 ? '<span class="prv-gp ok">In line</span>' : x > 0 ? `<span class="prv-gp hi">Self higher by ${fbpFmt(x)}</span>` : `<span class="prv-gp lo">Others higher by ${fbpFmt(-x)}</span>`;
  };
  const rows = m.headers.map((h, i) => `<div class="prv-crow prv-g${i % 6}"><div class="prv-name">${esc(h.title)}</div><div class="prv-hbars">${m.hasSelf ? bar("Self", h.self, "prv-bself") : ""}${bar("Others", h.others, "prv-bcol")}${m.hasMgr ? bar("Manager", h.manager, "prv-bmgr") : ""}</div><div>${gap(h)}</div></div>`).join("");
  return `<section class="prv-cmp"><div class="prv-sec-head"><h2>${m.hasSelf ? "Self-assessment compared with others" : "How others see each header"}</h2><span class="prv-sub">Average score per header, 1 to 5</span></div>${rows}</section>`;
}
function fbpDiff(diffs, hasSelf) {
  if (!diffs.length) return "";
  const cards = diffs.map(x => `<div class="prv-dcard prv-d-${x.tags[0].kind}"><div class="prv-dtop"><b>${esc(x.a.title)}</b><span class="prv-dgap">${Math.round(x.sev * 10) / 10} pt${Math.round(x.sev * 10) / 10 === 1 ? "" : "s"}</span></div><small>${esc(x.g.title)}</small><div class="prv-dtags">${x.tags.map(t => `<span class="prv-tag prv-tag-${t.kind}">${FB_DIFF_LABEL[t.kind]}</span>`).join(" ")}</div>${fbdTrack(x, hasSelf, "", "prv-")}<ul>${x.tags.map(t => `<li>${esc(t.text)}</li>`).join("")}</ul></div>`).join("");
  return `<section class="prv-diff"><div class="prv-sec-head"><h2>Where views differ</h2><span class="prv-sub">${diffs.length} area${diffs.length === 1 ? "" : "s"} worth discussing</span></div><div class="prv-dgrid">${cards}</div></section>`;
}
function fbPrint() {
  const d = fbPanelData, r = d.report, owner = d.role === "owner", s = d.summary, hasSelf = fbHasSelf(d);
  const areas = r.groups.flatMap(g => g.areas);
  const mean = arr => arr.length ? Math.round(arr.reduce((x, y) => x + y, 0) / arr.length * 10) / 10 : null;
  const others = mean(areas.filter(a => a.avg !== null).map(a => a.avg));
  const selfs = mean(areas.filter(a => a.self).map(a => a.self));
  const diffs = fbDiffs(d);
  const gs = r.groups.filter(g => g.avg !== null).sort((x, y) => y.avg - x.avg);
  const tiles = fbpTiles([
    [r.responders, r.responders === 1 ? "view" : "views"],
    others !== null ? [fbpFmt(others), "average from others", "prv-t" + fbpBand(others)] : null,
    hasSelf && selfs !== null ? [fbpFmt(selfs), owner ? "your self-score" : "their self-score", "prv-t" + fbpBand(selfs)] : null,
    [diffs.length, diffs.length === 1 ? "area to discuss" : "areas to discuss", diffs.length ? "prv-tw" : ""],
    gs.length > 1 ? [fbpFmt(gs[0].avg), "highest: " + gs[0].title, "prv-t" + fbpBand(gs[0].avg)] : null,
    gs.length > 1 ? [fbpFmt(gs[gs.length - 1].avg), "lowest: " + gs[gs.length - 1].title, "prv-t" + fbpBand(gs[gs.length - 1].avg)] : null
  ]);
  const summary = s ? `<div class="prv-headline">${esc(s.headline)}</div><div class="prv-boxes">${fbpBox("Strengths", s.strengths, "good")}${fbpBox("Development", s.development, "grow")}${fbpBox("Perception gaps", s.gaps, "gap")}${fbpBox("Questions for the review conversation", s.questions, "ask")}</div>` : "";
  const differ = fbpDiff(diffs.slice(0, 12), hasSelf);
  const quotes = (title, arr, cls) => arr.length ? `<div class="prv-q ${cls}"><h4>${title}</h4><ul>${arr.map(x => `<li>${esc(x.text)} <em>${esc(x.who)} · ${esc(x.rel)}</em></li>`).join("")}</ul></div>` : "";
  const groups = r.groups.map((g, gi) => {
    const rows = g.areas.map(a => `<div class="prv-row"><div class="prv-name">${esc(a.title)}</div>${fbpTrack(a, hasSelf)}<div class="prv-nums">${a.avg !== null ? `<b class="prv-t${fbpBand(a.avg)}">${fbpFmt(a.avg)}</b>` : "<b>·</b>"}<span>${a.scores.map(x => x.score).join(" · ")}${(a.unsure || []).length ? `${a.scores.length ? " · " : ""}${a.unsure.length} not sure` : ""}${hasSelf && a.self ? ` | ${owner ? "you" : "self"} ${a.self}` : ""}</span></div></div>`).join("");
    const q = quotes("What they do well", g.well, "good") + quotes("What could improve", g.improve, "grow");
    return `<section class="prv-sec prv-g${gi % 6}"><div class="prv-sec-head"><h2>${esc(g.title)}</h2>${g.avg !== null ? `<span class="prv-avg prv-c${fbpBand(g.avg)}">Average ${fbpFmt(g.avg)}</span>` : ""}</div>${rows}${q ? `<div class="prv-qs">${q}</div>` : ""}</section>`;
  }).join("");
  const overall = r.overall.length ? `<section class="prv-sec prv-g0"><div class="prv-sec-head"><h2>Overall summaries</h2></div>${r.overall.map(x => `<blockquote>${esc(x.text)}<em>${esc(x.who)} · ${esc(x.rel)}</em></blockquote>`).join("")}</section>` : "";
  const html = `<section class="pr-sec pr-first prv">${fbpBanner("Hive · 360 feedback report", owner ? d.boardRole : d.ownerName + " · " + d.boardRole, `${plural(r.responders, "reply", "replies")} · scores from 1 (developing) to 5 (expert) · ${fbpDate()}`)}${tiles}${fbWho(d, "prw-")}${fbpRole(d)}${fbpCompare(fbShareModel(d))}${summary}<h2 class="prv-detail">The detail</h2>${fbpLegend(hasSelf, owner)}${groups}${differ}${overall}</section>`;
  fbPrintHtml(html, "Feedback report - " + (d.boardRole || "Hive"));
}
function fbSharePrint() {
  const d = fbPanelData; if (!d) return;
  const m = fbShareModel(d);
  const bar = (label, v, cls) => v === null || v === undefined ? "" : `<div class="prv-hb"><span>${label}</span><div class="prv-hbt"><i class="${cls} prv-w${fbpW(v)}"></i></div><b>${fbpFmt(v)}</b></div>`;
  const rows = m.headers.map(h => `<div class="prv-hrow"><div class="prv-name">${esc(h.title)}</div><div class="prv-hbars">${m.hasSelf ? bar("Self", h.self, "prv-bself") : ""}${bar("Colleagues", h.others, "prv-bcol")}${m.hasMgr ? bar("Manager", h.manager, "prv-bmgr") : ""}</div></div>`).join("");
  const all = k => { const v = m.headers.map(h => h[k]).filter(x => x !== null && x !== undefined); return v.length ? Math.round(v.reduce((x, y) => x + y, 0) / v.length * 10) / 10 : null; };
  const oc = all("others"), sc = all("self"), mg = all("manager");
  const tiles = fbpTiles([[m.replies, m.replies === 1 ? "view" : "views"], oc !== null ? [fbpFmt(oc), "colleagues' average", "prv-t" + fbpBand(oc)] : null, m.hasSelf && sc !== null ? [fbpFmt(sc), "self-score", "prv-t" + fbpBand(sc)] : null, m.hasMgr && mg !== null ? [fbpFmt(mg), "manager's score", "prv-t" + fbpBand(mg)] : null]);
  const html = `<section class="pr-sec pr-first prv">${fbpBanner("Hive · Feedback summary", m.name + (m.role ? " · " + m.role : ""), `${plural(m.replies, "view", "views")} · scores from 1 (developing) to 5 (expert) · ${fbpDate()}`, "Individual comments are not included in this summary.")}${tiles}${fbWho(d, "prw-")}${m.headline ? `<div class="prv-headline">${esc(m.headline)}</div>` : ""}${fbpRole(d)}${fbpCompare(m)}${fbpDiff(fbDiffs(d, true).slice(0, 8), m.hasSelf)}<div class="prv-boxes">${fbpBox("Strengths", m.strengths, "good")}${fbpBox("Development", m.development, "grow")}${fbpBox("Questions for the review conversation", m.questions, "ask")}</div></section>`;
  fbPrintHtml(html, `Feedback summary - ${m.name || d.boardRole || "Hive"}`);
}

document.addEventListener("click", async event => {
  const t = event.target;
  if (t.closest?.("[data-cfm-generate]")) { await cfmGenerate(); return; }
  const copy = t.closest?.("[data-cfm-copy]");
  if (copy && cfmRec) {
    const text = cfmRec.report[copy.dataset.cfmCopy]?.answer || "";
    try { await navigator.clipboard.writeText(text); showToast("Copied."); }
    catch { showToast("Copy didn't work here. Select the text and copy it manually."); }
    return;
  }
  if (t.closest?.("[data-cfm-print]")) { cfmPrint(); return; }
  if (t.closest?.("[data-fb-share]")) { if (!fbPanelData?.summary) showToast("Tip: use “Summarise with Hive” first for a fuller summary."); fbSharePrint(); return; }
  if (t.closest?.("[data-fb-copysum]") && fbPanelData) {
    try { await navigator.clipboard.writeText(fbShareText(fbShareModel(fbPanelData))); showToast("Summary copied."); }
    catch { showToast("Copy didn't work here. Use the PDF instead."); }
  }
});
document.addEventListener("change", event => {
  const el = event.target;
  if (el.id === "cfUseFb") cfUseFb = el.checked;
  else if (el.id === "cfmTrack") cfmTrack = el.value === "M" ? "M" : "P";
  else if (el.id === "cfmLevel") cfmLevel = el.value;
  else if (el.dataset?.cfmAnswer && cfmRec) { cfmRec.report[el.dataset.cfmAnswer].answer = el.value; cfmSaveEdits(); }
});
document.addEventListener("input", event => {
  const el = event.target;
  if (!el.dataset?.cfmAnswer) return;
  const c = document.querySelector(`[data-cfm-count="${el.dataset.cfmAnswer}"]`);
  if (c) c.textContent = el.value.split(/\s+/).filter(Boolean).length;
});

var personShareInvite = true;
document.addEventListener("change", event => { if (event.target?.id === "psInvite") personShareInvite = event.target.checked; });
// ---- Watching: read-only access to a colleague's feedback and review, plus your own report ----
var wtList = null, wtOpen = null, wtTab = "feedback", wtRev = null, wtRevKey = "", wtLoading = false, wtRevLoading = false, wtSaveTimer = null;
function wtHeader() { return `<header class="top"><div><div class="eyebrow">Watching</div><h1 class="title">People you watch or mentor</h1><p class="sub">You can see their feedback, and as a watcher add your own report on their review. You can't change anything else.</p></div></header>`; }
async function loadWatching() { try { const r = await api("/api/watching"); wtList = r.people; wtMentoring = r.mentoring || []; } catch (error) { wtList = []; showToast(error.message); } }
async function wtOpenPerson(tid, member) {
  const p = (wtList || []).find(x => x.teamId === tid && x.member === member);
  if (!p) { wtOpen = null; return; }
  wtOpen = p; wtTab = "feedback"; wtMgrKey = ""; wtRev = null; wtRevKey = ""; fbPanelKey = ""; fbPanelData = null; cfmKey = ""; cfmRec = null;
}
function wtPeople() {
  if (!wtList) { if (!wtLoading) { wtLoading = true; loadWatching().finally(() => { wtLoading = false; if (view === "watching") render(); }); } return `<div class="empty">Loading…</div>`; }
  if (!wtList.length && !wtMentoring.length) return `<div class="empty">You aren't watching or mentoring anyone yet. A manager can add you as a watcher from a person's feedback page in My Team, and anyone can add you as a mentor on their own role map.</div>`;
  const watch = wtList.length ? `<h3 class="wt-h">Watching</h3><div class="group-grid">${wtList.map(p => `<article class="group-card"><h3>${esc(p.name)}</h3><p class="hint">${esc(p.role || "Team assessment")} · team ${esc(p.teamName)}<br>Manager: ${esc(p.managerName)}</p><div class="actions"><button type="button" class="btn primary" data-wt-open="${esc(p.teamId)}|${esc(p.member)}">Open</button></div></article>`).join("")}</div>` : "";
  const ment = wtMentoring.length ? `<h3 class="wt-h">Mentoring</h3><div class="group-grid">${wtMentoring.map(p => `<article class="group-card"><h3>${esc(p.name)}</h3><p class="hint">${esc(p.role)}<br>Their own role map</p><div class="actions"><button type="button" class="btn primary" data-wt-mentor="${esc(p.owner)}|${esc(p.boardId)}">Open</button></div></article>`).join("")}</div>` : "";
  return watch + ment;
}
function watchingView() {
  if (!wtOpen) return wtPeople();
  if (wtOpen.mentor) return mentorView();
  fbEnsure(`w:${wtOpen.teamId}:${wtOpen.member}`, `/api/feedback/panel?teamId=${encodeURIComponent(wtOpen.teamId)}&member=${encodeURIComponent(wtOpen.member)}&watch=1`);
  const tab = (k, l) => `<button class="tab ${wtTab === k ? "active" : ""}" type="button" data-wt-tab="${k}">${l}</button>`;
  return `<section><button class="back" type="button" data-wt-back>← People you watch</button><nav class="tabs" aria-label="Watching">${tab("feedback", "Feedback")}${tab("report", "Your report")}${tab("cf", "Cloudflare review")}</nav>${wtTab === "report" ? wtReportView() : wtTab === "cf" ? (fbPanelData && !fbPanelData.error ? wtMgrCfSection() + cfmSection(fbPanelData) : fbPanelView()) : fbPanelView()}</section>`;
}
function wtReportView() {
  const key = wtOpen.teamId + "|" + wtOpen.member;
  if (wtRevKey !== key) {
    if (!wtRevLoading) {
      wtRevLoading = true;
      api(`/api/watching/review?teamId=${encodeURIComponent(wtOpen.teamId)}&member=${encodeURIComponent(wtOpen.member)}`).then(r => { wtRev = r.review; wtRevKey = key; }).catch(error => { wtRev = null; wtRevKey = key; showToast(error.message); }).finally(() => { wtRevLoading = false; if (view === "watching") render(); });
    }
    return `<div class="empty">Loading…</div>`;
  }
  const first = esc(String(wtOpen.name).split(" ")[0]);
  if (!wtRev) return `<section class="detail"><p class="hint">${first} hasn't submitted a team assessment yet. Once they do, you can add your own scores and comments here.</p></section>`;
  const rec = wtRev, returned = rec.mstatus === "returned";
  const sections = rvSections(rec).map(sec => `<h3 class="rv-sec">${esc(sec.title)}</h3>` + sec.areas.map(a => {
    const it = rec.items[a.id] || {}, mg = rec.mgr[a.id] || {};
    const notes = [["Outcomes and successes", it.done], ["Where they are today", it.today], ["Gap left to fill", it.gap]].filter(n => n[1]).map(n => `<p class="rv-note"><b>${n[0]}</b> ${esc(n[1])}</p>`).join("");
    return `<div class="rv-row"><div class="rv-title"><b>${esc(a.title)}</b><span class="rv-self">Self-score ${rvPill(it.score)}</span></div>${notes}<div class="rv-mgr"><span class="label">Your score</span><div class="rv-chips">${rvChips(a.id, mg.score || "").split("data-rv-score").join("data-wr-score")}</div><textarea class="text" rows="2" maxlength="700" data-wr-comment="${esc(a.id)}" placeholder="Your perspective on this competency (optional)">${esc(mg.comment || "")}</textarea></div></div>`;
  }).join("") + rvSecBox(sec, rec.mgrSections, first, "wr")).join("");
  const scored = Object.values(rec.mgr).filter(v => v.score).length, total = Object.keys(rec.items).length;
  return `<section class="rv-editor"><div class="section-head"><div><div class="eyebrow">${esc(rec.label)} · submitted ${esc(rvDate(rec.submittedAt))}</div><h2>Your report on ${esc(wtOpen.name)}</h2><p>${esc(rec.role)}</p></div></div><p class="hint">Their self-assessment is shown first. Add your own 1–5 score and an optional comment on each competency. Your changes save automatically and stay private to you until you share them. ${returned ? "You have shared this report. Changes are visible straight away; use “Save and notify” to email them too." : `Sharing sends your report to ${first} and to the team manager, and emails them.`}</p>${sections}<div class="detail"><h3>Overall comment</h3><textarea class="text" rows="4" maxlength="1500" data-wr-summary placeholder="Your overall perspective, themes and suggested next steps (optional)">${esc(rec.mgrSummary || "")}</textarea></div><div class="actions"><button type="button" class="btn primary" data-wr-return>${returned ? "Save and notify" : "Share my report"}</button><button type="button" class="btn" data-wr-save>${returned ? "Save changes" : "Save draft"}</button><span class="hint" data-wr-status>${scored} of ${total} scored by you</span></div></section>`;
}
async function wrPersist(returnIt) {
  if (!wtRev || !wtOpen) return null;
  return api("/api/watching/review", { method: "POST", body: JSON.stringify({ teamId: wtOpen.teamId, member: wtOpen.member, id: wtRev.id, mgr: wtRev.mgr, summary: wtRev.mgrSummary || "", sections: wtRev.mgrSections || {}, returnIt: !!returnIt }) });
}
function wrQueueSave() {
  clearTimeout(wtSaveTimer);
  const label = document.querySelector("[data-wr-status]");
  if (label) label.textContent = "Saving…";
  wtSaveTimer = setTimeout(async () => {
    try { await wrPersist(false); const n = Object.values(wtRev.mgr).filter(v => v.score).length; const l = document.querySelector("[data-wr-status]"); if (l) l.textContent = `Saved · ${n} of ${Object.keys(wtRev.items).length} scored by you`; }
    catch (error) { showToast(error.message); const l = document.querySelector("[data-wr-status]"); if (l) l.textContent = "Not saved"; }
  }, 900);
}
// A manager's panel for adding and removing watchers on one person
function watchersSection(d) {
  if (d.role !== "manager" || d.watcher || !d.team) return "";
  const first = esc(String(d.ownerName || "them").split(" ")[0]);
  const rows = (d.watchers || []).map(w => `<li><b>${esc(w.name)}</b> <small>${esc(w.email)}${w.joined ? "" : " · not on Hive yet"}</small> <button type="button" class="btn small danger" data-wt-remove="${esc(w.email)}">Remove</button></li>`).join("");
  return `<section class="detail fb-watch"><h3>Watchers</h3><p class="hint">For split reporting, you can give a colleague read-only access to ${first}'s feedback and review. They can add their own report on ${first}, but they can't change anything else. ${first} can see who is watching.</p>${rows ? `<ul class="fb-watchers">${rows}</ul>` : ""}<form id="wtAddForm" class="inline-form"><input class="text" type="email" name="email" placeholder="colleague@company.com" required maxlength="120" aria-label="Watcher's email"><input class="text" name="name" placeholder="Name (optional)" maxlength="60" aria-label="Watcher's name"><label class="check"><input type="checkbox" name="invite" checked> Also invite them to Hive if they aren't on it yet</label><button class="btn primary" type="submit">Add watcher</button></form></section>`;
}
function watchersNote(d) {
  if (!d.watchers?.length || d.role === "manager" && !d.watcher) return "";
  const names = d.watchers.map(w => esc(w.name)).join(", ");
  return d.watcher ? `<p class="hint">Also watching: ${names}.</p>` : `<section class="detail"><p class="hint"><b>Watching your feedback and review:</b> ${names}. They see what your manager sees and can add their own report, but can't change anything.</p></section>`;
}
document.addEventListener("click", async event => {
  const t = event.target;
  const op = t.closest?.("[data-wt-open]");
  if (op) { const [tid, member] = op.dataset.wtOpen.split("|"); await wtOpenPerson(tid, member); syncUrl(); render(); window.scrollTo({ top: 0 }); return; }
  if (t.closest?.("[data-wt-back]")) { wtOpen = null; fbPanelKey = ""; syncUrl(); render(); window.scrollTo({ top: 0 }); return; }
  const tb = t.closest?.("[data-wt-tab]");
  if (tb) { wtTab = tb.dataset.wtTab; render(); return; }
  const chip = t.closest?.("[data-wr-score]");
  if (chip && wtRev) {
    const id = chip.dataset.wrScore, v = chip.dataset.v;
    const cur = wtRev.mgr[id] || (wtRev.mgr[id] = { score: "", comment: "" });
    cur.score = cur.score === v ? "" : v;
    for (const b of chip.parentElement.children) { const on = b.dataset.v === cur.score; b.classList.toggle("sel", on); b.setAttribute("aria-pressed", String(on)); }
    wrQueueSave(); return;
  }
  if (t.closest?.("[data-wr-save]")) { clearTimeout(wtSaveTimer); try { await wrPersist(false); showToast("Saved."); } catch (error) { showToast(error.message); } return; }
  const ret = t.closest?.("[data-wr-return]");
  if (ret && wtRev) {
    if (!ret.dataset.armed) { ret.dataset.armed = "1"; ret.dataset.label = ret.textContent; ret.textContent = "Click again to confirm"; return; }
    clearTimeout(wtSaveTimer);
    try {
      const r = await wrPersist(true);
      wtRev.mstatus = "returned"; fbPanelKey = "";
      showToast(r.emailed ? "Shared. They've been emailed." : `Shared. ${r.emailNote || "They were not emailed."}`);
      render();
    } catch (error) { showToast(error.message); ret.dataset.armed = ""; ret.textContent = ret.dataset.label || "Share my report"; }
    return;
  }
  const rm = t.closest?.("[data-wt-remove]");
  if (rm && fbPanelData) {
    if (!rm.dataset.armed) { rm.dataset.armed = "1"; rm.textContent = "Click again to remove"; return; }
    try { await api("/api/feedback/watcher/remove", { method: "POST", body: JSON.stringify({ ...fbScopeBody(), email: rm.dataset.wtRemove }) }); showToast("Watcher removed."); await fbRefresh(); } catch (error) { showToast(error.message); }
  }
});
document.addEventListener("input", event => {
  const el = event.target;
  if (!wtRev) return;
  if (el.dataset?.wrComment) { const cur = wtRev.mgr[el.dataset.wrComment] || (wtRev.mgr[el.dataset.wrComment] = { score: "", comment: "" }); cur.comment = el.value; wrQueueSave(); }
  else if (el.dataset?.wrSec) { if (!wtRev.mgrSections) wtRev.mgrSections = {}; const cur = wtRev.mgrSections[el.dataset.wrSec] || (wtRev.mgrSections[el.dataset.wrSec] = { well: "", improve: "" }); cur[el.dataset.wrField === "improve" ? "improve" : "well"] = el.value; wrQueueSave(); }
  else if (el.dataset && "wrSummary" in el.dataset) { wtRev.mgrSummary = el.value; wrQueueSave(); }
});
document.addEventListener("submit", async event => {
  if (event.target.id !== "wtAddForm") return;
  event.preventDefault();
  const f = new FormData(event.target), button = event.target.querySelector('[type="submit"]');
  button.disabled = true;
  try {
    const r = await api("/api/feedback/watcher/add", { method: "POST", body: JSON.stringify({ ...fbScopeBody(), email: f.get("email"), name: f.get("name") || "", invite: f.has("invite") }) });
    showToast(`Watcher added${r.emailed ? " and emailed" : ""}${r.invited ? ". Hive invitation sent too" : ""}.`);
    await fbRefresh();
  } catch (error) { showToast(error.message); button.disabled = false; }
});

var fbOv = null, fbOvTid = "", fbOvLoading = false;
function fbOvLoad(tid) {
  if (fbOvLoading) return;
  fbOvLoading = true; fbOvTid = tid; fbOv = null;
  api("/api/feedback/team?teamId=" + encodeURIComponent(tid)).then(r => { if (fbOvTid === tid) fbOv = r.people || []; }).catch(() => { if (fbOvTid === tid) fbOv = []; }).finally(() => { fbOvLoading = false; render(); });
}
function fbOvRow(m, o) {
  const name = esc(m.name || m.username || m.email);
  const first = `<td class="fbo-name"><b>${name}</b><small>${esc(m.email)}</small></td>`;
  const btn = label => `<td><button type="button" class="btn small primary" data-fb-member="${esc(m.email)}">${label}</button></td>`;
  if (!o || o.error) return `<tr>${first}<td colspan="6" class="hint">${o ? "Couldn't load their feedback just now." : "Loading…"}</td>${btn("Open")}</tr>`;
  const replies = !o.asked ? `<span class="pill fbo-none">None requested</span>` : `<b>${o.replied}</b> in${o.waiting ? `<br><span class="pill fbo-wait">${o.waiting} waiting${o.oldestWaiting ? " · " + esc(timeAgo(o.oldestWaiting)) : ""}</span>` : ""}${o.lastReplyAt ? `<br><small>last ${esc(timeAgo(o.lastReplyAt))}</small>` : ""}`;
  const gap = o.selfGap !== null && Math.abs(o.selfGap) >= 0.5 ? `<br><small class="${o.selfGap > 0 ? "fbo-over" : "fbo-under"}">${o.selfGap > 0 ? "self higher than others" : "self lower than others"}</small>` : "";
  const scores = o.othersAvg !== null ? `<b>${o.othersAvg}</b> others${o.selfAvg !== null ? ` · ${o.selfAvg} self` : ""}${gap}` : "–";
  const list = arr => arr?.length ? arr.map(a => `${esc(a.title)} <small>(${a.avg})</small>`).join("<br>") : "–";
  const review = [o.managerReview ? `Review ${o.managerReview.status === "returned" ? "returned" : "in progress"}` : "", o.watchers?.length ? `👁 ${o.watchers.length} watching` : ""].filter(Boolean).join("<br>") || "–";
  const sum = o.headline ? `“${esc(o.headline)}”${o.summaryStale ? ` <small>(newer replies since)</small>` : ""}` : "–";
  return `<tr>${first}<td>${replies}</td><td>${scores}</td><td>${list(o.top)}</td><td>${list(o.low)}</td><td>${o.splits ? plural(o.splits, "area", "areas") : "–"}</td><td>${review}</td><td class="fbo-sumcell">${sum}</td>${btn(o.asked ? "Open" : "Ask")}</tr>`;
}
function fbOvTable(people, ov, byEmail) {
  const head = ["Person", "Replies", "Scores", "Strongest", "Development", "Views differ", "Review", "Summary", ""].map(h => `<th>${h}</th>`).join("");
  return `<div class="table-wrap"><table class="team-table fbo-table"><thead><tr>${head}</tr></thead><tbody>${people.map(m => fbOvRow(m, ov ? byEmail[m.email] || { asked: 0, replied: 0, waiting: 0 } : null)).join("")}</tbody></table></div>`;
}
function fbOvStrip(list) {
  const ok = list.filter(o => !o.error);
  const replies = ok.reduce((n, o) => n + o.replied, 0), waiting = ok.reduce((n, o) => n + o.waiting, 0), none = ok.filter(o => !o.asked).length, splits = ok.filter(o => o.splits).length;
  const stat = (n, l) => `<div class="fbo-stat"><b>${n}</b><span>${l}</span></div>`;
  return `<div class="fbo-strip">${stat(replies, "replies received")}${stat(waiting, "waiting on replies")}${stat(none, none === 1 ? "person with no requests" : "people with no requests")}${stat(splits, splits === 1 ? "person with differing views" : "people with differing views")}</div>`;
}
var wtMgrCf = null, wtMgrKey = "", wtMgrLoading = false;
function wtMgrCfSection() {
  const key = wtOpen.teamId + "|" + wtOpen.member;
  if (wtMgrKey !== key) {
    if (!wtMgrLoading) {
      wtMgrLoading = true;
      api(`/api/feedback/cf/manager?teamId=${encodeURIComponent(wtOpen.teamId)}&member=${encodeURIComponent(wtOpen.member)}&watch=1`).then(r => { wtMgrCf = r; }).catch(() => { wtMgrCf = null; }).finally(() => { wtMgrKey = key; wtMgrLoading = false; if (view === "watching") render(); });
    }
    return `<div class="empty">Loading…</div>`;
  }
  const first = esc(String(wtOpen.name).split(" ")[0]);
  const rec = wtMgrCf?.record;
  const who = esc(wtMgrCf?.managerName || wtOpen.managerName || "the manager");
  if (!rec) return `<section class="detail cf-intro"><h2>${who}'s Cloudflare review response</h2><p class="hint">${who} hasn't drafted a Cloudflare review response for ${first} yet. When they do, it will appear here for you to read.</p></section>`;
  const rep = rec.report;
  const cap = rep.capabilities.map(c => `<tr><td>${esc(c.name)}</td><td>${esc(CF_RATING_LABEL[c.rating] || c.rating)}</td><td>${esc(c.note)}</td></tr>`).join("");
  const qs = CF_QUESTIONS.map(([key, label, question]) => `<section class="detail cf-q"><span class="eyebrow">${esc(label)}</span><p class="cf-question">${esc(question)}</p>${String(rep[key]?.answer || "").split(/\n+/).filter(Boolean).map(x => `<p>${esc(x)}</p>`).join("")}</section>`).join("");
  return `<section class="detail cf-intro"><h2>${who}'s Cloudflare review response for ${first}</h2><p class="hint">Read-only. Last ${rec.editedAt ? "edited" : "drafted"} ${esc(timeAgo(rec.editedAt || rec.generatedAt))}. ${rec.track === "M" ? "Manager track" : "Professional track"}, ${rec.level === "VP" ? "VP" : "Level " + esc(rec.level)}.</p></section><section class="detail"><h3>How the role maps to the level</h3><p>${esc(rep.levelMap)}</p></section><section class="detail"><h3>Cloudflare Capabilities snapshot</h3><div class="table-wrap"><table class="cf-table"><thead><tr><th>Capability</th><th>Rating</th><th>Note</th></tr></thead><tbody>${cap}</tbody></table></div></section>${qs}<h2 class="cf-own-head">Your own response</h2>`;
}
// ---- Mentors: people you mentor, and the mentors on your own role maps ----
var wtMentoring = [];
async function wtOpenMentor(owner, boardId) {
  const p = (wtMentoring || []).find(x => x.owner === owner && x.boardId === boardId);
  if (!p) { wtOpen = null; return; }
  wtOpen = { mentor: true, owner, boardId, name: p.name, role: p.role };
  wtTab = "feedback"; fbPanelKey = ""; fbPanelData = null;
}
function mentorView() {
  fbEnsure(`mt:${wtOpen.owner}:${wtOpen.boardId}`, `/api/feedback/panel?boardId=${encodeURIComponent(wtOpen.boardId)}&owner=${encodeURIComponent(wtOpen.owner)}&mentor=1`);
  return `<section><button class="back" type="button" data-wt-back>← People you watch or mentor</button>${fbPanelView()}</section>`;
}
function mentorsSection(d) {
  if (d.role !== "owner" || d.team) return "";
  const rows = (d.mentors || []).map(w => `<li><b>${esc(w.name)}</b> <small>${esc(w.email)}${w.joined ? "" : " · not on Hive yet"}</small> <button type="button" class="btn small danger" data-mt-remove="${esc(w.email)}">Remove</button></li>`).join("");
  return `<section class="detail fb-watch"><h3>Mentors</h3><p class="hint">Add a mentor, coach or trusted colleague to see your self-assessment scores and your feedback on this role map. They can't change anything. People who give you feedback choose whether to share it with just you, or with you and your mentors.</p>${rows ? `<ul class="fb-watchers">${rows}</ul>` : ""}<form id="mtAddForm" class="inline-form"><input class="text" type="email" name="email" placeholder="mentor@example.com" required maxlength="120" aria-label="Mentor's email"><input class="text" name="name" placeholder="Name (optional)" maxlength="60" aria-label="Mentor's name"><label class="check"><input type="checkbox" name="invite" checked> Also invite them to Hive if they aren't on it yet</label><button class="btn primary" type="submit">Add mentor</button></form></section>`;
}
function mentorIntro(d) {
  const first = esc(String(d.ownerName || "them").split(" ")[0]);
  return `<section class="detail fb-intro"><h2>Feedback on ${esc(d.ownerName)}${d.boardRole ? " · " + esc(d.boardRole) : ""}</h2><p class="hint">You are a mentor on this role map. You can see ${first}'s self-assessment scores and the feedback its givers chose to share with mentors, and you can build your own summary. You can't change anything. To give ${first} your own feedback, ask them to send you a request.</p></section>`;
}
document.addEventListener("click", async event => {
  const t = event.target;
  const mo = t.closest?.("[data-wt-mentor]");
  if (mo) { const [owner, boardId] = mo.dataset.wtMentor.split("|"); await wtOpenMentor(owner, boardId); syncUrl(); render(); window.scrollTo({ top: 0 }); return; }
  const rm = t.closest?.("[data-mt-remove]");
  if (rm && fbPanelData) {
    if (!rm.dataset.armed) { rm.dataset.armed = "1"; rm.textContent = "Click again to remove"; return; }
    try { await api("/api/feedback/mentor/remove", { method: "POST", body: JSON.stringify({ boardId: fbScopeBody().boardId, email: rm.dataset.mtRemove }) }); showToast("Mentor removed."); await fbRefresh(); } catch (error) { showToast(error.message); }
  }
});
document.addEventListener("submit", async event => {
  if (event.target.id !== "mtAddForm") return;
  event.preventDefault();
  const f = new FormData(event.target), button = event.target.querySelector('[type="submit"]');
  button.disabled = true;
  try {
    const r = await api("/api/feedback/mentor/add", { method: "POST", body: JSON.stringify({ boardId: fbScopeBody().boardId, email: f.get("email"), name: f.get("name") || "", invite: f.has("invite") }) });
    showToast(`Mentor added${r.emailed ? " and emailed" : ""}${r.invited ? ". Hive invitation sent too" : ""}.`);
    await fbRefresh();
  } catch (error) { showToast(error.message); button.disabled = false; }
});

// ---- My Team: one People list, and a page for each person (Overview, Review, Feedback, Cloudflare review) ----
var teamPerson = "", teamPTab = "overview";
const TP_TABS = [["overview", "Overview"], ["review", "My Review"], ["feedback", "Feedback"], ["report", "Combined report"], ["cf", "Cloudflare review"]];
function tpReviews(m) {
  const recs = teamReviews.filter(r => r.memberEmail === m.email);
  return { recs, pending: recs.find(r => r.status === "submitted"), last: [...recs].reverse().find(r => r.status === "returned") };
}
function tpReviewCell(m) {
  if (!m.accepted) return "–";
  const { pending, last, recs } = tpReviews(m);
  if (pending) return `<span class="pill wait">Awaiting your review</span><br><small>${esc(pending.label)} · ${esc(rvDate(pending.submittedAt))}</small>`;
  if (last) return `<span class="pill ok">Up to date</span><br><small>${esc(last.label)} · ${esc(rvDate(last.returnedAt))}</small>`;
  return recs.length ? "–" : `<span class="pill">No review yet</span>`;
}
function tpFeedbackCell(m, o, loaded) {
  if (!m.accepted) return "–";
  if (!loaded) return `<small>Loading…</small>`;
  if (!o || o.error) return "–";
  if (!o.asked) return `<span class="pill fbo-none">None requested</span>`;
  return `<b>${o.replied}</b> in${o.waiting ? ` <span class="pill fbo-wait">${o.waiting} waiting</span>` : ""}${o.splits ? `<br><small>${plural(o.splits, "area", "areas")} where views differ</small>` : ""}`;
}
function tpStatusPill(m) {
  return m.status === "joined" ? (m.accepted ? `<span class="pill ok">Started</span>` : `<span class="pill">Signed in</span>`) : `<span class="pill wait">Invited</span>`;
}
function tpProgress(t, m) {
  const tpl = t.templates.find(x => x.id === m.templateId);
  if (!tpl) return "No role map yet";
  return !m.accepted ? "Not started" : !m.share ? "Not sharing scores" : `${m.scored} of ${tplTotal(tpl)} scored`;
}
function teamPeoplePanel(t) {
  const add = teamAddPeople(t);
  const accepted = t.members.filter(m => m.accepted);
  if (accepted.length && fbOvTid !== t.team.id && !fbOvLoading) fbOvLoad(t.team.id);
  const loaded = fbOvTid === t.team.id && !!fbOv;
  const byEmail = Object.fromEntries((loaded ? fbOv : []).map(x => [x.email, x]));
  const awaiting = accepted.filter(m => tpReviews(m).pending).length;
  const waiting = loaded ? fbOv.reduce((n, o) => n + (o.error ? 0 : o.waiting || 0), 0) : null;
  const notStarted = t.members.filter(m => !m.accepted).length;
  const stat = (n, l) => `<div class="fbo-stat"><b>${n === null ? "…" : n}</b><span>${l}</span></div>`;
  const strip = t.members.length ? `<div class="fbo-strip">${stat(t.members.length, t.members.length === 1 ? "person" : "people")}${stat(awaiting, "awaiting your review")}${stat(waiting, "feedback replies still waiting")}${stat(notStarted, "yet to start")}</div>` : "";
  const rows = t.members.map(m => {
    const tpl = t.templates.find(x => x.id === m.templateId);
    return `<tr><td class="fbo-name">${m.username ? avatarMarkup(m.username, m.avatarAt, "sm") + " " : ""}<b>${esc(m.name || m.username || m.email)}</b>${m.name || m.username ? `<small>${esc(m.email)}</small>` : ""}<div>${tpStatusPill(m)}</div></td><td>${tpl ? esc(tpl.role) : `<span class="hint">No role map yet</span>`}<br><small>${esc(tpProgress(t, m))}</small></td><td>${tpReviewCell(m)}</td><td>${tpFeedbackCell(m, byEmail[m.email], loaded)}</td><td><button type="button" class="btn small primary" data-tp-open="${esc(m.email)}">Open</button></td></tr>`;
  }).join("");
  const table = rows ? `<div class="table-wrap"><table class="team-table fbo-table"><thead><tr><th>Person</th><th>Role map</th><th>Review</th><th>Feedback</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : `<div class="empty">No one yet. Add colleagues below.</div>`;
  const bulk = features.email && notStarted ? `<button type="button" class="btn" data-send-all>Email everyone who hasn’t started</button>` : "";
  return `${strip}<div class="section-head"><h3 class="group-heading">Your team (${t.members.length})</h3>${bulk}</div>${table}${add.invite}<details class="detail tp-add" ${t.members.length && !add.invite ? "" : "open"}><summary>＋ Add people</summary>${add.form}</details>`;
}
var tpSum = {}, tpSumKey = "", tpSumBusy = false;
function tpSumLoad(t, m) {
  const key = t.team.id + "|" + m.email;
  if (tpSumKey === key || tpSumBusy) return;
  tpSumBusy = true; tpSumKey = key;
  api("/api/feedback/team?teamId=" + encodeURIComponent(t.team.id) + "&member=" + encodeURIComponent(m.email)).then(r => { tpSum[key] = (r.people || [])[0] || { error: true }; }).catch(() => { tpSum[key] = { error: true }; }).finally(() => { tpSumBusy = false; render(); });
}
function tpTile(cls, label, big, sub) { return '<div class="tp-sum tp-' + cls + '"><span>' + label + '</span><b>' + big + '</b><small>' + sub + '</small></div>'; }
function tpSummary(t, m, tpl) {
  if (!m.accepted) return "";
  tpSumLoad(t, m);
  const total = tpl ? tplTotal(tpl) : 0, { recs, pending } = tpReviews(m);
  const latest = [...recs].sort((x, y) => String(y.submittedAt).localeCompare(String(x.submittedAt)))[0];
  let self;
  if (!m.share) self = recs.length ? tpTile("ok", "Self-assessment", "Submitted", esc(latest.label) + " sent for review") : tpTile("none", "Self-assessment", "Not shared", "Scores aren’t shared with you");
  else if (total && m.scored >= total) self = tpTile("ok", "Self-assessment", "Complete", "All " + total + " focus areas scored" + (recs.length ? " · submitted for review" : ""));
  else self = tpTile(m.scored ? "wait" : "none", "Self-assessment", m.scored ? "In progress" : "Not started", m.scored + " of " + total + " focus areas scored" + (recs.length ? " · submitted for review" : ""));
  const o = tpSum[t.team.id + "|" + m.email];
  let fb;
  if (!o) fb = tpTile("none", "Feedback", "…", "Loading");
  else if (o.error) fb = tpTile("none", "Feedback", "–", "Couldn’t load just now");
  else if (!o.asked) fb = tpTile("none", "Feedback", "None requested", "Ask colleagues on the Feedback tab");
  else fb = tpTile(o.waiting ? "wait" : "ok", "Feedback", o.asked + " requested", o.replied + " submitted" + (o.waiting ? " · " + o.waiting + " waiting" : ""));
  let mg;
  if (!latest) mg = tpTile("none", "Manager review", "Not started", "No self-assessment submitted yet");
  else if (pending) mg = tpTile("wait", "Manager review", "Awaiting you", esc(pending.label) + " submitted " + esc(rvDate(pending.submittedAt)));
  else mg = tpTile("ok", "Manager review", "Completed", esc(latest.label) + " returned " + esc(rvDate(latest.returnedAt)));
  return '<div class="tp-sums">' + self + fb + mg + '</div>';
}
function teamPersonPage(t) {
  const m = t.members.find(x => x.email === teamPerson);
  if (!m) { teamPerson = ""; return teamPeoplePanel(t); }
  const tpl = t.templates.find(x => x.id === m.templateId);
  const name = m.name || m.username || m.email;
  const tabsList = m.accepted ? TP_TABS : TP_TABS.slice(0, 1);
  const tabs = `<nav class="tabs" aria-label="${esc(name)}">${tabsList.map(([k, l]) => `<button type="button" class="tab ${teamPTab === k ? "active" : ""}" data-tp-tab="${k}">${l}</button>`).join("")}</nav>`;
  let body;
  if (teamPTab === "review" && m.accepted) body = tpReviewTab(t, m);
  else if ((teamPTab === "feedback" || teamPTab === "report" || teamPTab === "cf") && m.accepted) {
    fbMember = m.email;
    fbEnsure(`m:${t.team.id}:${m.email}`, `/api/feedback/panel?teamId=${encodeURIComponent(t.team.id)}&member=${encodeURIComponent(m.email)}`);
    const d = fbPanelData;
    body = !d ? `<div class="empty">Loading…</div>` : d.error ? `<div class="empty">${esc(d.error)}</div>` : teamPTab === "cf" ? cfmSection(d) : teamPTab === "report" ? fbReport(d) : fbPanelView({ split: true });
  } else {
    body = tpOverview(t, m, tpl);
    if (m.accepted) {
      fbMember = m.email;
      fbEnsure(`m:${t.team.id}:${m.email}`, `/api/feedback/panel?teamId=${encodeURIComponent(t.team.id)}&member=${encodeURIComponent(m.email)}`);
      if (fbPanelData && !fbPanelData.error) body += watchersSection(fbPanelData);
    }
  }
  return `<section class="tp-page"><button class="back" type="button" data-tp-back>← Everyone</button><div class="section-head"><div><div class="eyebrow">${esc(tpl ? tpl.role : "Team member")}</div><h2>${esc(name)}</h2><p class="hint">${esc(m.email)}</p></div><div>${tpStatusPill(m)}</div></div>${tpSummary(t, m, tpl)}${tabs}${body}</section>`;
}
function tpOverview(t, m, tpl) {
  const name = m.name || m.username || m.email, first = String(name).split(" ")[0];
  const cards = m.accepted ? (() => {
    const { pending, last, recs } = tpReviews(m);
    const rvText = pending ? `${esc(pending.label)} was submitted ${esc(rvDate(pending.submittedAt))} and is waiting for you.` : last ? `${esc(last.label)} was returned ${esc(rvDate(last.returnedAt))}.` : `${esc(first)} hasn’t submitted a self-assessment for review yet.`;
    return `<div class="tp-cards"><article class="group-card"><div class="eyebrow">Review</div><h3>${pending ? "Awaiting your review" : last ? "Up to date" : "No review yet"}</h3><p class="hint">${rvText}${recs.length > 1 ? ` ${plural(recs.length, "review")} so far.` : ""}</p><div class="actions"><button type="button" class="btn ${pending ? "primary" : ""}" data-tp-tab="review">${pending ? "Review now" : "Open reviews"}</button></div></article><article class="group-card"><div class="eyebrow">Feedback</div><h3>What colleagues say</h3><p class="hint">Ask colleagues for feedback about ${esc(first)}, read the combined report, compare it with their self-assessment and add watchers.</p><div class="actions"><button type="button" class="btn primary" data-tp-tab="feedback">Open feedback</button></div></article><article class="group-card"><div class="eyebrow">Cloudflare review</div><h3>Your written response</h3><p class="hint">Draft your answers to the four Cloudflare review questions from ${esc(first)}’s scores and the feedback.</p><div class="actions"><button type="button" class="btn" data-tp-tab="cf">Open Cloudflare review</button></div></article></div>`;
  })() : `<div class="detail"><p class="hint">Once ${esc(first)} has accepted their role map you can review their self-assessment, ask colleagues for feedback and draft your Cloudflare review here.</p></div>`;
  const manage = `<section class="detail tp-manage"><h3>Role map and invitation</h3><div class="inline-form"><label class="label" for="tpBoard">Role map</label><select class="text" id="tpBoard" data-assign-member="${esc(m.email)}">${tplOptions(t, m.templateId, "— No role map yet —")}</select></div><p class="hint">${esc(tpProgress(t, m))}${m.emailedAt ? ` · invited by email ${esc(new Date(m.emailedAt).toLocaleDateString())}` : ""}</p><div class="actions">${features.email && !m.accepted ? `<button type="button" class="btn" data-send-one="${esc(m.email)}">${m.emailedAt ? "Resend" : "Email"} invitation</button>` : ""}<button type="button" class="btn danger" data-member-remove="${esc(m.email)}">Remove from team</button></div></section>`;
  return cards + manage;
}
function tpReviewTab(t, m) {
  if (reviewOpen && reviewOpen.memberEmail === m.email) return reviewEditor(t);
  const name = m.name || m.username || m.email, { recs, pending, last } = tpReviews(m);
  if (progressMember === m.email) return `<button class="back" type="button" data-rv-back>← Reviews</button>${recs.length ? rvProgress(recs, name) : `<div class="empty">No reviews yet.</div>`}`;
  if (!recs.length) return `<section class="detail"><p class="hint">When ${esc(String(name).split(" ")[0])} submits their self-assessment you’ll get an email. You can then add your own score and a comment on each competency, and return it to them.</p></section>`;
  const list = [...recs].reverse().map(r => {
    const btn = r.id === pending?.id ? `<button type="button" class="btn primary small" data-rv-open="${esc(r.id)}">Review now</button>` : r.id === last?.id ? `<button type="button" class="btn small" data-rv-open="${esc(r.id)}">Edit your review</button>` : "";
    return `<tr><td><b>${esc(r.label)}</b></td><td>${esc(rvDate(r.submittedAt))}</td><td>${rvStatusPill(r).replace("Awaiting manager", "Awaiting your review")}</td><td class="actions">${btn}</td></tr>`;
  }).join("");
  return `<section><p class="hint">Each review is kept, so you can both see how things change. Your review is only shown to ${esc(String(name).split(" ")[0])} once you return it.</p><div class="table-wrap"><table class="team-table"><thead><tr><th>Review</th><th>Submitted</th><th>Status</th><th></th></tr></thead><tbody>${list}</tbody></table></div><div class="actions">${recs.length > 1 || last ? `<button type="button" class="btn" data-rv-progress="${esc(m.email)}">Progress over time</button>` : ""}</div></section>`;
}
document.addEventListener("click", event => {
  const t = event.target;
  const o = t.closest?.("[data-tp-open]");
  if (o) { tpSumKey = ""; teamPerson = o.dataset.tpOpen; teamPTab = o.dataset.tpTab || "overview"; reviewOpen = null; progressMember = ""; fbMember = ""; fbPanelKey = ""; fbReqOpen = false; render(); window.scrollTo({ top: 0 }); return; }
  const tb = t.closest?.("[data-tp-tab]");
  if (tb) { if (reviewOpen) { clearTimeout(rvSaveTimer); rvPersist(false).catch(() => {}); } tpSumKey = ""; fbPanelKey = ""; teamPTab = tb.dataset.tpTab; reviewOpen = null; progressMember = ""; fbReqOpen = false; render(); window.scrollTo({ top: 0 }); return; }
  if (t.closest?.("[data-tp-back]")) { teamPerson = ""; teamPTab = "overview"; reviewOpen = null; progressMember = ""; fbMember = ""; fbPanelKey = ""; fbReqOpen = false; fbOvTid = ""; render(); return; }
});

// ---- Manager review: colleague feedback alongside, and the final report ----
function rvColl(t, rec, noLoad) {
  const key = "m:" + t.team.id + ":" + rec.memberEmail;
  if (!noLoad) fbEnsure(key, "/api/feedback/panel?teamId=" + encodeURIComponent(t.team.id) + "&member=" + encodeURIComponent(rec.memberEmail));
  const d = fbPanelKey === key && fbPanelData && !fbPanelData.error ? fbPanelData : null;
  const map = {};
  let replies = 0;
  if (d) {
    replies = (d.report.reviewers || []).filter(x => !/ review$/.test(x.rel)).length;
    for (const g of d.report.groups) for (const a of g.areas) {
      const v = a.scores.filter(x => !/ review$/.test(x.rel)).map(x => x.score);
      if (v.length) map[a.id] = { avg: Math.round(v.reduce((x, y) => x + y, 0) / v.length * 10) / 10, n: v.length };
    }
  }
  return { d, map, replies };
}
function rvCollBar(coll, name) {
  const first = String(name).split(" ")[0];
  const text = !coll.d ? "Loading the feedback…" : coll.replies ? coll.replies + (coll.replies === 1 ? " colleague has" : " colleagues have") + " given feedback on " + esc(first) + ". Their average for each competency is shown beside the scores below." : "No colleague feedback has come in for " + esc(first) + " yet.";
  return '<div class="detail rv-coll"><div><b>Colleague feedback</b><p class="hint">' + text + '</p></div><button type="button" class="btn small" data-tp-tab="feedback">Open the feedback</button></div>';
}
var RV_FIN = [["overview", "Executive summary", "text", 5], ["roleOverview", "Role map overview", "text", 4], ["strengths", "Key strengths", "list", 5], ["development", "Key improvement areas", "list", 5], ["feedback", "What colleagues said", "list", 4], ["perception", "Where views differ", "list", 3], ["actions", "Next steps", "list", 4], ["closing", "Closing note", "text", 3]];
function rvScoresTable(sc, selfLabel) {
  if (!sc || !sc.length) return "";
  return '<div class="tmatrix-wrap"><table class="team-table"><thead><tr><th>Area of the role</th><th class="c">' + selfLabel + '</th><th class="c">Colleagues</th><th class="c">Manager</th></tr></thead><tbody>' + sc.map(r => '<tr><td>' + esc(r.title) + '</td><td class="c">' + fbChip(r.self) + '</td><td class="c">' + fbChip(r.others) + '</td><td class="c">' + fbChip(r.manager) + '</td></tr>').join("") + '</tbody></table></div>';
}
function rvFinalScores(rec) {
  const coll = teamOpen ? rvColl(teamOpen, rec, true) : { map: {}, d: null };
  const old = (rec.final && rec.final.scores) || [];
  const r1 = x => x === null || x === undefined ? null : Math.round(x * 10) / 10;
  return rvSections(rec).map(sec => {
    const v = coll.d ? sec.areas.map(a => coll.map[a.id] && coll.map[a.id].avg).filter(x => x) : [];
    const prev = old.find(o => o.title === sec.title) || {};
    return { title: sec.title, self: r1(rvAvg(rec, sec, rvS)), others: coll.d ? (v.length ? r1(v.reduce((x, y) => x + y, 0) / v.length) : null) : (prev.others === undefined ? null : prev.others), manager: r1(rvAvg(rec, sec, rvM)) };
  });
}
function rvFinalSection(rec, name) {
  const first = String(name).split(" ")[0], f = rec.final;
  const head = '<div class="detail rv-final"><div class="eyebrow">Final report</div><h3>Final report for ' + esc(name) + '</h3>';
  if (!f) return head + '<p class="hint">The report has these parts: ' + RV_FIN.map(x => x[1]).join(", ").toLowerCase() + ', plus a table of scores by area. Once you have scored the review, Hive drafts every part from your scores and comments, ' + esc(first) + '’s self-assessment and the colleague feedback. You can then edit each part, or ask Hive to rewrite just that part. ' + esc(first) + ' only sees it when you share the review.</p><div class="actions"><button type="button" class="btn primary" data-rv-final="new">✨ Draft the final report with Hive</button></div></div>';
  const parts = RV_FIN.map(x => {
    const k = x[0], val = x[2] === "list" ? esc((f[k] || []).join("\n")) : esc(f[k] || "");
    return '<div class="rv-fin-sec"><label class="label">' + x[1] + (x[2] === "list" ? ' <small>one point per line</small>' : '') + '</label>' + (k === "overview" ? '<textarea class="text" rows="2" data-rv-fin="headline" placeholder="Headline: one sentence">' + esc(f.headline || "") + '</textarea>' : '') + '<textarea class="text" rows="' + x[3] + '" data-rv-fin="' + k + '">' + val + '</textarea><div class="rv-fin-ask"><input class="text" data-rv-secfb="' + k + '" maxlength="300" placeholder="Tell Hive what to change in this part (optional)" aria-label="Instruction for ' + esc(x[1]) + '"><button type="button" class="btn small" data-rv-final="section" data-sec="' + k + '">✨ Rewrite</button></div></div>';
  }).join("");
  const scores = rvFinalScores(rec);
  return head + '<p class="hint">Drafted by Hive from your review. Edit any part, or ask Hive to rewrite just that part. Changes save with your draft and are shared with ' + esc(first) + ' when you share the review.</p><h4>Scores by area</h4>' + rvScoresTable(scores, "Self") + parts + '<div class="rv-fin-update"><label class="label">Ask Hive to change the whole report</label><textarea class="text" rows="2" id="rvFinFb" maxlength="600" placeholder="e.g. Make it shorter, be more direct about delegation, add more on their stakeholder work"></textarea><div class="actions"><button type="button" class="btn" data-rv-final="update">✨ Redraft everything</button><button type="button" class="btn" data-rv-finpdf>Preview as PDF</button></div></div></div>';
}
function rvFinalView(rec) {
  const f = rec.final;
  if (!f) return "";
  const p = (t, v) => v ? '<div class="rv-final-part"><h4>' + t + '</h4><p>' + esc(v) + '</p></div>' : "";
  const ul = (title, arr, cls) => arr && arr.length ? '<div class="rv-secfb-c ' + cls + '"><b>' + title + '</b><ul>' + arr.map(x => '<li>' + esc(x) + '</li>').join("") + '</ul></div>' : "";
  return '<div class="detail rv-final-ro"><div class="eyebrow">Final report</div><p class="fb-headline">' + esc(f.headline) + '</p>' + p("Executive summary", f.overview) + p("Role map overview", f.roleOverview) + (f.scores && f.scores.length ? '<div class="rv-final-part"><h4>Scores by area</h4>' + rvScoresTable(f.scores, "You") + '</div>' : "") + '<div class="rv-secfb">' + ul("Key strengths", f.strengths, "good") + ul("Key improvement areas", f.development, "grow") + '</div><div class="rv-secfb">' + ul("What colleagues said", f.feedback, "ask") + ul("Where views differ", f.perception, "ask") + '</div><div class="rv-secfb">' + ul("Next steps", f.actions, "gap") + '</div>' + p("Closing note", f.closing) + '<div class="actions"><button type="button" class="btn" data-rv-finpdf>Download as PDF</button></div></div>';
}
function rvFinalPrint(rec, ro) {
  const f = rec.final;
  if (!f) { showToast("There is no final report yet."); return; }
  const headers = ro ? (f.scores || []) : rvFinalScores(rec);
  const model = { headers, hasSelf: headers.some(h => h.self !== null), hasMgr: headers.some(h => h.manager !== null) };
  const who = ro ? rec.role : memberDisplayName(teamOpen, rec.memberEmail) + " · " + rec.role;
  const para = (t, v) => v ? '<h3 class="prv-h">' + t + '</h3><p class="prv-overview">' + esc(v) + '</p>' : "";
  const box = (t, arr, cls) => arr && arr.length ? fbpBox(t, arr, cls) : "";
  const html = '<section class="pr-sec pr-first prv">' + fbpBanner("Hive · Final review report", who, rec.label + " · " + fbpDate() + (ro ? " · from " + rec.manager : "")) + '<div class="prv-headline">' + esc(f.headline) + '</div>' + para("Executive summary", f.overview) + para("Role map overview", f.roleOverview) + (headers.length ? fbpCompare(model) : "") + '<div class="prv-boxes">' + box("Key strengths", f.strengths, "good") + box("Key improvement areas", f.development, "grow") + box("What colleagues said", f.feedback, "ask") + box("Where views differ", f.perception, "ask") + box("Next steps", f.actions, "gap") + '</div>' + para("Closing note", f.closing) + '</section>';
  fbPrintHtml(html, "Final review report - " + rec.role);
}
function fbIndividual(d) {
  const revs = (d.report.reviewers || []).filter(x => !/ review$/.test(x.rel));
  if (!revs.length) return "";
  const same = (x, rv) => x.who === rv.who && x.rel === rv.rel;
  const cards = revs.map(rv => {
    const all = [];
    const secs = d.report.groups.map(g => {
      const rows = g.areas.map(a => { const s = a.scores.find(x => same(x, rv)), un = (a.unsure || []).some(x => same(x, rv)); return s || un ? { a, s } : null; }).filter(Boolean);
      rows.forEach(r => { if (r.s) all.push(r.s.score); });
      const well = g.well.filter(x => same(x, rv)), imp = g.improve.filter(x => same(x, rv));
      if (!rows.length && !well.length && !imp.length) return "";
      return '<div class="fbi-sec"><h5>' + esc(g.title) + '</h5>' + (rows.length ? '<ul class="fbi-rows">' + rows.map(r => '<li><span>' + esc(r.a.title) + '</span>' + (r.s ? fbChip(r.s.score) : '<span class="fb-mini fb-mini-unsure" title="Not sure how to review this">?</span>') + (r.a.self ? '<small>self ' + esc(r.a.self) + '</small>' : '') + '</li>').join("") + '</ul>' : "") + (well.length ? '<p><b>Does well:</b> ' + well.map(x => esc(x.text)).join(" ") + '</p>' : "") + (imp.length ? '<p><b>Could improve:</b> ' + imp.map(x => esc(x.text)).join(" ") + '</p>' : "") + '</div>';
    }).join("");
    const overall = d.report.overall.filter(x => same(x, rv));
    const av = all.length ? Math.round(all.reduce((x, y) => x + y, 0) / all.length * 10) / 10 : null;
    return '<details class="fbi"><summary><b>' + esc(rv.who) + '</b> <small>' + esc(rv.rel) + '</small>' + (av !== null ? ' <span class="fbi-avg">Average ' + fbChip(av) + '</span>' : "") + '</summary>' + (overall.length ? '<div class="fbi-overall"><b>Overall:</b> ' + overall.map(x => esc(x.text)).join(" ") + '</div>' : "") + secs + '</details>';
  }).join("");
  return '<section class="detail fb-report"><h3>Individual feedback <small>' + revs.length + '</small></h3><p class="hint">Open a reviewer to see exactly what they scored and wrote.</p>' + cards + '</section>';
}
function fbAreaTable(d) {
  const isMgr = x => / review$/.test(x.rel);
  const avg = v => v.length ? Math.round(v.reduce((x, y) => x + y, 0) / v.length * 10) / 10 : null;
  const data = d.report.groups.map(g => {
    const o = [], s = [], m = [];
    g.areas.forEach(a => { a.scores.forEach(x => (isMgr(x) ? m : o).push(x.score)); if (a.self) s.push(Number(a.self)); });
    return { g, o: avg(o), s: avg(s), m: avg(m), n: o.length };
  }).filter(x => x.o !== null || x.s !== null || x.m !== null);
  if (!data.length) return "";
  const hasS = data.some(x => x.s !== null), hasM = data.some(x => x.m !== null);
  const rows = data.map(x => {
    const gap = x.o !== null && x.s !== null ? Math.round((x.o - x.s) * 10) / 10 : null;
    const tag = gap === null ? "" : Math.abs(gap) < 0.5 ? '<span class="fb-tag">Aligned</span>' : gap > 0 ? '<span class="fb-tag low">Others higher by ' + gap.toFixed(1) + '</span>' : '<span class="fb-tag high">Others lower by ' + Math.abs(gap).toFixed(1) + '</span>';
    return '<tr><td>' + esc(x.g.title) + '</td>' + (hasS ? '<td class="c">' + fbChip(x.s) + '</td>' : "") + '<td class="c">' + fbChip(x.o) + '</td>' + (hasM ? '<td class="c">' + fbChip(x.m) + '</td>' : "") + '<td>' + tag + '</td></tr>';
  }).join("");
  return '<div class="fb-areas"><h4>Consolidated score by area</h4><div class="tmatrix-wrap"><table class="team-table"><thead><tr><th>Area of the role</th>' + (hasS ? '<th class="c">Self</th>' : "") + '<th class="c">Colleagues</th>' + (hasM ? '<th class="c">Manager</th>' : "") + '<th>Compared with self</th></tr></thead><tbody>' + rows + '</tbody></table></div></div>';
}
document.addEventListener("click", async event => {
  const t = event.target;
  const g = t.closest?.("[data-rv-final]");
  if (g && reviewOpen && teamOpen) {
    const kind = g.dataset.rvFinal, sec = kind === "section" ? g.dataset.sec : "", fbText = kind === "update" ? (document.getElementById("rvFinFb")?.value || "") : sec ? (document.querySelector('[data-rv-secfb="' + sec + '"]')?.value || "") : "";
    const label = g.textContent;
    g.disabled = true; g.textContent = "Drafting…";
    clearTimeout(rvSaveTimer);
    try {
      await rvPersist(false);
      const res = await api("/api/team/review/final", { method: "POST", body: JSON.stringify({ teamId: teamOpen.team.id, id: reviewOpen.id, feedback: fbText, section: sec }) });
      reviewOpen.final = res.final; rvMarkUnshared(); showToast("Final report drafted."); render();
    } catch (error) { showToast(error.message); g.disabled = false; g.textContent = label; }
    return;
  }
  if (t.closest?.("[data-rv-finpdf]")) {
    const rec = reviewOpen || (reviewsMine || []).find(r => r.id === rvViewId);
    if (rec) rvFinalPrint(rec, !reviewOpen);
  }
});
var fbIsMgr = d => d.role === "manager" && !!d.team && !d.watcher;
function fbMgrNote(d) { return fbIsMgr(d) ? '<div class="detail rv-coll"><div><b>Next step</b><p class="hint">When you have read the feedback, go to My Review to score the review, adjust it, and draft the final report for them.</p></div><button type="button" class="btn small primary" data-tp-tab="review">Go to Review</button></div>' : ""; }
// ---- Start-up: runs last, so every declaration above is initialised before the first render ----
if (new URLSearchParams(location.search).has("renewed")) {
  root.innerHTML = `<section class="loading-error"><div class="eyebrow">Hive</div><h1>You are signed in again</h1><p>You can close this tab and go back to the Hive tab you were using. It carries on by itself.</p><p><a class="btn primary" href="/hive">Open Hive here instead</a></p></section>`;
  try { window.close(); } catch { /* the user can close it */ }
} else try {
  const result = await api("/api/state"); state = result.state; viewer = result.viewer; profile = result.profile || null; countries = result.countries || []; if (profile) viewer.username = profile.username; myPublished = result.published || {}; features = result.features || {}; company = result.company || null; applyTheme(company); assignments = result.assignments || []; myTeams = result.myTeams || []; offers = result.offers || []; normalize(); await applyLocation(); render();
} catch (error) {
  root.innerHTML = `<section class="loading-error"><div class="eyebrow">Sign-in required</div><h1>Hive</h1><p>${esc(error.message)}</p><p class="hint">Open this app through its Cloudflare Access-protected link and sign in with an allowed account. If you’re still blocked, ask the Access administrator to add an Allow policy for your email.</p></section>`;
}
