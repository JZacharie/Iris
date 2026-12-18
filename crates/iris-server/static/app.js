let currentSnapshot = null;
let lastRenderedKey = null;
let clockTimer = null;
let dashboardAutoRefreshTimer = null;
let activeViewMode = "SCREEN";

function openConfigView() {
  activeViewMode = "CONFIG";
  lastRenderedKey = null;
  if (currentSnapshot) render(currentSnapshot);
}

function getRenderViewportSize() {
  const hud = document.getElementById("hud");
  let sidebarWidth = 248;
  if (hud) {
    if (hud.classList.contains("hidden")) {
      sidebarWidth = 0;
    } else if (hud.classList.contains("collapsed")) {
      sidebarWidth = 66;
    } else {
      sidebarWidth = Math.round(hud.getBoundingClientRect().width) || 248;
    }
  }
  const winW = Math.round(window.innerWidth || 1776);
  const winH = Math.round(window.innerHeight || 1166);
  // Snap common tablet widths (1528, 1710, 1776) and height (1122) to exact pre-rendered presets
  const rawW = Math.max(640, winW - sidebarWidth);
  const rawH = Math.max(480, winH - 44);
  let w = rawW;
  if (Math.abs(rawW - 1528) <= 12) w = 1528;
  else if (Math.abs(rawW - 1710) <= 12) w = 1710;
  else if (Math.abs(rawW - 1776) <= 12) w = 1776;
  let h = rawH;
  if (Math.abs(rawH - 1122) <= 16) h = 1122;
  return { w, h };
}

function buildRenderImgUrl(screenId, bustCache = true) {
  const { w, h } = getRenderViewportSize();
  const base = `/api/renders/${encodeURIComponent(screenId)}?w=${w}&h=${h}`;
  return bustCache ? `${base}&t=${Date.now()}` : base;
}

function buildRenderRefreshUrl(screenId) {
  const { w, h } = getRenderViewportSize();
  return `/api/renders/${encodeURIComponent(screenId)}/refresh?w=${w}&h=${h}`;
}

function updateDashboardRenderResolution() {
  if (!currentSnapshot || !currentSnapshot.displayedScreen) return;
  const s = currentSnapshot.displayedScreen;
  if (s.type !== "GRAFANA" && s.type !== "OPEN_OBSERVE" && s.type !== "OPENOBSERVE") return;
  const img = document.getElementById("dashboard-render-img");
  const badge = document.getElementById("dashboard-render-res-badge");
  const { w, h } = getRenderViewportSize();
  if (badge) {
    badge.textContent = `⚡ K8s ${w}×${h}`;
  }
  if (img) {
    img.src = buildRenderImgUrl(s.id, true);
  }
}

function startDashboardAutoRefresh(screenId, refreshSeconds) {
  stopDashboardAutoRefresh();
  const intervalMs = Math.max(15, (refreshSeconds || 60)) * 1000;
  dashboardAutoRefreshTimer = setInterval(() => {
    const img = document.getElementById("dashboard-render-img");
    if (img) {
      img.src = buildRenderImgUrl(screenId, true);
    }
  }, intervalMs);
}

function stopDashboardAutoRefresh() {
  if (dashboardAutoRefreshTimer) {
    clearInterval(dashboardAutoRefreshTimer);
    dashboardAutoRefreshTimer = null;
  }
}

let irisAuthState = { authEnabled: false, authenticated: true, role: null };

async function api(path, method = "GET", body = null) {
  const opts = {
    method,
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" }
  };
  if (body !== null) opts.body = JSON.stringify(body);
  const res = await fetch(path, opts);
  if (res.status === 401) {
    irisAuthState.authenticated = false;
    updateAuthButtonUi();
    if (typeof openModal === "function") openModal("modal-auth");
    try {
      return await res.json();
    } catch {
      return { error: "Authentification requise (401)", auth_required: true };
    }
  }
  return res.json();
}

function updateAuthButtonUi() {
  const btn = document.getElementById("btn-auth-status");
  if (!btn) return;
  if (!irisAuthState.authEnabled) {
    btn.textContent = "🔓 Libre";
    btn.classList.remove("primary");
  } else if (irisAuthState.authenticated) {
    btn.textContent = "🔓 Déverrouillé";
    btn.classList.add("primary");
  } else {
    btn.textContent = "🔒 Verrouillé";
    btn.classList.remove("primary");
  }
}

async function refreshAuthStatus() {
  try {
    const res = await fetch("/api/auth/status", { credentials: "same-origin" });
    if (res.ok) {
      const data = await res.json();
      irisAuthState = {
        authEnabled: Boolean(data.auth_enabled),
        authenticated: Boolean(data.authenticated),
        role: data.role || null
      };
      updateAuthButtonUi();
    }
  } catch (err) {
    console.warn("Auth status check failed:", err);
  }
}

let lastReloadCounter = null;

function connectWs() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${proto}//${location.host}/ws`);
  ws.onmessage = (ev) => {
    try {
      currentSnapshot = JSON.parse(ev.data);
      if (lastReloadCounter !== null && typeof currentSnapshot.reloadCounter === "number" && currentSnapshot.reloadCounter > lastReloadCounter) {
        console.log("Server requested reload, refreshing Iris kiosk page...", currentSnapshot.reloadCounter);
        lastReloadCounter = currentSnapshot.reloadCounter;
        window.location.reload(true);
        return;
      }
      lastReloadCounter = currentSnapshot.reloadCounter;
      render(currentSnapshot);
    } catch (err) {
      console.error("Error processing websocket snapshot:", err);
    }
  };
  ws.onerror = (err) => {
    console.warn("WebSocket error:", err);
  };
  ws.onclose = () => {
    console.log("WebSocket disconnected, reconnecting in 3s...");
    setTimeout(() => {
      api("/api/state").then((snap) => {
        if (snap && snap.screens) {
          currentSnapshot = snap;
          render(snap);
        }
      }).catch(() => {});
      connectWs();
    }, 3000);
  };
}

function render(snap) {
  window._irisLastSnap = snap;
  renderHud(snap);
  renderAlert(snap.activeAlert);
  renderStage(snap);
  updateHitlBadge(snap);
}

function updateHitlBadge(snap) {
  const badge = document.getElementById("hitl-nav-badge");
  if (!badge) return;
  const pendingCount = (snap?.hitlDecisions || []).filter((d) => d.status === "pending").length;
  if (pendingCount > 0) {
    badge.textContent = String(pendingCount);
    badge.style.display = "inline-block";
  } else {
    badge.style.display = "none";
  }
}

const SCREEN_ICONS = {
  ORG_OVERVIEW: "🏠",
  ORG_HOME: "⚡",
  ORG_LIFE_INFRA: "☸️",
  ORG_AGENTS: "🤖",
  ORG_REPORTS: "📑",
  ORG_COCKPIT: "🛰️",
  ORG_RUNNERS: "🏃",
  ORG_3D_PRINT: "🖨️",
  ORG_NEWS: "📰",
  ORG_AGENDA: "📅",
  ORG_NOTES: "📌",
  ORG_CLOCK: "🕒",
  OPEN_OBSERVE: "🔭",
  OPENOBSERVE: "🔭",
  GRAFANA: "📊",
  ORG_STREAM_DECK: "🎛️",
  WEB: "🌐"
};

function screenBadge(s, snap) {
  if (s.type === "ORG_3D_PRINT") {
    const p = snap.printer3d;
    if (p && p.connected && p.state === "PRINTING") return `${p.progressPct}%`;
    if (p && p.plugOn) return "⚡ON";
    return "";
  }
  if (s.type === "ORG_LIFE_INFRA") {
    const unread = (snap.comms?.slackUnread || 0) + (snap.comms?.missedCalls || 0) + (snap.comms?.voicemails || 0);
    return unread > 0 ? String(unread) : "";
  }
  if (s.type === "ORG_AGENTS") {
    const reports = snap.agentReports || [];
    const running = reports.filter((r) => r.status === "running").length;
    if (running > 0) return `${running}⏳`;
    return reports.length > 0 ? String(reports.length) : "";
  }
  if (s.type === "ORG_REPORTS") {
    const cnt = (snap.reports || []).length;
    return cnt > 0 ? String(cnt) : "";
  }
  if (s.type === "ORG_NEWS") {
    const cnt = (snap.infra?.kusanagi?.news || []).length;
    return cnt > 0 ? String(cnt) : "";
  }
  if (s.type === "ORG_NOTES") {
    const todo = (snap.notes || []).filter((n) => !n.done).length;
    return todo > 0 ? String(todo) : "";
  }
  return "";
}

function renderHud(snap) {
  const pills = document.getElementById("screen-pills");
  pills.innerHTML = "";
  const displayedId = snap.displayedScreen?.id;
  const enabledScreens = snap.screens.filter((s) => s.enabled);

  // Sync Top Theme Bar Buttons Active Class
  document.querySelectorAll(".theme-pill-btn").forEach((btn) => {
    const targetScreen = btn.getAttribute("data-screen");
    if (activeViewMode === "SCREEN" && targetScreen === displayedId) {
      btn.classList.add("active");
    } else {
      btn.classList.remove("active");
    }
  });

  const configMenuBtn = document.getElementById("btn-config-menu");
  if (configMenuBtn) {
    configMenuBtn.classList.toggle("active", activeViewMode === "CONFIG");
  }

  const orgTypes = new Set(["ORG_OVERVIEW", "ORG_HOME", "ORG_LIFE_INFRA", "ORG_AGENTS", "ORG_REPORTS", "ORG_COCKPIT", "ORG_RUNNERS", "ORG_3D_PRINT", "ORG_NEWS", "ORG_AGENDA", "ORG_NOTES", "ORG_CLOCK"]);
  const groups = [
    { title: "Quotidien & Maison", items: enabledScreens.filter((s) => orgTypes.has(s.type)) },
    { title: "Observabilité & Poste", items: enabledScreens.filter((s) => !orgTypes.has(s.type)) }
  ];

  groups.forEach((grp) => {
    if (!grp.items.length) return;
    const sec = document.createElement("div");
    sec.className = "nav-section";
    sec.innerHTML = `<div class="nav-section-title">${escapeHtml(grp.title)}</div>`;
    grp.items.forEach((s) => {
      const b = document.createElement("button");
      const isActive = activeViewMode === "SCREEN" && s.id === displayedId && !snap.transientScreen;
      b.className = "nav-item" + (isActive ? " active" : "");
      b.title = s.name;
      const icon = SCREEN_ICONS[s.type] || "🖥️";
      const badge = screenBadge(s, snap);
      b.innerHTML = `
        <span class="nav-icon">${icon}</span>
        <span class="nav-text">${escapeHtml(s.name)}</span>
        ${badge ? `<span class="nav-badge">${escapeHtml(badge)}</span>` : ""}
      `;
      b.onclick = () => {
        activeViewMode = "SCREEN";
        api("/api/screen/select", "POST", { target: s.id });
      };
      sec.appendChild(b);
    });
    pills.appendChild(sec);
  });

  if (snap.transientScreen) {
    const sec = document.createElement("div");
    sec.className = "nav-section";
    sec.innerHTML = `<div class="nav-section-title">Écran Temporaire</div>`;
    const t = document.createElement("button");
    t.className = "nav-item active";
    t.innerHTML = `<span class="nav-icon">⚡</span><span class="nav-text">${escapeHtml(snap.transientScreen.name)}</span>`;
    sec.appendChild(t);
    pills.appendChild(sec);
  }

  const dot = document.getElementById("mqtt-dot");
  dot.className = "dot " + snap.mqttState;
  document.getElementById("mqtt-label").textContent = `MQTT: ${snap.mqttState}`;
  const rotLabel = document.getElementById("rotation-label");
  const rotIcon = document.getElementById("rotation-icon");
  if (rotLabel) {
    rotLabel.textContent = snap.settings.rotationEnabled ? "Rotation : Active (Pause)" : "Rotation : En pause";
  }
  if (rotIcon) {
    rotIcon.textContent = snap.settings.rotationEnabled ? "⏸️" : "▶️";
  }

  const barthes = snap.barthesState || "DEGRE_ZERO";
  const barthesMeta = {
    DEGRE_ZERO: { icon: "🟢", label: "Degré zéro", desc: "Équilibre silencieux — flux nominal" },
    STUDIUM: { icon: "🔵", label: "Studium", desc: "Attention calme — veille organisationnelle" },
    CONNOTATION: { icon: "🟠", label: "Connotation", desc: "Signal faible — tension ressources ou quota" },
    PRESENCE: { icon: "🟣", label: "Présence", desc: "En communication — Teams / Zoom actif" },
    PUNCTUM: { icon: "🔴", label: "Punctum", desc: "Rupture critique — incident actif" }
  }[barthes] || { icon: "🟢", label: "Degré zéro", desc: "" };
  const pill = document.getElementById("barthes-pill");
  if (pill) {
    pill.className = `barthes-pill barthes-${barthes}`;
    pill.innerHTML = `<span>${barthesMeta.icon}</span><span class="barthes-label-text">${escapeHtml(barthesMeta.label)}</span>`;
    pill.title = barthesMeta.desc;
  }
}

function renderAlert(alert) {
  const banner = document.getElementById("alert-banner");
  if (!alert) {
    banner.classList.remove("visible");
    return;
  }
  banner.classList.add("visible");
  document.getElementById("alert-severity").textContent = alert.severity;
  document.getElementById("alert-title").textContent = alert.title;
  document.getElementById("alert-meta").textContent = `• ${alert.source}`;
  document.getElementById("alert-message").textContent = alert.message || "";
  document.getElementById("btn-alert-ack").style.display = alert.acknowledged ? "none" : "inline-block";
}

const GRAFANA_DASHBOARDS = [
  { label: "☸️ K8S Cluster", url: "https://grafana.zacharie.org/d/b9b5adf3-6cdb-409d-86ae-0482e25fc165/k8s-dashboard" },
  { label: "🖥️ Nodes Full", url: "https://grafana.zacharie.org/d/rYdddlPWk/node-exporter-full" },
  { label: "🚀 ArgoCD", url: "https://grafana.zacharie.org/d/qPkgGHg7k/argocd" },
  { label: "🐘 CloudNativePG", url: "https://grafana.zacharie.org/d/cloudnative-pg/cloudnativepg" },
  { label: "🌐 CoreDNS", url: "https://grafana.zacharie.org/d/wY4blRMGz/coredns" },
  { label: "📡 EMQX MQTT", url: "https://grafana.zacharie.org/d/tjRlQw6Zk/emqx-monitoring" },
  { label: "🐰 RabbitMQ", url: "https://grafana.zacharie.org/d/Kn5xm-gZk/rabbitmq-overview" },
  { label: "🔐 Vault", url: "https://grafana.zacharie.org/d/vaults/hashicorp-vault" },
  { label: "🐝 Cilium", url: "https://grafana.zacharie.org/d/cilium-metrics/cilium-metrics" }
];

const OPENOBSERVE_DASHBOARDS = [
  { label: "🔭 Antigravity Complete", id: "7516898066293608448", url: "https://o2-openobserve.p.zacharie.org/web/dashboards/view?org_identifier=default&dashboard=7516898066293608448&folder=default" },
  { label: "📈 Antigravity Metrics", id: "7516898328903180289", url: "https://o2-openobserve.p.zacharie.org/web/dashboards/view?org_identifier=default&dashboard=7516898328903180289&folder=default" },
  { label: "📊 Consommation Gemini", id: "7516531994134597633", url: "https://o2-openobserve.p.zacharie.org/web/dashboards/view?org_identifier=default&dashboard=7516531994134597633&folder=default" },
  { label: "🤖 LLM Consommation", id: "7516513601809571840", url: "https://o2-openobserve.p.zacharie.org/web/dashboards/view?org_identifier=default&dashboard=7516513601809571840&folder=default" },
  { label: "⚡ Pylos AI Gateway", id: "7526637916655718400", url: "https://o2-openobserve.p.zacharie.org/web/dashboards/view?org_identifier=default&dashboard=7526637916655718400&folder=default" },
  { label: "☸️ K8s Clusters", id: "7502190376086695936", url: "https://o2-openobserve.p.zacharie.org/web/dashboards/view?org_identifier=default&dashboard=7502190376086695936&folder=default" },
  { label: "📦 K8s Objects", id: "7502190373440069632", url: "https://o2-openobserve.p.zacharie.org/web/dashboards/view?org_identifier=default&dashboard=7502190373440069632&folder=default" },
  { label: "🏗️ O2 Infra", id: "7502190357904367616", url: "https://o2-openobserve.p.zacharie.org/web/dashboards/view?org_identifier=default&dashboard=7502190357904367616&folder=default" },
  { label: "📨 NATS Messaging", id: "7502190361909927936", url: "https://o2-openobserve.p.zacharie.org/web/dashboards/view?org_identifier=default&dashboard=7502190361909927936&folder=default" },
  { label: "🔐 Vault & OpenBao", id: "7502197767322759168", url: "https://o2-openobserve.p.zacharie.org/web/dashboards/view?org_identifier=default&dashboard=7502197767322759168&folder=default" }
];

function renderStage(snap) {
  const stage = document.getElementById("stage");
  if (activeViewMode === "CONFIG") {
    stopDashboardAutoRefresh();
    lastRenderedKey = null;
    renderConfigPage(stage, snap);
    return;
  }
  const screen = snap.displayedScreen;
  if (!screen) {
    stopDashboardAutoRefresh();
    stage.innerHTML = `<div class="org-view"><h2>Aucun écran configuré</h2></div>`;
    return;
  }

  const key = `${screen.id}|${snap.formattedUrl}|${snap.reloadCounter}|${screen.type}`;
  if (screen.type === "GRAFANA") {
    if (lastRenderedKey === key) return;
    lastRenderedKey = key;
    const rawUrl = (!screen.url || screen.url.endsWith("/d/") || screen.url.endsWith("/d"))
      ? GRAFANA_DASHBOARDS[0].url
      : screen.url;
    const directUrl = (!snap.formattedUrl || snap.formattedUrl.includes("/d/?"))
      ? `${GRAFANA_DASHBOARDS[0].url}?kiosk=tv&theme=dark&refresh=30s`
      : snap.formattedUrl;
    const renderImgUrl = buildRenderImgUrl(screen.id, true);
    const { w: initW, h: initH } = getRenderViewportSize();

    stage.innerHTML = `
      <div class="dashboard-wrap">
        <div class="dashboard-bar">
          <div class="row" style="gap:6px;flex-wrap:nowrap;overflow-x:auto;">
            ${GRAFANA_DASHBOARDS.map((d) => {
              const active = rawUrl.includes(d.url.split("/d/")[1]?.split("/")[0] || d.url);
              return `<button class="pill grafana-preset ${active ? "active" : ""}" data-url="${escapeHtml(d.url)}">${escapeHtml(d.label)}</button>`;
            }).join("")}
          </div>
          <div class="row" style="gap:8px;flex-shrink:0;">
            <button class="btn btn-force-render" id="btn-force-render-dash" style="font-size:12px;padding:5px 10px;">↻ Forcer le rendu</button>
            <span class="render-badge" id="dashboard-render-res-badge">⚡ K8s ${initW}×${initH}</span>
            <a class="btn" href="${escapeHtml(directUrl)}" target="_blank" rel="noopener" style="text-decoration:none;white-space:nowrap;font-size:12px;padding:5px 10px;">↗ Ouvrir en direct</a>
          </div>
        </div>
        <div class="dashboard-img-container">
          <img id="dashboard-render-img" class="dashboard-render-img" src="${renderImgUrl}" alt="Grafana Pré-rendu" />
        </div>
      </div>
    `;

    const renderImgEl = document.getElementById("dashboard-render-img");
    if (renderImgEl) {
      renderImgEl.onload = () => {
        renderImgEl.style.opacity = "1";
        const fb = document.getElementById("btn-force-render-dash");
        if (fb && fb.disabled) {
          fb.textContent = "✓ À jour";
          setTimeout(() => {
            fb.disabled = false;
            fb.textContent = "↻ Forcer le rendu";
          }, 1500);
        }
      };
    }

    stage.querySelectorAll(".grafana-preset").forEach((btn) => {
      btn.onclick = async () => {
        const newUrl = btn.dataset.url;
        if (!newUrl) return;
        stage.querySelectorAll(".grafana-preset").forEach(b => b.classList.remove("active"));
        btn.classList.add("active");
        const imgPre = document.getElementById("dashboard-render-img");
        if (imgPre) imgPre.style.opacity = "0.45";
        const fbPre = document.getElementById("btn-force-render-dash");
        if (fbPre) {
          fbPre.disabled = true;
          fbPre.textContent = "⏳ Rendu K8s...";
        }
        await api("/api/screens", "POST", {
          ...screen,
          url: newUrl
        });
        const fb = document.getElementById("btn-force-render-dash");
        if (fb) {
          fb.disabled = true;
          fb.textContent = "⏳ Rendu K8s...";
        }
        try {
          await api(buildRenderRefreshUrl(screen.id), "POST");
          const img = document.getElementById("dashboard-render-img");
          if (img) img.src = buildRenderImgUrl(screen.id, true);
        } catch (e) {
          const fbErr = document.getElementById("btn-force-render-dash");
          if (fbErr) {
            fbErr.disabled = false;
            fbErr.textContent = "⚠️ Erreur";
            setTimeout(() => {
              fbErr.disabled = false;
              fbErr.textContent = "↻ Forcer le rendu";
            }, 3000);
          }
        }
      };
    });

    const forceBtn = document.getElementById("btn-force-render-dash");
    if (forceBtn) {
      forceBtn.onclick = async () => {
        forceBtn.disabled = true;
        forceBtn.textContent = "⏳ Rendu K8s...";
        const imgPre = document.getElementById("dashboard-render-img");
        if (imgPre) imgPre.style.opacity = "0.45";
        try {
          await api(buildRenderRefreshUrl(screen.id), "POST");
          const img = document.getElementById("dashboard-render-img");
          if (img) img.src = buildRenderImgUrl(screen.id, true);
        } catch (e) {
          forceBtn.disabled = false;
          forceBtn.textContent = "⚠️ Erreur";
          if (imgPre) imgPre.style.opacity = "1";
          setTimeout(() => {
            forceBtn.disabled = false;
            forceBtn.textContent = "↻ Forcer le rendu";
          }, 3000);
        }
      };
    }

    startDashboardAutoRefresh(screen.id, screen.autoRefreshSeconds);
    return;
  }

  if (screen.type === "OPEN_OBSERVE" || screen.type === "OPENOBSERVE") {
    if (lastRenderedKey === key) return;
    lastRenderedKey = key;
    const rawUrl = (!screen.url || screen.url.trim().length === 0 || screen.url.endsWith("/dashboards") || screen.url.endsWith("/dashboards/") || screen.url.includes("k8s-etcd-objects-inventory"))
      ? OPENOBSERVE_DASHBOARDS[0].id
      : screen.url;
    const directUrl = (snap.formattedUrl && !snap.formattedUrl.endsWith("/dashboards") && !snap.formattedUrl.endsWith("/dashboards/") && !snap.formattedUrl.includes("k8s-etcd-objects-inventory"))
      ? snap.formattedUrl
      : (screen.url && screen.url.startsWith("http") && !screen.url.endsWith("/dashboards") && !screen.url.endsWith("/dashboards/") && !screen.url.includes("k8s-etcd-objects-inventory"))
      ? screen.url
      : OPENOBSERVE_DASHBOARDS[0].url;
    const renderImgUrl = buildRenderImgUrl(screen.id, true);
    const { w: initW, h: initH } = getRenderViewportSize();

    stage.innerHTML = `
      <div class="dashboard-wrap">
        <div class="dashboard-bar">
          <div class="row" style="gap:6px;flex-wrap:nowrap;overflow-x:auto;">
            ${OPENOBSERVE_DASHBOARDS.map((d) => {
              const active = rawUrl.includes(d.id);
              return `<button class="pill openobserve-preset ${active ? "active" : ""}" data-url="${escapeHtml(d.url)}">${escapeHtml(d.label)}</button>`;
            }).join("")}
          </div>
          <div class="row" style="gap:8px;flex-shrink:0;">
            <button class="btn btn-force-render" id="btn-force-render-dash" style="font-size:12px;padding:5px 10px;">↻ Forcer le rendu</button>
            <span class="render-badge" id="dashboard-render-res-badge">⚡ K8s ${initW}×${initH}</span>
            <a class="btn" href="${escapeHtml(directUrl)}" target="_blank" rel="noopener" style="text-decoration:none;white-space:nowrap;font-size:12px;padding:5px 10px;">↗ Ouvrir en direct</a>
          </div>
        </div>
        <div class="dashboard-img-container">
          <img id="dashboard-render-img" class="dashboard-render-img" src="${renderImgUrl}" alt="OpenObserve Pré-rendu" />
        </div>
      </div>
    `;

    const renderImgEl = document.getElementById("dashboard-render-img");
    if (renderImgEl) {
      renderImgEl.onload = () => {
        renderImgEl.style.opacity = "1";
        const fb = document.getElementById("btn-force-render-dash");
        if (fb && fb.disabled) {
          fb.textContent = "✓ À jour";
          setTimeout(() => {
            fb.disabled = false;
            fb.textContent = "↻ Forcer le rendu";
          }, 1500);
        }
      };
    }

    stage.querySelectorAll(".openobserve-preset").forEach((btn) => {
      btn.onclick = async () => {
        const newUrl = btn.dataset.url;
        if (!newUrl) return;
        stage.querySelectorAll(".openobserve-preset").forEach(b => b.classList.remove("active"));
        btn.classList.add("active");
        const imgPre = document.getElementById("dashboard-render-img");
        if (imgPre) imgPre.style.opacity = "0.45";
        const fbPre = document.getElementById("btn-force-render-dash");
        if (fbPre) {
          fbPre.disabled = true;
          fbPre.textContent = "⏳ Rendu K8s...";
        }
        await api("/api/screens", "POST", {
          ...screen,
          url: newUrl
        });
        const fb = document.getElementById("btn-force-render-dash");
        if (fb) {
          fb.disabled = true;
          fb.textContent = "⏳ Rendu K8s...";
        }
        try {
          await api(buildRenderRefreshUrl(screen.id), "POST");
          const img = document.getElementById("dashboard-render-img");
          if (img) img.src = buildRenderImgUrl(screen.id, true);
        } catch (e) {
          const fbErr = document.getElementById("btn-force-render-dash");
          if (fbErr) {
            fbErr.disabled = false;
            fbErr.textContent = "⚠️ Erreur";
            setTimeout(() => {
              fbErr.disabled = false;
              fbErr.textContent = "↻ Forcer le rendu";
            }, 3000);
          }
        }
      };
    });

    const forceBtn = document.getElementById("btn-force-render-dash");
    if (forceBtn) {
      forceBtn.onclick = async () => {
        forceBtn.disabled = true;
        forceBtn.textContent = "⏳ Rendu K8s...";
        const imgPre = document.getElementById("dashboard-render-img");
        if (imgPre) imgPre.style.opacity = "0.45";
        try {
          await api(buildRenderRefreshUrl(screen.id), "POST");
          const img = document.getElementById("dashboard-render-img");
          if (img) img.src = buildRenderImgUrl(screen.id, true);
        } catch (e) {
          forceBtn.disabled = false;
          forceBtn.textContent = "⚠️ Erreur";
          if (imgPre) imgPre.style.opacity = "1";
          setTimeout(() => {
            forceBtn.disabled = false;
            forceBtn.textContent = "↻ Forcer le rendu";
          }, 3000);
        }
      };
    }

    startDashboardAutoRefresh(screen.id, screen.autoRefreshSeconds);
    return;
  }

  if (screen.type === "WEB") {
    stopDashboardAutoRefresh();
    if (lastRenderedKey === key) return;
    lastRenderedKey = key;
    if (!snap.formattedUrl) {
      stage.innerHTML = `<div class="org-view"><h2>Aucune URL configurée pour ${screen.name}</h2></div>`;
      return;
    }
    stage.innerHTML = `<iframe class="dashboard-frame" src="${snap.formattedUrl}" allow="fullscreen"></iframe>`;
    return;
  }

  stopDashboardAutoRefresh();
  if (screen.type !== "ORG_COCKPIT") {
    stopCockpitAutoRefresh();
  }
  if (screen.type !== "ORG_RUNNERS") {
    stopRunnersAutoRefresh();
  }
  lastRenderedKey = null;
  if (screen.type === "ORG_OVERVIEW") renderOrgOverview(stage, snap);
  else if (screen.type === "ORG_HOME") renderOrgHome(stage, snap);
  else if (screen.type === "ORG_LIFE_INFRA") renderLifeInfra(stage, snap);
  else if (screen.type === "ORG_AGENTS") renderOrgAgents(stage, snap);
  else if (screen.type === "ORG_REPORTS") renderOrgReports(stage, snap);
  else if (screen.type === "ORG_COCKPIT") renderOrgCockpit(stage, snap);
  else if (screen.type === "ORG_RUNNERS") renderOrgRunners(stage, snap);
  else if (screen.type === "ORG_3D_PRINT" || screen.type === "ORG3_D_PRINT") renderOrg3DPrint(stage, snap);
  else if (screen.type === "ORG_NEWS") renderOrgNews(stage, snap);
  else if (screen.type === "ORG_STREAM_DECK") renderStreamDeck(stage, snap);
  else if (screen.type === "ORG_AGENDA") renderOrgAgenda(stage, snap);
  else if (screen.type === "ORG_NOTES") renderOrgNotes(stage, snap);
  else if (screen.type === "ORG_CLOCK") renderOrgClock(stage);
  else {
    stage.innerHTML = `<div class="org-view"><h2>Écran non reconnu : ${escapeHtml(screen.name || screen.id)} (${escapeHtml(screen.type)})</h2></div>`;
  }
}

let activeAgentsFilter = "ALL";
let showTriggerAgentForm = false;
let expandedReportIds = new Set();
let collapsedReportIds = new Set();
let agentTriggerStatusMsg = "";

