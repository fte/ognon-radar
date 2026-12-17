const _h = window.location.hostname;
const API_BASE_URL = (_h === "localhost" || _h === "127.0.0.1" || _h === "")
  ? "http://localhost:8337"
  : "https://api.dw.13h.be";
const CLIENT_ID_KEY = "ognon-client-id";
const PLACEHOLDER_SRC = `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='84' height='60'%3E%3Crect width='84' height='60' fill='%23222'/%3E%3Ctext x='42' y='34' font-size='9' font-family='sans-serif' fill='%23555' text-anchor='middle'%3Eno image%3C/text%3E%3C/svg%3E`;
const API_KEY_KEY = "ognon-api-key";


let clientId = localStorage.getItem(CLIENT_ID_KEY) || generateClientId();
localStorage.setItem(CLIENT_ID_KEY, clientId);

let storedApiKey = localStorage.getItem(API_KEY_KEY) || null;

const endpoints = [
  {
    key: "health",
    method: "GET",
    path: "/api/v1/health",
    title: "Verifier l'API",
    description: "Confirme que le service repond avant de lancer le scenario.",
    mode: "live",
  },
  {
    key: "search",
    method: "POST",
    path: "/api/v1/search",
    title: "Creer un job",
    description: "Envoie la recherche et recupere un job_id.",
    mode: "live",
  },
  {
    key: "job",
    method: "GET",
    path: "/api/v1/jobs/{job_id}",
    title: "Poller le job",
    description: "Interroge le statut chaque seconde jusqu'a l'etat final.",
    mode: "live",
  },
  {
    key: "stream",
    method: "GET",
    path: "/api/v1/jobs/{job_id}/stream",
    title: "Alternative SSE",
    description: "Flux temps reel disponible cote API, montre ici comme option.",
    mode: "example",
  },
  {
    key: "jobs",
    method: "GET",
    path: "/api/v1/jobs",
    title: "Lister les jobs",
    description: "Vue paginee des recherches connues, filtrable par client/statut.",
    mode: "example",
  },
  {
    key: "cancel",
    method: "POST",
    path: "/api/v1/jobs/{job_id}/cancel",
    title: "Annuler",
    description: "Action possible uniquement quand le job est encore en attente.",
    mode: "example",
  },
  {
    key: "delete",
    method: "DELETE",
    path: "/api/v1/jobs/{job_id}",
    title: "Nettoyer",
    description: "Suppression d'un job terminal, presentee sans execution.",
    mode: "example",
  },
  {
    key: "permalink",
    method: "GET",
    path: "/api/v1/jobs/{job_id}/permalink",
    title: "Permalien",
    description: "Vue partageable des resultats d'un job search termine (lecture publique).",
    mode: "example",
  },
  {
    key: "export",
    method: "GET",
    path: "/api/v1/jobs/{job_id}/export?format=csv|xls",
    title: "Exporter",
    description: "Telecharge les resultats en CSV ou XLS (SpreadsheetML, sans dependance).",
    mode: "example",
  },
  {
    key: "webhooks",
    method: "PUT/GET",
    path: "/api/v1/webhooks/config",
    title: "Webhooks",
    description: "Configurer et consulter les notifications par client.",
    mode: "example",
  },
  {
    key: "screenshot",
    method: "POST",
    path: "/api/v1/screenshots",
    title: "Lancer un screenshot",
    description: "Capture une vignette via Playwright + Tor (job ognss-).",
    mode: "example",
  },
  {
    key: "capture",
    method: "POST",
    path: "/api/v1/capture",
    title: "Lancer la capture",
    description: "Archive le site complet en .warc.gz via le proxy Tor.",
    mode: "live",
  },
  {
    key: "capture-poll",
    method: "GET",
    path: "/api/v1/jobs/{capture_id}",
    title: "Poller la capture",
    description: "Interroge le statut du job de capture jusqu'a completion.",
    mode: "live",
  },
  {
    key: "capture-download",
    method: "GET",
    path: "/api/v1/captures/{capture_id}/download",
    title: "Telecharger le WARC",
    description: "Telechargement de l'archive une fois la capture terminee.",
    mode: "live",
  },
];

const form = document.querySelector("#search-form");
const submitButton = form.querySelector("button");
const healthStatus = document.querySelector("#health-status");
const endpointList = document.querySelector("#endpoint-list");
const statusOutput = document.querySelector("#status");
const jobMeter = document.querySelector("#job-meter");
const clientIdFull = document.querySelector("#client-id-full");
const apiKeyStatus = document.querySelector("#api-key-status");
const apiKeyDisplay = document.querySelector("#api-key-display");
const apiKeyInput = document.querySelector("#api-key-input");
const credKeyActive = document.querySelector("#cred-key-active");
const credKeyInactive = document.querySelector("#cred-key-inactive");
const jobId = document.querySelector("#job-id");
const jobStatus = document.querySelector("#job-status");
const jobStarted = document.querySelector("#job-started");
const jobCompleted = document.querySelector("#job-completed");
const summary = document.querySelector("#summary");
const results = document.querySelector("#results");
const pollLog = document.querySelector("#poll-log");
const resultsShare = document.querySelector("#results-share");

let searchEs = null;
let searchPolls = new Map(); // job_id → handle setInterval du repli REST
let screenshotsEnabled = false;
const capturePolls = new Map(); // capture_job_id → handle renvoyé par openJobStream
const screenshotPolls = new Map(); // screenshot_job_id → { imgEl, attempts }
let screenshotTick = null; // intervalle global : 1 GET / 2s (sous le rate-limit 30/min)

