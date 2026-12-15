// Stream Deck glue: talks the plugin WebSocket protocol directly (Node 24 has
// WebSocket and fetch built in), so the plugin has no dependencies and no build.
//
// Auth: a Kimi Code API key if one is set, otherwise the Kimi login pi already
// has (see pi-login.js), so normally there is nothing to configure.
//
// One shared fetch feeds every Kimi key on every page. Keys redraw every 30 s
// so the reset countdowns move; the API is polled every N minutes (setting),
// on a key press, after the Mac wakes, and right after a window resets.

import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as kimi from "./kimi.js";
import { createPiLogin } from "./pi-login.js";

const LOG_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "logs");
const LOG_FILE = join(LOG_DIR, "kimi-usage.log");
const TICK_MS = 30_000;
const ERROR_RETRY_MS = 60_000;
const FORCED_REFRESH_GAP_MS = 30 * 60_000;

function log(...parts) {
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    try {
      if (statSync(LOG_FILE).size > 256 * 1024) renameSync(LOG_FILE, `${LOG_FILE}.1`);
    } catch {}
    appendFileSync(LOG_FILE, `${new Date().toISOString()} ${parts.join(" ")}\n`);
  } catch {}
}

const piLogin = createPiLogin({ log: (message) => log("pi login:", message) });
let lastForcedRefreshAt = 0;
let loggedExpiry = 0;

// Stream Deck starts us with: -port N -pluginUUID X -registerEvent Y -info {...}
const args = {};
for (let i = 2; i < process.argv.length - 1; i++) {
  if (process.argv[i].startsWith("-")) args[process.argv[i].slice(1)] = process.argv[i + 1];
}
if (!args.port || !args.pluginUUID || !args.registerEvent) {
  console.error("This is a Stream Deck plugin; Stream Deck starts it.");
  process.exit(1);
}

const ws = new WebSocket(`ws://127.0.0.1:${args.port}`);
const send = (message) => {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
};

/** context -> { action, settings, lastImage } */
const keys = new Map();
/** contexts whose settings panel is open -> action UUID */
const openPanels = new Map();

let globals = normalizeGlobals({});
let globalsLoaded = false;
const cache = { usage: null, region: null, source: null, fetchedAt: 0, error: null, attemptAt: 0 };
let inFlight = null;
let tickTimer = null;

function normalizeGlobals(raw = {}) {
  const apiKey = String(raw.apiKey ?? "").trim().replace(/^Bearer\s+/i, "");
  const region = ["auto", "global", "cn"].includes(raw.region) ? raw.region : "auto";
  const minutes = Number(raw.refreshMinutes);
  const refreshMinutes = [1, 2, 5, 10].includes(minutes) ? minutes : 2;
  return { apiKey, region, refreshMinutes };
}

const intervalMs = () => globals.refreshMinutes * 60_000;

// ---------------------------------------------------------------- events

ws.addEventListener("open", () => {
  send({ event: args.registerEvent, uuid: args.pluginUUID });
  send({ event: "getGlobalSettings", context: args.pluginUUID });
  log("connected to Stream Deck");
});
ws.addEventListener("close", () => {
  log("Stream Deck closed the socket; exiting");
  process.exit(0);
});
ws.addEventListener("message", (event) => {
  let message;
  try {
    message = JSON.parse(event.data);
  } catch {
    return;
  }
  handle(message).catch((error) => log("handler error:", error?.stack ?? error));
});