const UPGRADE_AGENTS = new Set(["antigravity-pr-updater", "gitops-upgrader", "github-pr-manager"]);
const DEV_AGENTS = new Set(["antigravity-dev", "antigravity-cli"]);

function formatAgentStatusMeta(r) {
  if (r.status === "running") {
    return { css: "running", pillText: "⏳ En cours" };
  }
  if (r.status === "succeeded") {
    if (r.isRealSuccess === false) {
      return { css: "warning", pillText: "⚠️ Succès partiel" };
    }
    return { css: "succeeded", pillText: "✅ Succès" };
  }
  return { css: "failed", pillText: "❌ Échec" };
}

function formatDurationSecs(secs) {
  if (secs == null || Number.isNaN(Number(secs))) return "—";
  const s = Math.max(0, Math.round(Number(secs)));
  if (s < 60) return `${s}s`;
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  return `${mins}m ${rem}s`;
}

function renderRecentAgentReportsCard(snap, btnId, hideIfEmpty) {
  const reports = snap.agentReports || [];
  if (hideIfEmpty && !reports.length) return "";
  return `
    <div class="card">
      <div class="row" style="justify-content:space-between;align-items:center;">
        <h3>🤖 Derniers Rapports d'Agents & Upgrades (${reports.length})</h3>
        <button class="btn" id="${escapeHtml(btnId)}" style="padding:4px 10px;font-size:12px;">Tout voir →</button>
      </div>
      <div style="margin-top:8px;">
        ${reports.length ? reports.slice(0, 3).map((r) => {
          const meta = formatAgentStatusMeta(r);
          const ts = formatShortNewsDate(r.completedAt || r.startedAt);
          const summary = r.summaryNote || r.prompt || r.id;
          return `
            <div style="padding:7px 0;border-bottom:1px solid var(--border);font-size:13px;">
              <div class="row" style="justify-content:space-between;gap:8px;">
                <div class="row" style="gap:6px;">
                  <span class="report-status-pill ${meta.css}">${meta.pillText}</span>
                  <strong>${escapeHtml(r.agentName || "agent")}</strong>
                  ${r.model ? `<span class="badge">${escapeHtml(r.model)}</span>` : ""}
                </div>
                <span style="color:var(--muted);font-size:11px;">${escapeHtml(ts || "—")}</span>
              </div>
              <div style="margin-top:4px;color:var(--muted);font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(summary)}">${escapeHtml(summary)}</div>
            </div>
          `;
        }).join("") : "<span style='color:var(--muted)'>Aucun rapport d'agent synchronisé pour le moment.</span>"}
      </div>
    </div>
  `;
}

window._irisMoshiSourceFilter = window._irisMoshiSourceFilter || "mobile";

function toggleMoshiIssueFilter(nextFilter) {
  window._irisMoshiSourceFilter = nextFilter;
  if (window._irisLastSnap) render(window._irisLastSnap);
}

