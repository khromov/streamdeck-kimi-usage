// Borrow the Kimi Code login that pi (pi-provider-kimi-code) shares with the
// kimi-code CLI, so the plugin needs no API key.
//
// Kimi rotates refresh tokens: whoever refreshes must hand the new pair to
// everyone else, or the others are logged out. So this behaves exactly like
// one more pi process, following pi-provider-kimi-code's own protocol:
//
//   * Use any stored access token that is still valid. No lock, no writes.
//     (While pi is in use, pi keeps it fresh and the plugin only reads.)
//   * Only when every stored token has expired: take pi's auth.json lock, then
//     the kimi-code refresh lock (same files, same order, same proper-lockfile
//     mkdir/mtime scheme), re-read, and if still expired refresh once and write
//     the new pair to both ~/.pi/agent/auth.json and the shared
//     ~/.kimi-code/credentials/kimi-code.json.

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import { basename, dirname, join } from "node:path";
import { KimiError, USER_AGENT } from "./kimi.js";

export const CLIENT_ID = "17e5f671-d194-4dfb-9706-5516cb48c098"; // Kimi Code's public OAuth client
export const OAUTH_HOSTS = { global: "https://auth.kimi.ai", cn: "https://auth.kimi.com" };
const PROVIDER_ID = "kimi-coding";
const FRESH_MARGIN_MS = 60_000;

