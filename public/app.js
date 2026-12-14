// ===================== helpers =====================
async function fetchJSON(url, opts) {
  const res = await fetch(url, opts);
  const text = await res.text();
  if (!res.ok) {
    // The server explains its refusals in plain words; anything else (a proxy page, say) gets the status
    let msg;
    try { const j = JSON.parse(text); msg = j.error || j.detail; } catch {}
    throw new Error(msg || `The server could not complete the request (${res.status} ${res.statusText}).`);
  }
  try { return JSON.parse(text); } catch { return {}; }
}
const $  = (s, r=document) => r.querySelector(s);
const $$ = (s, r=document) => Array.from(r.querySelectorAll(s));
const el = (t, props={}, ...kids) => {
  const n = Object.assign(document.createElement(t), props);
  kids.flat().forEach(k => n.append(k));
  return n;
};
function badge(txt){ return el("span",{className:"badge",textContent:txt}); }
// Escape untrusted text before interpolating it into an innerHTML template
function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
// Dialogs: focus moves in on open and back on close; Escape, Cancel, and Tab behave as expected
const FOCUSABLE = "a[href], button:not([disabled]), input:not([disabled]):not([tabindex='-1']), select, textarea";
let modalOpener = null;
function showModal(id) {
  const m = $(id);
  if (!m) return;
  modalOpener = document.activeElement;
  m.classList.remove("hidden");
  m.classList.add("flex");
  $$(FOCUSABLE, m).find(n => n.offsetParent !== null)?.focus();
}
function hideModal(id) {
  const m = typeof id === "string" ? $(id) : id;
  if (!m || m.classList.contains("hidden")) return;
  m.classList.add("hidden");
  m.classList.remove("flex");
  modalOpener?.focus?.();
  modalOpener = null;
}
document.addEventListener("keydown", e => {
  const m = $$("[role='dialog']").find(d => !d.classList.contains("hidden"));
  if (!m) return;
  if (e.key === "Escape" && m.id !== "export-modal") return hideModal(m);
  if (e.key !== "Tab") return;
  const nodes = $$(FOCUSABLE, m).filter(n => n.offsetParent !== null);
  const edge = e.shiftKey ? nodes[0] : nodes.at(-1);
  if (document.activeElement === edge || !m.contains(document.activeElement)) {
    e.preventDefault();
    (e.shiftKey ? nodes.at(-1) : nodes[0])?.focus();
  }
});
document.addEventListener("click", e => {
  const btn = e.target.closest("[data-close-modal]");
  if (btn) hideModal(btn.closest("[role='dialog']"));
});
// Server-side notices about fetching (robots.txt, noarchive, bot protection)
function alertFetchWarnings(warnings) {
  if (warnings?.length) alert(`Note about this site:\n\n• ${warnings.join("\n• ")}`);
}

function getExportOptions() {
  return {
    includeToc: !!optToc?.checked,
    showPageNumbers: !!optPageNumbers?.checked
  };
}

// ===================== state & element refs =====================
let currentProject = null;
let sortableInstance = null;
let _allProjects = []; // dashboard cache for filtering
let currentUser = null;

function canEditProject(project) {
  if (!currentUser || !project) return false;
  return !!currentUser.is_admin || currentUser.username === project.author_username;
}

function canEditCurrentProject() {
  return canEditProject(currentProject);
}

function updateProjectPermissionUI() {
  const canEdit = canEditCurrentProject();
  const isLoggedIn = !!currentUser;
  const isViewingOtherUsersProject = !!currentProject && isLoggedIn && !canEdit;

  for (const id of ["#addContentCard", "#dragHint"]) $(id)?.classList.toggle("hidden", !canEdit);
  saveProjectBtn?.classList.toggle("hidden", !canEdit);

  const copyBtn = $("#copyEditBtn");
  if (copyBtn) copyBtn.classList.toggle("hidden", !isViewingOtherUsersProject);

  if (projectName) {
    projectName.readOnly = !canEdit;
    projectName.classList.toggle("bg-gray-100", !canEdit);
    projectName.classList.toggle("bg-white", canEdit);
  }
  if (projectKeywords) {
    projectKeywords.readOnly = !canEdit;
    projectKeywords.classList.toggle("bg-gray-100", !canEdit);
    projectKeywords.classList.toggle("bg-white", canEdit);
  }
}

async function refreshMe() {
  currentUser = await fetchJSON("/api/me").catch(()=>null);
  
  // Toggle admin button
  const addUserBtn = $("#addUserBtn");
  if (addUserBtn) addUserBtn.classList.toggle("hidden", !(currentUser?.is_admin));
  
  for (const id of ["#importProjectBtn", "#btnExportBundle", "#bundle-help"]) $(id)?.classList.toggle("hidden", !currentUser?.is_admin);
  
  // Toggle logout button
  const logoutBtn = $("#logoutBtn");
  if (logoutBtn) logoutBtn.classList.toggle("hidden", !currentUser);
  
  // Update profile button text
  const profileBtn = $("#profileBtn");
  if (profileBtn) {
    profileBtn.textContent = currentUser ? "Profile" : "Log In";
  }
  
  // Toggle UI elements based on authentication status
  updateUIForAuthStatus();
}

function updateUIForAuthStatus() {
  const isLoggedIn = !!currentUser;
  
  // Hide/show elements based on auth status
  const newProjectBtn = $("#newProjectBtn");
  const commentForm = $("#commentForm");
  
  // For anonymous users, hide creation/editing features
  if (newProjectBtn) newProjectBtn.style.display = isLoggedIn ? 'block' : 'none';
  if (commentForm) commentForm.style.display = isLoggedIn ? 'block' : 'none';
  
  // Note: Copy & Edit button visibility is handled separately in openProject()
  // based on project ownership logic
  updateProjectPermissionUI();
  
  // Show login prompt for anonymous users in project view
  showLoginPrompts(!isLoggedIn);
}