function renderMoshiIssuesCard(snap) {
  const allIssues = snap.moshiIssues || [];
  const filter = window._irisMoshiSourceFilter || "mobile";
  const issues = filter === "all"
    ? allIssues
    : allIssues.filter((i) => (i.source || "mobile").toLowerCase() === filter);
  const mobileCount = allIssues.filter((i) => (i.source || "mobile").toLowerCase() === "mobile").length;
  return `
    <div class="card">
      <div class="row" style="justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
        <h3>📱 Demandes Moshi (${issues.length}/${allIssues.length})</h3>
        <div class="row" style="gap:6px;">
          <button class="btn ${filter === "mobile" ? "primary" : ""}" onclick="toggleMoshiIssueFilter('mobile')" style="padding:4px 10px;font-size:12px;">Mobile (${mobileCount})</button>
          <button class="btn ${filter === "all" ? "primary" : ""}" onclick="toggleMoshiIssueFilter('all')" style="padding:4px 10px;font-size:12px;">Toutes (${allIssues.length})</button>
        </div>
      </div>
      <div style="margin-top:8px;">
        ${issues.length ? issues.slice(0, 8).map((iss) => {
          const ts = formatShortNewsDate(iss.createdAt);
          const isMob = (iss.source || "mobile").toLowerCase() === "mobile";
          const link = iss.htmlUrl ? `<a href="${escapeHtml(iss.htmlUrl)}" target="_blank" rel="noopener" style="color:var(--primary);text-decoration:none;">${escapeHtml(iss.repo)}#${escapeHtml(String(iss.number || ""))}</a>` : escapeHtml(iss.repo);
          return `
            <div style="padding:7px 0;border-bottom:1px solid var(--border);font-size:13px;">
              <div class="row" style="justify-content:space-between;gap:8px;">
                <div class="row" style="gap:6px;flex-wrap:wrap;">
                  <span class="badge" style="${isMob ? "background:rgba(16,185,129,0.18);color:#34d399;border-color:rgba(16,185,129,0.4);" : ""}">${isMob ? "📱 mobile" : "🖥️ desktop"}</span>
                  <strong>${link}</strong>
                </div>
                <span style="color:var(--muted);font-size:11px;">${escapeHtml(ts || "—")}</span>
              </div>
              <div style="margin-top:4px;font-size:12px;">${escapeHtml(iss.title || "")}</div>
            </div>
          `;
        }).join("") : "<span style='color:var(--muted)'>Aucune issue Moshi enregistrée pour ce filtre.</span>"}
      </div>
    </div>
  `;
}

function matchesAgentFilter(r, filterKey) {
  if (filterKey === "ALL") return true;
  if (filterKey === "UPGRADES") {
    return UPGRADE_AGENTS.has(r.agentName) || /upgrade|pr/i.test(r.agentName || "");
  }
  if (filterKey === "DEV") {
    return DEV_AGENTS.has(r.agentName) || /dev|cli/i.test(r.agentName || "");
  }
  if (filterKey === "SUCCEEDED") {
    return r.status === "succeeded" && r.isRealSuccess !== false;
  }
  if (filterKey === "FAILED") {
    return r.status === "failed" || (r.status === "succeeded" && r.isRealSuccess === false);
  }
  return r.agentName === filterKey;
}

let showOpenUiPocPanel = false;
let openUiPocBundle = null;
let openUiPlaygroundCode = `root = Card([hdr, badge, metrics, actions])
hdr = Header("Bac à sable OpenUI Lang", "Modifiez ce DSL pour tester le rendu sécurisé")
badge = StatusBadge("POC Actif", "info")
metrics = MetricGrid([m1, m2])
m1 = MetricTile("Standard", "thesysdev/openui", "OpenUI Lang", "ok")
m2 = MetricTile("Sécurité", "XSS-Safe", "Zéro innerHTML", "ok")
actions = ActionBar([btn1])
btn1 = ActionButton("🩺 Diagnostiquer K8s", "cluster_diagnose", "", "primary")`;

const OPENUI_XSS_TEST_PAYLOAD = `root = Card([hdr, bad_comp, bad_btn1, bad_btn2])
hdr = Header("<script>alert('XSS')</script>", "<img src=x onerror=alert(1)>")
bad_comp = ScriptTag("alert('bloqué')")
bad_btn1 = ActionButton("Lien malveillant", "open_url", "javascript:alert(1)", "crit")
bad_btn2 = ActionButton("Action interdite", "eval_js", "document.cookie", "crit")`;

function handleOpenUiAction(evt) {
  if (!evt || !evt.action) return;
  if (evt.action === "open_url" && window.IrisOpenUI?.isSafeUrl(evt.target)) {
    window.open(evt.target, "_blank", "noopener,noreferrer");
  } else if (evt.action === "cluster_diagnose") {
    api("/api/cluster/diagnose", "POST", {}).then((res) => {
      agentTriggerStatusMsg = res?.error
        ? `❌ Diagnostic K8s : ${res.error}`
        : "🩺 Diagnostic K8s jo3 déclenché via OpenUI ActionButton.";
      const stage = document.getElementById("stage");
      if (stage) renderOrgAgents(stage, currentSnapshot);
    }).catch((err) => {
      agentTriggerStatusMsg = `❌ Erreur réseau : ${err?.message || err}`;
    });
  } else if (evt.action === "refresh_cockpit") {
    openUiPocBundle = null;
    refreshState().then(() => {
      const stage = document.getElementById("stage");
      if (stage) renderOrgAgents(stage, currentSnapshot);
    });
  } else if (evt.action === "copy_text" && evt.target && navigator.clipboard) {
    navigator.clipboard.writeText(String(evt.target)).catch(() => {});
  }
}

async function hydrateOpenUiPocPanel() {
  const examplesHost = document.getElementById("openui-poc-examples");
  if (!examplesHost || !window.IrisOpenUI) return;
  try {
    if (!openUiPocBundle) {
      openUiPocBundle = await api("/api/openui/poc");
    }
    const examples = openUiPocBundle?.examples || [];
    examplesHost.textContent = "";
    if (!examples.length) {
      const empty = document.createElement("div");
      empty.style.color = "var(--muted)";
      empty.textContent = "Aucun exemple OpenUI disponible.";
      examplesHost.appendChild(empty);
    } else {
      for (const ex of examples) {
        const card = document.createElement("div");
        card.className = "card";
        card.style.padding = "14px";
        const title = document.createElement("div");
        title.style.fontWeight = "700";
        title.style.marginBottom = "4px";
        title.textContent = ex.title;
        const desc = document.createElement("div");
        desc.style.fontSize = "12px";
        desc.style.color = "var(--muted)";
        desc.style.marginBottom = "10px";
        desc.textContent = ex.description;
        const mount = document.createElement("div");
        card.appendChild(title);
        card.appendChild(desc);
        card.appendChild(mount);
        window.IrisOpenUI.renderInto(mount, ex.code, { onAction: handleOpenUiAction });
        examplesHost.appendChild(card);
      }
    }
  } catch (err) {
    examplesHost.textContent = `Erreur chargement POC OpenUI : ${err?.message || err}`;
  }

  const pgInput = document.getElementById("openui-playground-input");
  const pgPreview = document.getElementById("openui-playground-preview");
  const pgStatus = document.getElementById("openui-playground-status");
  if (pgInput && pgPreview) {
    window.IrisOpenUI.renderInto(pgPreview, pgInput.value, { onAction: handleOpenUiAction });
    pgInput.oninput = () => {
      openUiPlaygroundCode = pgInput.value;
      window.IrisOpenUI.renderInto(pgPreview, pgInput.value, {
        streaming: true,
        onAction: handleOpenUiAction,
      });
    };
  }
  const btnXss = document.getElementById("btn-openui-test-xss");
  if (btnXss && pgInput && pgPreview) {
    btnXss.onclick = async () => {
      pgInput.value = OPENUI_XSS_TEST_PAYLOAD;
      openUiPlaygroundCode = OPENUI_XSS_TEST_PAYLOAD;
      window.IrisOpenUI.renderInto(pgPreview, OPENUI_XSS_TEST_PAYLOAD, {
        onAction: handleOpenUiAction,
      });
      if (pgStatus) {
        try {
          const res = await fetch("/api/openui/validate", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ code: OPENUI_XSS_TEST_PAYLOAD }),
          });
          const data = await res.json();
          const codes = (data.issues || []).map((i) => i.code).join(", ");
          pgStatus.textContent = `🛡️ Serveur HTTP ${res.status} — valid=${data.valid} — menaces bloquées : ${codes}`;
        } catch (err) {
          pgStatus.textContent = `🛡️ Rendu client neutralisé (validation serveur indisponible)`;
        }
      }
    };
  }
}

function renderOrgAgents(stage, snap) {
  const reports = snap.agentReports || [];
  const openPrs = snap.infra?.openPrs || [];
  const totalCount = reports.length;
  const succeededCount = reports.filter((r) => r.status === "succeeded" && r.isRealSuccess !== false).length;
  const failedCount = reports.filter((r) => r.status === "failed" || (r.status === "succeeded" && r.isRealSuccess === false)).length;
  const runningCount = reports.filter((r) => r.status === "running").length;

  const latestUpgrade = reports.find((r) => UPGRADE_AGENTS.has(r.agentName) || /upgrade|pr/i.test(r.agentName || ""));
  const latestDev = reports.find((r) => DEV_AGENTS.has(r.agentName) || /dev|cli/i.test(r.agentName || ""));
  const latestUpgradeMeta = latestUpgrade ? formatAgentStatusMeta(latestUpgrade) : null;
  const latestDevMeta = latestDev ? formatAgentStatusMeta(latestDev) : null;

  const availableAgents = Array.from(new Set(reports.map((r) => r.agentName).filter(Boolean))).sort();
  const staticFilters = [
    { key: "ALL", label: `Tous (${totalCount})` },
    { key: "UPGRADES", label: "🔄 Upgrades & PRs" },
    { key: "DEV", label: "🛠️ Dev Antigravity" },
    { key: "SUCCEEDED", label: `✅ Succès (${succeededCount})` },
    { key: "FAILED", label: `⚠️ Échecs / Partiels (${failedCount})` }
  ];
  const validFilterKeys = new Set([...staticFilters.map((f) => f.key), ...availableAgents]);
  if (!validFilterKeys.has(activeAgentsFilter)) {
    activeAgentsFilter = "ALL";
  }

  const filtered = reports.filter((r) => matchesAgentFilter(r, activeAgentsFilter));

  stage.innerHTML = `
    <div class="org-view">
      <div class="row" style="justify-content:space-between;margin-bottom:16px;">
        <div>
          <h2>🤖 Rapports Agents & Upgrades (Amaraki / Antigravity)</h2>
          <div style="color:var(--muted);font-size:13px;">Historique persistant 24h & temps réel des missions PRs, upgrades GitOps et développements Antigravity sur jo3</div>
        </div>
        <div class="row">
          <button class="btn primary" id="btn-launch-pr-upgrade">🚀 Lancer Upgrade PRs</button>
          <button class="btn" id="btn-toggle-openui-poc">${showOpenUiPocPanel ? "✕ Fermer OpenUI POC" : "✨ OpenUI POC"}</button>
          <button class="btn" id="btn-toggle-agent-form">${showTriggerAgentForm ? "✕ Fermer formulaire" : "🛠️ Nouvelle Mission Antigravity"}</button>
          <button class="btn" id="btn-agents-refresh">↻ Synchroniser</button>
        </div>
      </div>

      ${showOpenUiPocPanel ? `
        <div class="card" id="openui-poc-panel" style="margin-bottom:16px;border-color:rgba(56,189,248,0.45);">
          <div class="row" style="justify-content:space-between;margin-bottom:10px;">
            <div>
              <h3>✨ OpenUI Generative UI (POC — thesysdev/openui)</h3>
              <div style="font-size:12px;color:var(--muted);">Rendu dynamique streaming-first par catalogue contraint & sans innerHTML (Issue #13)</div>
            </div>
            <span class="openui-badge tone-ok">🛡️ XSS-Safe Sandbox</span>
          </div>
          <div id="openui-poc-examples" class="openui-poc-grid">
            <div style="color:var(--muted);font-size:13px;">Chargement des composants OpenUI…</div>
          </div>
          <div style="margin-top:14px;padding-top:12px;border-top:1px solid var(--border);">
            <div class="row" style="justify-content:space-between;margin-bottom:8px;">
              <strong style="font-size:13px;">🧪 Bac à sable OpenUI Lang & Vérification XSS</strong>
              <button class="btn" id="btn-openui-test-xss">🧪 Tester payload XSS</button>
            </div>
            <div class="openui-poc-grid">
              <div>
                <textarea id="openui-playground-input" class="openui-playground-textarea">${escapeHtml(openUiPlaygroundCode)}</textarea>
                <div id="openui-playground-status" style="font-size:12px;color:var(--muted);margin-top:6px;"></div>
              </div>
              <div id="openui-playground-preview"></div>
            </div>
          </div>
        </div>
      ` : ""}

      ${agentTriggerStatusMsg ? `
        <div class="card" style="margin-bottom:14px;border-left:4px solid var(--primary);padding:10px 14px;">
          <div class="row" style="justify-content:space-between;">
            <span style="font-size:13px;">${escapeHtml(agentTriggerStatusMsg)}</span>
            <button class="btn" id="btn-clear-agent-msg" style="padding:3px 9px;font-size:11px;">Fermer</button>
          </div>
        </div>
      ` : ""}

      ${showTriggerAgentForm ? `
        <div class="card" id="agent-trigger-form" style="margin-bottom:16px;">
          <h3 style="margin-bottom:10px;">🛠️ Lancer une mission Antigravity sur jo3 via Amaraki</h3>
          <div class="row" style="align-items:flex-end;">
            <div class="field" style="min-width:220px;">
              <label>Agent cible</label>
              <select id="agent-trigger-name">
                <option value="antigravity-pr-updater">antigravity-pr-updater (PRs & Dépendances)</option>
                <option value="antigravity-dev">antigravity-dev (Développement & Correctifs)</option>
                <option value="antigravity-cli">antigravity-cli (Audit / CLI Antigravity)</option>
                <option value="gitops-upgrader">gitops-upgrader (Helms & Manifests jo3)</option>
                <option value="github-pr-manager">github-pr-manager (Revue & Merge PRs)</option>
                <option value="audit-cluster">audit-cluster (Diagnostic Cluster jo3)</option>
              </select>
            </div>
            <div class="field" style="flex:1;min-width:280px;">
              <label>Prompt / Instructions de mission</label>
              <input id="agent-trigger-prompt" placeholder="Ex: Mets à jour les PRs Dependabot sur jo3, Amaraki et Iris puis génère un rapport." />
            </div>
            <button class="btn primary" id="btn-submit-agent-trigger">Exécuter</button>
          </div>
        </div>
      ` : ""}

      ${renderHitlConsoleHtml(snap)}

      <div class="kpi-grid-4">
        <div class="kpi-card">
          <div class="kpi-label"><span>Missions & Upgrades</span><span>🤖</span></div>
          <div class="kpi-value">${totalCount}</div>
          <div class="kpi-sub">✅ ${succeededCount} succès • ⚠️/❌ ${failedCount} • ⏳ ${runningCount} en cours</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label"><span>Dernier Upgrade PRs</span><span>🔄</span></div>
          <div class="kpi-value" style="font-size:20px;">${latestUpgradeMeta ? latestUpgradeMeta.pillText : "—"}</div>
          <div class="kpi-sub">${latestUpgrade ? `${escapeHtml(latestUpgrade.agentName)} • ${escapeHtml(formatShortNewsDate(latestUpgrade.completedAt || latestUpgrade.startedAt) || "—")}` : "Aucun upgrade récent"}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label"><span>Dernier Dev Antigravity</span><span>🛠️</span></div>
          <div class="kpi-value" style="font-size:20px;">${latestDevMeta ? latestDevMeta.pillText : "—"}</div>
          <div class="kpi-sub">${latestDev ? `${escapeHtml(latestDev.agentName)} • ${escapeHtml(formatShortNewsDate(latestDev.completedAt || latestDev.startedAt) || "—")}` : "Aucune mission dev récente"}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label"><span>PRs GitHub Ouvertes</span><span>🔀</span></div>
          <div class="kpi-value" style="color:${openPrs.length > 0 ? "var(--primary)" : "var(--ok)"};">${openPrs.length}</div>
          <div class="kpi-sub">Dépôts suivis par Iris</div>
        </div>
      </div>

      <div class="news-filter-bar">
        ${staticFilters.map((f) => `
          <button class="btn ${activeAgentsFilter === f.key ? "primary" : ""} agent-filter-btn" data-filter="${escapeHtml(f.key)}">${escapeHtml(f.label)}</button>
        `).join("")}
        ${availableAgents.map((agent) => `
          <button class="btn ${activeAgentsFilter === agent ? "primary" : ""} agent-filter-btn" data-filter="${escapeHtml(agent)}">🤖 ${escapeHtml(agent)}</button>
        `).join("")}
      </div>

      <div class="reports-list">
        ${filtered.length ? filtered.map((r, idx) => {
          const meta = formatAgentStatusMeta(r);
          const isExpanded = expandedReportIds.has(r.id) || (idx < 2 && !collapsedReportIds.has(r.id));
          const startedLabel = formatShortNewsDate(r.startedAt) || r.startedAt || "—";
          const completedLabel = r.completedAt ? (formatShortNewsDate(r.completedAt) || r.completedAt) : "En cours";
          const outputText = (r.reportOutput || "").trim();
          return `
            <div class="report-card status-${meta.css}">
              <div class="row" style="justify-content:space-between;align-items:flex-start;">
                <div class="row" style="gap:8px;">
                  <span class="report-status-pill ${meta.css}">${meta.pillText}</span>
                  <strong style="font-size:15px;">${escapeHtml(r.agentName || "agent")}</strong>
                  ${r.model ? `<span class="badge">🧠 ${escapeHtml(r.model)}</span>` : ""}
                  ${r.channel ? `<span class="badge" style="background:rgba(148,163,184,0.16);color:var(--text);">📡 ${escapeHtml(r.channel)}</span>` : ""}
                  <span style="color:var(--muted);font-size:12px;">Job: <code>${escapeHtml(r.id)}</code></span>
                </div>
                <div class="row" style="gap:10px;color:var(--muted);font-size:12px;">
                  <span>⏱️ ${escapeHtml(formatDurationSecs(r.durationSecs))}</span>
                  <span>🚀 ${escapeHtml(startedLabel)}</span>
                  <span>🏁 ${escapeHtml(completedLabel)}</span>
                </div>
              </div>
              ${r.prompt ? `<div class="report-prompt"><strong>Mission :</strong> ${escapeHtml(r.prompt)}</div>` : ""}
              ${r.summaryNote ? `<div style="font-size:13px;color:var(--text);"><strong>Résumé :</strong> ${escapeHtml(r.summaryNote)}</div>` : ""}
              ${outputText ? `
                <div>
                  <div class="row" style="justify-content:space-between;margin-bottom:6px;">
                    <span style="font-size:12px;color:var(--muted);font-weight:600;">📄 Rapport complet d'exécution</span>
                    <button class="btn toggle-report-btn" data-report-id="${escapeHtml(r.id)}" data-default-open="${idx < 2 ? "1" : "0"}" style="padding:4px 10px;font-size:12px;">
                      ${isExpanded ? "▲ Réduire le rapport" : "▼ Afficher le rapport complet"}
                    </button>
                  </div>
                  ${isExpanded ? `<div class="openui-report-mount" data-report-id="${escapeHtml(r.id)}"></div><pre class="report-pre">${escapeHtml(outputText)}</pre>` : ""}
                </div>
              ` : `<div style="font-size:12px;color:var(--muted);">${r.status === "running" ? "⏳ Collecte du rapport en cours après exécution du pod…" : "Aucun log ou rapport détaillé disponible."}</div>`}
            </div>
          `;
        }).join("") : `
          <div class="card">
            <span style="color:var(--muted);">Aucun rapport d'agent ne correspond à ce filtre.</span>
          </div>
        `}
      </div>
    </div>
  `;

  const btnClearMsg = document.getElementById("btn-clear-agent-msg");
  if (btnClearMsg) {
    btnClearMsg.onclick = () => {
      agentTriggerStatusMsg = "";
      renderOrgAgents(stage, currentSnapshot || snap);
    };
  }

  bindHitlConsoleEvents(stage, snap);

  const btnLaunchUpgrade = document.getElementById("btn-launch-pr-upgrade");
  if (btnLaunchUpgrade) {
    btnLaunchUpgrade.onclick = async () => {
      btnLaunchUpgrade.disabled = true;
      btnLaunchUpgrade.textContent = "⏳ Lancement en cours…";
      try {
        const res = await api("/api/agents/trigger", "POST", {
          agentName: "antigravity-pr-updater",
          prompt: "Lance l'audit et la mise à jour autonome des PRs et dépendances des dépôts GitHub de JZacharie (jo3, helms, Amaraki, Iris, Kusanagi) avec rapport détaillé.",
          channel: "iris-ui"
        });
        if (res?.error) {
          agentTriggerStatusMsg = `❌ Erreur déclenchement Upgrade PRs : ${res.error}`;
        } else {
          agentTriggerStatusMsg = `🚀 Mission antigravity-pr-updater lancée (Job: ${res?.jobId || "créé"})`;
          if (res?.snapshot) {
            currentSnapshot = res.snapshot;
          }
        }
      } catch (err) {
        agentTriggerStatusMsg = `❌ Erreur réseau déclenchement : ${err?.message || err}`;
      }
      renderOrgAgents(stage, currentSnapshot || snap);
    };
  }

  const btnToggleOpenUi = document.getElementById("btn-toggle-openui-poc");
  if (btnToggleOpenUi) {
    btnToggleOpenUi.onclick = () => {
      showOpenUiPocPanel = !showOpenUiPocPanel;
      renderOrgAgents(stage, currentSnapshot || snap);
    };
  }

  if (showOpenUiPocPanel) {
    hydrateOpenUiPocPanel();
  }

  if (window.IrisOpenUI) {
    stage.querySelectorAll(".openui-report-mount").forEach((mount) => {
      const rid = mount.getAttribute("data-report-id");
      const report = reports.find((item) => item.id === rid);
      const raw = report?.output || report?.summaryNote || "";
      const blocks = window.IrisOpenUI.extractOpenUiBlocks(raw);
      if (blocks.length) {
        window.IrisOpenUI.renderInto(mount, blocks[0], { onAction: handleOpenUiAction });
      }
    });
  }

  const btnToggleForm = document.getElementById("btn-toggle-agent-form");
  if (btnToggleForm) {
    btnToggleForm.onclick = () => {
      showTriggerAgentForm = !showTriggerAgentForm;
      renderOrgAgents(stage, currentSnapshot || snap);
    };
  }

  const btnSubmitTrigger = document.getElementById("btn-submit-agent-trigger");
  if (btnSubmitTrigger) {
    btnSubmitTrigger.onclick = async () => {
      const agentName = document.getElementById("agent-trigger-name")?.value || "antigravity-dev";
      const prompt = document.getElementById("agent-trigger-prompt")?.value.trim() || "";
      if (!prompt) {
        agentTriggerStatusMsg = "⚠️ Veuillez saisir un prompt pour la mission Antigravity.";
        renderOrgAgents(stage, currentSnapshot || snap);
        return;
      }
      btnSubmitTrigger.disabled = true;
      btnSubmitTrigger.textContent = "⏳ Lancement…";
      try {
        const res = await api("/api/agents/trigger", "POST", { agentName, prompt, channel: "iris-ui" });
        if (res?.error) {
          agentTriggerStatusMsg = `❌ Erreur : ${res.error}`;
        } else {
          agentTriggerStatusMsg = `🚀 Mission ${agentName} lancée (Job: ${res?.jobId || "créé"})`;
          showTriggerAgentForm = false;
          if (res?.snapshot) {
            currentSnapshot = res.snapshot;
          }
        }
      } catch (err) {
        agentTriggerStatusMsg = `❌ Erreur réseau : ${err?.message || err}`;
      }
      renderOrgAgents(stage, currentSnapshot || snap);
    };
  }

  const btnRefresh = document.getElementById("btn-agents-refresh");
  if (btnRefresh) {
    btnRefresh.onclick = async () => {
      btnRefresh.textContent = "⏳ Synchro…";
      await api("/api/org/refresh", "POST");
    };
  }

  document.querySelectorAll(".agent-filter-btn").forEach((btn) => {
    btn.onclick = () => {
      activeAgentsFilter = btn.dataset.filter || "ALL";
      renderOrgAgents(stage, currentSnapshot || snap);
    };
  });

  document.querySelectorAll(".toggle-report-btn").forEach((btn) => {
    btn.onclick = () => {
      const id = btn.dataset.reportId;
      const defaultOpen = btn.dataset.defaultOpen === "1";
      const currentlyOpen = expandedReportIds.has(id) || (defaultOpen && !collapsedReportIds.has(id));
      if (currentlyOpen) {
        expandedReportIds.delete(id);
        collapsedReportIds.add(id);
      } else {
        collapsedReportIds.delete(id);
        expandedReportIds.add(id);
      }
      renderOrgAgents(stage, currentSnapshot || snap);
    };
  });
}

let selectedActivityReportId = null;
let selectedReportRepoFilter = "ALL";
let reportsRefreshInFlight = false;

function safeExternalUrl(raw) {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return null;
}

function formatReportDateFr(dateStr) {
  if (!dateStr) return "Date inconnue";
  const parsed = new Date(`${dateStr}T12:00:00`);
  if (Number.isNaN(parsed.getTime())) return dateStr;
  return new Intl.DateTimeFormat("fr-FR", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric"
  }).format(parsed);
}

function reportPeriodLabel(period) {
  const p = (period || "daily").toLowerCase();
  if (p === "daily") return "Quotidien";
  if (p === "weekly") return "Hebdomadaire";
  if (p === "monthly") return "Mensuel";
  return period || "Synthèse";
}

function reportLinkIcon(kind) {
  const k = (kind || "").toLowerCase();
  if (k === "pr") return "🔀";
  if (k === "issue") return "🎯";
  if (k === "commit") return "📝";
  return "🔗";
}

function renderOrgReports(stage, snap) {
  const reports = Array.isArray(snap.reports) ? snap.reports : [];
  if (reports.length > 0 && (!selectedActivityReportId || !reports.some((r) => r.id === selectedActivityReportId))) {
    selectedActivityReportId = reports[0].id;
    selectedReportRepoFilter = "ALL";
  }

  const activeReport = reports.find((r) => r.id === selectedActivityReportId) || reports[0] || null;
  const entries = activeReport && Array.isArray(activeReport.entries) ? activeReport.entries : [];
  const availableRepos = Array.from(new Set(entries.map((e) => (e.repo || "").trim()).filter(Boolean))).sort();
  if (selectedReportRepoFilter !== "ALL" && !availableRepos.includes(selectedReportRepoFilter)) {
    selectedReportRepoFilter = "ALL";
  }
  const filteredEntries = selectedReportRepoFilter === "ALL"
    ? entries
    : entries.filter((e) => (e.repo || "").trim() === selectedReportRepoFilter);

  const metrics = (activeReport && activeReport.metrics) || {};
  const keyGains = Array.isArray(metrics.keyGains) ? metrics.keyGains : [];

  stage.innerHTML = `
    <div class="org-view">
      <div class="reports-shell">
        <div class="reports-header">
          <div>
            <div class="reports-title">📑 Rapports &amp; Synthèses</div>
            <div class="reports-subtitle">Synthèses exécutives quotidiennes et bilans structurés Quoi / Pourquoi / Gain persistés par Amaraki</div>
          </div>
          <div class="reports-controls">
            ${reports.length > 0 ? `
              <select id="reports-date-select" class="reports-date-select" aria-label="Sélectionner un rapport">
                ${reports.map((r) => `
                  <option value="${escapeHtml(r.id)}" ${activeReport && r.id === activeReport.id ? "selected" : ""}>
                    ${escapeHtml(r.date)} · ${escapeHtml(reportPeriodLabel(r.period))}${r.title ? ` — ${escapeHtml(r.title)}` : ""}
                  </option>
                `).join("")}
              </select>
            ` : ""}
            <button class="btn" id="btn-reports-refresh" ${reportsRefreshInFlight ? "disabled" : ""}>
              ${reportsRefreshInFlight ? "⏳ Chargement…" : "↻ Actualiser"}
            </button>
          </div>
        </div>

        ${reports.length > 1 ? `
          <div class="reports-history-strip" aria-label="Historique des rapports">
            ${reports.slice(0, 14).map((r) => `
              <button class="reports-history-pill ${activeReport && r.id === activeReport.id ? "active" : ""}" data-report-id="${escapeHtml(r.id)}">
                <span>📅 ${escapeHtml(r.date)}</span>
                <span style="opacity:0.75;">· ${escapeHtml(reportPeriodLabel(r.period))}</span>
              </button>
            `).join("")}
          </div>
        ` : ""}

        ${!activeReport ? `
          <div class="reports-empty-state">
            <div style="font-size:40px;line-height:1;">📑</div>
            <h3 style="font-size:18px;">Aucun rapport publié pour le moment</h3>
            <p style="color:var(--muted);font-size:13px;max-width:520px;line-height:1.5;">
              Les synthèses quotidiennes d'activité (métriques, dépôts actifs, et cartes Ce qui a été fait / Pourquoi / Gain) apparaîtront ici dès leur publication via <code>POST /api/reports</code>.
            </p>
          </div>
        ` : `
          <section class="reports-exec-banner">
            <div class="reports-exec-top">
              <div class="row" style="gap:8px;">
                <span class="reports-exec-badge">✨ Synthèse exécutive · ${escapeHtml(reportPeriodLabel(activeReport.period))}</span>
                ${activeReport.author ? `<span class="report-cat-badge">🤖 ${escapeHtml(activeReport.author)}</span>` : ""}
              </div>
              <div class="reports-exec-meta">
                ${escapeHtml(formatReportDateFr(activeReport.date))}
                ${activeReport.updatedAt ? ` · Mis à jour ${escapeHtml(new Date(activeReport.updatedAt).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" }))}` : ""}
              </div>
            </div>
            ${activeReport.title ? `<h2 style="font-size:20px;font-weight:800;line-height:1.25;">${escapeHtml(activeReport.title)}</h2>` : ""}
            <div class="reports-exec-summary">
              ${escapeHtml(activeReport.executiveSummary || "Aucune synthèse exécutive renseignée pour cette période.")}
            </div>
            ${keyGains.length > 0 ? `
              <div class="reports-gains-row">
                ${keyGains.map((g) => `<span class="reports-gain-chip">✅ ${escapeHtml(g)}</span>`).join("")}
              </div>
            ` : ""}
          </section>

          <section class="reports-kpi-grid" aria-label="Métriques clés">
            <div class="reports-kpi-card">
              <div class="reports-kpi-label">Dépôts actifs</div>
              <div class="reports-kpi-value" style="color:var(--primary);">${escapeHtml(String(metrics.activeRepos ?? availableRepos.length))}</div>
              <div class="reports-kpi-sub">Dépôts touchés sur la période</div>
            </div>
            <div class="reports-kpi-card">
              <div class="reports-kpi-label">PRs mergées</div>
              <div class="reports-kpi-value" style="color:var(--ok);">${escapeHtml(String(metrics.prsMerged ?? 0))}</div>
              <div class="reports-kpi-sub">Pull requests intégrées</div>
            </div>
            <div class="reports-kpi-card">
              <div class="reports-kpi-label">Issues résolues</div>
              <div class="reports-kpi-value" style="color:#a855f7;">${escapeHtml(String(metrics.issuesResolved ?? 0))}</div>
              <div class="reports-kpi-sub">Tickets &amp; correctifs livrés</div>
            </div>
            <div class="reports-kpi-card">
              <div class="reports-kpi-label">${metrics.commitsCount != null ? "Commits" : "Gains clés"}</div>
              <div class="reports-kpi-value" style="color:var(--warn);">${escapeHtml(String(metrics.commitsCount != null ? metrics.commitsCount : keyGains.length))}</div>
              <div class="reports-kpi-sub">${metrics.commitsCount != null ? "Modifications enregistrées" : `${entries.length} entrée(s) détaillée(s)`}</div>
            </div>
          </section>

          <section class="reports-filter-row">
            <div style="font-size:14px;font-weight:700;">
              Détail par dépôt &amp; thème <span style="color:var(--muted);font-weight:500;">(${filteredEntries.length})</span>
            </div>
            ${availableRepos.length > 0 ? `
              <div class="pills">
                <button class="pill ${selectedReportRepoFilter === "ALL" ? "active" : ""}" data-repo-filter="ALL">Tous (${entries.length})</button>
                ${availableRepos.map((repo) => `
                  <button class="pill ${selectedReportRepoFilter === repo ? "active" : ""}" data-repo-filter="${escapeHtml(repo)}">${escapeHtml(repo)}</button>
                `).join("")}
              </div>
            ` : ""}
          </section>

          ${filteredEntries.length === 0 ? `
            <div class="reports-empty-state" style="padding:28px 20px;">
              <div style="color:var(--muted);font-size:13px;">Aucune entrée détaillée pour ce filtre.</div>
            </div>
          ` : `
            <section class="reports-entries-grid">
              ${filteredEntries.map((entry) => {
                const links = Array.isArray(entry.links) ? entry.links : [];
                const safeLinks = links
                  .map((lnk) => ({ ...lnk, safeUrl: safeExternalUrl(lnk.url) }))
                  .filter((lnk) => lnk.safeUrl);
                return `
                  <article class="report-entry-card">
                    <div class="report-entry-head">
                      <div class="report-entry-tags">
                        ${entry.repo ? `<span class="report-repo-badge">📦 ${escapeHtml(entry.repo)}</span>` : ""}
                        ${entry.category ? `<span class="report-cat-badge">${escapeHtml(entry.category)}</span>` : ""}
                      </div>
                      <h3 class="report-entry-title">${escapeHtml(entry.title || "Sans titre")}</h3>
                    </div>

                    <div class="report-trio">
                      <div class="report-block block-what">
                        <div class="report-block-label">🔧 Ce qui a été fait</div>
                        <div class="report-block-text">${escapeHtml(entry.what || "—")}</div>
                      </div>
                      <div class="report-block block-why">
                        <div class="report-block-label">🎯 Pourquoi</div>
                        <div class="report-block-text">${escapeHtml(entry.why || "—")}</div>
                      </div>
                      <div class="report-block block-gain">
                        <div class="report-block-label">🚀 Le gain apporté</div>
                        <div class="report-block-text">${escapeHtml(entry.gain || "—")}</div>
                      </div>
                    </div>

                    ${safeLinks.length > 0 ? `
                      <div class="report-links-row">
                        ${safeLinks.map((lnk) => `
                          <a class="report-link-pill" href="${escapeHtml(lnk.safeUrl)}" target="_blank" rel="noopener noreferrer">
                            <span>${reportLinkIcon(lnk.kind)}</span>
                            <span>${escapeHtml(lnk.label || lnk.safeUrl)}</span>
                          </a>
                        `).join("")}
                      </div>
                    ` : ""}
                  </article>
                `;
              }).join("")}
            </section>
          `}
        `}
      </div>
    </div>
  `;

  const selectEl = document.getElementById("reports-date-select");
  if (selectEl) {
    selectEl.onchange = () => {
      selectedActivityReportId = selectEl.value;
      selectedReportRepoFilter = "ALL";
      renderOrgReports(stage, currentSnapshot || snap);
    };
  }

  document.querySelectorAll(".reports-history-pill").forEach((btn) => {
    btn.onclick = () => {
      selectedActivityReportId = btn.dataset.reportId;
      selectedReportRepoFilter = "ALL";
      renderOrgReports(stage, currentSnapshot || snap);
    };
  });

  document.querySelectorAll("[data-repo-filter]").forEach((btn) => {
    btn.onclick = () => {
      selectedReportRepoFilter = btn.dataset.repoFilter || "ALL";
      renderOrgReports(stage, currentSnapshot || snap);
    };
  });

  const refreshBtn = document.getElementById("btn-reports-refresh");
  if (refreshBtn) {
    refreshBtn.onclick = async () => {
      if (reportsRefreshInFlight) return;
      reportsRefreshInFlight = true;
      renderOrgReports(stage, currentSnapshot || snap);
      try {
        const res = await fetch("/api/reports");
        if (res.ok) {
          const fresh = await res.json();
          if (currentSnapshot) {
            currentSnapshot.reports = fresh;
          } else {
            snap.reports = fresh;
          }
        }
      } catch (err) {
        console.error("Failed to refresh reports:", err);
      } finally {
        reportsRefreshInFlight = false;
        renderOrgReports(stage, currentSnapshot || snap);
      }
    };
  }
}

let cockpitOverviewState = null;
let cockpitOverviewLoading = false;
let cockpitOverviewLastFetchedMs = 0;
let cockpitRefreshTimer = null;
let cockpitTickTimer = null;

function stopCockpitAutoRefresh() {
  if (cockpitRefreshTimer) {
    clearInterval(cockpitRefreshTimer);
    cockpitRefreshTimer = null;
  }
  if (cockpitTickTimer) {
    clearInterval(cockpitTickTimer);
    cockpitTickTimer = null;
  }
}

function startCockpitAutoRefresh(stage) {
  stopCockpitAutoRefresh();
  cockpitRefreshTimer = setInterval(() => {
    const activeType = currentSnapshot?.displayedScreen?.type;
    if (activeViewMode === "SCREEN" && activeType === "ORG_COCKPIT") {
      fetchCockpitOverview(stage, { force: true });
    } else {
      stopCockpitAutoRefresh();
    }
  }, 15000);
  cockpitTickTimer = setInterval(() => {
    document.querySelectorAll(".cockpit-agent-elapsed[data-started-at]").forEach((el) => {
      const startedAt = el.getAttribute("data-started-at");
      const fallback = Number(el.getAttribute("data-fallback-secs") || 0);
      const parsed = startedAt ? Date.parse(startedAt) : NaN;
      const secs = Number.isFinite(parsed)
        ? Math.max(0, Math.floor((Date.now() - parsed) / 1000))
        : fallback;
      el.textContent = formatCockpitDuration(secs);
    });
  }, 1000);
}

function formatCockpitDuration(secs) {
  const s = Math.max(0, Math.floor(Number(secs) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  if (m > 0) return `${m}m ${String(rem).padStart(2, "0")}s`;
  return `${rem}s`;
}

function formatCockpitTokens(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v) || v <= 0) return "0";
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(v);
}

function safeCockpitUrl(url) {
  const s = String(url || "").trim();
  return /^https?:\/\//i.test(s) ? s : "";
}

async function fetchCockpitOverview(stage, { force = false } = {}) {
  if (cockpitOverviewLoading) return;
  if (!force && cockpitOverviewState && Date.now() - cockpitOverviewLastFetchedMs < 10000) {
    return;
  }
  cockpitOverviewLoading = true;
  try {
    const res = await fetch("/api/cockpit/overview");
    if (res.ok) {
      cockpitOverviewState = await res.json();
      cockpitOverviewLastFetchedMs = Date.now();
    }
  } catch (err) {
    console.warn("Cockpit overview fetch failed:", err);
  } finally {
    cockpitOverviewLoading = false;
    const activeType = currentSnapshot?.displayedScreen?.type;
    if (activeViewMode === "SCREEN" && activeType === "ORG_COCKPIT") {
      renderOrgCockpit(stage, currentSnapshot, { skipFetch: true });
    }
  }
}

let runnersOverviewState = null;
let runnersOverviewLoading = false;
let runnersOverviewLastFetchedMs = 0;
let runnersRefreshTimer = null;
let activeRunnersFilter = "ALL";
let expandedRunnerIds = new Set();
let runnerLogsCache = new Map();

function stopRunnersAutoRefresh() {
  if (runnersRefreshTimer) {
    clearInterval(runnersRefreshTimer);
    runnersRefreshTimer = null;
  }
}

function startRunnersAutoRefresh(stage) {
  stopRunnersAutoRefresh();
  runnersRefreshTimer = setInterval(() => {
    const activeType = currentSnapshot?.displayedScreen?.type;
    if (activeViewMode === "SCREEN" && activeType === "ORG_RUNNERS") {
      fetchRunnersOverview(stage, { force: true });
    } else {
      stopRunnersAutoRefresh();
    }
  }, 30000);
}

async function fetchRunnersOverview(stage, { force = false } = {}) {
  if (runnersOverviewLoading) return;
  if (!force && runnersOverviewState && Date.now() - runnersOverviewLastFetchedMs < 15000) {
    return;
  }
  runnersOverviewLoading = true;
  try {
    const url = force ? "/api/runners?force=true" : "/api/runners";
    const res = await fetch(url);
    if (res.ok) {
      runnersOverviewState = await res.json();
      runnersOverviewLastFetchedMs = Date.now();
    }
  } catch (err) {
    console.warn("Runners overview fetch failed:", err);
  } finally {
    runnersOverviewLoading = false;
    const activeType = currentSnapshot?.displayedScreen?.type;
    if (activeViewMode === "SCREEN" && activeType === "ORG_RUNNERS") {
      renderOrgRunners(stage, currentSnapshot, { skipFetch: true });
    }
  }
}

async function fetchRunnerJobLogs(stage, repo, jobId) {
  const key = `${repo}#${jobId}`;
  runnerLogsCache.set(key, { loading: true });
  renderOrgRunners(stage, currentSnapshot, { skipFetch: true });
  try {
    const res = await fetch(`/api/runners/logs?repo=${encodeURIComponent(repo)}&job_id=${encodeURIComponent(jobId)}`);
    if (res.ok) {
      const data = await res.json();
      runnerLogsCache.set(key, { loading: false, data });
    } else {
      runnerLogsCache.set(key, { loading: false, data: { available: false, error: `HTTP ${res.status}` } });
    }
  } catch (err) {
    runnerLogsCache.set(key, { loading: false, data: { available: false, error: String(err) } });
  }
  const activeType = currentSnapshot?.displayedScreen?.type;
  if (activeViewMode === "SCREEN" && activeType === "ORG_RUNNERS") {
    renderOrgRunners(stage, currentSnapshot, { skipFetch: true });
  }
}

function renderOrgRunners(stage, snap, opts = {}) {
  startRunnersAutoRefresh(stage);
  if (!opts.skipFetch && (!runnersOverviewState || Date.now() - runnersOverviewLastFetchedMs >= 30000)) {
    fetchRunnersOverview(stage);
  }

  const data = runnersOverviewState;
  const runs = data?.runs || [];
  const wfMetrics = data?.workflowMetrics || [];
  const optimizations = data?.optimizations || [];
  const arcPods = data?.arcPods || [];

  const totalRuns = data?.totalRuns || 0;
  const successCount = data?.successCount || 0;
  const failureCount = data?.failureCount || 0;
  const completedCount = successCount + failureCount;
  const successRate = completedCount > 0 ? Math.round((successCount * 100) / completedCount) : 100;
  const upgradeBotCount = data?.upgradeBotCount || 0;
  const upgradePct = totalRuns > 0 ? Math.round((upgradeBotCount * 100) / totalRuns) : 0;

  const filters = [
    { key: "ALL", label: `Tous (${totalRuns})` },
    { key: "JO3_ARC", label: `🏃 Runners jo3 (${data?.selfHostedCount || 0})` },
    { key: "UPGRADES", label: `🤖 Upgrades / Bots (${upgradeBotCount})` },
    { key: "FAILURES", label: `❌ Échecs (${failureCount})` },
    { key: "ACTIVE", label: `🔄 En cours (${(data?.runningCount || 0) + (data?.queuedCount || 0)})` }
  ];

  const filteredRuns = runs.filter((r) => {
    if (activeRunnersFilter === "JO3_ARC") return r.isSelfHostedJo3;
    if (activeRunnersFilter === "UPGRADES") return r.isUpgradeOrBot;
    if (activeRunnersFilter === "FAILURES") return r.conclusion === "failure";
    if (activeRunnersFilter === "ACTIVE") return r.status === "in_progress" || r.status === "queued";
    return true;
  });

  stage.innerHTML = `
    <div class="org-view">
      <div class="row" style="justify-content:space-between;margin-bottom:16px;">
        <div>
          <h2>🏃 Runners GitHub Actions (jo3 / ARC)</h2>
          <div style="color:var(--muted);font-size:13px;">
            Temps d'exécution vs cold-start, agent déclencheur, résumé des logs & optimisation batch/bypass${data?.fetchedAt ? ` • Maj ${escapeHtml(formatShortNewsDate(data.fetchedAt) || "")}` : ""}
          </div>
        </div>
        <div class="row" style="gap:8px;">
          <span style="font-size:11px;padding:4px 10px;border-radius:999px;border:1px solid var(--border);color:${data?.tokenConfigured ? "#86efac" : "#fcd34d"};">
            ${data?.tokenConfigured ? "🔑 GITHUB_TOKEN actif" : "🔓 Mode public (rate-limit 60/h)"}
          </span>
          <button class="btn" id="btn-runners-refresh">${runnersOverviewLoading ? "⏳ Chargement…" : "↻ Actualiser"}</button>
        </div>
      </div>

      ${data?.error ? `
        <div class="card" style="margin-bottom:14px;border-left:4px solid var(--warn);padding:10px 14px;background:rgba(245,158,11,0.10);">
          <div style="font-size:12px;color:#fcd34d;">⚠️ Avertissement API GitHub : ${escapeHtml(data.error)}</div>
        </div>
      ` : ""}

      <div class="kpi-grid-4">
        <div class="kpi-card">
          <div class="kpi-label"><span>Runs analysés</span><span>⚙️</span></div>
          <div class="kpi-value">${data ? totalRuns : "—"}</div>
          <div class="kpi-sub">🔄 ${data?.runningCount || 0} en cours • 🕒 ${data?.queuedCount || 0} en file • ${(data?.reposChecked || []).length} dépôts</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label"><span>Taux de succès</span><span>✅</span></div>
          <div class="kpi-value" style="color:${failureCount > 0 ? "#fbbf24" : "#4ade80"};">${data ? `${successRate}%` : "—"}</div>
          <div class="kpi-sub">✅ ${successCount} OK • ❌ ${failureCount} échecs</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label"><span>Temps moyen (Queue / Exec)</span><span>⏱️</span></div>
          <div class="kpi-value">${data ? `${data.avgQueueSeconds}s / ${data.avgExecSeconds}s` : "—"}</div>
          <div class="kpi-sub">∑ ${data?.totalExecMinutes || 0} min runner cumulées</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label"><span>Upgrades & Bots</span><span>🤖</span></div>
          <div class="kpi-value">${data ? `${upgradePct}%` : "—"}</div>
          <div class="kpi-sub">${upgradeBotCount} runs bots/deps • ${data?.selfHostedCount || 0} sur ARC jo3</div>
        </div>
      </div>

      ${arcPods.length ? `
        <div class="card" style="margin-top:14px;">
          <h3 style="margin-bottom:8px;">☸️ Pods ARC actifs (namespace arc-runners)</h3>
          <div class="row" style="gap:8px;flex-wrap:wrap;">
            ${arcPods.map((p) => `
              <span style="font-size:12px;padding:4px 10px;border-radius:8px;background:rgba(56,189,248,0.12);border:1px solid rgba(56,189,248,0.35);">
                ${p.ready ? "🟢" : "🟡"} <strong>${escapeHtml(p.scaleSet)}</strong> (${escapeHtml(p.name)}) • ${escapeHtml(p.phase)}${p.nodeName ? ` @ ${escapeHtml(p.nodeName)}` : ""}
              </span>
            `).join("")}
          </div>
        </div>
      ` : ""}

      ${optimizations.length ? `
        <div class="card" style="margin-top:16px;border-color:rgba(56,189,248,0.35);">
          <div class="row" style="justify-content:space-between;margin-bottom:10px;">
            <h3>💡 Recommandations DevOps — Optimisations, Bypass & Batching</h3>
            <span style="font-size:12px;color:var(--muted);">Basé sur les métriques réelles jo3</span>
          </div>
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:10px;">
            ${optimizations.map((opt) => {
              const border = opt.severity === "crit" ? "#ef4444" : opt.severity === "warn" ? "#f59e0b" : "#38bdf8";
              return `
                <div style="padding:10px 12px;border-radius:10px;background:rgba(15,23,42,0.55);border-left:4px solid ${border};">
                  <div class="row" style="justify-content:space-between;margin-bottom:4px;">
                    <span style="font-size:11px;font-weight:700;text-transform:uppercase;color:${border};">${escapeHtml(opt.category)}</span>
                    <span style="font-size:11px;padding:2px 7px;border-radius:999px;background:rgba(34,197,94,0.15);color:#86efac;">${escapeHtml(opt.estimatedSavings)}</span>
                  </div>
                  <div style="font-weight:600;font-size:13px;margin-bottom:4px;">${escapeHtml(opt.title)}</div>
                  <div style="font-size:12px;color:var(--muted);line-height:1.4;">${escapeHtml(opt.detail)}</div>
                </div>
              `;
            }).join("")}
          </div>
        </div>
      ` : ""}

      ${wfMetrics.length ? `
        <div class="card" style="margin-top:16px;">
          <h3 style="margin-bottom:10px;">📊 Coût par Workflow & Candidats au mode Batch</h3>
          <div style="overflow-x:auto;">
            <table style="width:100%;border-collapse:collapse;font-size:12px;">
              <thead>
                <tr style="text-align:left;color:var(--muted);border-bottom:1px solid var(--border);">
                  <th style="padding:6px 8px;">Dépôt / Workflow</th>
                  <th style="padding:6px 8px;">Runs</th>
                  <th style="padding:6px 8px;">Succès / Échec</th>
                  <th style="padding:6px 8px;">Queue moy.</th>
                  <th style="padding:6px 8px;">Exec moy.</th>
                  <th style="padding:6px 8px;">Upgrades/Bots</th>
                  <th style="padding:6px 8px;">Action DevOps</th>
                </tr>
              </thead>
              <tbody>
                ${wfMetrics.map((w) => `
                  <tr style="border-bottom:1px solid rgba(148,163,184,0.12);">
                    <td style="padding:7px 8px;"><strong>${escapeHtml(w.repo)}</strong> / ${escapeHtml(w.workflowName)}</td>
                    <td style="padding:7px 8px;">${w.totalRuns}</td>
                    <td style="padding:7px 8px;">✅ ${w.successCount} ${w.failureCount > 0 ? `/ ❌ <strong style="color:#f87171;">${w.failureCount}</strong>` : ""}</td>
                    <td style="padding:7px 8px;color:${w.avgQueueSeconds >= 30 ? "#fbbf24" : "inherit"};">${w.avgQueueSeconds}s</td>
                    <td style="padding:7px 8px;">${w.avgExecSeconds}s</td>
                    <td style="padding:7px 8px;">${w.upgradeBotRuns}</td>
                    <td style="padding:7px 8px;">
                      <span style="padding:2px 8px;border-radius:999px;font-size:11px;background:${w.batchCandidate ? "rgba(245,158,11,0.18)" : "rgba(34,197,94,0.12)"};color:${w.batchCandidate ? "#fcd34d" : "#86efac"};">
                        ${w.batchCandidate ? "📦 Batch/Bypass : " : ""}${escapeHtml(w.recommendation)}
                      </span>
                    </td>
                  </tr>
                `).join("")}
              </tbody>
            </table>
          </div>
        </div>
      ` : ""}

      <div class="card" style="margin-top:16px;">
        <div class="row" style="justify-content:space-between;margin-bottom:12px;flex-wrap:wrap;gap:8px;">
          <h3>📜 Exécutions récentes & Résumé des Logs (${filteredRuns.length})</h3>
          <div class="row" style="gap:6px;flex-wrap:wrap;">
            ${filters.map((f) => `
              <button class="btn ${activeRunnersFilter === f.key ? "primary" : ""}" data-runners-filter="${f.key}" style="padding:4px 10px;font-size:12px;">${escapeHtml(f.label)}</button>
            `).join("")}
          </div>
        </div>

        ${!data ? `<div style="color:var(--muted);font-size:13px;">Chargement des exécutions GitHub Actions…</div>` :
          !filteredRuns.length ? `<div style="color:var(--muted);font-size:13px;">Aucune exécution pour ce filtre.</div>` : `
          <div style="display:flex;flex-direction:column;gap:10px;">
            ${filteredRuns.map((r) => {
              const isExpanded = expandedRunnerIds.has(r.id);
              const badgeColor = r.conclusion === "success" ? "#22c55e" : r.conclusion === "failure" ? "#ef4444" : r.status === "in_progress" ? "#38bdf8" : "#f59e0b";
              const runHref = safeCockpitUrl(r.htmlUrl);
              return `
                <div style="padding:10px 12px;border-radius:10px;background:rgba(15,23,42,0.55);border:1px solid var(--border);border-left:4px solid ${badgeColor};">
                  <div class="row" style="justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap;">
                    <div style="flex:1;min-width:240px;">
                      <div class="row" style="gap:6px;flex-wrap:wrap;margin-bottom:4px;">
                        <span style="font-size:11px;font-weight:700;padding:2px 7px;border-radius:6px;background:rgba(148,163,184,0.16);">${escapeHtml(r.repo)}</span>
                        <strong style="font-size:13px;">${escapeHtml(r.workflowName)}</strong>
                        ${r.isSelfHostedJo3 ? `<span style="font-size:11px;padding:2px 7px;border-radius:999px;background:rgba(56,189,248,0.16);color:#7dd3fc;">🏃 jo3 ARC</span>` : ""}
                        <span style="font-size:11px;padding:2px 7px;border-radius:999px;background:${r.isUpgradeOrBot ? "rgba(168,85,247,0.18)" : "rgba(148,163,184,0.14)"};color:${r.isUpgradeOrBot ? "#d8b4fe" : "var(--muted)"};">
                          🤖 ${escapeHtml(r.resolvedAgent)} (${escapeHtml(r.event)})
                        </span>
                      </div>
                      <div style="font-size:12px;color:var(--text);margin-bottom:4px;">${escapeHtml(r.displayTitle || r.headBranch)}</div>
                      <div style="font-size:12px;color:var(--muted);">${escapeHtml(r.logSummary)}</div>
                    </div>
                    <div style="text-align:right;font-size:12px;">
                      <div>⏱️ Queue: <strong>${r.queueSeconds ?? "—"}s</strong> • Exec: <strong>${r.execSeconds ?? "—"}s</strong></div>
                      <div style="color:var(--muted);font-size:11px;margin-top:2px;">${r.runnerNames?.length ? escapeHtml(r.runnerNames.join(", ")) : "runner en attente"}</div>
                      <div class="row" style="justify-content:flex-end;gap:6px;margin-top:6px;">
                        <button class="btn btn-toggle-runner-detail" data-run-id="${r.id}" style="padding:3px 8px;font-size:11px;">${isExpanded ? "▾ Masquer étapes" : "▸ Étapes & Logs"}</button>
                        ${runHref ? `<a class="btn" href="${escapeHtml(runHref)}" target="_blank" rel="noopener noreferrer" style="padding:3px 8px;font-size:11px;text-decoration:none;">GitHub ↗</a>` : ""}
                      </div>
                    </div>
                  </div>

                  ${isExpanded ? `
                    <div style="margin-top:10px;padding-top:10px;border-top:1px solid var(--border);font-size:12px;">
                      ${(r.jobs || []).map((j) => {
                        const logKey = `${r.nameWithOwner}#${j.id}`;
                        const cachedLog = runnerLogsCache.get(logKey);
                        return `
                          <div style="margin-bottom:8px;">
                            <div class="row" style="justify-content:space-between;margin-bottom:4px;">
                              <strong>Job: ${escapeHtml(j.name)} (${escapeHtml(j.runnerName || "pending")}) — ${j.durationSeconds ?? "—"}s</strong>
                              <button class="btn btn-fetch-job-logs" data-repo="${escapeHtml(r.nameWithOwner)}" data-job-id="${j.id}" style="padding:2px 8px;font-size:11px;">📄 Charger résumé log</button>
                            </div>
                            <div class="row" style="gap:6px;flex-wrap:wrap;margin-bottom:6px;">
                              ${(j.steps || []).map((st) => `
                                <span style="font-size:11px;padding:2px 6px;border-radius:6px;background:${st.conclusion === "failure" ? "rgba(239,68,68,0.22)" : "rgba(148,163,184,0.12)"};">
                                  ${st.conclusion === "success" ? "✅" : st.conclusion === "failure" ? "❌" : "⏳"} ${escapeHtml(st.name)}${st.durationSeconds != null ? ` (${st.durationSeconds}s)` : ""}
                                </span>
                              `).join("")}
                            </div>
                            ${cachedLog ? (cachedLog.loading ? `<div style="color:var(--muted);">Chargement des logs GitHub…</div>` : cachedLog.data?.available ? `
                              <div style="background:#020617;border:1px solid var(--border);border-radius:8px;padding:8px;font-family:monospace;font-size:11px;max-height:200px;overflow:auto;">
                                ${(cachedLog.data.highlights || []).length ? `<div style="color:#fca5a5;margin-bottom:6px;"><strong>Erreurs détectées :</strong><br/>${cachedLog.data.highlights.map(escapeHtml).join("<br/>")}</div>` : ""}
                                <div style="color:#cbd5e1;">${(cachedLog.data.tailLines || []).map(escapeHtml).join("<br/>")}</div>
                              </div>
                            ` : `<div style="color:#fcd34d;">⚠️ ${escapeHtml(cachedLog.data?.error || "Logs indisponibles")}</div>`) : ""}
                          </div>
                        `;
                      }).join("")}
                    </div>
                  ` : ""}
                </div>
              `;
            }).join("")}
          </div>
        `}
      </div>
    </div>
  `;

  document.getElementById("btn-runners-refresh")?.addEventListener("click", () => {
    fetchRunnersOverview(stage, { force: true });
  });
  stage.querySelectorAll("[data-runners-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeRunnersFilter = btn.getAttribute("data-runners-filter") || "ALL";
      renderOrgRunners(stage, snap, { skipFetch: true });
    });
  });
  stage.querySelectorAll(".btn-toggle-runner-detail").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = Number(btn.getAttribute("data-run-id"));
      if (expandedRunnerIds.has(id)) expandedRunnerIds.delete(id);
      else expandedRunnerIds.add(id);
      renderOrgRunners(stage, snap, { skipFetch: true });
    });
  });
  stage.querySelectorAll(".btn-fetch-job-logs").forEach((btn) => {
    btn.addEventListener("click", () => {
      const repo = btn.getAttribute("data-repo");
      const jobId = Number(btn.getAttribute("data-job-id"));
      if (repo && jobId) fetchRunnerJobLogs(stage, repo, jobId);
    });
  });
}

