// Stream Deck glue: talks the plugin WebSocket protocol directly (Node 24 has
// WebSocket and fetch built in), so the plugin has no dependencies and no build.
//
// Login (setting "source"): the official Kimi Code CLI's login, pi's Kimi login
// (both borrowed, see login.js), or a pasted Kimi Code API key.
//
// One shared fetch feeds every Kimi key on every page. Keys redraw every 30 s
// so the reset countdowns move; the API is polled every N minutes (setting),
// on a key press, after the Mac wakes, and right after a window resets.

import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as kimi from "./kimi.js";
import { createLogin, releaseAllLocks, SOURCE_NAMES } from "./login.js";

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

const logins = {
  "kimi-code": createLogin({ source: "kimi-code", log: (message) => log("kimi-code login:", message) }),
  pi: createLogin({ source: "pi", log: (message) => log("pi login:", message) }),
};
const lastForcedRefreshAt = { "kimi-code": 0, pi: 0 };
const loggedExpiry = { "kimi-code": 0, pi: 0 };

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
  // Settings from before the source picker: a saved key meant "API key", none meant pi.
  const source = ["kimi-code", "pi", "apikey"].includes(raw.source) ? raw.source : apiKey ? "apikey" : "pi";
  return { source, apiKey, region, refreshMinutes };
}

/** Everything that decides whose quota is shown; a change drops cached numbers. Region only applies to API keys. */
const authKey = (g = globals) => (g.source === "apikey" ? `apikey\n${g.apiKey}\n${g.region}` : g.source);

const intervalMs = () => globals.refreshMinutes * 60_000;

// ---------------------------------------------------------------- events

ws.addEventListener("open", () => {
  send({ event: args.registerEvent, uuid: args.pluginUUID });
  send({ event: "getGlobalSettings", context: args.pluginUUID });
  log("connected to Stream Deck");
});
ws.addEventListener("close", () => shutdown("Stream Deck closed the socket"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("exit", releaseAllLocks);

let shuttingDown = false;
async function shutdown(why) {
  if (shuttingDown) return;
  shuttingDown = true;
  stopTicking();
  // A login refresh in flight has already rotated the old tokens on Kimi's side:
  // let it save the new pair before exiting, or pi / the Kimi Code CLI lose their login.
  if (inFlight) {
    log(`${why}; letting the check in flight finish`);
    await Promise.race([inFlight.catch(() => {}), new Promise((resolve) => setTimeout(resolve, 20_000))]);
  }
  log(`${why}; exiting`);
  process.exit(0);
}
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
      const authChanged = authKey(next) !== authKey(globals);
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
      // Give Wi-Fi a moment: a login refresh whose reply is lost on a flaky link rotates the tokens away.
      if (keys.size > 0) setTimeout(() => refresh("wake"), 10_000);
      break;
  }
}

// ---------------------------------------------------------------- polling