function showLoginPrompts(show) {
  // Remove existing login prompts
  document.querySelectorAll('.login-prompt').forEach(el => el.remove());
  
  if (!show) return;
  
  // Add login prompt to editor section
  const editorSection = $("#editor");
  if (editorSection && !editorSection.classList.contains('hidden')) {
    const prompt = document.createElement('div');
    prompt.className = 'login-prompt bg-gray-50 border border-gray-200 rounded p-4 mb-4';
    prompt.innerHTML = `
      <div class="flex items-center gap-2">
        <svg class="w-5 h-5 text-gray-600" fill="currentColor" viewBox="0 0 20 20">
          <path fill-rule="evenodd" d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7-4a1 1 0 11-2 0 1 1 0 012 0zM9 9a1 1 0 000 2v3a1 1 0 001 1h1a1 1 0 100-2v-3a1 1 0 00-1-1H9z" clip-rule="evenodd"></path>
        </svg>
        <div>
          <p class="text-gray-800 font-medium">Login Required</p>
          <p class="text-gray-700 text-sm">You can view and export this project, but you need to <strong>log in</strong> to edit, comment, or create projects.</p>
        </div>
      </div>
    `;
    
    // Insert at the top of editor section - safer approach
    if (editorSection.firstChild) {
      editorSection.insertBefore(prompt, editorSection.firstChild);
    } else {
      editorSection.appendChild(prompt);
    }
  }
}

// Dashboard
const projectsSection = $("#projects");
const projectList     = $("#projectList");   // <tbody>
const projectEmpty    = $("#projectEmpty");
const projectSearch   = $("#projectSearch");
const newProjectBtn   = $("#newProjectBtn");

// Editor
const editorSection   = $("#editor");
const backBtn         = $("#backBtn");
const projectName     = $("#projectName");
const projectKeywords = $("#projectKeywords");
const saveProjectBtn  = $("#saveProjectBtn");
const editorEl        = $("#editor");

// Add content (unified form)
const addContentForm  = $("#addContentForm");
const kindSelect      = $("#kindSelect");
const titleInput      = $("#titleInput");
const urlRow          = $("#urlRow");
const urlInput        = $("#urlInput");
const fileInput       = $("#fileInput");
const headingInput    = $("#headingInput");

// Export
const optToc          = $("#optToc");
const optPageNumbers  = $("#optPageNumbers");
const exportPdfBtn    = $("#btnExportPdf");
const exportEpubBtn   = $("#btnExportEpub");

// Items table
const itemsTbody      = $("#itemsTbody");

// Global error visibility (handy while iterating)
window.addEventListener("error", e => console.error("Uncaught:", e.error || e.message));
window.addEventListener("unhandledrejection", e => console.error("Unhandled:", e.reason));

// Emailed password links look like /#reset=<token>; the fragment never reaches the server logs
async function openResetFromLink() {
  const m = /^#reset=([\w-]+)$/.exec(location.hash);
  if (!m) return;
  history.replaceState(null, "", location.pathname + location.search); // drop the token from the address bar
  try {
    const info = await fetchJSON("/api/auth/reset-password/check", { method:"POST", headers:{ "Content-Type":"application/json" }, body: JSON.stringify({ token: m[1] }) });
    const f = $("#resetPasswordForm");
    f.dataset.token = m[1];
    f.username.value = info.username;
    $("#resetPasswordModalTitle").textContent = info.purpose === "welcome" ? "Welcome! Choose your password" : "Choose a new password";
    $("#resetPasswordFor").textContent = `Account: ${info.username}`;
    showModal("#resetPasswordModal");
  } catch (err) { alert(err.message); }
}

// ===================== boot =====================
window.addEventListener("DOMContentLoaded", () => {
  init().catch(e => { console.error(e); alert("Init failed: " + e.message); });
  // Bind logout button
  const logoutBtn = document.getElementById("logoutBtn");
  if (logoutBtn) {
    logoutBtn.addEventListener("click", async () => {
      await fetch("/api/auth/logout", { method: "POST" });
      window.location.href = "/";
    });
  }
});

async function init() {
  await refreshMe();
  await refreshProjectList();
  bindGlobalUI();
  bindKindUI(); // make sure URL row is correct on load
  await openResetFromLink();
  // Always refresh dashboard after login/logout
  window.addEventListener("login", async () => {
    await refreshMe();
    await refreshProjectList();
  });
  window.addEventListener("logout", async () => {
    await refreshMe();
    await refreshProjectList();
  });
}

// ===================== keywords utils =====================
function getKeywordsFromOptions(opts) {
  const k = (opts && Array.isArray(opts.keywords)) ? opts.keywords : [];
  return k.map(s => String(s || "").trim()).filter(Boolean);
}
function parseKeywordsCSV(csv) {
  return (csv || "")
    .split(",")
    .map(s => s.trim())
    .filter(Boolean);
}

// ===================== access requests (admin) =====================
async function loadAccessRequests() {
  try {
    const requests = await fetchJSON("/api/access-requests");
    const section = $("#accessRequestsSection");
    const list = $("#accessRequestsList");
    const noRequests = $("#noAccessRequests");
    
    if (!section || !list) return;
    
    // Show section for admins
    section.classList.remove("hidden");
    
    if (!requests || requests.length === 0) {
      list.innerHTML = "";
      noRequests?.classList.remove("hidden");
      return;
    }
    
    noRequests?.classList.add("hidden");
    
    list.innerHTML = requests.map(req => `
      <div class="border rounded p-3 bg-gray-50" data-request-id="${escapeHtml(req.id)}">
        <div class="flex items-start justify-between mb-2">
          <div>
            <div class="font-semibold">${escapeHtml(req.first_name)} ${escapeHtml(req.last_name)}</div>
            <div class="text-sm text-gray-600">${escapeHtml(req.email)}</div>
            ${req.affiliation ? `<div class="text-sm text-gray-600">${escapeHtml(req.affiliation)}</div>` : ''}
          </div>
          <div class="text-xs text-gray-500">
            ${new Date(req.created_at).toLocaleDateString()}
          </div>
        </div>
        <div class="flex gap-2 justify-end">
          <button class="decline-request px-3 py-1.5 rounded border border-gray-300 hover:bg-gray-100 text-sm" data-id="${escapeHtml(req.id)}">
            Decline
          </button>
          <button class="approve-request px-3 py-1.5 rounded bg-green-600 hover:bg-green-700 text-white text-sm" data-id="${escapeHtml(req.id)}">
            Approve
          </button>
        </div>
      </div>
    `).join('');
    
    // Add event listeners
    list.querySelectorAll('.approve-request').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        const id = e.target.dataset.id;
        if (confirm('Approve this access request? The user will receive an email with login credentials.')) {
          try {
            await fetchJSON(`/api/access-requests/${id}/approve`, { method: 'POST' });
            alert('Request approved! User will receive an email with credentials.');
            await loadAccessRequests();
          } catch (err) {
            alert('Error: ' + err.message);
          }
        }
      });
    });
    
    list.querySelectorAll('.decline-request').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        const id = e.target.dataset.id;
        if (confirm('Decline this access request? The user will be notified via email.')) {
          try {
            await fetchJSON(`/api/access-requests/${id}/decline`, { method: 'POST' });
            alert('Request declined. User has been notified.');
            await loadAccessRequests();
          } catch (err) {
            alert('Error: ' + err.message);
          }
        }
      });
    });
  } catch (err) {
    console.error('Failed to load access requests:', err);
  }
}