function renderOrgCockpit(stage, snap, opts = {}) {
  startCockpitAutoRefresh(stage);
  if (!opts.skipFetch && (!cockpitOverviewState || Date.now() - cockpitOverviewLastFetchedMs >= 15000)) {
    fetchCockpitOverview(stage);
  }

  const data = cockpitOverviewState;
  const prs = data?.prs || { available: false, total: 0, human: 0, bot: 0, draft: 0, items: [] };
  const agents = data?.agents || { available: false, runningCount: 0, items: [] };
  const pipelines = data?.pipelines || { available: false, activeCount: 0, runningCount: 0, queuedCount: 0, failedRecentCount: 0, runs: [] };
  const recentEvents = data?.recentEvents || [];
  const cockpitUrl = safeCockpitUrl(data?.cockpitUrl) || "https://jira-prs.p.zacharie.org/";

  const warnings = [];
  if (data && !prs.available) warnings.push(`PRs GitHub indisponibles (${prs.error || "jira-pr-validator hors ligne"})`);
  if (data && !agents.available) warnings.push(`Agents Amaraki indisponibles (${agents.error || "Amaraki hors ligne"})`);
  if (data && !pipelines.available) warnings.push(`Pipelines CI indisponibles (${pipelines.error || "jira-pr-validator hors ligne"})`);

  stage.innerHTML = `
    <div class="org-view">
      <div class="row" style="justify-content:space-between;margin-bottom:16px;">
        <div>
          <div class="row" style="gap:10px;align-items:center;">
            <h2>🛰️ Cockpit PRs & Agents</h2>
            <span class="cockpit-follower-badge">👁️ Mode Suiveur (lecture seule)</span>
          </div>
          <div style="color:var(--muted);font-size:13px;margin-top:4px;">
            Vue synthétique en temps réel des PRs ouvertes, agents Amaraki actifs, pipelines CI et événements récents${data?.fetchedAt ? ` • Maj ${escapeHtml(formatShortNewsDate(data.fetchedAt) || "")}` : ""}
          </div>
        </div>
        <div class="row" style="gap:8px;">
          <a class="cockpit-ext-link" href="${escapeHtml(cockpitUrl)}" target="_blank" rel="noopener noreferrer">Ouvrir le cockpit complet ↗</a>
          <button class="btn" id="btn-cockpit-refresh">↻ Actualiser</button>
        </div>
      </div>

      ${warnings.length ? `
        <div class="card" style="margin-bottom:14px;border-left:4px solid var(--warn);padding:10px 14px;background:rgba(245,158,11,0.10);">
          <div style="font-size:13px;color:#fcd34d;">⚠️ Dégradation partielle : ${escapeHtml(warnings.join(" • "))}</div>
        </div>
      ` : ""}

      <div class="kpi-grid-4">
        <div class="kpi-card">
          <div class="kpi-label"><span>PRs Ouvertes</span><span>🔀</span></div>
          <div class="kpi-value">${prs.available ? prs.total : "—"}</div>
          <div class="kpi-sub">👤 ${prs.human || 0} humaines • 🤖 ${prs.bot || 0} bots • 📝 ${prs.draft || 0} drafts</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label"><span>Agents Amaraki actifs</span><span>🤖</span></div>
          <div class="kpi-value">${agents.available ? agents.runningCount : "—"}</div>
          <div class="kpi-sub">${agents.runningCount > 0 ? "⏳ Exécutions en cours" : "Aucun agent actif"}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label"><span>Pipelines CI</span><span>⚙️</span></div>
          <div class="kpi-value">${pipelines.available ? pipelines.activeCount : "—"}</div>
          <div class="kpi-sub">🔄 ${pipelines.runningCount || 0} en cours • 🕒 ${pipelines.queuedCount || 0} en file • ❌ ${pipelines.failedRecentCount || 0} échecs</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label"><span>Événements Récents</span><span>📡</span></div>
          <div class="kpi-value">${recentEvents.length}</div>
          <div class="kpi-sub">${recentEvents[0] ? `${escapeHtml(recentEvents[0].icon)} ${escapeHtml(recentEvents[0].title)}` : "En attente de données"}</div>
        </div>
      </div>

      <div class="card" style="margin-top:16px;">
        <div class="row" style="justify-content:space-between;margin-bottom:12px;">
          <h3>🤖 Agents Amaraki en cours (${agents.items.length})</h3>
          <span style="font-size:12px;color:var(--muted);">Consultation seule</span>
        </div>
        ${!data ? `<div style="color:var(--muted);font-size:13px;">Chargement du cockpit…</div>` :
          !agents.items.length ? `<div style="color:var(--muted);font-size:13px;">Aucun agent Amaraki en cours d'exécution.</div>` : `
          <div class="cockpit-agent-grid">
            ${agents.items.map((a) => {
              const issueHref = safeCockpitUrl(a.issue?.url);
              const issueLabel = a.issue ? `${a.issue.repo || ""}${a.issue.number ? `#${a.issue.number}` : ""}` : "";
              const tu = a.tokens;
              const tokenText = tu && tu.available
                ? `${formatCockpitTokens(tu.totalTokens)}${a.issue?.plannedTokensLabel ? ` / ${a.issue.plannedTokensLabel}` : ""} tokens`
                : (a.issue?.plannedTokensLabel ? `Prévu : ${a.issue.plannedTokensLabel}` : "Tokens N/A");
              return `
                <div class="cockpit-agent-card">
                  <div class="row" style="justify-content:space-between;align-items:flex-start;">
                    <div class="row" style="gap:10px;align-items:center;">
                      <img class="cockpit-agent-avatar" src="${escapeHtml(a.avatarUrl || `/api/cockpit/agents/avatars/${encodeURIComponent(a.agentName || "default")}`)}" alt="${escapeHtml(a.agentName)}" loading="lazy" onerror="this.style.display='none';if(this.nextElementSibling)this.nextElementSibling.style.display='inline-flex';" /><span style="display:none;width:36px;height:36px;border-radius:10px;align-items:center;justify-content:center;background:#1e293b;border:1px solid var(--border);font-size:18px;">🤖</span>
                      <div>
                        <div style="font-weight:700;font-size:14px;">${escapeHtml(a.agentName)}</div>
                        <div style="font-size:11px;color:var(--muted);">${escapeHtml(a.model || "modèle standard")}</div>
                      </div>
                    </div>
                    <span class="cockpit-pill info">⏳ ${escapeHtml(a.status || "running")}</span>
                  </div>
                  ${issueLabel ? `
                    <div style="font-size:12px;color:var(--text);">
                      ${issueHref
                        ? `<a href="${escapeHtml(issueHref)}" target="_blank" rel="noopener noreferrer" style="color:var(--primary);text-decoration:none;font-weight:600;">${escapeHtml(issueLabel)}</a>`
                        : `<strong>${escapeHtml(issueLabel)}</strong>`}
                      ${a.issue?.title ? ` — <span style="color:var(--muted);">${escapeHtml(a.issue.title)}</span>` : ""}
                    </div>
                  ` : ""}
                  <div class="row" style="justify-content:space-between;font-size:12px;color:var(--muted);">
                    <span>⏱️ <span class="cockpit-agent-elapsed" data-started-at="${escapeHtml(a.startedAt || "")}" data-fallback-secs="${Number(a.elapsedSecs || 0)}">${escapeHtml(formatCockpitDuration(a.elapsedSecs))}</span></span>
                    <span>🪙 ${escapeHtml(tokenText)}</span>
                  </div>
                </div>
              `;
            }).join("")}
          </div>
        `}
      </div>

      <div class="grid-2" style="margin-top:16px;height:auto;">
        <div class="card">
          <div class="row" style="justify-content:space-between;margin-bottom:12px;">
            <h3>🔀 PRs Ouvertes (${prs.total})</h3>
            <span style="font-size:12px;color:var(--muted);">Top ${prs.items.length}</span>
          </div>
          ${!prs.items.length ? `<div style="color:var(--muted);font-size:13px;">${prs.available ? "Aucune PR ouverte." : "PRs indisponibles."}</div>` :
            prs.items.map((pr) => {
              const prHref = safeCockpitUrl(pr.url);
              return `
                <div class="cockpit-list-row">
                  <div style="min-width:0;flex:1;">
                    <div style="font-size:13px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
                      ${prHref
                        ? `<a href="${escapeHtml(prHref)}" target="_blank" rel="noopener noreferrer" style="color:var(--text);text-decoration:none;">${escapeHtml(pr.repo)}#${pr.number} — ${escapeHtml(pr.title)}</a>`
                        : `${escapeHtml(pr.repo)}#${pr.number} — ${escapeHtml(pr.title)}`}
                    </div>
                    <div style="font-size:11px;color:var(--muted);margin-top:2px;">
                      ${pr.isBot ? "🤖" : "👤"} ${escapeHtml(pr.author)} • ${escapeHtml(formatShortNewsDate(pr.updatedAt) || "")}
                    </div>
                  </div>
                  <div class="row" style="gap:6px;flex-shrink:0;">
                    ${pr.isDraft ? `<span class="cockpit-pill warn">Draft</span>` : `<span class="cockpit-pill ok">Ready</span>`}
                  </div>
                </div>
              `;
            }).join("")
          }
        </div>

        <div class="col">
          <div class="card">
            <div class="row" style="justify-content:space-between;margin-bottom:12px;">
              <h3>⚙️ Pipelines CI récents</h3>
              <span style="font-size:12px;color:var(--muted);">${pipelines.reposChecked || 0} dépôts</span>
            </div>
            ${!pipelines.runs.length ? `<div style="color:var(--muted);font-size:13px;">${pipelines.available ? "Aucun run récent." : "Pipelines indisponibles."}</div>` :
              pipelines.runs.slice(0, 6).map((run) => {
                const runHref = safeCockpitUrl(run.htmlUrl);
                let pillCls = "info";
                let icon = "🔄";
                let label = run.status;
                if (run.status === "completed") {
                  if (run.conclusion === "success") { pillCls = "ok"; icon = "✅"; label = "success"; }
                  else if (run.conclusion === "failure") { pillCls = "crit"; icon = "❌"; label = "failure"; }
                  else { pillCls = "warn"; icon = "⚪"; label = run.conclusion || "completed"; }
                } else if (run.status === "queued" || run.status === "waiting") {
                  pillCls = "warn"; icon = "🕒";
                }
                return `
                  <div class="cockpit-list-row">
                    <div style="min-width:0;flex:1;">
                      <div style="font-size:13px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
                        ${runHref
                          ? `<a href="${escapeHtml(runHref)}" target="_blank" rel="noopener noreferrer" style="color:var(--text);text-decoration:none;">${escapeHtml(run.repo)} • ${escapeHtml(run.workflowName)}</a>`
                          : `${escapeHtml(run.repo)} • ${escapeHtml(run.workflowName)}`}
                      </div>
                      <div style="font-size:11px;color:var(--muted);margin-top:2px;">
                        ${escapeHtml(run.headBranch || "main")} • ${escapeHtml(run.displayTitle || "")}
                      </div>
                    </div>
                    <span class="cockpit-pill ${pillCls}">${icon} ${escapeHtml(label)}</span>
                  </div>
                `;
              }).join("")
            }
          </div>

          <div class="card">
            <div class="row" style="justify-content:space-between;margin-bottom:12px;">
              <h3>📡 Événements récents</h3>
              <span style="font-size:12px;color:var(--muted);">Flux consolidé</span>
            </div>
            ${!recentEvents.length ? `<div style="color:var(--muted);font-size:13px;">Aucun événement récent.</div>` :
              recentEvents.slice(0, 6).map((ev) => {
                const evHref = safeCockpitUrl(ev.url);
                return `
                  <div class="cockpit-list-row">
                    <div style="min-width:0;flex:1;">
                      <div style="font-size:13px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
                        ${escapeHtml(ev.icon || "📌")} ${evHref
                          ? `<a href="${escapeHtml(evHref)}" target="_blank" rel="noopener noreferrer" style="color:var(--text);text-decoration:none;">${escapeHtml(ev.title)}</a>`
                          : escapeHtml(ev.title)}
                      </div>
                      <div style="font-size:11px;color:var(--muted);margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
                        ${escapeHtml(ev.subtitle || "")}
                      </div>
                    </div>
                    <span style="font-size:11px;color:var(--muted);white-space:nowrap;">${escapeHtml(formatShortNewsDate(ev.timestamp) || "")}</span>
                  </div>
                `;
              }).join("")
            }
          </div>
        </div>
      </div>
    </div>
  `;

  const btnRefresh = document.getElementById("btn-cockpit-refresh");
  if (btnRefresh) {
    btnRefresh.onclick = () => fetchCockpitOverview(stage, { force: true });
  }
}

let printer3dPollTimer = null;
let printer3dCameraMode = "SNAPSHOT"; // "SNAPSHOT" or "MJPEG"
let printer3dActionFeedback = "";

function stopPrinter3dPolling() {
  if (printer3dPollTimer) {
    clearInterval(printer3dPollTimer);
    printer3dPollTimer = null;
  }
}

function startPrinter3dPolling() {
  stopPrinter3dPolling();
  printer3dPollTimer = setInterval(() => {
    const displayed = currentSnapshot?.displayedScreen;
    if (activeViewMode !== "SCREEN" || !displayed || (displayed.type !== "ORG_3D_PRINT" && displayed.type !== "ORG3_D_PRINT")) {
      stopPrinter3dPolling();
      return;
    }
    api("/api/printer3d/status", "GET").catch(() => {});
    const camImg = document.getElementById("printer3d-webcam-img");
    if (camImg && printer3dCameraMode === "SNAPSHOT") {
      camImg.src = `/api/printer3d/camera/snapshot?t=${Date.now()}`;
    }
  }, 5000);
}

function formatPrintDuration(secs) {
  const s = Math.max(0, Math.round(Number(secs) || 0));
  if (s === 0) return "—";
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const remS = s % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  if (m > 0) return `${m}m ${String(remS).padStart(2, "0")}s`;
  return `${remS}s`;
}

function formatPrintEta(remainingSecs) {
  const s = Math.max(0, Math.round(Number(remainingSecs) || 0));
  if (s <= 0) return "—";
  const eta = new Date(Date.now() + s * 1000);
  return eta.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
}