function isDue(now = Date.now()) {
  if (!cache.attemptAt) return true;
  const wait = cache.error ? Math.min(ERROR_RETRY_MS, intervalMs()) : intervalMs();
  if (now - cache.attemptAt >= wait) return true;
  // A window just reset: check once right away rather than show 0% left until the next poll.
  // (Compared with the last attempt, not the last success, so failures fall back to the backoff above.)
  const { usage } = cache;
  if (!usage) return false;
  return [usage.fiveHour, usage.weekly, usage.monthly].some(
    (w) => w?.resetAt && w.resetAt.getTime() <= now && w.resetAt.getTime() > cache.attemptAt,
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
  if (!globalsLoaded || shuttingDown) return Promise.resolve();
  if (inFlight) return inFlight;
  const auth = authKey();
  inFlight = (async () => {
    cache.attemptAt = Date.now();
    try {
      const { region, usage, source } = globals.source === "apikey" ? await viaApiKey() : await viaLogin(logins[globals.source]);
      if (auth !== authKey()) return; // key changed mid-flight
      Object.assign(cache, { usage, region, source, fetchedAt: Date.now(), error: null });
      log(`ok (${reason}) via ${kimi.HOSTS[region]} with ${source}: ${kimi.describe(usage)}`);
    } catch (error) {
      if (auth !== authKey()) return;
      cache.error = error instanceof kimi.KimiError ? error : new kimi.KimiError("network", String(error?.message ?? error));
      // Never keep showing numbers under a key or login that no longer works.
      if (["auth", "login", "nologin", "nokey"].includes(cache.error.kind)) cache.usage = null;
      log(`failed (${reason}): ${cache.error.kind}: ${cache.error.message}`);
    }
  })().finally(() => {
    inFlight = null;
    // The key or region changed while this fetch ran: its answer was dropped, fetch again.
    if (auth !== authKey()) return void refresh("settings changed");
    drawAll();
    sendStatusAll();
  });
  return inFlight;
}

async function viaApiKey() {
  if (!globals.apiKey) throw new kimi.KimiError("nokey", "no API key set");
  const result = await kimi.fetchUsage({ apiKey: globals.apiKey, region: globals.region, lastGood: cache.region });
  return { ...result, source: "API key" };
}

async function viaLogin(login) {
  // A login only works on the side it was made on, and pi and the Kimi Code CLI both
  // record which. The Region setting is for API keys only: overriding it here would
  // send a token to the side that never issued it.
  const region = login.region() ?? "auto";
  const headers = login.deviceHeaders();
  const name = SOURCE_NAMES[login.source];
  const check = (token) => kimi.fetchUsage({ apiKey: token, region, lastGood: cache.region, headers });
  const refreshesBefore = login.refreshCount();
  const token = await login.getToken();
  const justMinted = login.refreshCount() !== refreshesBefore;
  const expiry = login.candidates().find((c) => c.access === token)?.expiresMs ?? 0;
  if (expiry !== loggedExpiry[login.source]) {
    loggedExpiry[login.source] = expiry;
    log(`using ${name}; token valid until ${new Date(expiry).toLocaleString()}`);
  }
  try {
    return { ...(await check(token)), source: name };
  } catch (error) {
    // 401 although not expired: Kimi revoked it early. Refresh once, but never
    // for a token minted a moment ago, never on 403 (a permission problem, not a
    // stale token), and never more than every 30 minutes, so a refusal for some
    // other reason cannot make the plugin rotate the tokens on every poll.
    if (!(error instanceof kimi.KimiError && error.kind === "auth" && error.status === 401) || justMinted) throw error;
    if (Date.now() - lastForcedRefreshAt[login.source] < FORCED_REFRESH_GAP_MS) throw error;
    lastForcedRefreshAt[login.source] = Date.now();
    log(`usage check refused the token from ${name}; refreshing the login once`);
    return { ...(await check(await login.getToken({ rejected: token }))), source: name };
  }
}

// ---------------------------------------------------------------- drawing

function imageFor(settings) {
  const which = settings.window === "5h" || settings.window === "weekly" ? settings.window : "both";
  if (!globalsLoaded) return kimi.renderMessage(["Kimi", "…"]);
  if (cache.usage) {
    const stale = Boolean(cache.error) || Date.now() - cache.fetchedAt > 3 * intervalMs();
    const used = settings.quota === "used";
    return which === "both"
      ? kimi.renderBoth(cache.usage, { stale, used })
      : kimi.renderSingle(cache.usage, which, { stale, used });
  }
  if (cache.error) {
    switch (cache.error.kind) {
      case "nokey": return kimi.renderMessage(["Kimi", "Set", "API key"], "warn");
      case "auth": return globals.source === "apikey"
        ? kimi.renderMessage(["Kimi", "Bad", "API key"], "error")
        : kimi.renderMessage(["Kimi", "Login", "refused"], "error");
      case "nologin": return globals.source === "pi"
        ? kimi.renderMessage(["Kimi", "Log in", "in pi"], "warn")
        : kimi.renderMessage(["Kimi", "Run", "kimi login"], "warn");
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
  const using = globals.source === "apikey" ? "API key" : SOURCE_NAMES[globals.source];
  const relogin = globals.source === "pi" ? "Run /login kimi-coding in pi." : "Run kimi login in a terminal.";
  const via = cache.region ? `${using} · ${cache.region === "global" ? "Global" : "China"} (${kimi.HOSTS[cache.region]})` : using;
  if (cache.error) {
    const kind = cache.error.kind;
    const hint =
      kind === "nokey" ? "Paste your Kimi Code API key above."
        : kind === "nologin" ? `${globals.source === "pi" ? "pi has no Kimi login" : "The Kimi Code CLI is not logged in"} on this Mac. ${relogin}`
        : kind === "login" ? `${using[0].toUpperCase()}${using.slice(1)} has expired. ${relogin}`
        : kind === "busy" ? "Another program is refreshing the login. Will retry in a minute."
        : kind === "auth" && globals.source !== "apikey" ? `Kimi refused ${using} for the usage check. Will retry.`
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