// ===================== dashboard =====================
async function refreshProjectList() {
  await refreshMe();
  _allProjects = await fetchJSON("/api/projects");
  renderProjectList(_allProjects, projectSearch?.value || "");
}

function renderProjectList(rows, query) {
  if (!projectList) return;

  const q = (query || "").toLowerCase().trim();
  projectList.innerHTML = "";

  const filtered = rows.filter(p => {
    const name = (p.name || "").toLowerCase();
    const kws = getKeywordsFromOptions(p.options || {}).join(", ").toLowerCase();
    return !q || name.includes(q) || kws.includes(q);
  });

  if (!filtered.length) {
    projectEmpty?.classList.remove("hidden");
    return;
  }
  projectEmpty?.classList.add("hidden");

  filtered.forEach(p => {
    const created = new Date(p.created_at || Date.now()).toLocaleString?.() || "";
    const updated = new Date(p.updated_at || p.created_at || Date.now()).toLocaleString?.() || "";
    const kws = getKeywordsFromOptions(p.options || {}).join(", ");
    const owner = p.author_username || "—";

    const tr = el("tr", { className: "border-t border-gray-200 hover:bg-gray-50" });

    tr.append(
      el("td", { className: "p-2 align-top" },
        el("button", {
          className: "text-left w-full font-semibold text-brand-600 hover:underline",
          onclick: () => openProject(p.id)
        }, p.name || "(Untitled)")
      ),
      el("td", { className: "p-2 align-top text-gray-700" }, created),
      el("td", { className: "p-2 align-top text-gray-700" }, updated),
      el("td", { className: "p-2 align-top text-gray-800 break-words" }, kws || "—"),
      el("td", { className: "p-2 align-top text-gray-700" }, owner),
      (() => {
        const td = el("td", { className: "p-2 align-top flex gap-1" });
        td.append(
          el("button", {
            className: "px-2 py-1 rounded bg-brand-600 hover:bg-brand-700 active:bg-brand-800 text-white text-xs",
            onclick: () => openProject(p.id)
          }, "Open")
        );
        if (currentUser?.is_admin) {
          td.append(
            el("button", {
              className: "px-2 py-1 rounded bg-gray-300 hover:bg-gray-400 text-black text-xs",
              onclick: async (e) => {
                e.stopPropagation();
                if (confirm("Are you sure you want to delete this project?")) {
                  try {
                    console.log("Attempting to delete project", p.id);
                    const resp = await fetchJSON(`/api/projects/${p.id}`, { method: "DELETE" });
                    console.log("Delete response:", resp);
                    await refreshProjectList();
                    alert("Project deleted.");
                  } catch (err) {
                    console.error("Delete failed:", err);
                    alert("Delete failed: " + err.message);
                  }
                }
              }
            }, "Delete")
          );
        }
        return td;
      })()
    );

    projectList.append(tr);
  });
}

// ===================== navigation =====================
async function openProject(id){
  try{
    const p = await fetchJSON(`/api/projects/${id}`);
    currentProject = p;

    if (projectName)     projectName.value = p.name || "";
    if (projectKeywords) projectKeywords.value = getKeywordsFromOptions(p.options).join(", ");
    if (optToc)          optToc.checked = (p.options?.includeToc !== false);
    if (optPageNumbers)  optPageNumbers.checked = (p.options?.showPageNumbers !== false);

    projectsSection?.classList.add("hidden");
    editorSection?.classList.remove("hidden");
    if (editorEl) editorEl.dataset.projectId = p.id;

    // --- NEW: meta strip (version/owner), copy button visibility, version log ---
    const meta = $("#projectMeta");
    if (meta) meta.textContent = `Version: ${p.version_text || 'v1'}  ·  Owner: ${p.author_username || '—'}`;

    await refreshMe();
    updateProjectPermissionUI();

    const tbody = $("#versionLogTbody");
    if (tbody) {
      let rows = await fetchJSON(`/api/projects/${id}/version-log`).catch(()=>[]);
      // If this is a copy and the first log is not the original, prepend the original
      if (rows.length && rows[0].action === "copy" && rows[0].from_version === null) {
        // Fetch original project info
        const proj = await fetchJSON(`/api/projects/${id}`).catch(()=>null);
        if (proj && proj.parent_project_id) {
          // Fetch parent version log
          const parentRows = await fetchJSON(`/api/projects/${proj.parent_project_id}/version-log`).catch(()=>[]);
          if (parentRows.length) {
            // Find the original creation log
            const orig = parentRows.find(r => r.action === "create");
            if (orig) rows = [orig, ...rows];
          }
        }
      }
      tbody.innerHTML = "";
      for (const r of rows) {
        const tr = el("tr", { className:"border-t" });
        tr.append(
          el("td",{className:"p-2"}, new Date(r.created_at).toLocaleString()),
          el("td",{className:"p-2"}, r.actor_username),
          el("td",{className:"p-2"}, r.action),
          el("td",{className:"p-2"}, `${r.from_version || '—'} → ${r.to_version}`)
        );
        tbody.append(tr);
      }
    }
    
    // Load comments
    await loadComments(id);
    // ---------------------------------------------------------------------------

    await renderItems();
    ensureSortable();
  }catch(e){
    console.error(e);
    alert("Failed to open project: " + e.message);
  }
}

function goToProjects() {
  currentProject = null;
  editorSection?.classList.add("hidden");
  projectsSection?.classList.remove("hidden");
  refreshProjectList().catch(console.error);
}