/* ───── SSE : reconnexion + diagnostics ─────
   EventSource se reconnecte seul, mais uniquement tant que le serveur renvoie
   un flux valide. Sur un reseau mobile la connexion tombe souvent (ecran
   eteint, passage 4G→5G) ; si le serveur repond 401/429 ou un contenu non-SSE,
   le navigateur abandonne definitivement (readyState = CLOSED) et le job
   restait fige. On rejoue donc nous-memes, avec un jeton neuf a chaque
   tentative et un backoff borne. */

const SSE_MAX_RETRIES = 6; // ~1 min d'essais au total avant de basculer

function backoffDelay(attempt) {
  return Math.min(1000 * 2 ** attempt, 10000); // 2s, 4s, 8s, 10s, 10s...
}

/**
 * Ouvre un flux SSE sur un job et le maintient ouvert.
 * onMessage(job) recoit chaque evenement deja deserialise.
 * onGiveUp() est appele quand le budget de tentatives est epuise.
 */
function openJobStream(jobId, interval, onMessage, onGiveUp) {
  const path = `/api/v1/jobs/${encodeURIComponent(jobId)}/stream`;
  const tokenPath = `${API_BASE_URL}/api/v1/jobs/${encodeURIComponent(jobId)}/stream-token`;
  let es = null;
  let attempt = 0;
  let stopped = false;

  async function connect() {
    if (stopped) return;
    if (attempt >= SSE_MAX_RETRIES) {
      addPollLog("SSE", path, "error", `abandon apres ${attempt} tentatives`);
      onGiveUp();
      return;
    }

    // Jeton neuf a chaque tentative : EventSource ne peut pas envoyer
    // d'en-tetes, et un jeton perime fait echouer la reconnexion.
    let token;
    try {
      const resp = await fetch(tokenPath, { method: "POST", headers: getClientHeaders() });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      token = (await readJson(resp)).token;
      if (!token) throw new Error("jeton vide");
    } catch (error) {
      attempt += 1;
      const delay = backoffDelay(attempt);
      addPollLog("SSE", path, "error", `jeton KO (${error.message}) - retry ${attempt}/${SSE_MAX_RETRIES} dans ${delay / 1000}s`);
      setTimeout(connect, delay);
      return;
    }

    es = new EventSource(
      `${API_BASE_URL}${path}?interval=${interval}&token=${encodeURIComponent(token)}`
    );

    es.onopen = () => {
      attempt = 0; // flux retabli : on repart d'une base propre
    };

    es.onmessage = (event) => {
      try {
        onMessage(JSON.parse(event.data));
      } catch { /* payload illisible, ignore */ }
    };

    es.onerror = () => {
      // readyState CLOSED (2) = echec definitif selon la spec HTML (le serveur
      // a renvoye 401/429 ou un contenu non text/event-stream). CONNECTING (0)
      // = le navigateur retente de lui-meme. Dans les deux cas on reprend la
      // main : fermer, noter pourquoi, reessayer avec un jeton neuf.
      const closed = es.readyState === EventSource.CLOSED;
      const online = navigator.onLine;
      attempt += 1;
      const delay = backoffDelay(attempt);

      addPollLog(
        "SSE",
        path,
        "error",
        `${closed ? "flux ferme" : "coupe"} - ${online ? "en ligne" : "hors ligne"} - retry ${attempt}/${SSE_MAX_RETRIES} dans ${delay / 1000}s`
      );

      es.close();
      setTimeout(connect, delay);
    };
  }

  connect();

  return {
    close() {
      stopped = true;
      if (es) es.close();
    },
  };
}

/* Transition de connectivite : cause frequente des coupures SSE sur mobile.
   On le trace pour le diagnostic, sans perturber le job en cours. */
window.addEventListener("offline", () => addPollLog("NET", window.location.host, "failed", "hors ligne"));
window.addEventListener("online", () => addPollLog("NET", window.location.host, "completed", "reconnecte"));

/* ───── Enregistrement des appels XHR ─────
   Intercepte window.fetch pour exposer chaque appel réseau réel
   dans le panneau "Réseau · XHR" (métode, chemin, code, durée, corps). */
let xhrTotal = 0;
const realFetch = window.fetch.bind(window);
window.fetch = async function (...args) {
  const startedAt = performance.now();
  let response;
  try {
    response = await realFetch(...args);
  } catch (error) {
    recordXhr(args, 0, performance.now() - startedAt, "");
    throw error;
  }
  const duration = performance.now() - startedAt;
  const ctype = (response.headers.get("content-type") || "").toLowerCase();
  let body = "";
  if (!(/image|octet-stream|warc|application\/zip/.test(ctype))) {
    try {
      body = (await response.clone().text()).slice(0, 320);
    } catch { /* corps illisible */ }
  }
  recordXhr(args, response.status, duration, body);
  return response;
};

function recordXhr(args, status, durationMs, body) {
  xhrTotal += 1;
  const input = args[0];
  const init = args[1] || {};
  const method =
    (init.method || (typeof input === "string" ? "GET" : input.method || "GET")).toUpperCase();
  let path = typeof input === "string" ? input : (input.url || "");
  if (path.startsWith(API_BASE_URL)) {
    path = path.slice(API_BASE_URL.length);
  }
  const qi = path.indexOf("?");
  if (qi !== -1) {
    path = path.slice(0, qi) + (path.includes("token=") ? "?token=…" : "?…");
  }
  const ok = status >= 200 && status < 300;
  const state = ok ? "completed" : "failed";
  const detail = status === 0 ? "réseau" : `HTTP ${status} · ${Math.round(durationMs)}ms`;
  addPollLog(method, path, state, detail, body);
}