export function defaultPaths(home = os.homedir(), env = process.env) {
  const kimiCodeHome = env.KIMI_CODE_HOME || join(home, ".kimi-code");
  return {
    piAuth: join(env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent"), "auth.json"),
    piKimiConfig: join(home, ".pi", "providers", PROVIDER_ID, "config.json"),
    sidecar: join(kimiCodeHome, "credentials", "kimi-code.json"),
    refreshLock: join(kimiCodeHome, "oauth", "kimi-code"),
    deviceId: join(kimiCodeHome, "device_id"),
  };
}

export function createPiLogin({ paths = defaultPaths(), fetchImpl = fetch, log = () => {}, lockTimeoutMs = 30_000 } = {}) {
  const readJson = (path) => {
    try {
      return JSON.parse(readFileSync(path, "utf8"));
    } catch {
      return null;
    }
  };

  /** Region pi is configured for: "global" | "cn" | null. */
  function region() {
    const value = readJson(paths.piKimiConfig)?.region;
    return value === "global" ? "global" : value === "mainland-cn" ? "cn" : null;
  }

  /** Every stored login, newest first: { source, access, refresh, expiresMs }. */
  function candidates() {
    const out = [];
    const pi = readJson(paths.piAuth)?.[PROVIDER_ID];
    if (pi?.type === "oauth" && pi.access) {
      out.push({ source: "pi", access: pi.access, refresh: pi.refresh, expiresMs: Number(pi.expires) || 0 });
    }
    const side = readJson(paths.sidecar);
    if (side?.access_token) {
      out.push({ source: "kimi-code", access: side.access_token, refresh: side.refresh_token, expiresMs: (Number(side.expires_at) || 0) * 1000 });
    }
    return out.sort((a, b) => b.expiresMs - a.expiresMs);
  }

  const usable = (list, rejected, now = Date.now()) =>
    list.find((c) => c.access !== rejected && c.expiresMs > now + FRESH_MARGIN_MS);

  function hasLogin() {
    return candidates().length > 0;
  }

  /**
   * A valid access token. `rejected` is a token the API just refused (revoked
   * early): it will not be handed out again, which forces a refresh.
   */
  async function getToken({ rejected } = {}) {
    const list = candidates();
    if (list.length === 0) throw new KimiError("nologin", "no Kimi login found in pi or kimi-code");
    const ready = usable(list, rejected);
    if (ready) return ready.access;
    return refreshUnderLocks(rejected);
  }

  async function refreshUnderLocks(rejected) {
    const held = [];
    try {
      if (existsSync(paths.piAuth)) held.push(await lock(paths.piAuth, 30_000, lockTimeoutMs));
      mkdirSync(dirname(paths.refreshLock), { recursive: true, mode: 0o700 });
      if (!existsSync(paths.refreshLock)) writeFileSync(paths.refreshLock, "", { flag: "a" });
      held.push(await lock(paths.refreshLock, 5_000, lockTimeoutMs));

      // Someone may have refreshed while we waited for the locks.
      const list = candidates();
      const ready = usable(list, rejected);
      if (ready) return ready.access;

      const refreshTokens = [...new Set(list.map((c) => c.refresh).filter(Boolean))];
      const r = region();
      const hosts = r ? [OAUTH_HOSTS[r]] : [OAUTH_HOSTS.global, OAUTH_HOSTS.cn];
      for (const refreshToken of refreshTokens) {
        for (const host of hosts) {
          let token;
          try {
            token = await postRefresh(host, refreshToken);
          } catch (error) {
            // Refused: that token was already rotated, or it belongs to the other side. Try the next.
            if (error instanceof KimiError && error.kind === "auth") {
              log(`refresh refused by ${host}: ${error.message}`);
              continue;
            }
            throw error; // network trouble: stop, retry on the next poll
          }
          store(token);
          log(`refreshed the Kimi login via ${host}; new token valid for ${Math.round(token.expires_in / 60)} min`);
          return token.access_token;
        }
      }
      throw new KimiError("login", "Kimi login has expired; sign in again in pi with /login kimi-coding");
    } finally {
      for (const release of held.reverse()) release();
    }
  }

  async function postRefresh(host, refreshToken) {
    let res;
    try {
      res = await fetchImpl(`${host}/api/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", ...deviceHeaders() },
        body: new URLSearchParams({ client_id: CLIENT_ID, grant_type: "refresh_token", refresh_token: refreshToken }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      throw new KimiError("network", `${host}: ${error?.name === "TimeoutError" ? "timeout" : error?.cause?.code || error?.message}`);
    }
    const text = await res.text().catch(() => "");
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {}
    if (!res.ok) {
      const code = typeof body?.error === "string" ? body.error : body?.error?.type ?? "";
      const message = `${host}: HTTP ${res.status}${code ? ` (${code})` : ""}`;
      if (res.status === 401 || res.status === 403 || code === "invalid_grant") throw new KimiError("auth", message, res.status);
      throw new KimiError(res.status === 429 ? "rate" : "http", message, res.status);
    }
    if (!body?.access_token || !body?.refresh_token) throw new KimiError("parse", `${host}: refresh response is missing tokens`);
    return { ...body, expires_in: Number(body.expires_in) || 900 };
  }

  /** Hand the new pair to everyone: the shared kimi-code file and pi's own store. */
  function store(token) {
    const expiresMs = Date.now() + token.expires_in * 1000;
    writeAtomic(paths.sidecar, `${JSON.stringify({
      access_token: token.access_token,
      refresh_token: token.refresh_token,
      expires_at: Math.floor(expiresMs / 1000),
      scope: "",
      token_type: "Bearer",
      expires_in: token.expires_in,
    }, null, 2)}\n`);
    const auth = readJson(paths.piAuth);
    if (auth && typeof auth === "object" && auth[PROVIDER_ID]?.type === "oauth") {
      auth[PROVIDER_ID] = { ...auth[PROVIDER_ID], type: "oauth", access: token.access_token, refresh: token.refresh_token, expires: expiresMs };
      writeAtomic(paths.piAuth, JSON.stringify(auth, null, 2));
    }
  }

  /** The device identity headers Kimi Code clients send; the login is bound to this device. */
  function deviceHeaders() {
    const headers = {
      "User-Agent": USER_AGENT,
      "X-Msh-Device-Name": ascii(os.hostname()),
      "X-Msh-Device-Model": ascii(macModel()),
      "X-Msh-Os-Version": os.release(),
    };
    try {
      const id = readFileSync(paths.deviceId, "utf8").trim();
      if (id) headers["X-Msh-Device-Id"] = id;
    } catch {}
    return headers;
  }

  return { region, hasLogin, getToken, deviceHeaders, candidates };
}

// ---------------------------------------------------------------- helpers

function writeAtomic(path, text) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
  writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

/**
 * proper-lockfile-compatible lock: the lock is the directory `<file>.lock`;
 * the holder keeps its mtime fresh; one older than `staleMs` was abandoned.
 * Resolves to a release function.
 */
export async function lock(file, staleMs, timeoutMs) {
  const dir = `${file}.lock`;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      mkdirSync(dir);
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    try {
      if (statSync(dir).mtimeMs < Date.now() - staleMs) {
        rmdirSync(dir);
        continue;
      }
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    if (Date.now() > deadline) throw new KimiError("busy", `${basename(file)} is locked by another process`);
    await new Promise((resolve) => setTimeout(resolve, 200 + Math.random() * 300));
  }
  const keepFresh = setInterval(() => {
    try {
      const now = new Date();
      utimesSync(dir, now, now);
    } catch {}
  }, 1000);
  return () => {
    clearInterval(keepFresh);
    try {
      rmdirSync(dir);
    } catch {}
  };
}

let MAC_MODEL;
function macModel() {
  if (MAC_MODEL) return MAC_MODEL;
  let version = os.release();
  try {
    const plist = readFileSync("/System/Library/CoreServices/SystemVersion.plist", "utf8");
    version = /<key>ProductVersion<\/key>\s*<string>([^<]*)<\/string>/.exec(plist)?.[1]?.trim() || version;
  } catch {}
  return (MAC_MODEL = `macOS ${version} ${os.machine?.() || process.arch}`);
}

function ascii(value) {
  return String(value).replace(/[^\x20-\x7E]/g, "").trim() || "unknown";
}