// ===================== bindings =====================
function bindGlobalUI(){
  // New project
  newProjectBtn?.addEventListener("click", async () => {
    if (!currentUser) {
      alert("Please log in to create projects");
      return;
    }
    openProjectModal("new");
  });

  // Copy & Edit
  $("#copyEditBtn")?.addEventListener("click", async () => {
    if (!currentProject) return;
    await refreshMe();
    if (!currentUser) {
      alert("Please login first (Profile → Login).");
      return;
    }
    openProjectModal("copy");
  });

  $("#projectForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = e.target;
    const copying = f.dataset.mode === "copy";
    const body = { copyrightAck: f.copyrightAck.checked };
    if (!copying) Object.assign(body, { name: f.elements.name.value.trim(), options: { showPageNumbers: true, includeToc: true, keywords: [] } });
    $("#projectSubmit").disabled = true;
    try {
      const p = await fetchJSON(copying ? `/api/projects/${currentProject.id}/copy` : "/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body)
      });
      hideModal("#projectModal");
      await refreshProjectList();
      await openProject(p.id);
    } catch (err) {
      alert(`${copying ? "Copy" : "Create"} failed: ${err.message}`);
    } finally {
      $("#projectSubmit").disabled = false;
    }
  });

  // Admin: import a project file
  $("#importProjectBtn")?.addEventListener("click", () => {
    const form = $("#importForm");
    form.reset();
    $("#importError").classList.add("hidden");
    $("#importTarget").replaceChildren(
      el("option", { value: "" }, "A new project"),
      ..._allProjects.map(p => el("option", { value: p.id }, `${p.name || "(Untitled)"} (${p.author_username || "no owner"})`))
    );
    $("#importNameRow").classList.remove("hidden");
    showModal("#importModal");
  });
  $("#importTarget")?.addEventListener("change", e => $("#importNameRow").classList.toggle("hidden", !!e.target.value));
  $("#importForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const submit = $("#importSubmit"), error = $("#importError");
    const fd = new FormData(e.target);
    fd.set("copyrightAck", String(e.target.copyrightAck.checked));
    submit.disabled = true;
    submit.textContent = "Importing…";
    error.classList.add("hidden");
    try {
      const r = await fetchJSON("/api/projects/import", { method: "POST", body: fd });
      hideModal("#importModal");
      await refreshProjectList();
      await openProject(r.id);
    } catch (err) {
      error.textContent = err.message;
      error.classList.remove("hidden");
    } finally {
      submit.disabled = false;
      submit.textContent = "Import";
    }
  });

  // Admin: export the project itself
  $("#btnExportBundle")?.addEventListener("click", async (e) => {
    if (!currentProject) return;
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const missing = await downloadFrom(`/api/projects/${currentProject.id}/bundle`);
      if (missing.length) alert(`These items were left out because their uploaded files are missing from the server:\n\n• ${missing.join("\n• ")}`);
    } catch (err) {
      alert("Export failed: " + err.message);
    } finally {
      btn.disabled = false;
    }
  });

  // Profile button -> if not logged in, show login; else show profile
  $("#profileBtn")?.addEventListener("click", async ()=>{
    await refreshMe();
    if (!currentUser) {
      showModal("#loginModal");
      return;
    }
    // populate profile form
    const prof = await fetchJSON("/api/profile").catch(()=>null);
    const f = $("#profileForm");
    if (f && prof) {
      f.first_name.value = prof.first_name||"";
      f.last_name.value  = prof.last_name||"";
      f.affiliation.value= prof.affiliation||"";
      f.email.value      = prof.email||"";
      f.current_password.value = "";
      f.new_password.value     = "";
    }
    
    // If admin, load pending access requests
    if (currentUser.is_admin) {
      await loadAccessRequests();
    }
    
    showModal("#profileModal");
  });

  $("#profileClose")?.addEventListener("click", ()=>{
    hideModal("#profileModal");
  });

  $("#loginClose")?.addEventListener("click", ()=>{
    hideModal("#loginModal");
  });

  $("#forgotPasswordBtn")?.addEventListener("click", async ()=>{
    const typed = $("#login_username")?.value.trim();
    const email = typed || prompt("Enter your username or email address:")?.trim();
    if (!email) return;
    try {
      const r = await fetchJSON("/api/auth/forgot-password", { method:"POST", headers:{ "Content-Type":"application/json" }, body: JSON.stringify({ email }) });
      alert(r.message);
    } catch (err) { alert(err.message); }
  });

  $("#resetPasswordClose")?.addEventListener("click", ()=> hideModal("#resetPasswordModal"));

  $("#resetPasswordForm")?.addEventListener("submit", async (e)=>{
    e.preventDefault();
    const f = e.target;
    if (f.password.value !== f.confirm.value) return alert("The two passwords don't match.");
    try {
      await fetchJSON("/api/auth/reset-password", { method:"POST", headers:{ "Content-Type":"application/json" }, body: JSON.stringify({ token: f.dataset.token, password: f.password.value }) });
      f.reset();
      hideModal("#resetPasswordModal");
      alert("Password saved. Please log in with your new password.");
      showModal("#loginModal");
    } catch (err) { alert(err.message); }
  });

  $("#loginForm")?.addEventListener("submit", async (e)=>{
    e.preventDefault();
    const fd = new FormData(e.target);
    const body = Object.fromEntries(fd.entries());
        try {
          await fetchJSON("/api/auth/login", { method:"POST", headers:{ "Content-Type":"application/json" }, body: JSON.stringify(body) });
          hideModal("#loginModal");
          await refreshMe();
          await refreshProjectList();
          alert("Logged in.");
        } catch (err) { alert(err.message); }
  });

  $("#profileForm")?.addEventListener("submit", async (e)=>{
    e.preventDefault();
    const fd = new FormData(e.target);
    const { email, ...body } = Object.fromEntries(fd.entries()); // email is read-only
    if (!body.new_password) { delete body.new_password; delete body.current_password; }
    else if (!body.current_password) return alert("Enter your current password to set a new one.");
    try {
      const r = await fetchJSON("/api/profile", { method:"PUT", headers:{ "Content-Type":"application/json" }, body: JSON.stringify(body) });
      hideModal("#profileModal");
      await refreshMe();
      alert(r.passwordChanged ? "Profile saved and password changed. Other devices have been signed out." : "Profile saved.");
    } catch (err) { alert(err.message); }
  });

  // Request Access modal handlers
  $("#requestAccessBtn")?.addEventListener("click", ()=>{
    hideModal("#loginModal");
    showModal("#requestAccessModal");
  });

  $("#requestAccessClose")?.addEventListener("click", ()=>{
    hideModal("#requestAccessModal");
  });

  $("#requestAccessForm")?.addEventListener("submit", async (e)=>{
    e.preventDefault();
    const fd = new FormData(e.target);
    const body = Object.fromEntries(fd.entries());
    try {
      const result = await fetchJSON("/api/access-request", { 
        method:"POST", 
        headers:{ "Content-Type":"application/json" }, 
        body: JSON.stringify(body) 
      });
      hideModal("#requestAccessModal");
      $("#requestAccessForm").reset();
      alert(result.message || "Access request submitted! You'll receive an email if your request is approved.");
    } catch (err) { 
      alert("Error: " + err.message); 
    }
  });

  // Admin: Add User
  $("#addUserBtn")?.addEventListener("click", ()=>{
    showModal("#addUserModal");
    // Reset to single user tab
    showSingleUserTab();
  });
  $("#addUserClose")?.addEventListener("click", ()=>{
    hideModal("#addUserModal");
  });
  $("#bulkUploadClose")?.addEventListener("click", ()=>{
    hideModal("#addUserModal");
  });
  
  // Tab switching for Add User modal
  function showSingleUserTab() {
    $("#addUserForm")?.classList.remove("hidden");
    $("#bulkUploadForm")?.classList.add("hidden");
    $("#singleUserTab")?.classList.add("border-brand-600", "text-brand-600", "font-semibold");
    $("#singleUserTab")?.classList.remove("text-gray-600");
    $("#bulkUploadTab")?.classList.remove("border-brand-600", "text-brand-600", "font-semibold");
    $("#bulkUploadTab")?.classList.add("text-gray-600");
    $("#bulkUploadStatus")?.classList.add("hidden");
  }
  
  function showBulkUploadTab() {
    $("#addUserForm")?.classList.add("hidden");
    $("#bulkUploadForm")?.classList.remove("hidden");
    $("#bulkUploadTab")?.classList.add("border-brand-600", "text-brand-600", "font-semibold");
    $("#bulkUploadTab")?.classList.remove("text-gray-600");
    $("#singleUserTab")?.classList.remove("border-brand-600", "text-brand-600", "font-semibold");
    $("#singleUserTab")?.classList.add("text-gray-600");
  }
  
  $("#singleUserTab")?.addEventListener("click", showSingleUserTab);
  $("#bulkUploadTab")?.addEventListener("click", showBulkUploadTab);
  
  // Single user form submission
  $("#addUserForm")?.addEventListener("submit", async (e)=>{
    e.preventDefault();
    const fd = new FormData(e.target);
    const body = Object.fromEntries(fd.entries());
    body.is_admin = !!fd.get("is_admin");
    try {
      const r = await fetchJSON("/api/admin/users", { method:"POST", headers:{ "Content-Type":"application/json" }, body: JSON.stringify(body) });
      hideModal("#addUserModal");
      alert(r.message || "User created.");
      e.target.reset();
    } catch (err) { alert(err.message); }
  });
  
  // Bulk CSV upload form submission
  $("#bulkUploadForm")?.addEventListener("submit", async (e)=>{
    e.preventDefault();
    const fd = new FormData(e.target);
    const statusDiv = $("#bulkUploadStatus");
    
    try {
      if (statusDiv) {
        statusDiv.textContent = "Uploading and processing CSV...";
        statusDiv.className = "text-gray-700 bg-gray-100 p-2 rounded";
        statusDiv.classList.remove("hidden");
      }
      
      const res = await fetch("/api/admin/users/bulk", { method: "POST", body: fd });
      const result = await res.json();
      
      if (!res.ok) {
        throw new Error(result.error || "Upload failed");
      }
      
      if (statusDiv) {
        let msg = `✓ ${result.message}\n`;
        if (result.results?.errors?.length > 0) {
          msg += `\nErrors/Warnings:\n${result.results.errors.join('\n')}`;
        }
        statusDiv.textContent = msg;
        statusDiv.className = "text-green-700 bg-green-50 p-3 rounded border border-green-200 whitespace-pre-wrap text-sm";
      }
      
      e.target.reset();
      
      // Auto-close after 3 seconds if no errors
      if (!result.results?.errors?.length) {
        setTimeout(() => {
          hideModal("#addUserModal");
        }, 3000);
      }
    } catch (err) {
      console.error("Bulk upload error:", err);
      if (statusDiv) {
        statusDiv.textContent = `✗ Error: ${err.message}`;
        statusDiv.className = "text-red-700 bg-red-50 p-2 rounded border border-red-200";
      }
    }
  });

  // Save project (name + options + keywords)
  saveProjectBtn?.addEventListener("click", async () => {
    if (!currentUser) {
      alert("Please log in to save projects");
      return;
    }
    if (!currentProject) return;
    if (!canEditCurrentProject()) {
      alert("You can only edit your own projects. Use Copy and Edit.");
      return;
    }

    const keywordsCsv = parseKeywordsCSV(projectKeywords?.value);

    await fetchJSON(`/api/projects/${currentProject.id}`, {
      method:"PUT",
      headers:{"Content-Type":"application/json"},
      body: JSON.stringify({
        name: projectName?.value?.trim() || "Untitled Project",
        options: {
          includeToc: !!optToc?.checked,
          showPageNumbers: !!optPageNumbers?.checked,
          keywords: keywordsCsv
        }
      })
    });

    alert("Project saved successfully!");
  });

  // Back
  backBtn?.addEventListener("click", (e) => { e.preventDefault(); goToProjects(); });

  // Live search
  projectSearch?.addEventListener("input", () => {
    renderProjectList(_allProjects, projectSearch.value);
  });

  // Unified Add Content form
  addContentForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!currentUser) {
      alert("Please log in to add content");
      return;
    }
    if (!currentProject) return;
    if (!canEditCurrentProject()) {
      alert("You can only edit your own projects. Use Copy and Edit.");
      return;
    }

    const fd       = new FormData(addContentForm);
    const kind     = (fd.get("kind") || "url").toLowerCase();     // url | wikipedia | image | file | heading | titlepage
    const title    = (fd.get("title") || "").trim();
    const url      = (fd.get("url") || "").trim();
    const file     = fd.get("file");
    const subtitle = (fd.get("subtitle") || "").trim();

    try {
      // 1) Heading
      if (kind === "heading") {
        if (!title) return alert("Please provide a heading title.");
        await fetchJSON(`/api/projects/${currentProject.id}/items`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ type: "heading", title })
        });
        addContentForm.reset();
        kindSelect.value = "url";
        bindKindUI();
        await refreshProjectState();
        return;
      }

      // 2) Title Page
      if (kind === "titlepage") {
        await fetchJSON(`/api/projects/${currentProject.id}/items`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ type: "titlepage", title, options: { subtitle } })
        });
        addContentForm.reset();
        kindSelect.value = "url";
        bindKindUI();
        await refreshProjectState();
        return;
      }

      // 3) Otherwise, process by kind
      if (kind === "image") {
        // Prefer file if provided; else expect a URL
        if (file && file.size > 0) {
          if (!file.type?.startsWith("image/")) {
            return alert("Please choose an image file for the Image type.");
          }
          const up = new FormData();
          up.append("file", file);
          if (title) up.append("title", title);
          up.append("options", JSON.stringify({ caption: title || "", widthPct: 80 }));

          const res = await fetch(`/api/projects/${currentProject.id}/items/upload`, {
            method: "POST",
            body: up
          });
          if (!res.ok) throw new Error(await res.text());
        } else {
          if (!url) return alert("Please provide an image URL.");
          await fetchJSON(`/api/projects/${currentProject.id}/items`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              type: "image",
              title,
              url,
              options: { caption: title || "", widthPct: 80 }
            })
          });
        }

      } else if (kind === "file") {
        // DOCX / PDF / Image upload
        if (!(file && file.size > 0)) return alert("Please choose a file.");
        const up = new FormData();
        up.append("file", file);
        if (title) up.append("title", title);
        if (file.type?.startsWith("image/")) {
          up.append("options", JSON.stringify({ caption: title || "", widthPct: 80 }));
        }
        const res = await fetch(`/api/projects/${currentProject.id}/items/upload`, {
          method: "POST",
          body: up
        });
        if (!res.ok) throw new Error(await res.text());

      } else {
        // url / wikipedia
        if (!url) return alert("Please provide a URL.");
        const cacheContent = kind === "url" && document.getElementById("cacheContentCheckbox")?.checked;
        const added = await fetchJSON(`/api/projects/${currentProject.id}/items`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            type: (kind === "wikipedia" ? "wikipedia" : "url"),
            title,
            url,
            cacheContent
          })
        });
        alertFetchWarnings(added.warnings);
      }

      addContentForm.reset();
      kindSelect.value = "url";
      bindKindUI();
      await refreshProjectState();
    } catch (err) {
      console.error(err);
      alert("Add failed: " + err.message);
    }
  });

  // Export (progress modal + SSE)
  exportPdfBtn?.addEventListener("click", () => {
    const id = editorEl?.dataset?.projectId || currentProject?.id;
    if (!id) return alert("No active project selected.");
    window.startExport(id, "pdf", getExportOptions());
  });

  exportEpubBtn?.addEventListener("click", () => {
    const id = editorEl?.dataset?.projectId || currentProject?.id;
    if (!id) return alert("No active project selected.");
    window.startExport(id, "epub", getExportOptions());
  });

  const exportMarkdownBtn = $("#btnExportMarkdown");
  exportMarkdownBtn?.addEventListener("click", () => {
    const id = editorEl?.dataset?.projectId || currentProject?.id;
    if (!id) return alert("No active project selected.");
    window.startExport(id, "markdown", getExportOptions());
  });
}