function formatBytesSize(bytes) {
  const b = Number(bytes) || 0;
  if (b <= 0) return "—";
  if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} Mo`;
  if (b >= 1024) return `${(b / 1024).toFixed(1)} Ko`;
  return `${b} o`;
}

function formatCleanPartName(filename) {
  if (!filename || filename === "Aucun fichier") return "Aucune pièce chargée";
  return filename
    .replace(/\.gcode$/i, "")
    .replace(/_/g, " ");
}

function renderOrg3DPrint(stage, snap) {
  startPrinter3dPolling();

  const p = snap.printer3d || {
    connected: false,
    state: "OFFLINE",
    message: "Connexion à OctoPrint (192.168.0.107:5000) en cours…",
    progressPct: 0,
    progressExact: "0.0",
    timeElapsedSecs: 0,
    timeRemainingSecs: 0,
    estimatedTotalSecs: 0,
    filename: "",
    displayName: "",
    fileSizeBytes: 0,
    filePosBytes: 0,
    user: "zacharie",
    slicer: "",
    filamentLengthM: "",
    filamentVolumeCm3: "",
    filamentWeightG: "",
    modelWidthMm: "",
    modelDepthMm: "",
    modelHeightMm: "",
    totalLayers: 0,
    currentLayer: 0,
    currentZMm: "",
    thumbnailDataUrl: null,
    webcamAvailable: false,
    octoprintUrl: "http://192.168.0.107:5000",
    octoprintVersion: "OctoPrint",
    printerPort: "/tmp/printer",
    autoShutdownEnabled: true,
    nozzleTempC: 0,
    nozzleTargetC: 0,
    bedTempC: 0,
    bedTargetC: 0,
    plugOn: false,
    powerW: 0,
    recentFiles: [],
    logs: []
  };

  // Trigger immediate initial fetch if printer3d has not been populated yet
  if (!snap.printer3d) {
    api("/api/printer3d/status", "GET").catch(() => {});
  }

  const rawState = (p.state || "STANDBY").toUpperCase();
  const isPrinting = rawState === "PRINTING";
  const isPaused = rawState === "PAUSED";
  const isCooling = rawState === "COOLING_DOWN";
  const isReady = rawState === "READY" || rawState === "OPERATIONAL" || rawState === "RUNNING";
  const stateColor = isPrinting
    ? "var(--primary)"
    : isPaused
    ? "var(--warn)"
    : isCooling
    ? "#38bdf8"
    : isReady
    ? "var(--ok)"
    : p.plugOn
    ? "var(--warn)"
    : "var(--muted)";

  const stateLabel = {
    PRINTING: "🖨️ EN IMPRESSION",
    PAUSED: "⏸️ EN PAUSE",
    OPERATIONAL: "✅ PRÊTE (KLIPPER)",
    READY: "✅ PRÊTE",
    COOLING_DOWN: "❄️ REFROIDISSEMENT",
    POWER_OFF: "🔌 ÉTEINTE",
    OFFLINE: "⚠️ HORS LIGNE"
  }[rawState] || rawState;

  const progressExact = p.progressExact || `${p.progressPct || 0}.0`;
  const progressNum = Math.min(100, Math.max(0, parseFloat(progressExact) || p.progressPct || 0));
  const elapsedFmt = formatPrintDuration(p.timeElapsedSecs);
  const remainingFmt = formatPrintDuration(p.timeRemainingSecs);
  const totalEstFmt = formatPrintDuration(p.estimatedTotalSecs || (p.timeElapsedSecs + p.timeRemainingSecs));
  const etaClock = (isPrinting || isPaused) ? formatPrintEta(p.timeRemainingSecs) : "—";

  const nozzleHot = p.nozzleTempC >= 50;
  const bedHot = p.bedTempC >= 45;
  const nozzlePct = Math.min(100, Math.round((Math.max(0, p.nozzleTempC) / Math.max(220, p.nozzleTargetC || 220)) * 100));
  const bedPct = Math.min(100, Math.round((Math.max(0, p.bedTempC) / Math.max(70, p.bedTargetC || 70)) * 100));

  const partTitle = formatCleanPartName(p.displayName || p.filename);
  const hasDimensions = Boolean(p.modelWidthMm && p.modelDepthMm && p.modelHeightMm);
  const dimensionsStr = hasDimensions
    ? `${p.modelWidthMm} × ${p.modelDepthMm} × ${p.modelHeightMm} mm`
    : "Plateau Ender 3 (220×220 mm)";

  const layerStr = p.totalLayers > 0
    ? `${p.currentLayer || 1} / ${p.totalLayers}`
    : (isPrinting ? "En cours" : "—");
  const zHeightStr = p.currentZMm
    ? `${p.currentZMm} / ${p.modelHeightMm || "?"} mm`
    : (p.modelHeightMm ? `${p.modelHeightMm} mm` : "—");

  const ringRadius = 72;
  const ringCircumference = (2 * Math.PI * ringRadius).toFixed(1);
  const ringOffset = (ringCircumference * (1 - progressNum / 100)).toFixed(1);
  const scanlineBottomPct = Math.min(92, Math.max(8, Math.round(progressNum)));

  const octoUrl = p.octoprintUrl || "http://192.168.0.107:5000";
  const mjpegStreamUrl = `${octoUrl.replace(":5000", ":5001")}/mjpeg`;
  const snapshotUrl = `/api/printer3d/camera/snapshot?t=${Date.now()}`;

  const recentFiles = p.recentFiles || [];
  const logs = p.logs || [];

  stage.innerHTML = `
    <div class="org-view">
      <div class="row" style="justify-content:space-between;margin-bottom:14px;">
        <div>
          <div class="row" style="gap:10px;">
            <h2>🖨️ Cockpit Impression 3D — Ender 3</h2>
            <span class="badge" style="background:rgba(56,189,248,0.18);color:var(--primary);">
              ${escapeHtml(p.octoprintVersion || "OctoPrint 1.11")} • ${escapeHtml(p.printerPort || "/tmp/printer")}
            </span>
            <span class="badge" style="background:rgba(168,85,247,0.18);color:#e9d5ff;">
              👤 ${escapeHtml(p.user || "zacharie")} @ 192.168.0.107:5000
            </span>
          </div>
          <div style="color:var(--muted);font-size:13px;margin-top:3px;">
            ${escapeHtml(p.message || "Pilotage direct OctoPrint / Klipper, aperçu 3D de la pièce et gestion thermique intelligente")}
          </div>
        </div>
        <div class="row" style="gap:8px;">
          <a class="btn" href="${escapeHtml(octoUrl)}" target="_blank" rel="noopener" style="text-decoration:none;">↗ Ouvrir OctoPrint</a>
          <button class="btn primary" id="btn-printer-refresh">↻ Actualiser</button>
        </div>
      </div>

      ${printer3dActionFeedback ? `
        <div class="card" style="margin-bottom:12px;padding:10px 14px;border-left:4px solid var(--primary);display:flex;justify-content:space-between;align-items:center;">
          <span style="font-size:13px;">${escapeHtml(printer3dActionFeedback)}</span>
          <button class="btn" id="btn-clear-3d-feedback" style="padding:2px 8px;font-size:11px;">✕</button>
        </div>
      ` : ""}

      <div class="kpi-grid-4">
        <div class="kpi-card">
          <div class="kpi-label"><span>Statut Ender 3</span><span>⚡</span></div>
          <div class="kpi-value" style="font-size:21px;color:${stateColor}">${escapeHtml(stateLabel)}</div>
          <div class="kpi-sub">
            ${p.connected ? "🟢 Connectée à OctoPrint" : "🔴 OctoPrint hors ligne"}
            ${p.slicer ? ` • ${escapeHtml(p.slicer)}` : ""}
          </div>
        </div>

        <div class="kpi-card">
          <div class="kpi-label"><span>Progression Pièce</span><span>🎯</span></div>
          <div class="row" style="justify-content:space-between;align-items:baseline;">
            <div class="kpi-value" style="color:var(--primary);">${escapeHtml(progressExact)}%</div>
            <span style="font-size:12px;color:var(--muted);font-weight:700;">Couche ${escapeHtml(layerStr)}</span>
          </div>
          <div class="bar-track"><div class="bar-fill" style="width:${progressNum}%;background:linear-gradient(90deg,#38bdf8,#a855f7);"></div></div>
          <div class="kpi-sub" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="${escapeHtml(p.filename || "")}">
            📦 ${escapeHtml(partTitle)}
          </div>
        </div>

        <div class="kpi-card">
          <div class="kpi-label"><span>Temps & Fin Estimée (ETA)</span><span>⏳</span></div>
          <div class="row" style="justify-content:space-between;align-items:baseline;">
            <div class="kpi-value" style="font-size:22px;">${p.timeRemainingSecs > 0 ? remainingFmt : (isPrinting ? "Calcul…" : "—")}</div>
            ${etaClock !== "—" ? `<span class="badge" style="background:rgba(34,197,94,0.18);color:#86efac;">🏁 Fin ~${escapeHtml(etaClock)}</span>` : ""}
          </div>
          <div class="kpi-sub">Écoulé : <strong>${escapeHtml(elapsedFmt)}</strong> • Estimé : ${escapeHtml(totalEstFmt)}</div>
        </div>

        <div class="kpi-card">
          <div class="kpi-label"><span>Alimentation & Sécurité</span><span>🔌</span></div>
          <div class="row" style="justify-content:space-between;align-items:baseline;">
            <div class="kpi-value" style="font-size:22px;color:${p.plugOn ? "var(--ok)" : "var(--muted)"};">${p.plugOn ? "SOUS TENSION" : "COUPÉE"}</div>
            <span style="font-size:14px;font-weight:800;color:var(--primary);">${p.plugOn ? `~${p.powerW} W` : "0 W"}</span>
          </div>
          <div class="kpi-sub">${p.autoShutdownEnabled ? "🛡️ Auto-cooldown < 50°C actif" : "⚪ Extinction auto désactivée"}</div>
        </div>
      </div>

      <!-- SECTION PRINCIPALE : PIÈCE IMPRIMÉE (APERÇU 3D & MÉTADONNÉES) + CAMÉRA LIVE -->
      <div class="grid-2" style="height:auto;margin-bottom:16px;grid-template-columns:0.54fr 0.46fr;">
        <div class="card" style="display:flex;flex-direction:column;gap:14px;">
          <div class="row" style="justify-content:space-between;align-items:center;">
            <div>
              <h3>🧩 Pièce Imprimée & Modèle G-Code</h3>
              <div style="font-size:12px;color:var(--primary);font-weight:700;margin-top:2px;">${escapeHtml(partTitle)}</div>
            </div>
            ${p.slicer ? `<span class="badge">🔪 ${escapeHtml(p.slicer)}</span>` : `<span class="badge">G-Code Local</span>`}
          </div>

          <div style="display:grid;grid-template-columns:1.15fr 0.85fr;gap:14px;align-items:center;">
            <div class="part-preview-stage" title="Aperçu 3D extrait du G-code (${escapeHtml(p.filename || "")})">
              <div class="part-preview-grid"></div>
              ${isPrinting ? `<div class="part-scanline" style="bottom:${scanlineBottomPct}%;"></div>` : ""}
              ${p.thumbnailDataUrl ? `
                <img class="part-preview-img" src="${p.thumbnailDataUrl}" alt="Aperçu de la pièce ${escapeHtml(partTitle)}" />
              ` : `
                <div style="position:relative;z-index:2;text-align:center;color:var(--muted);padding:16px;">
                  <div style="font-size:52px;line-height:1;margin-bottom:8px;">🧊</div>
                  <div style="font-weight:700;color:var(--text);font-size:14px;">${escapeHtml(partTitle)}</div>
                  <div style="font-size:11px;margin-top:4px;">${escapeHtml(dimensionsStr)}</div>
                </div>
              `}
              <div style="position:absolute;bottom:8px;left:10px;right:10px;display:flex;justify-content:space-between;font-size:11px;color:var(--muted);z-index:4;background:rgba(9,13,22,0.78);padding:4px 8px;border-radius:8px;border:1px solid var(--border);">
                <span>📐 ${escapeHtml(dimensionsStr)}</span>
                <span>Z: <strong style="color:var(--primary);">${escapeHtml(zHeightStr)}</strong></span>
              </div>
            </div>

            <div style="display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;">
              <div class="print-progress-ring-wrap">
                <svg class="print-progress-ring" width="168" height="168">
                  <circle cx="84" cy="84" r="${ringRadius}" stroke="rgba(38,51,73,0.8)" stroke-width="12" fill="transparent" />
                  <circle cx="84" cy="84" r="${ringRadius}" stroke="#38bdf8" stroke-width="12" fill="transparent"
                    stroke-linecap="round"
                    stroke-dasharray="${ringCircumference}"
                    stroke-dashoffset="${ringOffset}" />
                </svg>
                <div style="position:absolute;text-align:center;">
                  <div style="font-size:28px;font-weight:900;color:var(--text);font-variant-numeric:tabular-nums;">${escapeHtml(progressExact)}%</div>
                  <div style="font-size:11px;color:var(--primary);font-weight:700;">Couche ${escapeHtml(layerStr)}</div>
                  <div style="font-size:10px;color:var(--muted);margin-top:2px;">${formatBytesSize(p.filePosBytes)} / ${formatBytesSize(p.fileSizeBytes)}</div>
                </div>
              </div>
            </div>
          </div>

          <div class="spec-pill-grid">
            <div class="spec-pill">
              <div class="spec-pill-label">🧵 Filament PLA</div>
              <div class="spec-pill-val">${p.filamentLengthM ? `${escapeHtml(p.filamentLengthM)} m` : "—"}</div>
              <div style="font-size:11px;color:var(--muted);">${p.filamentWeightG ? `~${escapeHtml(p.filamentWeightG)} g (${escapeHtml(p.filamentVolumeCm3)} cm³)` : "Bobine 1.75 mm"}</div>
            </div>
            <div class="spec-pill">
              <div class="spec-pill-label">📏 Volume & Couches</div>
              <div class="spec-pill-val">${p.totalLayers > 0 ? `${p.totalLayers} couches` : "—"}</div>
              <div style="font-size:11px;color:var(--muted);">Hauteur max : ${p.modelHeightMm ? `${escapeHtml(p.modelHeightMm)} mm` : "—"}</div>
            </div>
            <div class="spec-pill">
              <div class="spec-pill-label">📄 Fichier G-Code</div>
              <div class="spec-pill-val">${formatBytesSize(p.fileSizeBytes)}</div>
              <div style="font-size:11px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="${escapeHtml(p.filename || "")}">
                ${escapeHtml(p.filename || "—")}
              </div>
            </div>
          </div>
        </div>

        <!-- CAMÉRA EN DIRECT OCTO4A & CONTRÔLE DU JOB -->
        <div class="card" style="display:flex;flex-direction:column;justify-content:space-between;gap:12px;">
          <div class="row" style="justify-content:space-between;align-items:center;">
            <div>
              <h3>📷 Vue Caméra Plateau (Octo4a Live)</h3>
              <div style="font-size:12px;color:var(--muted);">Flux optique de surveillance de la pièce en cours d'impression</div>
            </div>
            <div class="row" style="gap:6px;">
              <button class="pill ${printer3dCameraMode === "SNAPSHOT" ? "active" : ""}" id="btn-cam-mode-snap" style="font-size:11px;padding:4px 10px;">📸 Snapshot 5s</button>
              <button class="pill ${printer3dCameraMode === "MJPEG" ? "active" : ""}" id="btn-cam-mode-mjpeg" style="font-size:11px;padding:4px 10px;">🎥 Flux MJPEG</button>
            </div>
          </div>

          <div class="webcam-stage">
            <img
              id="printer3d-webcam-img"
              class="webcam-img"
              src="${printer3dCameraMode === "MJPEG" ? escapeHtml(mjpegStreamUrl) : escapeHtml(snapshotUrl)}"
              alt="Caméra Ender 3"
              onerror="this.style.display='none';const fb=document.getElementById('printer3d-webcam-fallback');if(fb)fb.style.display='flex';"
            />
            <div id="printer3d-webcam-fallback" style="display:none;flex-direction:column;align-items:center;justify-content:center;padding:20px;text-align:center;color:var(--muted);">
              <div style="font-size:36px;margin-bottom:6px;">📷</div>
              <div style="font-size:13px;font-weight:600;color:var(--text);">Caméra Octo4a en veille ou inaccessible</div>
              <div style="font-size:11px;margin-top:4px;">Flux : 192.168.0.107:5001/snapshot</div>
            </div>
            <div style="position:absolute;top:10px;left:10px;background:rgba(9,13,22,0.82);border:1px solid var(--border);padding:3px 9px;border-radius:999px;font-size:11px;font-weight:700;color:#86efac;">
              ● LIVE ENDER 3
            </div>
          </div>

          <div>
            <div style="font-size:12px;color:var(--muted);font-weight:700;margin-bottom:8px;text-transform:uppercase;letter-spacing:0.05em;">
              🎛️ Contrôle Direct du Job OctoPrint
            </div>
            <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px;">
              <button class="btn ok" id="btn-octo-job-start" ${isPrinting ? "disabled" : ""} style="padding:10px;font-weight:700;">
                ▶️ Démarrer
              </button>
              <button class="btn" id="btn-octo-job-pause" ${(!isPrinting && !isPaused) ? "disabled" : ""} style="padding:10px;font-weight:700;border-color:var(--warn);color:#fde68a;">
                ${isPaused ? "▶️ Reprendre" : "⏸️ Pause"}
              </button>
              <button class="btn danger" id="btn-octo-job-cancel" ${(!isPrinting && !isPaused) ? "disabled" : ""} style="padding:10px;font-weight:700;">
                ⏹️ Annuler Job
              </button>
            </div>
          </div>
        </div>
      </div>

      <!-- SECTION THERMIQUE + ALIMENTATION + FICHIERS G-CODE -->
      <div class="grid-2" style="height:auto;grid-template-columns:0.48fr 0.52fr;">
        <div class="col">
          <div class="card">
            <h3 style="margin-bottom:12px;">🌡️ Surveillance Thermique & Alimentation</h3>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:14px;">
              <div class="thermal-box">
                <div style="font-size:11px;color:var(--muted);font-weight:700;">BUSE (HOTEND TOOL0)</div>
                <div class="thermal-temp ${nozzleHot ? "hot" : p.nozzleTempC > 30 ? "warm" : "cold"}">${p.nozzleTempC}°C</div>
                <div style="font-size:12px;color:var(--muted);">Cible : <strong>${p.nozzleTargetC}°C</strong></div>
                <div class="bar-track" style="margin-top:6px;"><div class="bar-fill" style="width:${nozzlePct}%;background:${nozzleHot ? "#f87171" : "#38bdf8"};"></div></div>
              </div>
              <div class="thermal-box">
                <div style="font-size:11px;color:var(--muted);font-weight:700;">PLATEAU CHAUFFANT (BED)</div>
                <div class="thermal-temp ${bedHot ? "hot" : p.bedTempC > 30 ? "warm" : "cold"}">${p.bedTempC}°C</div>
                <div style="font-size:12px;color:var(--muted);">Cible : <strong>${p.bedTargetC}°C</strong></div>
                <div class="bar-track" style="margin-top:6px;"><div class="bar-fill" style="width:${bedPct}%;background:${bedHot ? "#fbbf24" : "#38bdf8"};"></div></div>
              </div>
            </div>

            <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:12px;">
              <button class="btn ok" id="btn-print-power-on" style="padding:11px;font-size:13px;font-weight:700;">
                ⚡ Allumer Prise Ender
              </button>
              <button class="btn" id="btn-print-cooldown" style="padding:11px;font-size:13px;font-weight:700;border-color:#38bdf8;color:#38bdf8;">
                ❄️ Refroidir & Couper (&lt;50°C)
              </button>
              <button class="btn primary" id="btn-print-wake" style="padding:11px;font-size:13px;font-weight:700;">
                🚀 Réveil + Connexion Klipper
              </button>
              <button class="btn danger" id="btn-print-power-off" style="padding:11px;font-size:13px;font-weight:700;">
                🛑 Coupure Forcée 230V
              </button>
            </div>

            <div style="background:var(--bg);padding:10px 12px;border-radius:10px;border:1px solid var(--border);font-size:12px;color:var(--muted);">
              🛡️ <strong>Protection Hotend :</strong> L'orchestrateur attend que la buse passe sous <strong>50°C</strong> avant de couper la prise connectée Home Assistant.
            </div>
          </div>
        </div>

        <div class="col">
          <div class="card">
            <div class="row" style="justify-content:space-between;margin-bottom:10px;">
              <h3>📂 Bibliothèque G-Code OctoPrint (${recentFiles.length})</h3>
              <span style="font-size:11px;color:var(--muted);">Stockage local Octo4a</span>
            </div>
            ${recentFiles.length ? `
              <div style="display:flex;flex-direction:column;gap:8px;max-height:240px;overflow-y:auto;">
                ${recentFiles.map((f) => {
                  const isCurrent = f.name === p.filename || f.path === p.filename;
                  const cleanName = formatCleanPartName(f.name);
                  const estDur = formatPrintDuration(f.estimatedTimeSecs);
                  const filM = f.filamentLengthMm ? `${(f.filamentLengthMm / 1000).toFixed(1)} m` : "";
                  return `
                    <div style="background:var(--bg);border:1px solid ${isCurrent ? "var(--primary)" : "var(--border)"};border-radius:10px;padding:9px 12px;display:flex;justify-content:space-between;align-items:center;gap:10px;">
                      <div style="min-width:0;flex:1;">
                        <div class="row" style="gap:6px;">
                          <strong style="font-size:13px;color:${isCurrent ? "var(--primary)" : "var(--text)"};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
                            ${isCurrent ? "🖨️ " : "📄 "}${escapeHtml(cleanName)}
                          </strong>
                          ${isCurrent ? `<span class="badge" style="font-size:10px;">Actif</span>` : ""}
                        </div>
                        <div style="font-size:11px;color:var(--muted);margin-top:2px;">
                          ${formatBytesSize(f.sizeBytes)}
                          ${estDur !== "—" ? ` • ⏱️ ${escapeHtml(estDur)}` : ""}
                          ${filM ? ` • 🧵 ${escapeHtml(filM)}` : ""}
                          ${f.dimensionsMm ? ` • 📐 ${escapeHtml(f.dimensionsMm)}` : ""}
                        </div>
                      </div>
                      <div class="row" style="gap:6px;flex-shrink:0;">
                        <button class="btn octo-select-file-btn" data-path="${escapeHtml(f.path)}" data-print="0" style="padding:4px 9px;font-size:11px;" ${isPrinting ? "disabled" : ""}>
                          Charger
                        </button>
                        <button class="btn primary octo-select-file-btn" data-path="${escapeHtml(f.path)}" data-print="1" style="padding:4px 9px;font-size:11px;" ${isPrinting ? "disabled" : ""}>
                          ▶️ Imprimer
                        </button>
                      </div>
                    </div>
                  `;
                }).join("")}
              </div>
            ` : `
              <div style="color:var(--muted);font-size:13px;padding:10px 0;">Aucun fichier G-code trouvé sur OctoPrint.</div>
            `}

            ${logs.length ? `
              <div style="margin-top:12px;border-top:1px solid var(--border);padding-top:10px;">
                <div style="font-size:11px;font-weight:700;color:var(--muted);margin-bottom:6px;text-transform:uppercase;">📜 Journal Orchestrateur Ender</div>
                <div style="background:#060911;border:1px solid var(--border);border-radius:8px;padding:8px 10px;max-height:95px;overflow-y:auto;font-family:ui-monospace,monospace;font-size:11px;color:#cbd5e1;">
                  ${logs.slice(-6).map((l) => `<div><span style="color:var(--muted);">[${escapeHtml(l.time)}]</span> ${escapeHtml(l.text)}</div>`).join("")}
                </div>
              </div>
            ` : ""}
          </div>
        </div>
      </div>
    </div>
  `;

  const clearFbBtn = document.getElementById("btn-clear-3d-feedback");
  if (clearFbBtn) {
    clearFbBtn.onclick = () => {
      printer3dActionFeedback = "";
      renderOrg3DPrint(stage, currentSnapshot || snap);
    };
  }

  const btnSnap = document.getElementById("btn-cam-mode-snap");
  if (btnSnap) {
    btnSnap.onclick = () => {
      printer3dCameraMode = "SNAPSHOT";
      renderOrg3DPrint(stage, currentSnapshot || snap);
    };
  }
  const btnMjpeg = document.getElementById("btn-cam-mode-mjpeg");
  if (btnMjpeg) {
    btnMjpeg.onclick = () => {
      printer3dCameraMode = "MJPEG";
      renderOrg3DPrint(stage, currentSnapshot || snap);
    };
  }

  const btnRefresh = document.getElementById("btn-printer-refresh");
  if (btnRefresh) {
    btnRefresh.onclick = async () => {
      btnRefresh.textContent = "⏳ Synchro…";
      await api("/api/printer3d/status", "GET");
    };
  }

  const btnJobStart = document.getElementById("btn-octo-job-start");
  if (btnJobStart) {
    btnJobStart.onclick = async () => {
      printer3dActionFeedback = "▶️ Démarrage de l'impression envoyé à OctoPrint…";
      await api("/api/printer3d/job", "POST", { action: "start" });
    };
  }

  const btnJobPause = document.getElementById("btn-octo-job-pause");
  if (btnJobPause) {
    btnJobPause.onclick = async () => {
      const act = isPaused ? "resume" : "pause";
      printer3dActionFeedback = isPaused ? "▶️ Reprise de l'impression envoyée à OctoPrint…" : "⏸️ Mise en pause envoyée à OctoPrint…";
      await api("/api/printer3d/job", "POST", { action: act });
    };
  }

  const btnJobCancel = document.getElementById("btn-octo-job-cancel");
  if (btnJobCancel) {
    btnJobCancel.onclick = async () => {
      if (!confirm("Confirmer l'annulation de l'impression en cours sur l'Ender 3 ?")) return;
      printer3dActionFeedback = "⏹️ Annulation du job envoyée à OctoPrint…";
      await api("/api/printer3d/job", "POST", { action: "cancel" });
    };
  }

  stage.querySelectorAll(".octo-select-file-btn").forEach((btn) => {
    btn.onclick = async () => {
      const path = btn.getAttribute("data-path");
      const printNow = btn.getAttribute("data-print") === "1";
      if (!path) return;
      printer3dActionFeedback = printNow
        ? `🚀 Chargement et lancement de ${path} sur OctoPrint…`
        : `📂 Fichier ${path} sélectionné dans OctoPrint.`;
      await api("/api/printer3d/files/select", "POST", { path, print: printNow });
    };
  });

  const btnOn = document.getElementById("btn-print-power-on");
  if (btnOn) {
    btnOn.onclick = async () => {
      printer3dActionFeedback = "⚡ Allumage de la prise Ender 3 demandé…";
      await api("/api/printer3d/power/on", "POST");
    };
  }

  const btnCool = document.getElementById("btn-print-cooldown");
  if (btnCool) {
    btnCool.onclick = async () => {
      printer3dActionFeedback = "❄️ Séquence de refroidissement (< 50°C) et extinction lancée…";
      await api("/api/printer3d/cooldown", "POST");
    };
  }

  const btnOff = document.getElementById("btn-print-power-off");
  if (btnOff) {
    btnOff.onclick = async () => {
      if (p.nozzleTempC > 55 && !confirm(`Attention : la buse est à ${p.nozzleTempC}°C (> 50°C). Forcer la coupure électrique immédiate ?`)) {
        return;
      }
      printer3dActionFeedback = "🛑 Coupure électrique immédiate envoyée…";
      await api("/api/printer3d/power/off", "POST", { force: true });
    };
  }

  const btnWake = document.getElementById("btn-print-wake");
  if (btnWake) {
    btnWake.onclick = async () => {
      printer3dActionFeedback = "🚀 Séquence de réveil et connexion Klipper lancée…";
      await api("/api/printer3d/wake-and-print", "POST");
    };
  }
}

let selectedNewsSource = "ALL";

function formatShortNewsDate(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString("fr-FR", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
}

function renderOrgNews(stage, snap) {
  const kusanagi = snap.infra?.kusanagi;
  const items = kusanagi?.news || [];
  const availableSources = Array.from(new Set(items.map((i) => i.source).filter(Boolean))).sort();
  if (selectedNewsSource !== "ALL" && !availableSources.includes(selectedNewsSource)) {
    selectedNewsSource = "ALL";
  }
  const filtered = selectedNewsSource === "ALL"
    ? items
    : items.filter((i) => i.source === selectedNewsSource);

  stage.innerHTML = `
    <div class="org-view">
      <div class="row" style="justify-content:space-between;margin-bottom:14px;">
        <div>
          <h2>📰 Actualités Kusanagi</h2>
          <div style="color:var(--muted);font-size:13px;">${items.length} articles récents • ${availableSources.length} sources actives</div>
        </div>
        <button class="btn primary" id="btn-refresh-news">↻ Actualiser</button>
      </div>

      <div class="news-filter-bar">
        <button class="pill ${selectedNewsSource === "ALL" ? "active" : ""}" data-src="ALL">Toutes (${items.length})</button>
        ${availableSources.map((src) => {
          const cnt = items.filter((i) => i.source === src).length;
          return `<button class="pill ${selectedNewsSource === src ? "active" : ""}" data-src="${escapeHtml(src)}">${escapeHtml(src)} (${cnt})</button>`;
        }).join("")}
      </div>

      ${filtered.length ? `
        <div class="news-grid">
          ${filtered.map((n) => `
            <article class="news-card">
              <div>
                <div class="row" style="justify-content:space-between;margin-bottom:8px;">
                  <span class="badge">${escapeHtml(n.icon || "🗞️")} ${escapeHtml(n.source || "news")}</span>
                  <span style="color:var(--muted);font-size:11px;">${escapeHtml(formatShortNewsDate(n.publishedAt))}</span>
                </div>
                <a class="news-title" href="${escapeHtml(n.url)}" target="_blank" rel="noopener">${escapeHtml(n.title)}</a>
                ${n.description ? `<p class="news-desc" style="margin-top:8px;">${escapeHtml(n.description)}</p>` : ""}
              </div>
              ${n.tags?.length ? `
                <div class="row" style="gap:6px;">
                  ${n.tags.slice(0, 3).map((t) => `<span style="font-size:10px;padding:2px 7px;border-radius:999px;background:var(--bg);border:1px solid var(--border);color:var(--muted);">${escapeHtml(t)}</span>`).join("")}
                </div>
              ` : ""}
            </article>
          `).join("")}
        </div>
      ` : `
        <div class="card">
          <p style="color:var(--muted);">Aucune actualité disponible pour le moment (en attente de Kusanagi /api/news).</p>
        </div>
      `}
    </div>
  `;

  document.getElementById("btn-refresh-news").onclick = () => api("/api/org/refresh", "POST");
  document.querySelectorAll(".news-filter-bar .pill").forEach((btn) => {
    btn.onclick = () => {
      selectedNewsSource = btn.dataset.src || "ALL";
      renderOrgNews(stage, snap);
    };
  });
}

function pctColor(pct) {
  if (pct >= 85) return "var(--crit)";
  if (pct >= 65) return "var(--warn)";
  return "var(--ok)";
}

function formatUptime(secs) {
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  return d > 0 ? `${d}j ${h}h` : `${h}h`;
}

function renderOrgHome(stage, snap) {
  const ha = snap.homeAssistant;
  if (!ha || !ha.connected) {
    stage.innerHTML = `
      <div class="org-view">
        <div class="row" style="justify-content:space-between;margin-bottom:16px;">
          <div>
            <h2>🏠 Maison & Énergie (Home Assistant)</h2>
            <div style="color:var(--muted);font-size:13px;">Connexion à vha.zacharie.org en attente (vérifiez IRIS_HOME_ASSISTANT_TOKEN)</div>
          </div>
          <button class="btn primary" id="btn-refresh-ha">↻ Actualiser</button>
        </div>
        <div class="card">
          <p style="color:var(--muted);">Les capteurs Home Assistant (Volvo EX40, Solaire Enphase, Confort, NAS JoNAS, Prises, Volets) apparaîtront ici dès que le token est configuré.</p>
        </div>
      </div>
    `;
    const btn = document.getElementById("btn-refresh-ha");
    if (btn) btn.onclick = () => api("/api/org/refresh", "POST");
    return;
  }

  const people = ha.people || [];
  const car = ha.vehicle;
  const energy = ha.energy || {};
  const plugs = energy.plugs || [];
  const maxPlugW = Math.max(100, ...plugs.map((p) => p.powerW || 0));
  const totalPlugW = plugs.reduce((acc, p) => acc + Math.max(0, p.powerW || 0), 0);
  const climate = ha.climate || [];
  const nas = ha.nas;
  const dev = ha.devices || {};

  const carBat = car?.batteryPct ?? 0;
  const carBatColor = carBat <= 20 ? "var(--crit)" : carBat <= 45 ? "var(--warn)" : "var(--ok)";

  stage.innerHTML = `
    <div class="org-view">
      <div class="row" style="justify-content:space-between;margin-bottom:14px;">
        <div>
          <h2>🏠 Maison & Énergie</h2>
          <div class="presence-strip" style="margin-top:8px;">
            ${people.map((p) => `
              <span class="presence-pill ${p.isHome ? "home" : ""}">
                <span>${p.isHome ? "🟢" : "⚪"}</span>
                <span>${escapeHtml(p.name)}</span>
              </span>
            `).join("")}
            <span class="presence-pill ${dev.alarmState === "armed_away" ? "home" : ""}">
              🛡️ Alarme : ${escapeHtml(dev.alarmState || "—")}
            </span>
          </div>
        </div>
        <button class="btn primary" id="btn-refresh-ha">↻ Actualiser</button>
      </div>

      <div class="kpi-grid-4">
        <div class="kpi-card">
          <div class="kpi-label"><span>🚙 Volvo EX40</span><span>${escapeHtml(car?.lockState || "—")}</span></div>
          <div class="kpi-value" style="color:${carBatColor}">${car?.batteryPct != null ? `${car.batteryPct}%` : "—"}</div>
          <div class="bar-track"><div class="bar-fill" style="width:${carBat}%;background:${carBatColor};"></div></div>
          <div class="kpi-sub">${car?.rangeKm != null ? `${car.rangeKm} km` : "—"} • ${escapeHtml(car?.chargingStatus || "—")} • ${escapeHtml(car?.location || "—")}</div>
        </div>

        <div class="kpi-card">
          <div class="kpi-label"><span>☀️ Solaire & Conso Enphase</span><span>${energy.homeConsumptionW != null ? `Conso ${(energy.homeConsumptionW / 1000).toFixed(2)} kW` : "Prod. jour"}</span></div>
          <div class="kpi-value" style="color:${(energy.homeConsumptionW || 0) > 7000 && (energy.solarNowW || 0) <= 0 ? "var(--crit)" : "var(--warn)"}">${energy.solarNowW != null ? `${energy.solarNowW} W` : "—"}</div>
          <div class="kpi-sub">Maison : <strong>${energy.homeConsumptionW != null ? `${(energy.homeConsumptionW / 1000).toFixed(2)} kW` : "—"}</strong> • Prod. auj. : <strong>${escapeHtml(energy.solarTodayKwh || "—")} kWh</strong></div>
          <div class="kpi-sub">Prév. Auj: ${escapeHtml(energy.forecastTodayKwh || "—")} • Dem: ${escapeHtml(energy.forecastTomorrowKwh || "—")} kWh</div>
        </div>

        <div class="kpi-card">
          <div class="kpi-label"><span>🌡️ Confort & Piscine</span><span>${climate.length} zones</span></div>
          <div style="display:grid;grid-template-columns:repeat(2,1fr);gap:6px;margin-top:4px;">
            ${climate.slice(0, 4).map((c) => `
              <div style="background:var(--bg);padding:6px 8px;border-radius:8px;border:1px solid var(--border);">
                <div style="font-size:10px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(c.name)}</div>
                <div style="font-size:16px;font-weight:800;">${escapeHtml(c.tempC)}°C ${c.humidityPct != null ? `<span style="font-size:11px;color:var(--muted);font-weight:400;">${c.humidityPct}%</span>` : ""}</div>
              </div>
            `).join("")}
          </div>
        </div>

        <div class="kpi-card">
          <div class="kpi-label"><span>💾 NAS JoNAS</span><span>${escapeHtml(nas?.status || "—")}</span></div>
          ${nas ? `
            <div class="kpi-value" style="color:${pctColor(nas.cpuPct || 0)}">CPU ${nas.cpuPct ?? "—"}%</div>
            <div class="kpi-sub">RAM : <strong>${nas.ramPct ?? "—"}%</strong> • Vol 1 : <strong>${escapeHtml(nas.volumeUsedPct)}%</strong></div>
            <div class="kpi-sub">Disques : ${nas.diskTempsC?.length ? nas.diskTempsC.map((t) => `${t}°C`).join(" / ") : "—"}</div>
          ` : `<div class="kpi-sub">Indisponible</div>`}
        </div>
      </div>

      <div class="grid-2" style="height:auto;">
        <div class="col">
          <div class="card">
            <div class="row" style="justify-content:space-between;margin-bottom:10px;">
              <h3>⚡ Prises & Serveurs (${totalPlugW} W total)</h3>
              <span class="badge">${plugs.length} capteurs</span>
            </div>
            ${plugs.length ? plugs.map((p) => {
              const pct = Math.min(100, Math.round((Math.max(0, p.powerW) / maxPlugW) * 100));
              return `
                <div class="plug-row">
                  <div style="width:160px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(p.name)}</div>
                  <div class="bar-track" style="flex:1;margin-top:0;"><div class="bar-fill" style="width:${pct}%;background:var(--primary);"></div></div>
                  <div style="width:64px;text-align:right;font-weight:700;font-variant-numeric:tabular-nums;">${p.powerW} W</div>
                </div>
              `;
            }).join("") : "<span style='color:var(--muted)'>Aucune prise active détectée.</span>"}
          </div>
        </div>

        <div class="col">
          <div class="card">
            <h3>🏡 Volets, Robot & Équipements</h3>
            <div style="display:grid;grid-template-columns:repeat(2,1fr);gap:10px;margin-top:12px;">
              <div class="metric-card">
                <div style="color:var(--muted);font-size:12px;">🪟 Volets ouverts</div>
                <div style="font-size:24px;font-weight:800;color:${(dev.coversOpen || 0) > 0 ? "var(--primary)" : "var(--muted)"}">${dev.coversOpen || 0} / ${dev.coversTotal || 0}</div>
                <div style="font-size:11px;color:var(--muted);margin-top:4px;">${dev.openCoverNames?.length ? dev.openCoverNames.map(escapeHtml).join(", ") : "Tous fermés"}</div>
              </div>
              <div class="metric-card">
                <div style="color:var(--muted);font-size:12px;">🤖 Aspirateur Rocky</div>
                <div style="font-size:22px;font-weight:800;">${escapeHtml(dev.vacuumState || "—")}</div>
                <div style="font-size:12px;color:var(--muted);margin-top:4px;">Batterie : ${dev.vacuumBatteryPct != null ? `${dev.vacuumBatteryPct}%` : "—"}</div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  `;

  document.getElementById("btn-refresh-ha").onclick = () => api("/api/org/refresh", "POST");
}

function renderStreamDeck(stage, snap) {
  const pc = snap.pcTelemetry;
  const buttons = snap.deckButtons || [];
  const cpu = pc ? pc.cpuPercent : 0;
  const ramPct = pc ? pc.ramPercent : 0;
  const ramUsedGb = pc ? (pc.ramUsedMb / 1024).toFixed(1) : "0.0";
  const ramTotalGb = pc ? (pc.ramTotalMb / 1024).toFixed(1) : "0.0";
  const gpuPct = pc ? (pc.gpuPercent || 0) : 0;
  const gpuName = pc?.gpuName || "GPU NVIDIA";
  const gpuMemPct = pc ? (pc.gpuMemPercent || 0) : 0;
  const gpuMemUsedGb = pc ? ((pc.gpuMemUsedMb || 0) / 1024).toFixed(1) : "0.0";
  const gpuMemTotalGb = pc ? ((pc.gpuMemTotalMb || 0) / 1024).toFixed(1) : "0.0";
  const limit = pc?.antigravityTokensLimit || 2000000;
  const used = pc?.antigravityTokensUsed || 0;
  const remaining = Math.max(0, limit - used);
  const quotaPct = Math.min(100, Math.round((remaining * 100) / limit));
  const agentOnline = pc && pc.updatedAtEpochMs && (Date.now() - pc.updatedAtEpochMs < 30000);

  stage.innerHTML = `
    <div class="org-view">
      <div class="row" style="justify-content:space-between;margin-bottom:16px;">
        <div>
          <h2>🎛️ Stream Deck & Télémétrie PC Temps Réel</h2>
          <div style="color:var(--muted);font-size:13px;">
            ${pc
              ? `<span style="color:${agentOnline ? "var(--ok)" : "var(--warn)"};font-weight:700;">● ${agentOnline ? "Agent PC Connecté" : "Agent PC en veille"}</span> • Poste : <strong>${escapeHtml(pc.hostname)}</strong> • Uptime ${Math.floor(pc.uptimeSecs / 3600)}h`
              : "⚠️ En attente de iris-pc-agent sur votre PC…"}
          </div>
        </div>
        <button class="btn" id="btn-toggle-deck-add">+ Ajouter une touche</button>
      </div>

      <div class="deck-telemetry">
        <div class="metric-card">
          <div class="row" style="justify-content:space-between;">
            <span style="color:var(--muted);font-size:12px;">⚡ CPU Processeur</span>
            <span class="badge">${pc ? escapeHtml(pc.hostname) : "PC"}</span>
          </div>
          <div style="font-size:30px;font-weight:800;margin-top:4px;color:${pctColor(cpu)};">${pc ? cpu + "%" : "—"}</div>
          <div style="font-size:12px;color:var(--muted);">Charge globale temps réel</div>
          <div class="bar-track"><div class="bar-fill" style="width:${cpu}%;background:${pctColor(cpu)};"></div></div>
        </div>

        <div class="metric-card">
          <div class="row" style="justify-content:space-between;">
            <span style="color:var(--muted);font-size:12px;">🧠 Mémoire RAM Système</span>
            <span style="font-size:12px;font-weight:700;color:var(--text);">${pc ? `${ramUsedGb} / ${ramTotalGb} Go` : "—"}</span>
          </div>
          <div style="font-size:30px;font-weight:800;margin-top:4px;color:${pctColor(ramPct)};">${pc ? ramPct + "%" : "—"}</div>
          <div style="font-size:12px;color:var(--muted);">${pc ? `${pc.ramUsedMb} Mo utilisés sur ${pc.ramTotalMb} Mo` : "Hors ligne"}</div>
          <div class="bar-track"><div class="bar-fill" style="width:${ramPct}%;background:${pctColor(ramPct)};"></div></div>
        </div>

        <div class="metric-card">
          <div class="row" style="justify-content:space-between;">
            <span style="color:var(--muted);font-size:12px;">🎮 GPU Charge</span>
            <span class="badge" style="background:rgba(34,197,94,0.16);color:#86efac;">${escapeHtml(gpuName)}</span>
          </div>
          <div style="font-size:30px;font-weight:800;margin-top:4px;color:${pctColor(gpuPct)};">${pc && pc.gpuMemTotalMb > 0 ? gpuPct + "%" : "—"}</div>
          <div style="font-size:12px;color:var(--muted);">Utilisation cœur graphique</div>
          <div class="bar-track"><div class="bar-fill" style="width:${gpuPct}%;background:${pctColor(gpuPct)};"></div></div>
        </div>

        <div class="metric-card">
          <div class="row" style="justify-content:space-between;">
            <span style="color:var(--muted);font-size:12px;">📼 Mémoire VRAM GPU</span>
            <span style="font-size:12px;font-weight:700;color:var(--text);">${pc && pc.gpuMemTotalMb > 0 ? `${gpuMemUsedGb} / ${gpuMemTotalGb} Go` : "—"}</span>
          </div>
          <div style="font-size:30px;font-weight:800;margin-top:4px;color:${pctColor(gpuMemPct)};">${pc && pc.gpuMemTotalMb > 0 ? gpuMemPct + "%" : "—"}</div>
          <div style="font-size:12px;color:var(--muted);">${pc && pc.gpuMemTotalMb > 0 ? `${pc.gpuMemUsedMb} Mo / ${pc.gpuMemTotalMb} Mo dédiés` : "En attente nvidia-smi"}</div>
          <div class="bar-track"><div class="bar-fill" style="width:${gpuMemPct}%;background:${pctColor(gpuMemPct)};"></div></div>
        </div>

        <div class="metric-card">
          <div style="color:var(--muted);font-size:12px;">🤖 Quota Antigravity restant</div>
          <div style="font-size:26px;font-weight:800;margin-top:4px;">${(remaining / 1000).toFixed(0)}k <span style="font-size:13px;color:var(--muted);">/ ${(limit / 1000).toFixed(0)}k</span></div>
          <div style="font-size:12px;color:var(--primary);">${escapeHtml(pc?.antigravityModel || "Gemini 4 Hydrogen")}</div>
          <div class="bar-track"><div class="bar-fill" style="width:${quotaPct}%;background:var(--primary);"></div></div>
        </div>

        <div class="metric-card">
          <div style="color:var(--muted);font-size:12px;">📡 Interaction PC & Réunions</div>
          <div style="font-size:20px;font-weight:800;margin-top:6px;">${pc?.activeMeeting ? "🟢 En réunion " + escapeHtml(pc.activeMeeting) : "⚪ Aucune réunion active"}</div>
          <div style="font-size:12px;color:var(--primary);margin-top:6px;font-weight:600;" id="deck-last-action-label">
            ${snap.lastDeckAction ? `⚡ Exécuté : ${escapeHtml(snap.lastDeckAction.label)}` : "Prêt à exécuter sur le PC"}
          </div>
        </div>
      </div>

      <div id="deck-add-form" class="card" style="display:none;margin-bottom:16px;">
        <div class="row">
          <input id="dk-label" placeholder="Nom (ex: Update UniGetUI)" style="flex:1;background:var(--bg);border:1px solid var(--border);color:var(--text);padding:8px;border-radius:8px;" />
          <input id="dk-icon" placeholder="Icône (📦)" style="width:90px;background:var(--bg);border:1px solid var(--border);color:var(--text);padding:8px;border-radius:8px;" />
          <select id="dk-kind" style="background:var(--bg);border:1px solid var(--border);color:var(--text);padding:8px;border-radius:8px;">
            <option value="JOIN_TEAMS">Rejoindre Teams</option>
            <option value="JOIN_ZOOM">Rejoindre Zoom</option>
            <option value="OPEN_URL">Ouvrir URL</option>
            <option value="LAUNCH_APP">Lancer App</option>
            <option value="MEDIA_TOGGLE">Média Play/Pause</option>
            <option value="LOCK_SCREEN">Verrouiller PC</option>
            <option value="UPDATE_UNI_GET">Update UniGetUI / Winget</option>
            <option value="UPDATE_PROXMOX_VMS">Update VMs Proxmox</option>
            <option value="SWITCH_IRIS_SCREEN">Changer Écran Iris</option>
          </select>
          <input id="dk-payload" placeholder="URL / Commande / Screen ID" style="flex:2;background:var(--bg);border:1px solid var(--border);color:var(--text);padding:8px;border-radius:8px;" />
          <button class="btn primary" id="btn-save-deck">Ajouter</button>
        </div>
      </div>

      <div class="deck-grid" id="deck-grid"></div>
    </div>
  `;

  document.getElementById("btn-toggle-deck-add").onclick = () => {
    const form = document.getElementById("deck-add-form");
    form.style.display = form.style.display === "none" ? "block" : "none";
  };
  document.getElementById("btn-save-deck").onclick = () => {
    const label = document.getElementById("dk-label").value.trim();
    const icon = document.getElementById("dk-icon").value.trim() || "⚡";
    const kind = document.getElementById("dk-kind").value;
    const payload = document.getElementById("dk-payload").value.trim();
    if (!label) return;
    api("/api/deck/buttons", "POST", {
      id: `deck-${Date.now()}`,
      label,
      subtitle: kind,
      icon,
      color: "#38bdf8",
      category: "Custom",
      kind,
      payload
    });
  };

  const grid = document.getElementById("deck-grid");
  buttons.forEach((btn) => {
    const el = document.createElement("button");
    el.className = "deck-tile";
    el.style.borderTop = `3px solid ${btn.color || "#38bdf8"}`;
    el.innerHTML = `
      <div class="row" style="justify-content:space-between;width:100%;">
        <span class="deck-icon">${escapeHtml(btn.icon || "⚡")}</span>
        <span class="deck-cat">${escapeHtml(btn.category || "")}</span>
      </div>
      <div>
        <div style="font-weight:700;font-size:15px;">${escapeHtml(btn.label)}</div>
        <div style="font-size:12px;color:var(--muted);margin-top:2px;" class="deck-sub">${escapeHtml(btn.subtitle || "")}</div>
      </div>
    `;
    el.onclick = async () => {
      const sub = el.querySelector(".deck-sub");
      const prevText = sub ? sub.textContent : "";
      el.style.borderColor = "var(--ok)";
      if (sub) sub.textContent = "⚡ Commande envoyée…";
      await api("/api/deck/trigger", "POST", { buttonId: btn.id });
      setTimeout(() => {
        el.style.borderColor = "";
        if (sub) sub.textContent = prevText;
      }, 1500);
    };
    grid.appendChild(el);
  });
}

function renderWeatherCard(weather) {
  if (!weather) {
    return `<div class="card"><h3>Météo Lyon (3 jours)</h3><p style="color:var(--muted);margin-top:8px;">Chargement en cours…</p></div>`;
  }
  const daysHtml = (weather.days || []).map((d, idx) => {
    const dayLabel = idx === 0 ? "Aujourd'hui" : idx === 1 ? "Demain" : formatShortDate(d.date);
    return `
      <div style="flex:1;background:var(--surface2);border:1px solid var(--border);border-radius:12px;padding:12px;text-align:center;">
        <div style="font-size:12px;color:var(--muted);">${escapeHtml(dayLabel)}</div>
        <div style="font-size:28px;margin:4px 0;">${d.icon}</div>
        <div style="font-weight:700;">${d.tempMinC}° / ${d.tempMaxC}°C</div>
        <div style="font-size:12px;color:var(--primary);">${escapeHtml(d.label)}</div>
        <div style="font-size:11px;color:var(--muted);margin-top:4px;">💧 ${d.precipProbPct}% · 💨 ${d.windMaxKmh} km/h</div>
      </div>
    `;
  }).join("");

  return `
    <div class="card">
      <div class="row" style="justify-content:space-between;margin-bottom:10px;">
        <h3>${weather.currentIcon} Météo ${escapeHtml(weather.city)} — ${weather.currentTempC}°C</h3>
        <span style="font-size:12px;color:var(--primary);">${escapeHtml(weather.currentLabel)} • 3 jours</span>
      </div>
      <div class="row" style="align-items:stretch;">${daysHtml}</div>
    </div>
  `;
}

function formatShortDate(iso) {
  try {
    const [y, m, d] = iso.split("-").map(Number);
    const dt = new Date(y, m - 1, d);
    return dt.toLocaleDateString("fr-FR", { weekday: "short", day: "numeric", month: "short" });
  } catch (_) {
    return iso;
  }
}

function getEasterDate(year) {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(year, month - 1, day);
}

function getFrenchHolidayName(dateObj) {
  const y = dateObj.getFullYear();
  const mmdd = `${String(dateObj.getMonth() + 1).padStart(2, "0")}-${String(dateObj.getDate()).padStart(2, "0")}`;
  const fixed = {
    "01-01": "Jour de l'an",
    "05-01": "Fête du Travail",
    "05-08": "Victoire 1945",
    "07-14": "Fête nationale",
    "08-15": "Assomption",
    "11-01": "Toussaint",
    "11-11": "Armistice 1918",
    "12-25": "Noël"
  };
  if (fixed[mmdd]) return fixed[mmdd];

  const easter = getEasterDate(y);
  const addDaysIso = (base, offset) => toLocalIsoDate(new Date(base.getFullYear(), base.getMonth(), base.getDate() + offset));
  const targetIso = toLocalIsoDate(dateObj);
  if (targetIso === addDaysIso(easter, 1)) return "Lundi de Pâques";
  if (targetIso === addDaysIso(easter, 39)) return "Ascension";
  if (targetIso === addDaysIso(easter, 50)) return "Lundi de Pentecôte";
  return null;
}

function getWeekDays(count = 7) {
  const now = new Date();
  const todayIso = toLocalIsoDate(now);
  const days = [];
  for (let i = 0; i < count; i++) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i);
    const iso = toLocalIsoDate(d);
    const dow = d.getDay(); // 0=Dim..6=Sam
    const weekday = d.toLocaleDateString("fr-FR", { weekday: "short" }).replace(".", "");
    const monthShort = d.toLocaleDateString("fr-FR", { month: "short" }).replace(".", "");
    const holidayName = getFrenchHolidayName(d);
    days.push({
      iso,
      dow,
      dayNum: d.getDate(),
      monthShort,
      weekday: weekday.charAt(0).toUpperCase() + weekday.slice(1),
      isToday: iso === todayIso,
      isWeekend: dow === 0 || dow === 6,
      holidayName,
      isHoliday: Boolean(holidayName)
    });
  }
  return days;
}

function getRecurringFamilyEvents(days) {
  const out = [];
  days.forEach((d) => {
    if (d.dow === 1 || d.dow === 3) {
      out.push({
        id: `rec-capmo-${d.iso}`,
        title: "🏢 Capmo",
        date: d.iso,
        startTime: "09:00",
        endTime: "",
        location: "Capmo",
        source: "recurring"
      });
    }
    if (d.dow === 3) {
      out.push({
        id: `rec-alice-theatre-${d.iso}`,
        title: "🎭 Alice — Théâtre",
        date: d.iso,
        startTime: "14:00",
        endTime: "",
        location: "Après-midi",
        source: "recurring"
      });
    }
    if (d.dow === 5) {
      out.push({
        id: `rec-victor-handisport-${d.iso}`,
        title: "🏅 Victor — Handisport",
        date: d.iso,
        startTime: "19:30",
        endTime: "",
        location: "Handisport",
        source: "recurring"
      });
    }
  });
  return out;
}

function getRollingEvents(snap, days) {
  const isoSet = new Set(days.map((d) => d.iso));
  const base = (snap.org?.events || []).filter((e) => isoSet.has(e.date));
  const recurring = getRecurringFamilyEvents(days);
  return [...base, ...recurring].sort((a, b) => {
    const cmpDate = (a.date || "").localeCompare(b.date || "");
    if (cmpDate !== 0) return cmpDate;
    return (a.startTime || "99:99").localeCompare(b.startTime || "99:99");
  });
}

function getEdDayBounds(dayEvents) {
  const byChild = new Map();
  dayEvents.forEach((e) => {
    if (e.source !== "ecoledirecte") return;
    if (!e.startTime || (e.title || "").startsWith("[ANNULÉ]")) return;
    const match = /^\[([^\]]+)\]\s*/.exec(e.title || "");
    const child = match ? match[1] : "Enfants";
    const end = e.endTime || e.startTime;
    const prev = byChild.get(child);
    if (!prev) {
      byChild.set(child, { child, startTime: e.startTime, endTime: end, count: 1 });
    } else {
      if (e.startTime < prev.startTime) prev.startTime = e.startTime;
      if (end > prev.endTime) prev.endTime = end;
      prev.count += 1;
    }
  });
  return Array.from(byChild.values());
}

function toLocalIsoDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function renderOrgOverview(stage, snap) {
  const now = new Date();
  const timeStr = now.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
  const dateStr = now.toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
  const notes = snap.notes.filter((n) => !n.done).slice(0, 4);
  const mails = (snap.org?.mails || []).slice(0, 4);
  const rollingDays = getWeekDays(7);
  const allRollingEvents = getRollingEvents(snap, rollingDays);
  const events = allRollingEvents.slice(0, 5);
  const comms = snap.comms || {};
  const shopPending = (snap.shoppingList || []).filter((i) => !i.completed).length;
  const driveReady = (snap.driveOrders || []).filter((o) => o.readyForPickup).length;
  const cluster = snap.infra?.cluster;
  const offlineCount = cluster?.offlineNodes?.length || 0;
  const openPrs = snap.infra?.openPrs || [];
  const kusanagi = snap.infra?.kusanagi;
  const ha = snap.homeAssistant;
  const homeCount = (ha?.people || []).filter((p) => p.isHome).length;
  const argo = kusanagi?.argocd;
  const kAlerts = kusanagi?.alerts;

  stage.innerHTML = `
    <div class="org-view">
      <div class="grid-2">
        <div class="col">
          <div class="card">
            <div class="clock-big" id="hub-clock">${timeStr}</div>
            <div class="date-sub">${dateStr}</div>
          </div>
          ${renderWeatherCard(snap.org?.weather)}
          <div class="card">
            <h3>Pilotage MQTT & Incidents</h3>
            <p style="margin-top:8px;">MQTT : <strong>${snap.mqttState}</strong> • ${snap.activeAlert ? "⚠️ " + escapeHtml(snap.activeAlert.title) : "✅ Nominal"}</p>
            <p style="color:var(--muted); font-size:12px;">Topic : ${snap.settings.mqtt.baseTopic}/${snap.settings.mqtt.deviceId}/command/#</p>
          </div>
          <div class="card">
            <h3>🔔 Synthèse Vie & Infra</h3>
            <div style="display:grid;grid-template-columns:repeat(2,1fr);gap:8px;margin-top:10px;font-size:13px;">
              <div>📞 Appels manqués : <strong style="color:${(comms.missedCalls || 0) > 0 ? "var(--crit)" : "inherit"}">${comms.missedCalls || 0}</strong></div>
              <div>📼 Répondeur : <strong style="color:${(comms.voicemails || 0) > 0 ? "var(--warn)" : "inherit"}">${comms.voicemails || 0}</strong></div>
              <div>💬 Teams non lus : <strong>${comms.teamsUnread || 0}</strong></div>
              <div>💜 Slack en suspens : <strong style="color:${(comms.slackUnread || 0) > 0 ? "var(--primary)" : "inherit"}">${comms.slackUnread || (comms.slackMessages?.length || 0)}</strong></div>
              <div>✉️ Mails non lus : <strong>${comms.mailsUnread || 0}</strong></div>
              <div>🛒 Courses Alexa : <strong>${shopPending}</strong></div>
              <div>🚗 ClearDrive prêt : <strong style="color:${driveReady > 0 ? "var(--ok)" : "inherit"}">${driveReady}</strong></div>
              <div>☸️ Cluster jo3 : <strong style="color:${offlineCount > 0 ? "var(--crit)" : "var(--ok)"}">${cluster ? `${cluster.nodesReady}/${cluster.nodesTotal} Ready` : "—"}</strong></div>
              <div>🔀 PRs GitHub : <strong>${openPrs.length}</strong></div>
              <div>🚙 Volvo EX40 : <strong>${ha?.vehicle?.batteryPct != null ? `${ha.vehicle.batteryPct}% (${ha.vehicle.rangeKm ?? "—"} km)` : "—"}</strong></div>
              <div>🏡 Présence / Énergie : <strong>${ha?.connected ? `${homeCount} à la maison • ${ha.energy?.homeConsumptionW != null ? `${(ha.energy.homeConsumptionW / 1000).toFixed(1)} kW` : "—"} (☀️ ${ha.energy?.solarNowW ?? 0} W)` : "—"}</strong></div>
              <div>🚀 ArgoCD : <strong style="color:${(argo?.degraded || 0) > 0 ? "var(--crit)" : "var(--ok)"}">${argo ? `${argo.healthy}/${argo.total} Healthy` : "—"}</strong></div>
              <div>🚨 Alertes K8s : <strong style="color:${(kAlerts?.criticalCount || 0) > 0 ? "var(--crit)" : "var(--ok)"}">${kAlerts ? `${kAlerts.criticalCount} crit / ${kAlerts.warningCount} warn` : "—"}</strong></div>
            </div>
          </div>
        </div>
        <div class="col">
          <div class="launchers" id="hub-launchers"></div>
          <div class="card">
            <h3>📧 Mails du jour (${mails.length})</h3>
            <div style="margin-top:8px;">
              ${mails.length ? mails.map((m) => `<div style="margin-bottom:6px;"><strong>${escapeHtml(m.sender)}</strong> — ${escapeHtml(m.subject)} <span style="color:var(--muted);font-size:12px;">${escapeHtml(m.receivedAt)}</span></div>`).join("") : "<span style='color:var(--muted)'>Aucun mail du jour.</span>"}
            </div>
          </div>
          <div class="card">
            <div class="row" style="justify-content:space-between;align-items:center;">
              <h3>📅 7 prochains jours (${allRollingEvents.length})</h3>
              <button class="btn" id="btn-hub-open-agenda" style="padding:4px 10px;font-size:12px;">Voir / Ajouter →</button>
            </div>
            <div class="week-strip">
              ${rollingDays.map((d) => {
                const dayEvts = allRollingEvents.filter((e) => e.date === d.iso);
                const edBounds = getEdDayBounds(dayEvts);
                const pillClass = [
                  "week-pill",
                  d.isToday ? "today" : "",
                  d.isWeekend ? "weekend" : "",
                  d.isHoliday ? "holiday" : ""
                ].filter(Boolean).join(" ");
                const headerColor = d.isToday
                  ? "var(--primary)"
                  : d.isHoliday
                    ? "#fcd34d"
                    : d.isWeekend
                      ? "#c4b5fd"
                      : "var(--muted)";
                return `
                  <div class="${pillClass}" title="${escapeHtml(d.holidayName || "")}">
                    <div style="color:${headerColor};font-weight:700;">${d.weekday}</div>
                    <div style="font-size:14px;font-weight:800;margin:2px 0;">${d.dayNum}</div>
                    ${d.isHoliday ? `<div style="font-size:10px;color:#fcd34d;font-weight:700;">🇫🇷 Férié</div>` : ""}
                    ${edBounds.length ? edBounds.map((b) => `<div style="font-size:10px;color:#e9d5ff;font-weight:600;">${escapeHtml(b.startTime)}→${escapeHtml(b.endTime)}</div>`).join("") : `<div style="color:${dayEvts.length > 0 ? "var(--ok)" : "var(--muted)"};font-weight:600;">${dayEvts.length > 0 ? `${dayEvts.length} evt` : "Libre"}</div>`}
                  </div>
                `;
              }).join("")}
            </div>
            <div style="margin-top:10px;">
              ${events.length ? events.map((e) => `<div style="margin-bottom:6px;"><span style="color:var(--primary);font-weight:600;">${escapeHtml(formatShortDate(e.date))} ${escapeHtml(e.startTime)}</span> — ${escapeHtml(e.title)}</div>`).join("") : "<span style='color:var(--muted);font-size:13px;'>Aucun événement prévu sur les 7 prochains jours.</span>"}
            </div>
          </div>
          <div class="card">
            <h3>📌 Notes prioritaires</h3>
            <div style="margin-top:8px;">
              ${notes.length ? notes.map((n) => `<div style="margin-bottom:4px;">${n.pinned ? "📌 " : "• "}${escapeHtml(n.text)}</div>`).join("") : "<span style='color:var(--muted)'>Aucune tâche en attente.</span>"}
            </div>
          </div>
          ${renderRecentAgentReportsCard(snap, "btn-hub-open-agents", true)}
          ${renderMoshiIssuesCard(snap)}
          ${(kusanagi?.news?.length) ? `
          <div class="card">
            <div class="row" style="justify-content:space-between;align-items:center;">
              <h3>📰 À la une (Kusanagi)</h3>
              <button class="btn" id="btn-hub-open-news" style="padding:4px 10px;font-size:12px;">Tout voir →</button>
            </div>
            <div style="margin-top:8px;">
              ${kusanagi.news.slice(0, 3).map((n) => `
                <div style="margin-bottom:6px;font-size:13px;">
                  <span class="badge" style="margin-right:6px;">${escapeHtml(n.icon || "🗞️")} ${escapeHtml(n.source)}</span>
                  <a href="${escapeHtml(n.url)}" target="_blank" rel="noopener" style="color:var(--text);text-decoration:none;font-weight:600;">${escapeHtml(n.title)}</a>
                </div>
              `).join("")}
            </div>
          </div>
          ` : ""}
        </div>
      </div>
    </div>
  `;
  const btnAgentsHub = document.getElementById("btn-hub-open-agents");
  if (btnAgentsHub) {
    btnAgentsHub.onclick = () => api("/api/screen/select", "POST", { target: "org-agents" });
  }
  const btnAgenda = document.getElementById("btn-hub-open-agenda");
  if (btnAgenda) {
    btnAgenda.onclick = () => api("/api/screen/select", "POST", { target: "org-agenda" });
  }
  const btnNews = document.getElementById("btn-hub-open-news");
  if (btnNews) {
    btnNews.onclick = () => api("/api/screen/select", "POST", { target: "org-news" });
  }
  const launchers = document.getElementById("hub-launchers");
  snap.screens.filter((s) => s.enabled).forEach((s) => {
    const btn = document.createElement("button");
    btn.className = "launcher";
    btn.innerHTML = `<strong>${escapeHtml(s.name)}</strong><div style="color:var(--muted);font-size:12px;margin-top:4px;">${s.type}</div>`;
    btn.onclick = () => api("/api/screen/select", "POST", { target: s.id });
    launchers.appendChild(btn);
  });
}

function renderLifeInfra(stage, snap) {
  const comms = snap.comms || {};
  const missedDetails = comms.missedCallDetails || [];
  const voicemailDetails = comms.voicemailDetails || [];
  const shopping = snap.shoppingList || [];
  const driveOrders = snap.driveOrders || [];
  const cluster = snap.infra?.cluster;
  const offlineNodes = cluster?.offlineNodes || [];
  const openPrs = snap.infra?.openPrs || [];
  const kusanagi = snap.infra?.kusanagi;
  const kCluster = kusanagi?.cluster;
  const proxmoxNodes = kusanagi?.proxmoxNodes || [];
  const proxmoxVms = kusanagi?.proxmoxVms || [];
  const slackMessages = comms.slackMessages || [];
  const argo = kusanagi?.argocd;
  const kAlerts = kusanagi?.alerts;

  stage.innerHTML = `
    <div class="org-view">
      <div class="row" style="justify-content:space-between;margin-bottom:16px;">
        <div>
          <h2>Vie Quotidienne, Kusanagi & Infra jo3</h2>
          <div style="color:var(--muted);font-size:13px;">Capteurs Kusanagi (Kubernetes, Proxmox, ArgoCD, Alertes), Téléphone, Alexa & ClearDrive</div>
        </div>
        <div class="row" style="gap:8px;">
          <button class="btn primary" id="btn-cluster-diag" title="Lancer un diagnostic complet du cluster jo3 via Amaraki">🩺 Diagnostic K8s</button>
          <button class="btn" id="btn-cluster-remed" title="Détecter et corriger les dérives GitOps ArgoCD">🛠️ Remédier GitOps</button>
          <button class="btn" id="btn-refresh-infra">↻ Actualiser</button>
        </div>
      </div>

      <div class="kpi-grid-4">
        <div class="kpi-card">
          <div class="kpi-label"><span>☸️ Cluster jo3</span><span>${kCluster ? `${kCluster.servicesTotal} svcs` : "—"}</span></div>
          <div class="kpi-value" style="color:${offlineNodes.length > 0 ? "var(--crit)" : "var(--ok)"}">${kCluster ? `${kCluster.nodesReady}/${kCluster.nodesTotal}` : (cluster ? `${cluster.nodesReady}/${cluster.nodesTotal}` : "—")}</div>
          <div class="kpi-sub">${kCluster ? `${kCluster.podsRunning} / ${kCluster.podsTotal} pods Running` : "Nœuds Ready"}</div>
        </div>

        <div class="kpi-card">
          <div class="kpi-label"><span>🚀 ArgoCD GitOps</span><span>${argo ? `${argo.synced}/${argo.total} synced` : "—"}</span></div>
          <div class="kpi-value" style="color:${(argo?.degraded || 0) > 0 ? "var(--crit)" : "var(--ok)"}">${argo ? `${argo.healthy}/${argo.total}` : "—"}</div>
          <div class="kpi-sub">${argo ? `${argo.degraded} dégradée(s) • ${argo.outOfSync} out-of-sync` : "En attente Kusanagi"}</div>
        </div>

        <div class="kpi-card">
          <div class="kpi-label"><span>🚨 Alertmanager</span><span>Cluster</span></div>
          <div class="kpi-value" style="color:${(kAlerts?.criticalCount || 0) > 0 ? "var(--crit)" : (kAlerts?.warningCount || 0) > 0 ? "var(--warn)" : "var(--ok)"}">
            ${kAlerts ? `${kAlerts.criticalCount} crit` : "—"}
          </div>
          <div class="kpi-sub">${kAlerts ? `${kAlerts.warningCount} warning(s) actives` : "En attente Kusanagi"}</div>
        </div>

        <div class="kpi-card">
          <div class="kpi-label"><span>🔀 PRs GitHub</span><span>Dépôts suivis</span></div>
          <div class="kpi-value" style="color:var(--primary)">${openPrs.length}</div>
          <div class="kpi-sub">${openPrs.filter((p) => p.isDependencyUpdate).length} mise(s) à jour dépendance</div>
        </div>
      </div>

      <div class="card" style="margin-bottom:16px;">
        <div class="row" style="justify-content:space-between;margin-bottom:10px;flex-wrap:wrap;gap:8px;">
          <div class="row" style="gap:8px;">
            <h3>🏃 GitHub Actions Runners (ARC)</h3>
            <span class="badge">5 scale sets • DinD • amd64</span>
          </div>
          <div class="row" style="gap:8px;">
            <a class="btn" href="https://grafana.zacharie.org/d/jo3-arc-runners" target="_blank" rel="noopener" style="padding:5px 12px;font-size:12px;text-decoration:none;">📊 Grafana ARC</a>
            <a class="btn" href="https://o2-openobserve.p.zacharie.org/web/dashboards" target="_blank" rel="noopener" style="padding:5px 12px;font-size:12px;text-decoration:none;">🔭 OpenObserve ARC</a>
          </div>
        </div>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:10px;">
          ${[
            { repo: "JZacharie/jo3", label: "jo3-runner", min: 0, max: 3 },
            { repo: "JZacharie/Pylos", label: "pylos-runner", min: 0, max: 3 },
            { repo: "JZacharie/Amaraki", label: "amaraki-runner", min: 0, max: 2 },
            { repo: "JZacharie/helmscharts", label: "helmscharts-runner", min: 0, max: 2 },
            { repo: "JZacharie/Kusanagi", label: "kusanagi-runner", min: 0, max: 2 },
          ].map((r) => `
            <a href="https://github.com/${r.repo}/settings/actions/runners" target="_blank" rel="noopener" class="node-card" style="text-decoration:none;color:inherit;display:block;">
              <div class="row" style="justify-content:space-between;margin-bottom:4px;">
                <strong style="font-size:13px;">${escapeHtml(r.label)}</strong>
                <span style="font-size:11px;color:var(--ok);font-weight:700;">● ARC</span>
              </div>
              <div style="font-size:11px;color:var(--muted);">${escapeHtml(r.repo)}</div>
              <div style="font-size:11px;color:var(--muted);margin-top:4px;">Scale ${r.min} → ${r.max} • DinD • amd64</div>
            </a>
          `).join("")}
        </div>
      </div>

      ${proxmoxNodes.length ? `
        <div class="card" style="margin-bottom:16px;">
          <div class="row" style="justify-content:space-between;margin-bottom:10px;">
            <div class="row" style="gap:8px;">
              <h3>🖥️ Hyperviseurs & VMs Proxmox (Kusanagi)</h3>
              <span class="badge">${proxmoxNodes.length} nœuds • ${proxmoxVms.length} VMs/LXC</span>
            </div>
            <button class="btn" id="btn-proxmox-update" style="padding:5px 12px;font-size:12px;">🔄 Update APT Nodes & VMs</button>
          </div>
          <div class="proxmox-grid">
            ${proxmoxNodes.map((n) => `
              <div class="node-card">
                <div class="row" style="justify-content:space-between;margin-bottom:6px;">
                  <strong>${escapeHtml(n.node)}</strong>
                  <span style="font-size:11px;color:${n.status === "online" ? "var(--ok)" : "var(--crit)"};font-weight:700;">● ${escapeHtml(n.status)} • up ${formatUptime(n.uptimeSecs)}</span>
                </div>
                <div class="mini-bar-row">
                  <span style="width:42px;color:var(--muted);">CPU</span>
                  <div class="bar-track"><div class="bar-fill" style="width:${n.cpuPct}%;background:${pctColor(n.cpuPct)};"></div></div>
                  <span style="width:44px;text-align:right;font-weight:700;">${n.cpuPct}%</span>
                </div>
                <div class="mini-bar-row">
                  <span style="width:42px;color:var(--muted);">RAM</span>
                  <div class="bar-track"><div class="bar-fill" style="width:${n.memPct}%;background:${pctColor(n.memPct)};"></div></div>
                  <span style="width:88px;text-align:right;">${escapeHtml(n.memUsedGb)}/${escapeHtml(n.memTotalGb)}G</span>
                </div>
                <div class="mini-bar-row">
                  <span style="width:42px;color:var(--muted);">Disk</span>
                  <div class="bar-track"><div class="bar-fill" style="width:${n.diskPct}%;background:${pctColor(n.diskPct)};"></div></div>
                  <span style="width:88px;text-align:right;">${escapeHtml(n.diskUsedGb)}/${escapeHtml(n.diskTotalGb)}G</span>
                </div>
              </div>
            `).join("")}
          </div>
          ${proxmoxVms.length ? `
            <div style="margin-top:12px;display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:8px;">
              ${proxmoxVms.map((v) => `
                <div style="background:var(--bg);border:1px solid var(--border);border-radius:10px;padding:8px 10px;font-size:12px;">
                  <div class="row" style="justify-content:space-between;">
                    <strong>#${v.vmid} ${escapeHtml(v.name)}</strong>
                    <span style="color:${v.status === "running" ? "var(--ok)" : "var(--muted)"};font-weight:700;">● ${escapeHtml(v.status)}</span>
                  </div>
                  <div style="color:var(--muted);margin-top:4px;">${escapeHtml(v.node)} (${escapeHtml(v.kind)}) • CPU ${v.cpuPct}% • RAM ${escapeHtml(v.memUsedGb)}/${escapeHtml(v.memTotalGb)}G</div>
                </div>
              `).join("")}
            </div>
          ` : ""}
        </div>
      ` : ""}

      ${kAlerts?.topAlerts?.length ? `
        <div class="card" style="margin-bottom:16px;border-color:rgba(239,68,68,0.45);">
          <h3 style="margin-bottom:8px;">🚨 Alertes actives Prometheus / Alertmanager</h3>
          ${kAlerts.topAlerts.map((a) => `
            <div style="padding:6px 0;border-bottom:1px solid var(--border);font-size:13px;">
              <span class="badge" style="background:${a.severity === "critical" ? "rgba(239,68,68,0.22)" : "rgba(245,158,11,0.22)"};color:${a.severity === "critical" ? "#fecaca" : "#fde68a"};">${escapeHtml(a.severity)}</span>
              <strong style="margin-left:6px;">${escapeHtml(a.name)}</strong>
              <span style="color:var(--muted);">(${escapeHtml(a.namespace)})</span>
              ${a.summary ? `<span style="color:var(--muted);margin-left:6px;">— ${escapeHtml(a.summary)}</span>` : ""}
            </div>
          `).join("")}
        </div>
      ` : ""}

      <div class="grid-2">
        <div class="col">
          <div class="card">
            <div class="row" style="justify-content:space-between;align-items:center;">
              <h3>📞 Téléphone & Messagerie</h3>
              <button class="btn" id="btn-ack-comms" style="padding:4px 10px;font-size:12px;">✓ Acquitter</button>
            </div>
            <div style="display:grid;grid-template-columns:repeat(2,1fr);gap:10px;margin-top:12px;">
              <div class="metric-card">
                <div style="color:var(--muted);font-size:12px;">Appels en absence</div>
                <div style="font-size:26px;font-weight:800;color:${(comms.missedCalls || 0) > 0 ? "var(--crit)" : "var(--ok)"}">${comms.missedCalls || 0}</div>
              </div>
              <div class="metric-card">
                <div style="color:var(--muted);font-size:12px;">Messages répondeur</div>
                <div style="font-size:26px;font-weight:800;color:${(comms.voicemails || 0) > 0 ? "var(--warn)" : "var(--ok)"}">${comms.voicemails || 0}</div>
              </div>
              <div class="metric-card">
                <div style="color:var(--muted);font-size:12px;">Teams / Slack</div>
                <div style="font-size:24px;font-weight:800;">${comms.teamsUnread || 0} <span style="font-size:14px;color:var(--primary);">/ ${comms.slackUnread || slackMessages.length} Slack</span></div>
              </div>
              <div class="metric-card">
                <div style="color:var(--muted);font-size:12px;">Mails non lus</div>
                <div style="font-size:26px;font-weight:800;">${comms.mailsUnread || 0}</div>
              </div>
            </div>
            ${missedDetails.length ? `<div style="margin-top:10px;font-size:13px;"><strong>Appels manqués :</strong> ${missedDetails.map((d) => escapeHtml(d)).join(" • ")}</div>` : ""}
            ${voicemailDetails.length ? `<div style="margin-top:6px;font-size:13px;"><strong>Répondeur :</strong> ${voicemailDetails.map((d) => escapeHtml(d)).join(" • ")}</div>` : ""}
            ${slackMessages.length ? `
              <div style="margin-top:12px;border-top:1px solid var(--border);padding-top:10px;">
                <div class="row" style="justify-content:space-between;margin-bottom:6px;">
                  <strong style="font-size:13px;">💜 Messages Slack en suspens (${slackMessages.length})</strong>
                  <span class="badge">${escapeHtml(slackMessages[0]?.channel || "#ai")}</span>
                </div>
                <div style="max-height:200px;overflow-y:auto;display:flex;flex-direction:column;gap:6px;">
                  ${slackMessages.map((m) => `
                    <div style="background:var(--bg);border:1px solid var(--border);border-radius:8px;padding:7px 10px;font-size:12px;">
                      <div class="row" style="justify-content:space-between;">
                        <strong style="color:var(--primary);">${escapeHtml(m.sender)}</strong>
                        <span style="color:var(--muted);font-size:11px;">${escapeHtml(m.tsLabel)}</span>
                      </div>
                      <div style="margin-top:3px;line-height:1.35;word-break:break-word;">${escapeHtml(m.text.length > 180 ? m.text.slice(0, 180) + "…" : m.text)}</div>
                    </div>
                  `).join("")}
                </div>
              </div>
            ` : ""}
          </div>

          <div class="card">
            <h3>🛒 Liste d'achats Alexa (${shopping.filter((i) => !i.completed).length} à acheter)</h3>
            <div class="row" style="margin-top:10px;margin-bottom:10px;">
              <input id="shop-new-name" placeholder="Ajouter un article Alexa..." style="flex:1;" />
              <button class="btn primary" id="btn-add-shop">+ Ajouter</button>
            </div>
            <div id="shop-list">
              ${shopping.length ? shopping.map((item) => `
                <div class="row" style="justify-content:space-between;padding:6px 0;border-bottom:1px solid var(--border);">
                  <label style="display:flex;align-items:center;gap:8px;cursor:pointer;text-decoration:${item.completed ? "line-through" : "none"};opacity:${item.completed ? "0.55" : "1"};">
                    <input type="checkbox" class="shop-toggle" data-id="${escapeHtml(item.id)}" ${item.completed ? "checked" : ""} />
                    <span>${escapeHtml(item.name)}</span>
                  </label>
                  <button class="btn shop-del" data-id="${escapeHtml(item.id)}" style="padding:4px 8px;">✕</button>
                </div>
              `).join("") : "<span style='color:var(--muted)'>Liste d'achats Alexa vide.</span>"}
            </div>
          </div>
        </div>

        <div class="col">
          <div class="card">
            <h3>🚗 ClearDrive — Commandes à relever (${driveOrders.filter((o) => o.readyForPickup).length} prête(s))</h3>
            <div class="row" style="margin-top:10px;margin-bottom:10px;">
              <input id="drive-new-store" placeholder="Magasin (ex: ClearDrive)" value="ClearDrive" style="flex:1;" />
              <input id="drive-new-slot" placeholder="Créneau (ex: 17h30)" style="flex:1;" />
              <button class="btn primary" id="btn-add-drive">+ Commande</button>
            </div>
            <div>
              ${driveOrders.length ? driveOrders.map((o) => `
                <div class="row" style="justify-content:space-between;padding:8px 0;border-bottom:1px solid var(--border);">
                  <div>
                    <strong>${escapeHtml(o.store)}</strong> — <span>${escapeHtml(o.status)}</span>
                    ${o.readyForPickup ? `<span class="badge" style="background:var(--ok);color:#000;margin-left:6px;">À relever</span>` : ""}
                    ${o.pickupSlot ? `<div style="color:var(--muted);font-size:12px;">Créneau : ${escapeHtml(o.pickupSlot)}</div>` : ""}
                  </div>
                  <button class="btn drive-del" data-id="${escapeHtml(o.id)}" style="padding:4px 8px;">✕</button>
                </div>
              `).join("") : "<span style='color:var(--muted)'>Aucune commande ClearDrive en cours.</span>"}
            </div>
          </div>

          <div class="card">
            <h3>☸️ Cluster Kubernetes jo3</h3>
            <div style="margin-top:8px;">
              ${cluster ? `
                <div style="font-size:15px;font-weight:700;color:${offlineNodes.length > 0 ? "var(--crit)" : "var(--ok)"}">
                  ${offlineNodes.length > 0 ? `⚠️ ${offlineNodes.length} node(s) offline` : "✅ Tous les nodes sont Ready"}
                  (${cluster.nodesReady} / ${cluster.nodesTotal})
                </div>
                ${offlineNodes.length > 0 ? `<div style="margin-top:6px;color:var(--crit);font-size:13px;">Offline : ${offlineNodes.map((n) => escapeHtml(n)).join(", ")}</div>` : ""}
              ` : "<span style='color:var(--muted)'>Statut cluster jo3 non encore remonté (en attente de l'API Kubernetes).</span>"}
            </div>
          </div>

          <div class="card">
            <h3>🔀 PRs GitHub & Mises à jour (${openPrs.length})</h3>
            <div style="margin-top:8px;max-height:260px;overflow-y:auto;">
              ${openPrs.length ? openPrs.map((pr) => `
                <div style="padding:6px 0;border-bottom:1px solid var(--border);font-size:13px;">
                  <div>
                    <a href="${escapeHtml(pr.url)}" target="_blank" rel="noopener" style="color:var(--primary);font-weight:600;text-decoration:none;">
                      ${escapeHtml(pr.repo)} #${pr.number}
                    </a>
                    ${pr.isDependencyUpdate ? `<span class="badge" style="margin-left:6px;">Dépendance</span>` : ""}
                  </div>
                  <div>${escapeHtml(pr.title)}</div>
                  <div style="color:var(--muted);font-size:11px;">par ${escapeHtml(pr.author)}</div>
                </div>
              `).join("") : "<span style='color:var(--muted)'>Aucune PR ouverte sur les dépôts suivis.</span>"}
            </div>
          </div>
          ${renderRecentAgentReportsCard(snap, "btn-infra-open-agents", false)}
          ${renderMoshiIssuesCard(snap)}
        </div>
      </div>
    </div>
  `;

  const btnAgentsInfra = document.getElementById("btn-infra-open-agents");
  if (btnAgentsInfra) {
    btnAgentsInfra.onclick = () => api("/api/screen/select", "POST", { target: "org-agents" });
  }
  const btnDiag = document.getElementById("btn-cluster-diag");
  if (btnDiag) {
    btnDiag.onclick = async () => {
      btnDiag.textContent = "⏳ Diagnostic…";
      await api("/api/cluster/diagnose", "POST");
      btnDiag.textContent = "✓ Mission transmise";
    };
  }
  const btnRemed = document.getElementById("btn-cluster-remed");
  if (btnRemed) {
    btnRemed.onclick = async () => {
      btnRemed.textContent = "⏳ Remédiation…";
      await api("/api/cluster/remediate", "POST");
      btnRemed.textContent = "✓ Mission transmise";
    };
  }
  document.getElementById("btn-refresh-infra").onclick = () => api("/api/org/refresh", "POST");
  const btnPveUpdate = document.getElementById("btn-proxmox-update");
  if (btnPveUpdate) {
    btnPveUpdate.onclick = async () => {
      btnPveUpdate.textContent = "⏳ Mise à jour Proxmox en cours…";
      const res = await api("/api/infra/proxmox/update", "POST");
      btnPveUpdate.textContent = res?.updatedTargets != null
        ? `✓ ${res.updatedTargets} nœuds/VMs lancés`
        : "✓ Lancé";
    };
  }

  document.getElementById("btn-ack-comms").onclick = () =>
    api("/api/comms/status", "POST", {
      missedCalls: 0,
      missedCallDetails: [],
      voicemails: 0,
      voicemailDetails: [],
      teamsUnread: 0,
      mailsUnread: 0,
      slackUnread: 0,
      slackMessages: [],
    });

  document.getElementById("btn-add-shop").onclick = () => {
    const input = document.getElementById("shop-new-name");
    const name = input.value.trim();
    if (!name) return;
    api("/api/home/shopping", "POST", { name, completed: false });
    input.value = "";
  };

  document.querySelectorAll(".shop-toggle").forEach((el) => {
    el.onchange = () => api(`/api/home/shopping/${encodeURIComponent(el.dataset.id)}/toggle`, "POST");
  });

  document.querySelectorAll(".shop-del").forEach((el) => {
    el.onclick = () => api(`/api/home/shopping/${encodeURIComponent(el.dataset.id)}`, "DELETE");
  });

  document.getElementById("btn-add-drive").onclick = () => {
    const store = document.getElementById("drive-new-store").value.trim() || "ClearDrive";
    const pickupSlot = document.getElementById("drive-new-slot").value.trim();
    api("/api/home/cleardrive", "POST", {
      store,
      status: "Prête au retrait",
      pickupSlot,
      readyForPickup: true,
    });
  };

  document.querySelectorAll(".drive-del").forEach((el) => {
    el.onclick = () => api(`/api/home/cleardrive/${encodeURIComponent(el.dataset.id)}`, "DELETE");
  });
}

function renderOrgAgenda(stage, snap) {
  const mails = snap.org?.mails || [];
  const weekDays = getWeekDays(7);
  const events = getRollingEvents(snap, weekDays);
  const icalUrl = snap.settings?.org?.icalUrl || "";
  const ed = snap.org?.ecoledirecte;
  const todayIso = toLocalIsoDate(new Date());

  const edBadge = ed
    ? (ed.connected
        ? `<span class="badge" style="background:rgba(168,85,247,0.2);color:#e9d5ff;">🎓 ÉcoleDirecte (${escapeHtml(ed.studentId)}) : ${ed.coursesCount} cours</span>`
        : `<span class="badge" style="background:rgba(245,158,11,0.18);color:#fde68a;" title="${escapeHtml(ed.lastError || "")}">🎓 ÉcoleDirecte : ${ed.configured ? escapeHtml(ed.lastError || "Erreur") : "Non configuré"}</span>`)
    : "";

  stage.innerHTML = `
    <div class="org-view">
      <div class="row" style="justify-content:space-between;margin-bottom:16px;">
        <div>
          <h2>Planning 7 jours glissants & ÉcoleDirecte</h2>
          <div class="row" style="margin-top:4px;">
            <span style="color:var(--muted);font-size:13px;">${icalUrl ? "Agenda iCal connecté • Synchro auto" : "Ajoutez un lien iCal ou configurez ÉcoleDirecte"}</span>
            ${edBadge}
          </div>
        </div>
        <div class="row">
          ${!icalUrl ? `<button class="btn" id="btn-agenda-open-settings">⚙️ Connecter iCal (.ics)</button>` : ""}
          <button class="btn primary" id="btn-org-refresh">↻ Actualiser Météo & iCal</button>
        </div>
      </div>

      <div class="card" style="margin-bottom:16px;">
        <div class="row" style="justify-content:space-between;margin-bottom:12px;">
          <div>
            <h3>📅 7 prochains jours (glissant à partir d'aujourd'hui)</h3>
            <div class="row" style="gap:8px;margin-top:6px;font-size:11px;">
              <span class="badge" style="background:rgba(56,189,248,0.16);color:var(--primary);">Aujourd'hui</span>
              <span class="badge" style="background:rgba(139,92,246,0.18);color:#c4b5fd;">Week-end</span>
              <span class="badge" style="background:rgba(245,158,11,0.20);color:#fde68a;">🇫🇷 Jour férié</span>
              <span class="badge" style="background:rgba(34,197,94,0.16);color:#86efac;">Famille / Récurrent</span>
              <span class="badge" style="background:rgba(168,85,247,0.2);color:#e9d5ff;">🎓 Début → Fin ÉcoleDirecte</span>
            </div>
          </div>
          <div class="row">
            <input id="evt-title" placeholder="Nouvel événement…" style="width:200px;background:var(--bg);border:1px solid var(--border);color:var(--text);padding:7px 10px;border-radius:8px;" />
            <input id="evt-date" type="date" value="${todayIso}" style="background:var(--bg);border:1px solid var(--border);color:var(--text);padding:7px 10px;border-radius:8px;" />
            <input id="evt-time" placeholder="09:00" style="width:74px;background:var(--bg);border:1px solid var(--border);color:var(--text);padding:7px 10px;border-radius:8px;" />
            <button class="btn primary" id="btn-add-evt">+ Ajouter</button>
          </div>
        </div>
        <div class="week-grid">
          ${weekDays.map((d) => {
            const dayEvents = events.filter((e) => e.date === d.iso);
            const edBounds = getEdDayBounds(dayEvents);
            const dayClass = [
              "week-day",
              d.isToday ? "today" : "",
              d.isWeekend ? "weekend" : "",
              d.isHoliday ? "holiday" : ""
            ].filter(Boolean).join(" ");
            const titleColor = d.isToday
              ? "var(--primary)"
              : d.isHoliday
                ? "#fde68a"
                : d.isWeekend
                  ? "#c4b5fd"
                  : "var(--text)";
            const headBadge = d.isToday
              ? `<span style="font-size:10px;background:var(--primary);color:#041e2b;padding:1px 6px;border-radius:999px;">Auj.</span>`
              : d.isHoliday
                ? `<span style="font-size:10px;background:rgba(245,158,11,0.28);color:#fde68a;padding:1px 6px;border-radius:999px;">Férié</span>`
                : d.isWeekend
                  ? `<span style="font-size:10px;background:rgba(139,92,246,0.28);color:#ddd6fe;padding:1px 6px;border-radius:999px;">WE</span>`
                  : `<span style="color:var(--muted);font-weight:400;">${dayEvents.length || ""}</span>`;
            return `
              <div class="${dayClass}" data-date="${d.iso}">
                <div class="week-day-head">
                  <span style="color:${titleColor}">${d.weekday} ${d.dayNum} ${escapeHtml(d.monthShort)}</span>
                  ${headBadge}
                </div>
                ${d.holidayName ? `<div style="font-size:11px;color:#fde68a;font-weight:700;">🇫🇷 ${escapeHtml(d.holidayName)}</div>` : ""}
                ${edBounds.length ? `
                  <div class="ed-bounds-box">
                    <div style="color:#e9d5ff;font-weight:700;margin-bottom:2px;">🏫 ÉcoleDirecte</div>
                    ${edBounds.map((b) => `
                      <div style="display:flex;justify-content:space-between;gap:4px;">
                        <span>${escapeHtml(b.child)}</span>
                        <strong>${escapeHtml(b.startTime)} → ${escapeHtml(b.endTime)}</strong>
                      </div>
                    `).join("")}
                  </div>
                ` : ""}
                ${dayEvents.length ? dayEvents.map((e) => {
                  const isEd = e.source === "ecoledirecte";
                  const isRecurring = e.source === "recurring";
                  const isCancelled = e.title.startsWith("[ANNULÉ]");
                  const timeColor = isEd ? "#c084fc" : isRecurring ? "#86efac" : "var(--primary)";
                  return `
                  <div class="evt-chip ${isEd ? "ed" : ""} ${isRecurring ? "recurring" : ""} ${isCancelled ? "cancelled" : ""}">
                    <div style="display:flex;justify-content:space-between;gap:4px;align-items:center;">
                      <strong style="color:${timeColor};">${escapeHtml(e.startTime || "Journée")}${e.endTime ? "-" + escapeHtml(e.endTime) : ""}</strong>
                      ${e.source !== "ical" && !isEd && !isRecurring ? `<button class="btn danger evt-del-btn" data-id="${escapeHtml(e.id)}" style="padding:1px 5px;font-size:10px;">✕</button>` : ""}
                    </div>
                    <div style="margin-top:2px;">${isEd ? "🎓 " : ""}${escapeHtml(e.title)}</div>
                    ${e.location ? `<div style="color:var(--muted);font-size:11px;">📍 ${escapeHtml(e.location)}</div>` : ""}
                  </div>
                `;
                }).join("") : `<div style="color:var(--muted);font-size:12px;margin:auto 0;text-align:center;opacity:0.7;">Libre</div>`}
              </div>
            `;
          }).join("")}
        </div>
      </div>

      <div class="grid-2" style="height:auto;">
        <div class="col">
          ${renderWeatherCard(snap.org?.weather)}
        </div>
        <div class="col">
          <div class="card">
            <h3 style="margin-bottom:10px;">📧 Mails du jour</h3>
            <div class="row" style="margin-bottom:12px;">
              <input id="mail-sender" placeholder="Expéditeur" style="flex:1;background:var(--bg);border:1px solid var(--border);color:var(--text);padding:8px;border-radius:8px;" />
              <input id="mail-subject" placeholder="Objet du mail…" style="flex:2;background:var(--bg);border:1px solid var(--border);color:var(--text);padding:8px;border-radius:8px;" />
              <button class="btn primary" id="btn-add-mail">+</button>
            </div>
            ${mails.length ? mails.map((m) => `
              <div class="note-row">
                <div>
                  <div><strong>${escapeHtml(m.sender)}</strong> <span style="color:var(--muted);font-size:12px;">• ${escapeHtml(m.receivedAt)}</span></div>
                  <div>${m.important ? "⭐ " : ""}${escapeHtml(m.subject)}</div>
                  ${m.snippet ? `<div style="color:var(--muted);font-size:12px;">${escapeHtml(m.snippet)}</div>` : ""}
                </div>
                <button class="btn danger" onclick="api('/api/org/mails/${encodeURIComponent(m.id)}','DELETE')">Suppr.</button>
              </div>
            `).join("") : "<p style='color:var(--muted)'>Aucun mail du jour.</p>"}
          </div>
        </div>
      </div>
    </div>
  `;

  document.getElementById("btn-org-refresh").onclick = () => api("/api/org/refresh", "POST");
  const openCfgBtn = document.getElementById("btn-agenda-open-settings");
  if (openCfgBtn) {
    openCfgBtn.onclick = () => openConfigView();
  }
  document.querySelectorAll(".week-day").forEach((col) => {
    col.onclick = (ev) => {
      if (ev.target.closest(".evt-del-btn")) return;
      document.getElementById("evt-date").value = col.dataset.date;
      document.getElementById("evt-title").focus();
    };
  });
  document.querySelectorAll(".evt-del-btn").forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation();
      api(`/api/org/events/${encodeURIComponent(btn.dataset.id)}`, "DELETE");
    };
  });
  document.getElementById("btn-add-evt").onclick = () => {
    const title = document.getElementById("evt-title").value.trim();
    const date = document.getElementById("evt-date").value;
    const startTime = document.getElementById("evt-time").value.trim();
    if (title && date) api("/api/org/events", "POST", { title, date, startTime });
  };
  document.getElementById("btn-add-mail").onclick = () => {
    const sender = document.getElementById("mail-sender").value.trim() || "Expéditeur";
    const subject = document.getElementById("mail-subject").value.trim();
    if (subject) api("/api/org/mails", "POST", { sender, subject });
  };
}

function renderOrgNotes(stage, snap) {
  stage.innerHTML = `
    <div class="org-view">
      <h2 style="margin-bottom:16px;">Organisation — Notes & Checklist</h2>
      <div class="card" style="margin-bottom:16px;">
        <div class="row">
          <input id="note-input" placeholder="Nouvelle note ou tâche…" style="flex:1;background:var(--bg);border:1px solid var(--border);color:var(--text);padding:10px;border-radius:8px;" />
          <select id="note-cat" style="background:var(--bg);border:1px solid var(--border);color:var(--text);padding:10px;border-radius:8px;">
            <option>Organisation</option><option>Observabilité</option><option>Incident</option><option>Perso</option>
          </select>
          <button class="btn primary" id="btn-add-note">Ajouter</button>
        </div>
      </div>
      <div id="notes-list"></div>
    </div>
  `;
  document.getElementById("btn-add-note").onclick = () => {
    const text = document.getElementById("note-input").value.trim();
    const category = document.getElementById("note-cat").value;
    if (text) api("/api/notes", "POST", { text, category });
  };
  const list = document.getElementById("notes-list");
  snap.notes.forEach((n) => {
    const row = document.createElement("div");
    row.className = "note-row" + (n.done ? " done" : "");
    row.innerHTML = `
      <div class="row" style="flex:1">
        <input type="checkbox" ${n.done ? "checked" : ""} />
        <span class="txt">${escapeHtml(n.text)}</span>
        <span style="color:var(--primary);font-size:12px;">${escapeHtml(n.category)}</span>
      </div>
      <button class="btn danger">Suppr.</button>
    `;
    row.querySelector("input").onchange = () => api(`/api/notes/${encodeURIComponent(n.id)}/toggle`, "POST");
    row.querySelector("button").onclick = () => api(`/api/notes/${encodeURIComponent(n.id)}`, "DELETE");
    list.appendChild(row);
  });
}

function renderOrgClock(stage) {
  const now = new Date();
  stage.innerHTML = `
    <div class="org-view" style="display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;">
      <div style="font-size:110px;font-weight:800;" id="focus-clock">${now.toLocaleTimeString("fr-FR")}</div>
      <div class="date-sub">${now.toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long", year: "numeric" })}</div>
    </div>
  `;
}

function renderConfigPage(stage, snap) {
  const s = snap.settings || {};
  const mqtt = s.mqtt || {};
  const org = s.org || {};
  const rotActive = !!s.rotationEnabled;
  const screens = snap.screens || [];

  stage.innerHTML = `
    <div class="org-view">
      <div class="row" style="justify-content:space-between;margin-bottom:16px;">
        <div>
          <h2>⚙️ Configuration Générale Iris</h2>
          <div style="color:var(--muted);font-size:13px;">Rotation des écrans, mode kiosk, intégrations (MQTT, Météo, Calendrier, GitHub) et gestion des écrans</div>
        </div>
        <div class="row" style="gap:8px;">
          <button class="btn" id="cfg-page-reload">↻ Actualiser les flux</button>
          <button class="btn" id="cfg-page-fullscreen">⛶ Mode Kiosk Plein Écran</button>
        </div>
      </div>

      <div class="kpi-grid-4" style="margin-bottom:16px;">
        <div class="kpi-card">
          <div class="kpi-label"><span>Rotation Automatique</span><span>🔄</span></div>
          <div class="kpi-value" style="font-size:22px;color:${rotActive ? "var(--ok)" : "var(--warn)"};">${rotActive ? "ACTIVE" : "EN PAUSE"}</div>
          <div class="row" style="margin-top:10px;gap:8px;">
            <button class="btn ${rotActive ? "danger" : "primary"}" id="cfg-page-toggle-rot">${rotActive ? "⏸️ Mettre en pause" : "▶️ Activer"}</button>
          </div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label"><span>Broker MQTT</span><span>📡</span></div>
          <div class="kpi-value" style="font-size:20px;color:${snap.mqttState === "CONNECTED" ? "var(--ok)" : "var(--warn)"};">${escapeHtml(snap.mqttState || "OFFLINE")}</div>
          <div class="kpi-sub">${escapeHtml(mqtt.brokerHost || "—")}:${mqtt.brokerPort || 1883}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label"><span>Écrans Actifs</span><span>🖥️</span></div>
          <div class="kpi-value">${screens.filter((x) => x.enabled).length} / ${screens.length}</div>
          <div class="kpi-sub">Intervalle : ${s.rotationIntervalSeconds || 45}s</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label"><span>Test Alerte</span><span>🚨</span></div>
          <div class="kpi-sub" style="margin-bottom:10px;">Vérifier le basculement sur alerte critique</div>
          <button class="btn danger" id="cfg-page-sim-alert">Simuler un incident</button>
        </div>
      </div>

      <div class="grid-2" style="height:auto;align-items:start;">
        <div class="card">
          <h3 style="margin-bottom:14px;">🔌 Réglages & Intégrations</h3>
          <div class="row" style="gap:10px;">
            <div class="field" style="flex:2"><label>Broker MQTT Host</label><input id="cfgp-host" value="${escapeHtml(mqtt.brokerHost || "")}" /></div>
            <div class="field" style="flex:1"><label>Port</label><input id="cfgp-port" type="number" value="${mqtt.brokerPort || 1883}" /></div>
          </div>
          <div class="row" style="gap:10px;">
            <div class="field" style="flex:1"><label>Device ID</label><input id="cfgp-device" value="${escapeHtml(mqtt.deviceId || "tablet-1")}" /></div>
            <div class="field" style="flex:1"><label>Base Topic</label><input id="cfgp-topic" value="${escapeHtml(mqtt.baseTopic || "iris")}" /></div>
            <div class="field" style="flex:1"><label>Rotation (sec)</label><input id="cfgp-rot-sec" type="number" value="${s.rotationIntervalSeconds || 45}" /></div>
          </div>
          <div class="row" style="gap:10px;">
            <div class="field" style="flex:1"><label>Ville Météo</label><input id="cfgp-weather-city" value="${escapeHtml(org.weatherCity || "Lyon")}" /></div>
            <div class="field" style="flex:2"><label>URL Calendrier iCal (.ics)</label><input id="cfgp-ical-url" value="${escapeHtml(org.icalUrl || "")}" placeholder="https://calendar.google.com/calendar/ical/.../basic.ics" /></div>
          </div>
          <div class="field"><label>Dépôts GitHub suivis (séparés par virgule)</label><input id="cfgp-github-repos" value="${escapeHtml((org.githubRepos || []).join(", "))}" /></div>
          <div class="row" style="margin-bottom:14px;gap:16px;">
            <label><input type="checkbox" id="cfgp-mqtt-enabled" ${mqtt.enabled ? "checked" : ""} /> MQTT actif</label>
            <label><input type="checkbox" id="cfgp-rot-enabled" ${rotActive ? "checked" : ""} /> Rotation automatique des dashboards</label>
          </div>
          <button class="btn primary" id="cfgp-save-settings">💾 Enregistrer la configuration</button>
        </div>

        <div class="card">
          <h3 style="margin-bottom:14px;">🖥️ Gestion des Écrans & Dashboards</h3>
          <div style="display:flex;flex-direction:column;gap:8px;max-height:320px;overflow-y:auto;margin-bottom:16px;">
            ${screens.map((scr) => `
              <div class="note-row">
                <div style="min-width:0;flex:1;">
                  <strong>${escapeHtml(scr.name)}</strong>
                  <span style="color:var(--primary);font-size:12px;">(${escapeHtml(scr.type)})</span>
                  ${scr.isAlertTarget ? " ⚠️" : ""}
                  ${scr.enabled ? '<span style="color:var(--ok);font-size:11px;margin-left:6px;">● Actif</span>' : '<span style="color:var(--muted);font-size:11px;margin-left:6px;">○ Masqué</span>'}
                  <div style="color:var(--muted);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(scr.url || "Vue native Iris")}</div>
                </div>
                <div class="row" style="gap:6px;flex-shrink:0;">
                  <button class="btn cfgp-show-scr" data-id="${escapeHtml(scr.id)}">👁️</button>
                  <button class="btn cfgp-toggle-scr" data-id="${escapeHtml(scr.id)}">${scr.enabled ? "Masquer" : "Activer"}</button>
                  <button class="btn danger cfgp-del-scr" data-id="${escapeHtml(scr.id)}">Suppr.</button>
                </div>
              </div>
            `).join("")}
          </div>

          <h4 style="margin-bottom:10px;color:var(--primary);">➕ Ajouter / Modifier un écran</h4>
          <div class="row" style="gap:10px;">
            <div class="field" style="flex:1"><label>ID</label><input id="cfgp-scr-id" placeholder="grafana-custom" /></div>
            <div class="field" style="flex:2"><label>Nom</label><input id="cfgp-scr-name" placeholder="Mon Dashboard" /></div>
          </div>
          <div class="row" style="gap:10px;">
            <div class="field" style="flex:1">
              <label>Type</label>
              <select id="cfgp-scr-type">
                <option value="OPEN_OBSERVE">OpenObserve</option>
                <option value="GRAFANA">Grafana</option>
                <option value="WEB">Web / URL</option>
                <option value="ORG_OVERVIEW">Org — Hub</option>
                <option value="ORG_HOME">Maison & Énergie</option>
                <option value="ORG_LIFE_INFRA">Vie Quotidienne & Infra</option>
                <option value="ORG_NEWS">Actualités Kusanagi</option>
                <option value="ORG_AGENTS">Rapports Agents & Upgrades</option>
                <option value="ORG_REPORTS">Rapports & Synthèses</option>
                <option value="ORG_COCKPIT">Cockpit PRs & Agents (Suiveur)</option>
                <option value="ORG_RUNNERS">Runners GitHub Actions (jo3)</option>
                <option value="ORG_3D_PRINT">Impression 3D & Ender</option>
                <option value="ORG_STREAM_DECK">Stream Deck & PC</option>
                <option value="ORG_AGENDA">Org — Planning & Mails</option>
                <option value="ORG_NOTES">Org — Notes</option>
                <option value="ORG_CLOCK">Org — Horloge</option>
              </select>
            </div>
            <div class="field" style="flex:2"><label>URL</label><input id="cfgp-scr-url" placeholder="https://..." /></div>
          </div>
          <div class="row" style="margin-bottom:12px;gap:16px;">
            <label><input type="checkbox" id="cfgp-scr-alert" /> Écran d'alerte</label>
            <label><input type="checkbox" id="cfgp-scr-enabled" checked /> Activé</label>
          </div>
          <button class="btn primary" id="cfgp-save-screen">Enregistrer l'écran</button>
        </div>
      </div>
    </div>
  `;

  document.getElementById("cfg-page-reload").onclick = () => api("/api/reload", "POST");
  document.getElementById("cfg-page-fullscreen").onclick = () => {
    const hud = document.getElementById("hud");
    const showBtn = document.getElementById("btn-show-hud");
    if (hud) hud.classList.add("hidden");
    if (showBtn) showBtn.classList.add("visible");
    updateDashboardRenderResolution();
  };
  document.getElementById("cfg-page-toggle-rot").onclick = () => {
    const next = { ...s, rotationEnabled: !rotActive };
    api("/api/settings", "POST", next);
  };
  document.getElementById("cfg-page-sim-alert").onclick = () => {
    api("/api/alert/trigger", "POST", {
      title: "Test Incident — OpenObserve / jo3",
      message: "Bascule automatique vers le dashboard d'alerte.",
      severity: "CRITICAL",
      source: "simulation"
    });
  };
  document.getElementById("cfgp-save-settings").onclick = async () => {
    const next = structuredClone(s);
    next.mqtt = next.mqtt || {};
    next.mqtt.brokerHost = document.getElementById("cfgp-host").value.trim();
    next.mqtt.brokerPort = parseInt(document.getElementById("cfgp-port").value, 10) || 1883;
    next.mqtt.deviceId = document.getElementById("cfgp-device").value.trim() || "tablet-1";
    next.mqtt.baseTopic = document.getElementById("cfgp-topic").value.trim() || "iris";
    next.mqtt.enabled = document.getElementById("cfgp-mqtt-enabled").checked;
    next.rotationEnabled = document.getElementById("cfgp-rot-enabled").checked;
    next.rotationIntervalSeconds = parseInt(document.getElementById("cfgp-rot-sec").value, 10) || 45;
    next.org = next.org || { weatherCity: "Lyon", weatherLat: "45.7640", weatherLon: "4.8357", icalUrl: "", githubRepos: [] };
    next.org.weatherCity = document.getElementById("cfgp-weather-city").value.trim() || "Lyon";
    next.org.icalUrl = document.getElementById("cfgp-ical-url").value.trim();
    next.org.githubRepos = document.getElementById("cfgp-github-repos").value.split(",").map((r) => r.trim()).filter(Boolean);
    await api("/api/settings", "POST", next);
    const saveBtn = document.getElementById("cfgp-save-settings");
    if (saveBtn) {
      saveBtn.textContent = "✓ Configuration enregistrée";
      setTimeout(() => { saveBtn.textContent = "💾 Enregistrer la configuration"; }, 1500);
    }
  };
  document.getElementById("cfgp-save-screen").onclick = () => {
    const id = document.getElementById("cfgp-scr-id").value.trim() || `scr-${Date.now()}`;
    const name = document.getElementById("cfgp-scr-name").value.trim() || "Écran";
    const type = document.getElementById("cfgp-scr-type").value;
    const url = document.getElementById("cfgp-scr-url").value.trim();
    const isAlertTarget = document.getElementById("cfgp-scr-alert").checked;
    const enabled = document.getElementById("cfgp-scr-enabled").checked;
    api("/api/screens", "POST", { id, name, type, url, kioskMode: true, autoRefreshSeconds: 30, enabled, isAlertTarget });
  };

  stage.querySelectorAll(".cfgp-show-scr").forEach((btn) => {
    btn.onclick = () => {
      activeViewMode = "SCREEN";
      api("/api/screen/select", "POST", { target: btn.getAttribute("data-id") });
    };
  });
  stage.querySelectorAll(".cfgp-toggle-scr").forEach((btn) => {
    btn.onclick = () => {
      const target = screens.find((x) => x.id === btn.getAttribute("data-id"));
      if (target) api("/api/screens", "POST", { ...target, enabled: !target.enabled });
    };
  });
  stage.querySelectorAll(".cfgp-del-scr").forEach((btn) => {
    btn.onclick = () => api(`/api/screens/${encodeURIComponent(btn.getAttribute("data-id"))}`, "DELETE");
  });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function openModal(id) {
  const el = document.getElementById(id);
  if (el) el.classList.add("open");
}

function closeModal(id) {
  const el = document.getElementById(id);
  if (el) el.classList.remove("open");
}

const btnRotation = document.getElementById("btn-rotation");
if (btnRotation) {
  btnRotation.onclick = () => {
    if (!currentSnapshot) return;
    const s = { ...currentSnapshot.settings, rotationEnabled: !currentSnapshot.settings.rotationEnabled };
    api("/api/settings", "POST", s);
  };
}

const btnReload = document.getElementById("btn-reload");
if (btnReload) btnReload.onclick = () => api("/api/reload", "POST");
const btnAlertAck = document.getElementById("btn-alert-ack");
if (btnAlertAck) btnAlertAck.onclick = () => api("/api/alert/ack", "POST");
const btnAlertClear = document.getElementById("btn-alert-clear");
if (btnAlertClear) btnAlertClear.onclick = () => api("/api/alert/clear", "POST");

const btnHideHud = document.getElementById("btn-hide-hud");
if (btnHideHud) {
  btnHideHud.onclick = () => {
    const hud = document.getElementById("hud");
    const showBtn = document.getElementById("btn-show-hud");
    if (hud) hud.classList.add("hidden");
    if (showBtn) showBtn.classList.add("visible");
    updateDashboardRenderResolution();
  };
}

const btnShowHud = document.getElementById("btn-show-hud");
if (btnShowHud) {
  btnShowHud.onclick = () => {
    const hud = document.getElementById("hud");
    const showBtn = document.getElementById("btn-show-hud");
    if (hud) hud.classList.remove("hidden");
    if (showBtn) showBtn.classList.remove("visible");
    updateDashboardRenderResolution();
  };
}

const collapseBtn = document.getElementById("btn-collapse-sidebar");
if (collapseBtn) {
  if (localStorage.getItem("iris_sidebar_collapsed") === "1") {
    const hud = document.getElementById("hud");
    if (hud) hud.classList.add("collapsed");
    collapseBtn.textContent = "▶";
  }
  collapseBtn.onclick = () => {
    const hud = document.getElementById("hud");
    if (!hud) return;
    const isCollapsed = hud.classList.toggle("collapsed");
    collapseBtn.textContent = isCollapsed ? "▶" : "◀";
    localStorage.setItem("iris_sidebar_collapsed", isCollapsed ? "1" : "0");
    setTimeout(updateDashboardRenderResolution, 240);
  };
}

let resizeRenderTimer = null;
window.addEventListener("resize", () => {
  if (resizeRenderTimer) clearTimeout(resizeRenderTimer);
  resizeRenderTimer = setTimeout(updateDashboardRenderResolution, 350);
});

const btnScreens = document.getElementById("btn-screens");
if (btnScreens) {
  btnScreens.onclick = () => {
    if (!currentSnapshot) return;
    const list = document.getElementById("screens-list");
    if (list) {
      list.innerHTML = currentSnapshot.screens.map((s) => `
        <div class="note-row">
          <div><strong>${escapeHtml(s.name)}</strong> <span style="color:var(--primary);font-size:12px;">(${s.type})</span> ${s.isAlertTarget ? "⚠️" : ""}<div style="color:var(--muted);font-size:12px;">${escapeHtml(s.url || "")}</div></div>
          <button class="btn danger" onclick="api('/api/screens/${encodeURIComponent(s.id)}','DELETE')">Suppr.</button>
        </div>
      `).join("");
    }
    openModal("modal-screens");
  };
}

const btnSaveScreen = document.getElementById("btn-save-screen");
if (btnSaveScreen) {
  btnSaveScreen.onclick = () => {
    const idEl = document.getElementById("scr-id");
    const nameEl = document.getElementById("scr-name");
    const typeEl = document.getElementById("scr-type");
    const urlEl = document.getElementById("scr-url");
    const alertEl = document.getElementById("scr-alert");
    const enabledEl = document.getElementById("scr-enabled");
    const id = idEl ? idEl.value.trim() || `scr-${Date.now()}` : `scr-${Date.now()}`;
    const name = nameEl ? nameEl.value.trim() || "Écran" : "Écran";
    const type = typeEl ? typeEl.value : "WEB";
    const url = urlEl ? urlEl.value.trim() : "";
    const isAlertTarget = alertEl ? alertEl.checked : false;
    const enabled = enabledEl ? enabledEl.checked : true;
    api("/api/screens", "POST", { id, name, type, url, kioskMode: true, autoRefreshSeconds: 30, enabled, isAlertTarget });
    closeModal("modal-screens");
  };
}

const btnSettings = document.getElementById("btn-settings");
if (btnSettings) {
  btnSettings.onclick = () => {
    if (!currentSnapshot) return;
    const s = currentSnapshot.settings;
    const setVal = (id, val) => { const el = document.getElementById(id); if (el) el.value = val; };
    const setChk = (id, val) => { const el = document.getElementById(id); if (el) el.checked = !!val; };
    setVal("cfg-host", s.mqtt.brokerHost);
    setVal("cfg-port", s.mqtt.brokerPort);
    setVal("cfg-device", s.mqtt.deviceId);
    setVal("cfg-topic", s.mqtt.baseTopic);
    setVal("cfg-rot-sec", s.rotationIntervalSeconds);
    setVal("cfg-weather-city", s.org?.weatherCity || "Lyon");
    setVal("cfg-ical-url", s.org?.icalUrl || "");
    setVal("cfg-github-repos", (s.org?.githubRepos || []).join(", "));
    setChk("cfg-mqtt-enabled", s.mqtt.enabled);
    setChk("cfg-rot-enabled", s.rotationEnabled);
    openModal("modal-settings");
  };
}

const btnSaveSettings = document.getElementById("btn-save-settings");
if (btnSaveSettings) {
  btnSaveSettings.onclick = () => {
    if (!currentSnapshot) return;
    const s = structuredClone(currentSnapshot.settings);
    const getVal = (id, fallback = "") => { const el = document.getElementById(id); return el ? el.value.trim() : fallback; };
    const getChk = (id) => { const el = document.getElementById(id); return el ? el.checked : false; };
    s.mqtt.brokerHost = getVal("cfg-host");
    s.mqtt.brokerPort = parseInt(getVal("cfg-port", "1883"), 10) || 1883;
    s.mqtt.deviceId = getVal("cfg-device", "tablet-1") || "tablet-1";
    s.mqtt.baseTopic = getVal("cfg-topic", "iris") || "iris";
    s.mqtt.enabled = getChk("cfg-mqtt-enabled");
    s.rotationEnabled = getChk("cfg-rot-enabled");
    s.rotationIntervalSeconds = parseInt(getVal("cfg-rot-sec", "45"), 10) || 45;
    s.org = s.org || { weatherCity: "Lyon", weatherLat: "45.7640", weatherLon: "4.8357", icalUrl: "", githubRepos: [] };
    s.org.weatherCity = getVal("cfg-weather-city", "Lyon") || "Lyon";
    s.org.icalUrl = getVal("cfg-ical-url");
    s.org.githubRepos = getVal("cfg-github-repos")
      .split(",")
      .map((r) => r.trim())
      .filter(Boolean);
    api("/api/settings", "POST", s);
    closeModal("modal-settings");
  };
}

const btnSimAlert = document.getElementById("btn-sim-alert");
if (btnSimAlert) {
  btnSimAlert.onclick = () => {
    api("/api/alert/trigger", "POST", {
      title: "Test Incident — OpenObserve / jo3",
      message: "Bascule automatique vers le dashboard d'alerte.",
      severity: "CRITICAL",
      source: "simulation"
    });
    closeModal("modal-settings");
  };
}

// ==================== ASSISTANT VOCAL MEISHI ====================
let isListening = false;
let speechRecognizer = null;
let toastTimeout = null;

function showVoiceToast(userText, agentReply, actionTag) {
  const toast = document.getElementById("voice-feedback-toast");
  const userEl = document.getElementById("voice-user-text");
  const agentEl = document.getElementById("voice-agent-reply");
  const tagEl = document.getElementById("voice-action-tag");
  if (!toast || !userEl || !agentEl || !tagEl) return;

  userEl.textContent = userText;
  agentEl.textContent = agentReply;
  tagEl.textContent = actionTag || "Meishi jo3";
  toast.classList.add("visible");

  if (toastTimeout) clearTimeout(toastTimeout);
  toastTimeout = setTimeout(() => {
    toast.classList.remove("visible");
  }, 6000);
}

async function executeVoiceCommand(text, confirmed = false, confirmationId = null) {
  showVoiceToast(
    `👤 "${text}"`,
    confirmed ? "Délégation à Amaraki/Mnemosyne..." : "Vérification de l'intention...",
    "Meishi jo3"
  );

  try {
    const payload = { text, confirmed };
    if (confirmationId) payload.confirmationId = confirmationId;
    const res = await api("/api/voice/intent", "POST", payload);
    if (res && res.requiresConfirmation) {
      const toast = document.getElementById("voice-feedback-toast");
      const agentEl = document.getElementById("voice-agent-reply");
      showVoiceToast(
        `👤 "${text}"`,
        `⚠️ ${res.spokenReply}`,
        "HITL Confirmation"
      );
      if (toast && agentEl) {
        if (toastTimeout) clearTimeout(toastTimeout);
        const existingBar = toast.querySelector(".voice-confirm-bar");
        if (existingBar) existingBar.remove();
        const bar = document.createElement("div");
        bar.className = "voice-confirm-bar";
        bar.style.cssText = "display:flex;gap:8px;margin-top:8px;";
        const btnConfirm = document.createElement("button");
        btnConfirm.textContent = "✅ Confirmer";
        btnConfirm.className = "btn-primary";
        btnConfirm.onclick = () => {
          bar.remove();
          executeVoiceCommand(text, true, res.confirmationId || null);
        };
        const btnCancel = document.createElement("button");
        btnCancel.textContent = "❌ Annuler";
        btnCancel.className = "btn-secondary";
        btnCancel.onclick = () => {
          bar.remove();
          toast.classList.remove("visible");
        };
        bar.appendChild(btnConfirm);
        bar.appendChild(btnCancel);
        agentEl.insertAdjacentElement("afterend", bar);
      }
      return;
    }

    if (res && res.spokenReply) {
      showVoiceToast(`👤 "${text}"`, `🤖 ${res.spokenReply}`, res.intentType || "Meishi jo3");

      if ("speechSynthesis" in window) {
        try {
          window.speechSynthesis.cancel();
          const utter = new SpeechSynthesisUtterance(res.spokenReply);
          utter.lang = "fr-FR";
          utter.rate = 1.05;
          window.speechSynthesis.speak(utter);
        } catch (e) {
          console.warn("TTS error:", e);
        }
      }
    }
  } catch (err) {
    showVoiceToast(`👤 "${text}"`, `Erreur: ${err.message}`, "Erreur");
  }
}

window.sendVoicePrompt = function(promptText) {
  closeModal("modal-voice");
  executeVoiceCommand(promptText);
};

function initVoiceAssistant() {
  const micBtn = document.getElementById("btn-meishi-mic");
  const btnOpenModal = document.getElementById("btn-open-voice-modal");
  const btnSendText = document.getElementById("btn-send-voice-text");
  const inputVoice = document.getElementById("input-voice-text");

  if (btnOpenModal) {
    btnOpenModal.onclick = () => openModal("modal-voice");
  }

  if (btnSendText && inputVoice) {
    btnSendText.onclick = () => {
      const text = inputVoice.value.trim();
      if (text) {
        closeModal("modal-voice");
        inputVoice.value = "";
        executeVoiceCommand(text);
      }
    };
    inputVoice.onkeydown = (e) => {
      if (e.key === "Enter") {
        const text = inputVoice.value.trim();
        if (text) {
          closeModal("modal-voice");
          inputVoice.value = "";
          executeVoiceCommand(text);
        }
      }
    };
  }

  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (SpeechRecognition) {
    try {
      speechRecognizer = new SpeechRecognition();
      speechRecognizer.lang = "fr-FR";
      speechRecognizer.interimResults = false;
      speechRecognizer.maxAlternatives = 1;

      speechRecognizer.onstart = () => {
        isListening = true;
        if (micBtn) micBtn.classList.add("listening");
        showVoiceToast("🎙️ Écoute...", "Parlez maintenant", "Meishi Active");
      };

      speechRecognizer.onresult = (event) => {
        const transcript = event.results[0][0].transcript;
        if (transcript) {
          executeVoiceCommand(transcript);
        }
      };

      speechRecognizer.onerror = (event) => {
        console.warn("Speech recognition error:", event.error);
        isListening = false;
        if (micBtn) micBtn.classList.remove("listening");
        if (event.error !== "no-speech") {
          showVoiceToast("⚠️ Reconnaissance", `Erreur micro: ${event.error}`, "Micro");
        }
      };

      speechRecognizer.onend = () => {
        isListening = false;
        if (micBtn) micBtn.classList.remove("listening");
      };
    } catch (e) {
      console.warn("Speech recognition init exception:", e);
    }
  }

  if (micBtn) {
    micBtn.onclick = () => {
      if (speechRecognizer) {
        if (isListening) {
          speechRecognizer.stop();
        } else {
          try {
            speechRecognizer.start();
          } catch (e) {
            console.warn("Speech recognition start failed:", e);
            openModal("modal-voice");
          }
        }
      } else {
        openModal("modal-voice");
      }
    };
  }

  const btnConfigMenu = document.getElementById("btn-config-menu");
  if (btnConfigMenu) {
    btnConfigMenu.onclick = () => openConfigView();
  }

  // Connect Top Theme Bar Buttons
  document.querySelectorAll(".theme-pill-btn").forEach((btn) => {
    btn.onclick = () => {
      const screenId = btn.getAttribute("data-screen");
      if (screenId) {
        activeViewMode = "SCREEN";
        api("/api/screen/select", "POST", { target: screenId });
      }
    };
  });
}

if (!clockTimer) {
  clockTimer = setInterval(() => {
    const hub = document.getElementById("hub-clock");
    if (hub) hub.textContent = new Date().toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
    const foc = document.getElementById("focus-clock");
    if (foc) foc.textContent = new Date().toLocaleTimeString("fr-FR");
  }, 1000);
}

function renderHitlConsoleHtml(snap) {
  const decisions = snap.hitlDecisions || [];
  const pending = decisions.filter((d) => d.status === "pending");
  const recent = decisions.filter((d) => d.status !== "pending").slice(0, 5);

  return `
    <div class="card" id="hitl-console-card" style="margin-bottom:16px;border-left:4px solid ${pending.length ? "#f59e0b" : "var(--ok)"};">
      <div class="row" style="justify-content:space-between;margin-bottom:10px;">
        <div>
          <h3 style="margin:0;">🛡️ Console d'approbation HITL AI-DLC ${pending.length ? `<span style="background:#f59e0b;color:#0f172a;border-radius:999px;padding:2px 8px;font-size:12px;margin-left:6px;">${pending.length} en attente</span>` : ""}</h3>
          <div style="color:var(--muted);font-size:12px;">Validation humaine tracée des plans Inception & remédiations Operations (Amaraki / Mnemosyne)</div>
        </div>
        <button class="btn" id="btn-hitl-refresh">↻ Rafraîchir HITL</button>
      </div>

      ${pending.length ? pending.map((d) => `
        <div class="card" style="background:rgba(15,23,42,0.55);margin-bottom:10px;border:1px solid rgba(245,158,11,0.4);">
          <div class="row" style="justify-content:space-between;align-items:flex-start;margin-bottom:6px;">
            <div>
              <strong style="font-size:15px;">${escapeHtml(d.title)}</strong>
              <div style="color:var(--muted);font-size:12px;margin-top:2px;">
                Source: <strong>${escapeHtml(d.source || "amaraki")}</strong> • Phase: <strong>${escapeHtml(d.phase || "Operations")}</strong> • Agent: <strong>${escapeHtml(d.agentName || "—")}</strong>${d.targetRepo ? ` • Repo: <strong>${escapeHtml(d.targetRepo)}</strong>` : ""}
              </div>
            </div>
            <span class="badge" style="background:#f59e0b;color:#0f172a;">PENDING</span>
          </div>
          ${d.proposedPlan ? `<div style="font-size:13px;margin:6px 0;"><strong>Plan proposé :</strong> ${escapeHtml(d.proposedPlan)}</div>` : ""}
          ${d.impact ? `<div style="font-size:13px;margin:4px 0;color:#fbbf24;"><strong>Impact :</strong> ${escapeHtml(d.impact)}</div>` : ""}
          ${d.diffSummary ? `<pre style="background:rgba(2,6,23,0.7);padding:8px;border-radius:6px;font-size:12px;overflow:auto;max-height:140px;margin:6px 0;">${escapeHtml(d.diffSummary)}</pre>` : ""}
          <div class="row" style="gap:8px;margin-top:8px;">
            <input class="hitl-comment-input" data-hitl-id="${escapeHtml(d.id)}" placeholder="Commentaire de validation (optionnel)" style="flex:1;" />
            <button class="btn ok hitl-approve-btn" data-hitl-id="${escapeHtml(d.id)}">✅ Approuver</button>
            <button class="btn danger hitl-reject-btn" data-hitl-id="${escapeHtml(d.id)}">❌ Rejeter</button>
          </div>
        </div>
      `).join("") : `<div style="color:var(--muted);font-size:13px;padding:6px 0;">Aucune décision AI-DLC en attente d'approbation.</div>`}

      ${recent.length ? `
        <div style="margin-top:10px;border-top:1px solid var(--border);padding-top:8px;">
          <div style="font-size:12px;color:var(--muted);margin-bottom:6px;">Décisions récentes</div>
          ${recent.map((d) => `
            <div class="row" style="justify-content:space-between;font-size:12px;padding:3px 0;">
              <span>${d.status === "approved" ? "✅" : "❌"} <strong>${escapeHtml(d.title)}</strong> (${escapeHtml(d.source || "amaraki")})</span>
              <span style="color:var(--muted);">${escapeHtml(d.decidedBy || "operator")} • ${escapeHtml(formatShortNewsDate(d.decidedAt || d.createdAt) || "")}${d.decisionComment ? ` — "${escapeHtml(d.decisionComment)}"` : ""}</span>
            </div>
          `).join("")}
        </div>
      ` : ""}
    </div>
  `;
}

function bindHitlConsoleEvents(stage, snap) {
  const btnRefreshHitl = document.getElementById("btn-hitl-refresh");
  if (btnRefreshHitl) {
    btnRefreshHitl.onclick = async () => {
      btnRefreshHitl.disabled = true;
      try {
        await api("/api/hitl/decisions?refresh=true");
        const fresh = await api("/api/state");
        if (fresh && fresh.screens) {
          currentSnapshot = fresh;
          render(fresh);
        }
      } finally {
        btnRefreshHitl.disabled = false;
      }
    };
  }

  stage.querySelectorAll(".hitl-approve-btn, .hitl-reject-btn").forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.getAttribute("data-hitl-id");
      const action = btn.classList.contains("hitl-approve-btn") ? "approve" : "reject";
      const commentInput = stage.querySelector(`.hitl-comment-input[data-hitl-id="${CSS.escape(id)}"]`);
      const comment = commentInput ? commentInput.value.trim() : "";
      btn.disabled = true;
      try {
        const res = await api(`/api/hitl/decisions/${encodeURIComponent(id)}/${action}`, "POST", { comment: comment || null });
        if (res?.error) {
          agentTriggerStatusMsg = `❌ HITL ${action}: ${res.error}`;
        } else {
          agentTriggerStatusMsg = action === "approve"
            ? `✅ Décision "${res?.decision?.title || id}" approuvée et tracée.`
            : `❌ Décision "${res?.decision?.title || id}" rejetée et tracée.`;
        }
        const fresh = await api("/api/state");
        if (fresh && fresh.screens) {
          currentSnapshot = fresh;
          render(fresh);
        } else {
          renderOrgAgents(stage, currentSnapshot || snap);
        }
      } catch (err) {
        agentTriggerStatusMsg = `❌ Erreur HITL: ${err?.message || err}`;
        renderOrgAgents(stage, currentSnapshot || snap);
      }
    };
  });
}

// ==================== TABLET WAKE LOCK & APP INIT ====================
let screenWakeLock = null;
async function requestWakeLock() {
  if ("wakeLock" in navigator) {
    try {
      screenWakeLock = await navigator.wakeLock.request("screen");
      screenWakeLock.addEventListener("release", () => {
        screenWakeLock = null;
      });
      console.log("Iris: Screen Wake Lock active (tablet display will stay awake).");
    } catch (err) {
      console.warn("Iris: Screen Wake Lock error:", err);
    }
  }
}

if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && !screenWakeLock) {
      requestWakeLock();
    }
  });
}

async function initIris() {
  window.addEventListener("error", (e) => {
    console.error("Iris unhandled error:", e.error || e.message);
  });
  window.addEventListener("unhandledrejection", (e) => {
    console.error("Iris unhandled promise rejection:", e.reason);
  });

  try {
    initAuthUi();
    await refreshAuthStatus();
  } catch (err) {
    console.warn("Auth UI init error:", err);
  }

  try {
    const snap = await api("/api/state");
    if (snap && snap.screens) {
      currentSnapshot = snap;
      render(snap);
    }
  } catch (err) {
    console.warn("Initial state fetch error:", err);
  }

  try {
    initVoiceAssistant();
  } catch (err) {
    console.warn("Voice assistant init error:", err);
  }

  connectWs();
  requestWakeLock();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initIris);
} else {
  initIris();
}

function initAuthUi() {
  const btnStatus = document.getElementById("btn-auth-status");
  const btnLogin = document.getElementById("btn-auth-login");
  const btnLogout = document.getElementById("btn-auth-logout");
  const errEl = document.getElementById("auth-error-msg");

  if (btnStatus) {
    btnStatus.onclick = () => openModal("modal-auth");
  }
  if (btnLogin) {
    btnLogin.onclick = async () => {
      const pin = document.getElementById("input-auth-pin")?.value || "";
      const token = document.getElementById("input-auth-token")?.value || "";
      if (errEl) errEl.textContent = "";
      const res = await fetch("/api/auth/login", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pin: pin || null, token: token || null })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.authenticated) {
        if (errEl) errEl.textContent = data.error || "Échec de l'authentification";
        return;
      }
      if (document.getElementById("input-auth-pin")) document.getElementById("input-auth-pin").value = "";
      if (document.getElementById("input-auth-token")) document.getElementById("input-auth-token").value = "";
      await refreshAuthStatus();
      closeModal("modal-auth");
    };
  }
  if (btnLogout) {
    btnLogout.onclick = async () => {
      await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" });
      await refreshAuthStatus();
      closeModal("modal-auth");
    };
  }
}