/* Bouton "effacer" du panneau Réseau */
const xhrClear = document.querySelector("#xhr-clear");
if (xhrClear) {
  xhrClear.addEventListener("click", () => {
    pollLog.replaceChildren();
    xhrTotal = 0; // le compteur repart de zéro pour la session en cours
    const count = document.querySelector("#xhr-count");
    if (count) count.textContent = "0";
  });
}

/* Liens .onion : href en tor:// — le navigateur (Tor Browser / Brave) gère le protocole. */

renderEndpoints();
checkHealth();
renderCredentials();

document.querySelector("#copy-client-id").addEventListener("click", () => {
  navigator.clipboard.writeText(clientId).catch(() => {});
});

document.querySelector("#reset-client-id").addEventListener("click", () => {
  localStorage.removeItem(CLIENT_ID_KEY);
  location.reload();
});

document.querySelector("#apply-api-key").addEventListener("click", () => {
  const value = apiKeyInput.value.trim();
  if (!value) return;
  storedApiKey = value;
  localStorage.setItem(API_KEY_KEY, storedApiKey);
  apiKeyInput.value = "";
  renderCredentials();
});

document.querySelector("#generate-api-key").addEventListener("click", generateClientKey);

document.querySelector("#clear-api-key").addEventListener("click", () => {
  storedApiKey = null;
  localStorage.removeItem(API_KEY_KEY);
  renderCredentials();
});