// Toggle URL row & placeholder based on kind
function bindKindUI() {
  if (!kindSelect) return;
  const subtitleRow = $("#subtitleRow");
  const fileRow = $("#fileRow");
  const cacheRow = $("#cacheRow");
  const apply = () => {
    const k = (kindSelect.value || "url").toLowerCase();
    // Hide URL row for: file, heading, titlepage
    if (urlRow) urlRow.classList.toggle("hidden", k === "file" || k === "heading" || k === "titlepage");
    // Hide file row for: heading, titlepage
    if (fileRow) fileRow.classList.toggle("hidden", k === "heading" || k === "titlepage");
    // Show subtitle only for titlepage
    if (subtitleRow) subtitleRow.classList.toggle("hidden", k !== "titlepage");
    // Show cache checkbox only for URL type (not Wikipedia)
    if (cacheRow) cacheRow.classList.toggle("hidden", k !== "url");
    // Update URL placeholder
    if (urlInput) {
      urlInput.placeholder = (k === "image") ? "Image URL (https://...)" : "URL (https://...)";
    }
  };
  kindSelect.addEventListener("change", apply);
  apply();
}

// ===================== project state refresh =====================
async function refreshProjectState(){
  if(!currentProject) return;
  currentProject = await fetchJSON(`/api/projects/${currentProject.id}`);
  updateProjectPermissionUI();
  await renderItems();
  ensureSortable();
}