async function handle(m) {
  switch (m.event) {
    case "didReceiveGlobalSettings": {
      const next = normalizeGlobals(m.payload?.settings);
      const authChanged = next.apiKey !== globals.apiKey || next.region !== globals.region;
      const firstLoad = !globalsLoaded;
      globals = next;
      globalsLoaded = true;
      if (authChanged) Object.assign(cache, { usage: null, region: null, source: null, fetchedAt: 0, error: null, attemptAt: 0 });
      if (firstLoad || authChanged) {
        drawAll();
        if (keys.size > 0) refresh(firstLoad ? "startup" : "settings changed");
      }
      sendStatusAll();
      break;
    }
    case "willAppear":
      keys.set(m.context, { action: m.action, settings: m.payload?.settings ?? {}, lastImage: null });
      draw(m.context);
      startTicking();
      if (globalsLoaded && isDue()) refresh("key appeared");
      break;
    case "willDisappear":
      keys.delete(m.context);
      openPanels.delete(m.context);
      if (keys.size === 0) stopTicking();
      break;
    case "didReceiveSettings":
      if (keys.has(m.context)) keys.get(m.context).settings = m.payload?.settings ?? {};
      draw(m.context);
      break;
    case "keyDown":
      await refresh("key press");
      if (cache.error) send({ event: "showAlert", context: m.context });
      break;
    case "propertyInspectorDidAppear":
      openPanels.set(m.context, m.action);
      sendStatus(m.context);
      break;
    case "propertyInspectorDidDisappear":
      openPanels.delete(m.context);
      break;
    case "sendToPlugin":
      if (m.payload?.cmd === "refresh") await refresh("refresh button");
      if (m.payload?.cmd === "reloadGlobals") send({ event: "getGlobalSettings", context: args.pluginUUID });
      break;
    case "systemDidWakeUp":
      if (keys.size > 0) refresh("wake");
      break;
  }
}

// ---------------------------------------------------------------- polling

function isDue(now = Date.now()) {
  if (!cache.attemptAt) return true;
  const wait = cache.error ? Math.min(ERROR_RETRY_MS, intervalMs()) : intervalMs();
  if (now - cache.attemptAt >= wait) return true;
  // A window just reset: fetch now rather than show 0% left until the next poll.
  const { usage } = cache;
  if (!usage) return false;
  return [usage.fiveHour, usage.weekly, usage.monthly].some(
    (w) => w?.resetAt && w.resetAt.getTime() <= now && w.resetAt.getTime() > cache.fetchedAt,
  );
}

function startTicking() {
  if (tickTimer) return;
  tickTimer = setInterval(() => {
    if (globalsLoaded && isDue()) refresh("timer");
    else drawAll();
  }, TICK_MS);
}

function stopTicking() {
  clearInterval(tickTimer);
  tickTimer = null;
}

function refresh(reason) {
  if (!globalsLoaded) return Promise.resolve();
  if (inFlight) return inFlight;
  const auth = `${globals.apiKey}\n${globals.region}`;
  inFlight = (async () => {
    cache.attemptAt = Date.now();
    try {
      const { region, usage, source } = globals.apiKey ? await viaApiKey() : await viaPiLogin();
      if (auth !== `${globals.apiKey}\n${globals.region}`) return; // key changed mid-flight
      Object.assign(cache, { usage, region, source, fetchedAt: Date.now(), error: null });
      log(`ok (${reason}) via ${kimi.HOSTS[region]} with ${source}: ${kimi.describe(usage)}`);
    } catch (error) {
      if (auth !== `${globals.apiKey}\n${globals.region}`) return;
      cache.error = error instanceof kimi.KimiError ? error : new kimi.KimiError("network", String(error?.message ?? error));
      // Never keep showing numbers under a key or login that no longer works.
      if (["auth", "login", "nologin"].includes(cache.error.kind)) cache.usage = null;
      log(`failed (${reason}): ${cache.error.kind}: ${cache.error.message}`);
    }
  })().finally(() => {
    inFlight = null;
    // The key or region changed while this fetch ran: its answer was dropped, fetch again.
    if (auth !== `${globals.apiKey}\n${globals.region}`) return void refresh("settings changed");
    drawAll();
    sendStatusAll();
  });
  return inFlight;
}

async function viaApiKey() {
  const result = await kimi.fetchUsage({ apiKey: globals.apiKey, region: globals.region, lastGood: cache.region });
  return { ...result, source: "API key" };
}

async function viaPiLogin() {
  // pi is configured for one side (yours: global); a pi token only works there.
  const region = globals.region !== "auto" ? globals.region : piLogin.region() ?? "auto";
  const headers = piLogin.deviceHeaders();
  const check = (token) => kimi.fetchUsage({ apiKey: token, region, lastGood: cache.region, headers });
  const token = await piLogin.getToken();
  const expiry = piLogin.candidates().find((c) => c.access === token)?.expiresMs ?? 0;
  if (expiry !== loggedExpiry) {
    loggedExpiry = expiry;
    log(`using pi's Kimi login; token valid until ${new Date(expiry).toLocaleString()}`);
  }
  try {
    return { ...(await check(token)), source: "pi login" };
  } catch (error) {
    // Refused although not expired: Kimi revoked it early. Refresh once, but
    // never more than every 30 minutes, so a refusal for some other reason
    // cannot make the plugin rotate pi's tokens on every poll.
    if (!(error instanceof kimi.KimiError && error.kind === "auth")) throw error;
    if (Date.now() - lastForcedRefreshAt < FORCED_REFRESH_GAP_MS) throw error;
    lastForcedRefreshAt = Date.now();
    log("usage check refused pi's token; refreshing the login once");
    return { ...(await check(await piLogin.getToken({ rejected: token }))), source: "pi login" };
  }
}