healthStatus.addEventListener("click", () => {
  const href = healthStatus.dataset.href;
  if (href) window.open(href, "_blank", "noreferrer");
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (searchEs) { searchEs.close(); searchEs = null; }
  // Un repli REST encore actif sur une recherche precedente doit cesser,
  // sinon il continue de maj l'UI pendant la nouvelle recherche.
  for (const handle of searchPolls.values()) window.clearInterval(handle);
  searchPolls.clear();

  const payload = Object.fromEntries(new FormData(form));
  payload.term = payload.term.trim();
  payload.max_results = Number(payload.max_results);
  payload.max_depth = Number(payload.max_depth);
  payload.max_pages = Number(payload.max_pages);
  payload.timeout = 30;
  // Screenshots are triggered client-side after results arrive, not server-side
  screenshotsEnabled = document.getElementById("include-screenshots").checked;
  delete payload.include_screenshots;

  resetScenario();
  setBusy(true);
  setEndpointState("search", "active");
  setStatus("Envoi de la recherche...", "running");

  try {
    const response = await fetch(`${API_BASE_URL}/api/v1/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...getClientHeaders() },
      body: JSON.stringify(payload),
    });

    const created = await readJson(response);
    if (!response.ok) {
      throw new Error(formatApiError(created, response.status));
    }

    setEndpointState("search", "done");
    setEndpointState("job", "active");
    setStatus("Job cree. En attente SSE...", "running");
    updateJob(created);
    addPollLog("POST", "/api/v1/search", created.status, created.job_id);
    streamSearchJob(created.job_id);
  } catch (error) {
    failScenario(error);
  }
});

async function checkHealth() {
  setEndpointState("health", "active");

  try {
    const response = await fetch(`${API_BASE_URL}/api/v1/health`);
    const health = await readJson(response);

    if (!response.ok) {
      throw new Error(formatApiError(health, response.status));
    }

    healthStatus.value = "API disponible — docs";
    healthStatus.dataset.state = "completed";
    healthStatus.dataset.href = `${API_BASE_URL}/docs`;
    setEndpointState("health", "done");
  } catch (error) {
    healthStatus.value = error.message;
    healthStatus.dataset.state = "failed";
    setEndpointState("health", "failed");
  }
}

async function streamSearchJob(id) {
  try {
    searchEs = openJobStream(id, 2, (job) => {
      updateJob(job);
      const p = job.progress;
      const progressLabel = p ? ` · ${p.pages}p ${p.results}r` : "";
      addPollLog("SSE", `/api/v1/jobs/${shortId(id)}/stream`, job.status, `search${progressLabel}`);

      if (job.status === "completed") {
        searchEs.close(); searchEs = null;
        setBusy(false);
        setEndpointState("job", "done");
        setStatus("Job termine. Resultats charges.", "completed");
        setMeterState("completed");
        renderResults(job.result, job.request?.term, job.id);
        return;
      }

      if (job.status === "failed" || job.status === "cancelled") {
        searchEs.close(); searchEs = null;
        setBusy(false);
        setEndpointState("job", "failed");
        setStatus(job.error || `Job ${job.status}.`, job.status);
        setMeterState("failed");
        return;
      }

      const statusText = p
        ? `${statusLabel(job.status)} — ${p.pages} page(s) crawlee(s), ${p.results} resultat(s)`
        : statusLabel(job.status);
      setStatus(statusText, "running");
      setMeterState(job.status);
    }, () => {
      // Budget SSE epuise : on bascule sur le polling REST, qui lui est
      // authentifie par en-tete et ne depend pas d'un flux persistant.
      searchEs.close(); searchEs = null;
      setEndpointState("job", "active");
      setStatus("Flux interrompu - passage en polling REST.", "running");
      pollSearchJob(id);
    });
  } catch (error) {
    failScenario(error);
  }
}

/* Repli KISS : quand le SSE ne tient plus, on interroge GET /jobs/{id}
   toutes les 3s jusqu'a l'etat final. Meme contrat de donnees que le flux. */
function pollSearchJob(id) {
  const stop = () => {
    const handle = searchPolls.get(id);
    if (handle !== undefined) {
      window.clearInterval(handle);
      searchPolls.delete(id);
    }
  };

  const tick = async () => {
    try {
      const r = await fetch(`${API_BASE_URL}/api/v1/jobs/${encodeURIComponent(id)}`, {
        headers: getClientHeaders(),
      });
      const job = await readJson(r);
      if (!job.status) return;
      addPollLog("GET", `/api/v1/jobs/${shortId(id)}`, job.status, "polling");

      if (job.status === "completed") {
        stop();
        setBusy(false);
        setEndpointState("job", "done");        setStatus("Job termine. Resultats charges.", "completed");
        setMeterState("completed");
        renderResults(job.result, job.request?.term, job.id || id);
        return;
      }

      if (job.status === "failed" || job.status === "cancelled") {
        stop();
        setBusy(false);
        setEndpointState("job", "failed");
        setStatus(job.error || `Job ${job.status}.`, job.status);
        setMeterState("failed");
        return;
      }
      const p = job.progress;
      setStatus(
        p ? `${statusLabel(job.status)} — ${p.pages} page(s), ${p.results} resultat(s)` : statusLabel(job.status),
        "running"
      );
    } catch {
      /* reseau indisponible : on retentera au tour suivant */
    }
  };

  stop(); // ne pas empiler les ticks si le repli est relancé
  searchPolls.set(id, window.setInterval(tick, 3000));
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return {};
  }
}

function renderEndpoints() {
  const liveList = document.querySelector("#endpoint-list");
  const annexList = document.querySelector("#endpoint-annex-list");
  const live = endpoints.filter((e) => e.mode === "live");
  const annex = endpoints.filter((e) => e.mode !== "live");

  if (liveList) {
    liveList.replaceChildren(...buildEndpointItems(live));
  }
  if (annexList) {
    annexList.replaceChildren(...buildEndpointItems(annex));
  }
}

function buildEndpointItems(list) {
  return list.map((endpoint) => {
    const item = document.createElement("li");
    const method = document.createElement("span");
    const body = document.createElement("div");
    const title = document.createElement("strong");
    const path = document.createElement("code");
    const description = document.createElement("p");

    item.dataset.key = endpoint.key;
    item.dataset.state = "idle";
    item.dataset.mode = endpoint.mode;
    method.className = "method";
    method.textContent = endpoint.method;
    title.textContent = endpoint.title;
    path.textContent = endpoint.path;
    description.textContent = endpoint.description;

    body.append(title, path, description);
    item.append(method, body);
    return item;
  });
}

function setEndpointState(key, state) {
  const item = endpointList.querySelector(`[data-key="${key}"]`);
  if (item) {
    item.dataset.state = state;
  }
}

function formatApiError(body, status) {
  if (typeof body.detail === "string") {
    return body.detail;
  }

  if (Array.isArray(body.detail)) {
    return body.detail.map((item) => item.msg || "Erreur de validation").join(" ");
  }

  return `Erreur API ${status}.`;
}

function setBusy(isBusy) {
  submitButton.disabled = isBusy;
  submitButton.lastChild.textContent = isBusy ? " Recherche..." : " Lancer le scenario";
}

function setStatus(message, state) {
  statusOutput.value = message;
  statusOutput.dataset.state = state;
}

function setMeterState(state) {
  jobMeter.dataset.state = state || "idle";
}

function generateClientId() {
  const adj = ["swift", "brave", "dark", "silent", "ghost", "sharp", "cold", "wild", "iron", "storm",
               "frost", "amber", "jade", "cobalt", "onyx", "ash", "crimson", "silver", "hollow", "quiet"];
  const noun = ["falcon", "wolf", "raven", "cipher", "spectre", "node", "proxy", "byte", "signal", "relay",
                "vault", "echo", "drift", "torch", "nexus", "pulse", "shard", "arc", "lens", "trace"];
  const buf = crypto.getRandomValues(new Uint32Array(3));
  const pick = (arr, n) => arr[n % arr.length];
  const suffix = buf[2].toString(16).padStart(8, "0").slice(0, 8);
  return `${pick(adj, buf[0])}-${pick(noun, buf[1])}-${suffix}`;
}

function getClientHeaders() {
  if (storedApiKey) {
    return { "X-API-Key": storedApiKey };
  }
  return { "X-Client-ID": clientId };
}

function renderCredentials() {
  clientIdFull.textContent = clientId;

  if (storedApiKey) {
    const masked = `${storedApiKey.slice(0, 10)}...${storedApiKey.slice(-4)}`;
    apiKeyDisplay.textContent = masked;
    apiKeyDisplay.title = storedApiKey;
    credKeyActive.hidden = false;
    credKeyInactive.hidden = true;
    apiKeyStatus.value = "Cle API active";
    apiKeyStatus.dataset.state = "completed";
  } else {
    credKeyActive.hidden = true;
    credKeyInactive.hidden = false;
    apiKeyStatus.value = "Pas de cle API";
    apiKeyStatus.dataset.state = "";
  }
}

async function generateClientKey() {
  const btn = document.querySelector("#generate-api-key");
  btn.disabled = true;
  try {
    const response = await fetch(`${API_BASE_URL}/api/v1/client/key`, {
      method: "POST",
      headers: getClientHeaders(),
    });
    const data = await readJson(response);
    if (!response.ok) {
      throw new Error(formatApiError(data, response.status));
    }
    storedApiKey = data.api_key;
    localStorage.setItem(API_KEY_KEY, storedApiKey);
    renderCredentials();
  } catch (error) {
    alert(`Erreur: ${error.message}`);
  } finally {
    btn.disabled = false;
  }
}

function resetScenario() {
  if (searchEs) { searchEs.close(); searchEs = null; }
  for (const handle of searchPolls.values()) window.clearInterval(handle);
  searchPolls.clear();
  for (const endpoint of endpoints) {
    if (endpoint.key !== "health") {
      setEndpointState(endpoint.key, "idle");
    }
  }
  capturePolls.forEach((handle) => { if (handle && typeof handle.close === "function") handle.close(); });
  capturePolls.clear();
  stopScreenshotTick();
  screenshotPolls.clear();

  jobId.textContent = "-";
  jobStatus.textContent = "-";
  jobStarted.textContent = "-";
  jobCompleted.textContent = "-";
  pollLog.replaceChildren();
  summary.textContent = "Les resultats apparaitront quand le job sera termine.";
  results.replaceChildren();
  if (resultsShare) { resultsShare.hidden = true; resultsShare.replaceChildren(); }
  setMeterState("queued");
}

function updateJob(job) {
  const id = job.job_id || job.id || "";
  jobId.textContent = id || "-";
  jobId.title = id;
  jobStatus.textContent = statusLabel(job.status);
  jobStarted.textContent = formatDate(job.started_at || job.created_at);
  jobCompleted.textContent = formatDate(job.completed_at);
  setMeterState(job.status);
}

function addPollLog(method, path, state, detail, body) {
  const row = document.createElement("li");
  const timestamp = document.createElement("time");
  const route = document.createElement("code");
  const status = document.createElement("span");

  timestamp.textContent = new Intl.DateTimeFormat("fr-BE", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(new Date());
  route.textContent = `${method} ${path}`;
  status.textContent = `${statusLabel(state)} - ${detail || ""}`;
  status.dataset.state = state;

  row.append(timestamp, route, status);

  if (body) {
    const pre = document.createElement("pre");
    pre.className = "xhr-body";
    pre.textContent = body;
    row.append(pre);
  }

  pollLog.prepend(row);

  const count = document.querySelector("#xhr-count");
  if (count) count.textContent = String(xhrTotal);

  while (pollLog.children.length > 20) {
    pollLog.lastElementChild.remove();
  }
}

function statusLabel(status) {
  const labels = {
    queued: "En attente",
    running: "Recherche en cours",
    completed: "Termine",
    failed: "Echec",
    cancelled: "Annule",
  };

  return labels[status] || status || "Inconnu";
}

function formatDate(value) {
  if (!value) {
    return "-";
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }

  return new Intl.DateTimeFormat("fr-BE", {
    dateStyle: "short",
    timeStyle: "medium",
  }).format(date);
}

/* term = terme du job rendu (job.request.term), scopé à ce rendu : pas d'état
   global, donc un ancien job qui se termine surligne avec SON terme, même si
   une nouvelle recherche a démarré entre-temps. */
function renderResults(result, term = "", jobId = null) {
  // Capture job
  if (result?.download_url) {
    hideResultsShare();
    const url = `${API_BASE_URL}${result.download_url}`;
    const pages = result.pages_captured ?? "-";
    const size = result.size_bytes ? `${(result.size_bytes / 1024).toFixed(0)} Ko` : "-";
    summary.textContent = `Archive WARC — ${pages} page(s) capturee(s), ${size}.`;
    const li = document.createElement("li");
    const a = document.createElement("a");
    a.href = url;
    a.textContent = "Telecharger l'archive .warc.gz";
    a.download = "";
    li.append(a);
    results.replaceChildren(li);
    return;
  }

  // Search job
  // Older jobs retained rejected search-engine suggestions with a zero count.
  const rows = result?.results || [];
  const items = rows.filter(item => item.term_count !== 0);
  const rejected = rows.length - items.length;
  const total = (result?.total ?? rows.length) - rejected;
  const pages = result?.crawled_pages ?? 0;
  const duration = result?.duration_seconds ? `${result.duration_seconds.toFixed(1)} s` : "-";

  summary.textContent = `${total} resultat(s), ${pages} page(s) lue(s), duree ${duration}.`;

  if (jobId && items.length > 0) {
    showResultsShare(jobId);
  } else {
    hideResultsShare();
  }

  const thumbMap = new Map(); // url → <img> element
  results.replaceChildren(...items.map(item => renderResult(item, thumbMap, term)));

  if (items.length === 0) {
    summary.textContent = term
      ? `Aucune occurrence confirmée pour « ${term} ».`
      : "Recherche terminée, aucun résultat trouvé.";
    if (rejected) summary.textContent += ` Liens sans occurrence écartés : ${rejected}.`;
    return;
  }

  if (screenshotsEnabled) {
    for (const [url, imgEl] of thumbMap) {
      submitAndPollScreenshot(url, imgEl);
    }
  }
}

/* ───── Permalien + exports ─────
   Le permalien reutilise le job id human readable affiche dans le panneau
   XHR (?job=ognse-dark-raven-…). Les resultats d'un job search termine sont
   lus publiquement par /permalink et /export : le lien est partageable tel
  quel, sans client-id ni cle API. */

function showResultsShare(searchJobId) {
  if (!resultsShare) return;
  const permalinkPath = `?job=${encodeURIComponent(searchJobId)}`;
  const permalinkUrl = `${location.origin}${location.pathname}${permalinkPath}`;

  const permalink = document.createElement("output");
  permalink.className = "share-permalink";
  permalink.value = permalinkPath;
  permalink.title = permalinkUrl;

  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "btn-chip";
  copyBtn.textContent = "Copier le permalien";
  copyBtn.addEventListener("click", () => {
    navigator.clipboard.writeText(permalinkUrl).then(() => {
      copyBtn.textContent = "Copie ✓";
      setTimeout(() => (copyBtn.textContent = "Copier le permalien"), 1600);
    }).catch(() => {}); // presse-papiers indisponible : le lien reste visible
  });

  const exportLink = (format, label) => {
    const a = document.createElement("a");
    a.className = "btn-chip";
    a.href = `${API_BASE_URL}/api/v1/jobs/${encodeURIComponent(searchJobId)}/export?format=${format}`;
    a.download = "";
    a.textContent = label;
    return a;
  };

  resultsShare.hidden = false;
  resultsShare.replaceChildren(permalink, copyBtn, exportLink("csv", "Export CSV"), exportLink("xls", "Export XLS"));
}

function hideResultsShare() {
  if (!resultsShare) return;
  resultsShare.hidden = true;
  resultsShare.replaceChildren();
}

/* ───── Surlignage des paragraphes ─────

   Le serveur renvoie les paragraphes en TEXTE BRUT (champ `paragraphs`);
   ils ne contiennent donc aucun HTML du site crawle. On les insere via
   textContent + split du terme, et on entoure chaque occurrence d'un <mark>.
   Aucune chaine du site distant ne passe par innerHTML → pas de risque XSS.
   Surlignage insensible a la casse, occurrences multiples par paragraphe. */

function highlightTermInText(text, term) {
  const frag = document.createDocumentFragment();
  if (!term) {
    frag.append(text);
    return frag;
  }
  const lowerText = text.toLowerCase();
  const lowerTerm = term.toLowerCase();
  let i = 0;
  while (i < text.length) {
    const hit = lowerText.indexOf(lowerTerm, i);
    if (hit === -1) {
      frag.append(text.slice(i));
      break;
    }
    if (hit > i) frag.append(text.slice(i, hit));
    const mark = document.createElement("mark");
    mark.textContent = text.slice(hit, hit + term.length);
    frag.append(mark);
    i = hit + term.length;
  }
  return frag;
}

function renderHighlightedParagraphs(item, term) {
  const wrap = document.createElement("div");
  wrap.className = "result-paragraphs";
  const paragraphs = Array.isArray(item.paragraphs) ? item.paragraphs : [];
  if (paragraphs.length === 0) return null;
  for (const text of paragraphs) {
    const p = document.createElement("p");
    p.className = "result-paragraph";
    p.append(highlightTermInText(String(text), term));
    wrap.append(p);
  }
  return wrap;
}

function renderResult(item, thumbMap, term) {
  const row = document.createElement("li");
  const article = document.createElement("article");
  const title = document.createElement("h3");
  const link = document.createElement("a");
  const snippet = document.createElement("p");
  const footer = document.createElement("footer");
  const captureBar = document.createElement("div");
  const captureBtn = document.createElement("button");
  const captureStatus = document.createElement("output");

  link.href = item.url;
  link.textContent = item.title || item.url;
  link.rel = "noreferrer";
  title.append(link);
  if (isOnionUrl(item.url)) {
    const badge = document.createElement("span");
    badge.className = "onion-badge";
    badge.textContent = "\uD83E\uDDC5 Tor";
    title.append(badge);
    link.href = torHref(item.url); // ouverture via tor:// géré par le navigateur
  }

  /* Surlignage appliqué aussi au snippet : même sans paragraphes
     (résultat SERP non encore enrichi, ou page impossible à relire),
     l'utilisateur voit où le terme apparait dans l'extrait. */
  snippet.replaceChildren(highlightTermInText(item.snippet || "Aucun extrait disponible.", term));
  footer.textContent = `Occurrences: ${item.term_count ?? "-"} - profondeur: ${item.depth ?? "-"}`;

  const paragraphsBlock = renderHighlightedParagraphs(item, term);

  captureBtn.type = "button";
  captureBtn.className = "btn-capture";
  captureBtn.textContent = "Capturer";
  captureStatus.className = "capture-status";
  captureStatus.value = "";
  captureBar.className = "capture-bar";

  if (screenshotsEnabled || item.screenshot_path) {
    const thumb = document.createElement("img");
    thumb.className = "result-thumb result-thumb--pending";
    thumb.alt = "no image";
    thumb.src = PLACEHOLDER_SRC;
    if (item.screenshot_path) {
      loadAuthenticatedImage(thumb, item.screenshot_path);
    }
    article.classList.add("has-thumb");
    article.append(thumb);
    if (thumbMap) thumbMap.set(item.url, thumb);
  }
  captureBar.append(captureBtn, captureStatus);

  captureBtn.addEventListener("click", () => startCapture(item.url, captureBtn, captureStatus));

  article.append(title, snippet);
  if (paragraphsBlock) article.append(paragraphsBlock);
  article.append(footer, captureBar);
  row.append(article);
  return row;
}

async function loadAuthenticatedImage(imgEl, apiPath) {
  try {
    const resp = await fetch(`${API_BASE_URL}${apiPath}`, { headers: getClientHeaders() });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const blob = await resp.blob();
    imgEl.src = URL.createObjectURL(blob);
    imgEl.classList.remove("result-thumb--pending");
    imgEl.addEventListener("click", () => openScreenshotDialog(imgEl.src));
  } catch {
    imgEl.classList.replace("result-thumb--pending", "result-thumb--failed");
  }
}

function openScreenshotDialog(src) {
  let dialog = document.getElementById("screenshot-dialog");
  if (!dialog) {
    dialog = document.createElement("dialog");
    dialog.id = "screenshot-dialog";
    dialog.className = "screenshot-dialog";
    const img = document.createElement("img");
    dialog.append(img);
    dialog.addEventListener("click", (e) => {
      if (e.target === dialog) dialog.close();
    });
    document.body.append(dialog);
  }
  dialog.querySelector("img").src = src;
  dialog.showModal();
}

async function submitAndPollScreenshot(url, imgEl) {
  try {
    const resp = await fetch(`${API_BASE_URL}/api/v1/screenshots`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...getClientHeaders() },
      body: JSON.stringify({ start_url: url, timeout: 90 }),
    });
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      addPollLog("POST", "/api/v1/screenshots", `${resp.status}`, url.slice(0, 30));
      return;
    }
    const { job_id } = await resp.json();
    addPollLog("POST", "/api/v1/screenshots", "queued", job_id);
    screenshotPolls.set(job_id, { imgEl, attempts: 0 });
    ensureScreenshotTick();
  } catch { /* soumission échouée, placeholder reste */ }
}

const MAX_SCREENSHOT_ATTEMPTS = 45; // ~1,5 à 7 min selon le nombre de jobs en file

function stopScreenshotTick() {
  if (screenshotTick !== null) {
    window.clearInterval(screenshotTick);
    screenshotTick = null;
  }
}

function ensureScreenshotTick() {
  if (screenshotTick !== null) return;
  screenshotTick = window.setInterval(() => {
    if (screenshotPolls.size === 0) {
      stopScreenshotTick();
      return;
    }
    // Round-robin : un seul GET par tick (2s) pour rester sous le rate-limit 30/min.
    const [jobId, entry] = screenshotPolls.entries().next().value;
    screenshotPolls.delete(jobId);
    screenshotPolls.set(jobId, entry); // remis en fin de file → rotation
    pollOneScreenshot(jobId, entry);
  }, 2000);
}

async function pollOneScreenshot(jobId, entry) {
  const { imgEl } = entry;
  entry.attempts += 1;
  if (entry.attempts > MAX_SCREENSHOT_ATTEMPTS) {
    screenshotPolls.delete(jobId);
    imgEl.classList.replace("result-thumb--pending", "result-thumb--failed");
    return;
  }
  try {
    const r = await fetch(`${API_BASE_URL}/api/v1/jobs/${encodeURIComponent(jobId)}`, {
      headers: getClientHeaders(),
    });
    let job = null;
    try { job = await r.json(); } catch { /* corps non-JSON */ }
    // 422 = job failed (corps = job complet avec "error") : à traiter ci-dessous.
    // Autres non-2xx (429/timeout/5xx) : on retente au prochain tour.
    if (!r.ok && !(r.status === 422 && job && job.status === "failed")) return;
    if (!job) return;

    if (job.status === "completed") {
      screenshotPolls.delete(jobId);
      if (job.result?.download_url) {
        loadAuthenticatedImage(imgEl, job.result.download_url);
        addPollLog("GET", `/api/v1/jobs/${shortId(jobId)}`, "completed", "screenshot ok");
      } else {
        imgEl.classList.replace("result-thumb--pending", "result-thumb--failed");
        addPollLog("GET", `/api/v1/jobs/${shortId(jobId)}`, "completed", "no image");
      }
    } else if (job.status === "failed" || job.status === "cancelled") {
      screenshotPolls.delete(jobId);
      imgEl.classList.replace("result-thumb--pending", "result-thumb--failed");
      addPollLog("GET", `/api/v1/jobs/${shortId(jobId)}`, job.status, job.error || "screenshot failed");
    }
  } catch { /* réseau : on réessaiera au prochain tour */ }
}

async function startCapture(url, btn, statusEl) {
  btn.disabled = true;
  statusEl.value = "Envoi...";
  statusEl.dataset.state = "running";
  setEndpointState("capture", "active");
  setEndpointState("capture-poll", "idle");
  setEndpointState("capture-download", "idle");

  try {
    const response = await fetch(`${API_BASE_URL}/api/v1/capture`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...getClientHeaders() },
      body: JSON.stringify({ start_url: url }),
    });
    const created = await readJson(response);
    if (!response.ok) {
      throw new Error(formatApiError(created, response.status));
    }

    setEndpointState("capture", "done");
    setEndpointState("capture-poll", "active");
    addPollLog("POST", "/api/v1/capture", created.status, created.job_id);
    statusEl.value = "En attente...";
    streamCapture(created.job_id, btn, statusEl);
  } catch (error) {
    setEndpointState("capture", "failed");
    statusEl.value = error.message;
    statusEl.dataset.state = "failed";
    btn.disabled = false;
  }
}

function streamCapture(captureJobId, btn, statusEl) {
  const close = () => {
    const handle = capturePolls.get(captureJobId);
    if (handle) handle.close();
    capturePolls.delete(captureJobId);
  };

  // Comme pour la recherche : jeton neuf a chaque tentative et backoff borne.
  // Une coupure reseau mobile ne doit pas condamner la capture.
  capturePolls.set(
    captureJobId,
    openJobStream(captureJobId, 1, (job) => {
      const progress = job.progress;
      const progressLabel = progress
        ? `${progress.pages} p. — ${(progress.size_bytes / 1024).toFixed(0)} Ko`
        : "";
      addPollLog("SSE", `/api/v1/jobs/${shortId(captureJobId)}/stream`, job.status, `capture${progressLabel ? " · " + progressLabel : ""}`);

      if (job.status === "completed") {
        close();
        setEndpointState("capture-poll", "done");
        setEndpointState("capture-download", "done");
        const result = job.result || {};
        const pages = result.pages_captured ?? "-";
        const size = result.size_bytes ? `${(result.size_bytes / 1024).toFixed(0)} Ko` : "-";
        statusEl.value = `${pages} page(s), ${size}`;
        statusEl.dataset.state = "completed";
        if (result.download_url) {
          const a = document.createElement("a");
          a.href = `${API_BASE_URL}${result.download_url}`;
          a.textContent = "Telecharger .warc.gz";
          a.download = "";
          a.className = "capture-download-link";
          statusEl.replaceWith(a);
        }
        return;
      }

      if (job.status === "failed" || job.status === "cancelled") {
        close();
        setEndpointState("capture-poll", "failed");
        statusEl.value = job.error || `Capture ${job.status}`;
        statusEl.dataset.state = "failed";
        btn.disabled = false;
        return;
      }

      statusEl.value = progress
        ? `${statusLabel(job.status)} — ${progress.pages} page(s), ${(progress.size_bytes / 1024).toFixed(0)} Ko`
        : statusLabel(job.status);
    }, () => {
      close();
      setEndpointState("capture-poll", "failed");
      statusEl.value = "Flux SSE interrompu apres plusieurs tentatives.";
      statusEl.dataset.state = "failed";
      btn.disabled = false;
    })
  );
}

function shortId(id) {
  return id.length > 14 ? `${id.slice(0, 8)}...${id.slice(-4)}` : id;
}

function failScenario(error) {
  setBusy(false);
  setStatus(error.message, "failed");
  setMeterState("failed");
}

/* ───── Gestion des liens .onion ─────
   Les liens statiques (strip/footer) sont en tor:// directement dans le HTML ;
   les captures .onion sont converties en tor:// à l'affichage. Le navigateur
   (Tor Browser, Brave) gère le protocole. */

function isOnionUrl(url) {
  return url && url.includes(".onion");
}

function torHref(url) {
  return "tor://" + url.replace(/^[a-z]+:\/\//i, "");
}

/* ───── Deep-links de recherche ─────
   ?term=<terme> préremplit le formulaire ; &autostart=1 le soumet aussitôt.
   ?job=<id> affiche directement les résultats d'un job existant (partage).
   Utile pour partager une recherche ou piloter le client automatiquement. */
(function autoStartFromUrl() {
  const params = new URLSearchParams(window.location.search);
  const term = (params.get("term") || "").trim();
  const jobId = (params.get("job") || "").trim();

  if (term) {
    document.querySelector("#term").value = term;
    for (const [param, id] of [["max_results", "max-results"], ["max_depth", "max-depth"], ["max_pages", "max-pages"]]) {
      const v = Number(params.get(param));
      if (Number.isFinite(v) && v > 0) document.getElementById(id).value = v;
    }
    if (params.get("autostart") === "1") {
      // Laisse le temps au health-check de s'afficher avant de lancer le job.
      window.addEventListener("load", () => {
        setTimeout(() => document.querySelector("#search-form").requestSubmit(), 300);
      });
    }
    return;
  }

  if (jobId) {
    summary.textContent = "Chargement de la recherche partagée…";
    (async () => {
      try {
        const share = await fetchShareableJob(jobId);
        document.getElementById("job-id").textContent = share.name;
        document.getElementById("job-id").title = share.name;
        document.getElementById("job-status").textContent = statusLabel(share.status);
        document.getElementById("job-started").textContent = formatDate(share.started_at);
        document.getElementById("job-completed").textContent = formatDate(share.completed_at);
        if (share.status === "completed" && share.results) {
          setStatus(statusLabel(share.status), "done");
          document.querySelector("#term").value = share.term || "";
          renderResults(share.results, share.term, share.name);
          summary.closest(".result-panel").scrollIntoView({ block: "start" });
        } else {
          setStatus(statusLabel(share.status), share.status === "failed" ? "failed" : "running");
        }
      } catch (e) {
        summary.textContent = `Impossible de charger la recherche partagée (${e.message}).`;
        setStatus(summary.textContent, "failed");
      }
    })();
  }
})();

/* job=<id> : lecture publique d'abord (/permalink, partageable sans
   credential), puis repli authentifie GET /jobs/{id} (meme contrat). */
async function fetchShareableJob(jobIdParam) {
  const enc = encodeURIComponent(jobIdParam);
  let r = await fetch(`${API_BASE_URL}/api/v1/jobs/${enc}/permalink?limit=100`);
  if (r.ok) {
    const p = await r.json();
    const summary = p.summary || {};
    return {
      name: p.job_id || jobIdParam,
      status: p.status,
      started_at: p.started_at || p.created_at,
      completed_at: p.completed_at,
      term: p.term,
      results: p.status === "completed"
        ? {
            results: p.results || [],
            total: summary.total,
            crawled_pages: summary.crawled_pages,
            duration_seconds: summary.duration_seconds,
          }
        : null,
    };
  }
  r = await fetch(`${API_BASE_URL}/api/v1/jobs/${enc}`, { headers: getClientHeaders() });
  const job = await r.json();
  if (!r.ok || !job) throw new Error(job?.error || `HTTP ${r.status}`);
  return {
    name: job.id || jobIdParam,
    status: job.status,
    started_at: job.started_at,
    completed_at: job.completed_at,
    term: job.request?.term,
    results: job.status === "completed" ? job.result : null,
  };
}