// ===================== project files =====================
// Save a server response as a file, under the name the server gives it
async function downloadFrom(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText);
  const cd = res.headers.get("Content-Disposition") || "";
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(cd)?.[1];
  const filename = encoded ? decodeURIComponent(encoded) : /filename="?([^";]+)"?/i.exec(cd)?.[1] || "download";
  const href = URL.createObjectURL(await res.blob());
  const a = el("a", { href, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 10_000);
  return JSON.parse(decodeURIComponent(res.headers.get("X-Missing-Items") || "[]"));
}

// One dialog for both ways of starting a project; each needs the copyright confirmation
function openProjectModal(mode) {
  const form = $("#projectForm");
  const copying = mode === "copy";
  form.reset();
  form.dataset.mode = mode;
  form.elements.name.disabled = copying;
  $("#newProjectNameRow").classList.toggle("hidden", copying);
  $("#copyProjectNote").classList.toggle("hidden", !copying);
  $("#copyProjectNote").textContent = copying ? `This makes your own copy of “${currentProject.name}” that you can edit.` : "";
  $("#projectModalTitle").textContent = copying ? "Copy and Edit" : "New Project";
  $("#projectSubmit").textContent = copying ? "Create Copy" : "Create Project";
  showModal("#projectModal");
}

// ===================== items rendering =====================
function iconForType(t){
  const map = { heading:"HEADING", url:"URL", wikipedia:"WIKI", docx:"DOCX", pdf:"PDF", image:"IMAGE", titlepage:"TITLE" };
  return badge(map[t] || t?.toUpperCase?.() || "");
}

function makeEditableText(value, placeholder, onSave){
  const wrap = el("div",{className:"cell"});
  const view = el("div",{className:"cell-view",textContent:value||"",title:"Click to edit"});
  if(!value) view.classList.add("text-gray-400");
  const input = el("input",{className:"cell-input hidden",value,placeholder});
  const finish = async (commit)=>{
    view.classList.remove("hidden"); input.classList.add("hidden");
    if(commit && input.value !== value){
      await onSave(input.value);
      view.textContent = input.value;
      view.classList.toggle("text-gray-400", !input.value);
      value = input.value;
    }
  };
  view.addEventListener("click",()=>{ input.classList.remove("hidden"); view.classList.add("hidden"); input.focus(); input.select(); });
  input.addEventListener("keydown",(e)=>{ if(e.key==="Enter") finish(true); if(e.key==="Escape") finish(false); });
  input.addEventListener("blur",()=>finish(true));
  wrap.append(view,input);
  return wrap;
}