// ---------------------------------------------------------------- drawing

function imageFor(settings) {
  const which = settings.window === "5h" || settings.window === "weekly" ? settings.window : "both";
  if (!globalsLoaded) return kimi.renderMessage(["Kimi", "…"]);
  if (cache.usage) {
    const stale = Boolean(cache.error) || Date.now() - cache.fetchedAt > 3 * intervalMs();
    return which === "both"
      ? kimi.renderBoth(cache.usage, { stale })
      : kimi.renderSingle(cache.usage, which, { stale });
  }
  if (cache.error) {
    switch (cache.error.kind) {
      case "auth": return globals.apiKey
        ? kimi.renderMessage(["Kimi", "Bad", "API key"], "error")
        : kimi.renderMessage(["Kimi", "Login", "refused"], "error");
      case "nologin": return kimi.renderMessage(["Kimi", "Log in", "in pi"], "warn");
      case "login": return kimi.renderMessage(["Kimi", "Login", "expired"], "error");
      case "rate": return kimi.renderMessage(["Kimi", "Rate", "limited"], "warn");
      case "network": return kimi.renderMessage(["Kimi", "Offline"], "warn");
      case "busy": return kimi.renderMessage(["Kimi", "Waiting"], "warn");
      default: return kimi.renderMessage(["Kimi", "Error", cache.error.status ? String(cache.error.status) : "?"], "error");
    }
  }
  return kimi.renderMessage(["Kimi", "Loading"]);
}

function draw(context) {
  const key = keys.get(context);
  if (!key) return;
  const image = kimi.toDataUrl(imageFor(key.settings));
  if (image === key.lastImage) return;
  key.lastImage = image;
  send({ event: "setImage", context, payload: { image, target: 0 } });
}

function drawAll() {
  for (const context of keys.keys()) draw(context);
}

// ---------------------------------------------------------------- settings panel status

function statusPayload() {
  if (inFlight && !cache.usage && !cache.error) return { tone: "info", text: "Checking…" };
  const using = globals.apiKey ? "API key" : "pi's Kimi login";
  const via = cache.region ? `${using} · ${cache.region === "global" ? "Global" : "China"} (${kimi.HOSTS[cache.region]})` : using;
  if (cache.error) {
    const kind = cache.error.kind;
    const hint =
      kind === "nologin" ? "No API key, and pi has no Kimi login. Run /login kimi-coding in pi, or paste an API key."
        : kind === "login" ? "pi's Kimi login has expired. Run /login kimi-coding in pi."
        : kind === "busy" ? "pi is refreshing its Kimi login. Will retry in a minute."
        : kind === "auth" && !globals.apiKey ? "Kimi refused pi's login for the usage check. Will retry; an API key also works."
        : kind === "auth"
          ? globals.region === "auto"
            ? "Key rejected by both kimi.ai and kimi.com. Check that it is a Kimi Code key."
            : "Key rejected. Check the key, or set Region to Auto-detect."
        : kind === "network" ? "Can't reach Kimi. Will retry in a minute."
        : cache.error.kind === "rate" ? "Kimi is rate-limiting the usage check. Will retry."
        : "Unexpected answer from Kimi.";
    return { tone: "error", text: `${hint}\n${cache.error.message}`, via, stale: Boolean(cache.usage) };
  }
  if (cache.usage) {
    const time = new Date(cache.fetchedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    return { tone: "ok", text: kimi.describe(cache.usage).replace(" · ", "\n"), via, updated: time };
  }
  return { tone: "info", text: "Checking…" };
}

function sendStatus(context) {
  const action = openPanels.get(context);
  if (!action) return;
  send({ event: "sendToPropertyInspector", context, action, payload: { type: "status", ...statusPayload() } });
}

function sendStatusAll() {
  for (const context of openPanels.keys()) sendStatus(context);
}