function makeReadOnlyText(value, placeholder = "") {
  const wrap = el("div", { className: "cell" });
  const content = (value || "").trim();
  const view = el("div", {
    className: `cell-view ${content ? "" : "text-gray-400"}`.trim(),
    textContent: content || placeholder
  });
  wrap.append(view);
  return wrap;
}

async function saveItemPartial(it, patch){
  if (!canEditCurrentProject()) {
    alert("You can only edit your own projects. Use Copy and Edit.");
    return;
  }
  await fetchJSON(`/api/projects/${currentProject.id}/items/${it.id}`,{
    method:"PATCH",
    headers:{"Content-Type":"application/json"},
    body: JSON.stringify(patch)
  });
}

async function renderItems(){
  if (!itemsTbody) return;
  itemsTbody.innerHTML = "";
  const items = currentProject?.items || [];
  const canEdit = canEditCurrentProject();
  if(!items.length){
    itemsTbody.append(el("tr",{}, el("td",{colSpan:6,className:"p-3 text-gray-500"},"No items yet.")));
    return;
  }

  items.forEach((it, idx)=>{
    const tr = document.createElement("tr");
    tr.className = "border-t border-gray-200 hover:bg-gray-50";
    tr.dataset.id = it.id;  // for Sortable.toArray()
    tr.id = it.id;          // extra safety

    // drag handle + index
    const dragTd = document.createElement("td");
    dragTd.className = "p-2 align-top";
    if (canEdit) {
      dragTd.append(
        el("span", {
          className:"drag-handle select-none cursor-move text-gray-600 px-2 py-1 inline-block rounded hover:bg-gray-200",
          title:"Drag to reorder"
        }, "≡")
      );
    }
    dragTd.append(el("span", {className:"text-gray-500 ml-2"}, String(idx+1)));
    tr.appendChild(dragTd);

    // title
    const titleTd = document.createElement("td");
    titleTd.className = "align-top";
    if (canEdit) {
      if (it.type === "titlepage") {
        titleTd.append(makeEditableText(it.title||"","Title Page",(v)=>saveItemPartial(it,{title:(v||"").trim()||"Untitled"})));
      } else {
        titleTd.append(makeEditableText(it.title||"","Title",(v)=>saveItemPartial(it,{title:(v||"").trim()||"Untitled"})));
      }
    } else {
      titleTd.append(makeReadOnlyText(it.title || "", it.type === "titlepage" ? "Title Page" : "Title"));
    }
    tr.appendChild(titleTd);

    // type
    const typeTd = document.createElement("td");
    typeTd.className = "p-2 align-top";
    typeTd.append(iconForType(it.type === "titlepage" ? "titlepage" : it.type));
    tr.appendChild(typeTd);

    // url/file + image opts
    const refTd = document.createElement("td");
    refTd.className = "p-2 align-top space-y-1";
    if (it.type === "url" || it.type === "wikipedia" || (it.type === "image" && it.source_url)) {
      refTd.append(canEdit
        ? makeEditableText(it.source_url||"","https://...", (v)=>saveItemPartial(it,{source_url:(v||"").trim()||null}))
        : makeReadOnlyText(it.source_url || "", "https://...")
      );
    } else if (it.local_path) {
      refTd.append(el("div",{className:"text-xs text-gray-500 break-all"}, it.local_path));
    }
    if (it.type === "titlepage") {
      const opts = it.options || {};
      const subLbl = el("div",{className:"text-xs text-gray-600"},"Subtitle:");
      const subEdit = canEdit
        ? makeEditableText(opts.subtitle||"","optional subtitle",(v)=>saveItemPartial(it,{options:{subtitle:v||""}}))
        : makeReadOnlyText(opts.subtitle || "", "optional subtitle");
      refTd.append(subLbl,subEdit);
    }
    if (it.type === "image") {
      const opts = it.options || {};
      const capLbl = el("div",{className:"text-xs text-gray-600"},"Caption:");
      const capEdit = canEdit
        ? makeEditableText(opts.caption||"","optional caption",(v)=>saveItemPartial(it,{options:{caption:v}}))
        : makeReadOnlyText(opts.caption || "", "optional caption");
      const widthWrap = el("div",{className:"cell"});
      const widthLbl = el("div",{className:"text-xs text-gray-600"},"Width %:");
      const widthInput = el("input",{className:"cell-input",type:"number",min:10,max:100,value:Number(opts.widthPct||80)});
      if (canEdit) {
        widthInput.addEventListener("blur", async ()=>{
          const n = Math.min(100, Math.max(10, Number(widthInput.value||80)));
          if (n !== Number(opts.widthPct||80)) await saveItemPartial(it,{options:{widthPct:n}});
        });
        widthInput.addEventListener("keydown",(e)=>{ if(e.key==="Enter"||e.key==="Escape") widthInput.blur(); });
        widthWrap.append(widthLbl,widthInput);
      } else {
        widthWrap.append(widthLbl, el("div", { className: "text-sm text-gray-700" }, `${Number(opts.widthPct || 80)}`));
      }
      refTd.append(capLbl,capEdit,widthWrap);
    }
    tr.appendChild(refTd);

    // cached column (only for URL type)
    const cachedTd = document.createElement("td");
    cachedTd.className = "p-2 align-top text-center";
    if (it.type === "url") {
      if (canEdit) {
        const checkbox = el("input", {
          type: "checkbox",
          className: "accent-brand-600 cursor-pointer",
          checked: it.cached_content ? true : false,
          title: it.cached_content ? "Using cached content" : "Fetch fresh content on export"
        });
        checkbox.addEventListener("change", async () => {
          try {
            const result = await fetchJSON(`/api/projects/${currentProject.id}/items/${it.id}/cache`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ cache: checkbox.checked })
            });
            it.cached_content = result.cached ? "cached" : null;
            alertFetchWarnings(result.warnings);
            checkbox.title = result.cached ? "Using cached content" : "Fetch fresh content on export";
          } catch (err) {
            console.error("Failed to toggle cache:", err);
            checkbox.checked = !checkbox.checked;
            alert("Failed to toggle cache: " + err.message);
          }
        });
        cachedTd.append(checkbox);
      } else {
        cachedTd.append(el("span", { className: "text-gray-700 text-xs" }, it.cached_content ? "Yes" : "No"));
      }
    } else {
      cachedTd.append(el("span", { className: "text-gray-400" }, "—"));
    }
    tr.appendChild(cachedTd);

    // delete
    const delTd = document.createElement("td");
    delTd.className = "p-2 align-top text-right";
    if (canEdit) {
      const delBtn = el("button",{className:"px-2 py-1 rounded border border-red-600 text-red-700 text-xs hover:bg-red-50"},"Delete");
      delBtn.addEventListener("click", async ()=>{
        if (!confirm("Delete this item?")) return;
        await fetchJSON(`/api/projects/${currentProject.id}/items/${it.id}`, { method:"DELETE" });
        await refreshProjectState();
      });
      delTd.append(delBtn);
    }
    tr.appendChild(delTd);

    itemsTbody.appendChild(tr);
  });
}

// ===================== drag & drop =====================
function ensureSortable(){
  if (!window.Sortable) { console.warn("SortableJS not loaded"); return; }
  if (!itemsTbody) return;

  if (sortableInstance) { try { sortableInstance.destroy(); } catch{} sortableInstance = null; }
  if (!canEditCurrentProject()) return;
  if (!itemsTbody.children.length) return;

  sortableInstance = new Sortable(itemsTbody, {
    animation: 150,
    draggable: "tr",
    handle: ".drag-handle",
    dataIdAttr: "id",
    ghostClass: "bg-gray-100",
    dragClass: "bg-gray-200",
    forceFallback: true,
    fallbackOnBody: true,
    swapThreshold: 0.65,
    setData: (dt, dragEl) => dt.setData('text/plain', dragEl.dataset.id || ''),
    onChoose: (evt) => { const tr = evt.item; if (!tr.id) tr.id = tr.dataset.id || ""; },
    onEnd: async () => {
      let ids = [];
      try { ids = sortableInstance.toArray(); } catch {}
      if (!ids.length) {
        ids = Array.from(itemsTbody.querySelectorAll("tr"))
              .map(tr => tr.dataset.id || tr.id)
              .filter(Boolean);
      }
      const order = ids.map((id, i)=>({ id, position: i+1 }));
      try{
        const res = await fetch(`/api/projects/${currentProject.id}/items/reorder`, {
          method:"PUT",
          headers:{"Content-Type":"application/json"},
          body: JSON.stringify({ order })
        });
        if (!res.ok) throw new Error(await res.text());
        await refreshProjectState();
      }catch(e){
        console.error("Reorder failed:", e);
        alert("Reorder failed: " + e.message);
      }
    }
  });

  $$("#itemsTbody tr").forEach(tr => { if (!tr.id) tr.id = tr.dataset.id || ""; });
}

// ===================== Comments System =====================
async function loadComments(projectId) {
  const commentsSection = $("#commentsSection");
  const commentsList = $("#commentsList");
  const commentsEmpty = $("#commentsEmpty");
  const commentForm = $("#commentForm");
  
  if (!commentsSection) return;
  
  try {
    const comments = await fetchJSON(`/api/projects/${projectId}/comments`);
    
    // Show comments section
    commentsSection.classList.remove("hidden");
    
    // Show/hide comment form based on auth
    if (commentForm) {
      commentForm.style.display = currentUser ? 'block' : 'none';
    }
    
    // Clear existing comments
    commentsList.innerHTML = '';
    
    if (comments.length === 0) {
      commentsEmpty.classList.remove("hidden");
      return;
    }
    
    commentsEmpty.classList.add("hidden");
    
    // Render comments
    for (const comment of comments) {
      const commentEl = createCommentElement(comment);
      commentsList.appendChild(commentEl);
    }
  } catch (err) {
    console.error("Failed to load comments:", err);
  }
}

function createCommentElement(comment) {
  const commentDiv = el("div", { 
    className: "border border-gray-200 rounded p-4 bg-white"
  });
  commentDiv.dataset.commentId = comment.id;
  
  const header = el("div", { className: "flex justify-between items-start mb-2" });
  
  const userInfo = el("div", { className: "text-sm text-gray-600" });
  const displayName = [comment.first_name, comment.last_name].filter(Boolean).join(' ') || comment.user_id;
  userInfo.textContent = `${displayName}${comment.affiliation ? ` (${comment.affiliation})` : ''} • ${new Date(comment.created_at).toLocaleString()}`;
  
  header.appendChild(userInfo);
  
  // Add delete button for comment author or admin
  if (currentUser && (currentUser.username === comment.user_id || currentUser.is_admin)) {
    const deleteBtn = el("button", {
      className: "text-red-600 hover:text-red-800 text-sm",
      textContent: "Delete"
    });
    deleteBtn.addEventListener("click", () => deleteComment(comment.id));
    header.appendChild(deleteBtn);
  }
  
  const commentText = el("div", { 
    className: "text-gray-800",
    textContent: comment.comment_text 
  });
  
  commentDiv.appendChild(header);
  commentDiv.appendChild(commentText);
  
  return commentDiv;
}

async function deleteComment(commentId) {
  if (!confirm("Are you sure you want to delete this comment?")) return;
  
  try {
    await fetchJSON(`/api/comments/${commentId}`, { method: "DELETE" });
    
    // Remove from UI
    const commentEl = $(`[data-comment-id="${commentId}"]`);
    if (commentEl) commentEl.remove();
    
    // Check if we need to show empty state
    const commentsList = $("#commentsList");
    const commentsEmpty = $("#commentsEmpty");
    if (commentsList && commentsList.children.length === 0) {
      commentsEmpty?.classList.remove("hidden");
    }
  } catch (err) {
    console.error("Failed to delete comment:", err);
    alert("Failed to delete comment: " + err.message);
  }
}

// Comment form event listener
$("#addCommentForm")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  
  if (!currentUser) {
    alert("Please log in to comment");
    return;
  }
  
  if (!currentProject) return;
  
  const commentText = $("#commentText");
  if (!commentText || !commentText.value.trim()) {
    alert("Please enter a comment");
    return;
  }
  
  try {
    const newComment = await fetchJSON(`/api/projects/${currentProject.id}/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ comment_text: commentText.value.trim() })
    });
    
    // Clear form
    commentText.value = '';
    
    // Add to UI
    const commentsList = $("#commentsList");
    const commentsEmpty = $("#commentsEmpty");
    
    if (commentsEmpty) commentsEmpty.classList.add("hidden");
    
    const commentEl = createCommentElement(newComment);
    commentsList.insertBefore(commentEl, commentsList.firstChild); // Add to top
    
  } catch (err) {
    console.error("Failed to post comment:", err);
    alert("Failed to post comment: " + err.message);
  }
});
