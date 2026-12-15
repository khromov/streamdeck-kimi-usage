// Borrow an existing Kimi Code login, so the plugin needs no API key.
//
//   source "kimi-code": the official Kimi Code CLI (`kimi login`)
//     token  ~/.kimi-code/credentials/<name>.json   (name: "kimi-code" for kimi.com,
//                                                    "kimi-code-env-<hash>" for kimi.ai)
//     lock   ~/.kimi-code/oauth/<name>.lock
//     which  ~/.kimi-code/config.toml [providers."managed:kimi-code".oauth] key / oauth_host,
//            else the installer's ~/.kimi-code/region marker
//
//   source "pi": pi-provider-kimi-code (`/login kimi-coding` in pi)
//     tokens ~/.pi/agent/auth.json ["kimi-coding"] and the shared ~/.kimi-code/credentials/kimi-code.json
//     locks  ~/.pi/agent/auth.json.lock, then ~/.kimi-code/oauth/kimi-code.lock
//     region ~/.pi/providers/kimi-coding/config.json
//
// Kimi rotates refresh tokens: whoever refreshes must hand the new pair to
// everyone else, or the others are logged out. So the plugin acts like one
// more process of the tool that owns the login:
//
//   * Use a stored access token that is still valid. No lock, no writes.
//   * Only when every stored token has expired: take the owner's locks (same
//     files, same order, same proper-lockfile mkdir/mtime scheme), re-read,
//     and if still expired refresh once and write the new pair back to every
//     store that held the old one.
//   * A refresh token Kimi refused is never sent again; the key asks you to log in.

import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import { basename, dirname, join } from "node:path";
import { KimiError, USER_AGENT } from "./kimi.js";

export const CLIENT_ID = "17e5f671-d194-4dfb-9706-5516cb48c098"; // Kimi Code's public OAuth client
export const OAUTH_HOSTS = { global: "https://auth.kimi.ai", cn: "https://auth.kimi.com" };
const API_BASES = { global: "https://api.kimi.ai/coding/v1", cn: "https://api.kimi.com/coding/v1" };
const PI_PROVIDER_ID = "kimi-coding";
const FRESH_MARGIN_MS = 60_000;

export const SOURCE_NAMES = { "kimi-code": "Kimi Code login", pi: "pi's Kimi login" };

/** The Kimi Code CLI's token name: kimi.com keeps "kimi-code", kimi.ai gets a scoped name (CLI's resolveKimiCodeOAuthKey). */
export function kimiCodeTokenName(region) {
  if (region !== "global") return "kimi-code";
  const digest = createHash("sha256")
    .update(JSON.stringify({ oauthHost: OAUTH_HOSTS.global, baseUrl: API_BASES.global }))
    .digest("hex")
    .slice(0, 16);
  return `kimi-code-env-${digest}`;
}

export function defaultPaths(home = os.homedir(), env = process.env) {
  const kimiCodeHome = env.KIMI_CODE_HOME || join(home, ".kimi-code");
  return {
    kimiCodeHome,
    kimiCodeRegion: join(kimiCodeHome, "region"),
    kimiCodeConfig: join(kimiCodeHome, "config.toml"),
    deviceId: join(kimiCodeHome, "device_id"),
    piAuth: join(env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent"), "auth.json"),
    piKimiConfig: join(home, ".pi", "providers", PI_PROVIDER_ID, "config.json"),
  };
}

/**
 * The Kimi Code CLI's current login: { name, region } from config.toml's
 * [providers."managed:kimi-code".oauth] section, or null if it has none.
 */
export function readKimiCodeConfig(text) {
  const section = /^\[providers\."managed:kimi-code"\.oauth\]\s*$([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(text ?? "")?.[1];
  if (!section) return null;
  const value = (field) => new RegExp(`^\\s*${field}\\s*=\\s*"([^"]*)"`, "m").exec(section)?.[1];
  const key = value("key");
  const host = (value("oauth_host") ?? OAUTH_HOSTS.cn).replace(/\/+$/, "");
  const region = host === OAUTH_HOSTS.global ? "global" : host === OAUTH_HOSTS.cn ? "cn" : null;
  // The CLI's resolveKimiTokenStorageName: "oauth/<name>" -> "<name>".
  const name = !key || key === "oauth/kimi-code" ? "kimi-code" : key.startsWith("oauth/") ? key.slice(6) : key;
  return /^[A-Za-z0-9._-]+$/.test(name) && !name.startsWith(".") ? { name, region } : null;
}

const tokenFile = (paths, name) => join(paths.kimiCodeHome, "credentials", `${name}.json`);
const lockTarget = (paths, name) => join(paths.kimiCodeHome, "oauth", name);

export function createLogin({ source, paths = defaultPaths(), fetchImpl = fetch, log = () => {}, lockTimeoutMs = 30_000 }) {
  if (!(source in SOURCE_NAMES)) throw new Error(`unknown login source ${source}`);
  const refused = new Set();

  const readJson = (path) => {
    try {
      return JSON.parse(readFileSync(path, "utf8"));
    } catch {
      return null;
    }
  };

  /** "global" | "cn" | null (unknown: try both). */
  function region() {
    if (source === "pi") {
      const value = readJson(paths.piKimiConfig)?.region;
      return value === "global" ? "global" : value === "mainland-cn" ? "cn" : null;
    }
    return kimiCodeLogin().region;
  }

  /** Which CLI login to use: config.toml once logged in, else the installer's region marker. */
  function kimiCodeLogin() {
    let config = null;
    try {
      config = readKimiCodeConfig(readFileSync(paths.kimiCodeConfig, "utf8"));
    } catch {}
    if (config) return config;
    let marker = "";
    try {
      marker = readFileSync(paths.kimiCodeRegion, "utf8").trim();
    } catch {}
    const r = marker === "global" ? "global" : marker === "mainland-cn" ? "cn" : null;
    return { name: kimiCodeTokenName(r ?? "cn"), region: r };
  }

  // ---- stores: where this source keeps tokens

  function fileStore(name) {
    const path = tokenFile(paths, name);
    return {
      label: `kimi-code:${name}`,
      read() {
        const t = readJson(path);
        // The CLI leaves an empty token (a "tombstone") when a login was revoked.
        if (!t?.access_token) return null;
        return { access: t.access_token, refresh: t.refresh_token, expiresMs: (Number(t.expires_at) || 0) * 1000 };
      },
      write(token, expiresMs) {
        const prior = readJson(path) ?? {};
        writeAtomic(path, `${JSON.stringify({
          access_token: token.access_token,
          refresh_token: token.refresh_token,
          expires_at: Math.floor(expiresMs / 1000),
          scope: typeof token.scope === "string" ? token.scope : prior.scope ?? "",
          token_type: token.token_type || prior.token_type || "Bearer",
          expires_in: token.expires_in,
        }, null, 2)}\n`);
      },
    };
  }

  const piStore = {
    label: "pi",
    read() {
      const e = readJson(paths.piAuth)?.[PI_PROVIDER_ID];
      if (e?.type !== "oauth" || !e.access) return null;
      return { access: e.access, refresh: e.refresh, expiresMs: Number(e.expires) || 0 };
    },
    write(token, expiresMs) {
      const auth = readJson(paths.piAuth);
      if (!auth || typeof auth !== "object" || auth[PI_PROVIDER_ID]?.type !== "oauth") return;
      auth[PI_PROVIDER_ID] = { ...auth[PI_PROVIDER_ID], type: "oauth", access: token.access_token, refresh: token.refresh_token, expires: expiresMs };
      writeAtomic(paths.piAuth, JSON.stringify(auth, null, 2));
    },
  };

  /** Stores and locks for the current region. Lock order is always pi's auth.json, then the kimi-code lock. */
  function layout() {
    const name = source === "pi" ? "kimi-code" : kimiCodeLogin().name;
    const file = fileStore(name);
    const piReachable = existsSync(paths.piAuth);
    return {
      // pi reads both; the Kimi Code CLI only its own file.
      readFrom: source === "pi" ? [piStore, file] : [file],
      // pi-provider writes both on every refresh. For the CLI's file, pi's copy is
      // only updated when it held the very refresh token being rotated (a shared login).
      writeTo: (usedRefresh) =>
        source === "pi" ? [piStore, file] : [file, ...(piStore.read()?.refresh === usedRefresh ? [piStore] : [])],
      locks: [
        ...(piReachable && (source === "pi" || name === "kimi-code") ? [[paths.piAuth, 30_000]] : []),
        [lockTarget(paths, name), 5_000],
      ],
      name,
    };
  }

  /** Every stored login for this source, newest first. */
  function candidates() {
    return layout().readFrom.map((s) => s.read()).filter(Boolean).sort((a, b) => b.expiresMs - a.expiresMs);
  }

  const usable = (list, rejected, now = Date.now()) =>
    list.find((c) => c.access !== rejected && c.expiresMs > now + FRESH_MARGIN_MS);

  /**
   * A valid access token. `rejected` is a token the API just refused (revoked
   * early): it will not be handed out again, which forces a refresh.
   */
  async function getToken({ rejected } = {}) {
    const list = candidates();
    if (list.length === 0) throw new KimiError("nologin", `no ${SOURCE_NAMES[source]} found`);
    const ready = usable(list, rejected);
    if (ready) return ready.access;
    if (list.every((c) => !c.refresh || refused.has(c.refresh))) throw expired();
    return refreshUnderLocks(rejected);
  }

  const expired = () =>
    new KimiError("login", source === "pi"
      ? "pi's Kimi login has expired; sign in again in pi with /login kimi-coding"
      : "the Kimi Code login has expired; sign in again with: kimi login");

  async function refreshUnderLocks(rejected) {
    const { locks, readFrom, writeTo } = layout();
    const held = [];
    try {
      for (const [file, stale] of locks) {
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        if (!existsSync(file)) writeFileSync(file, "", { flag: "a" });
        held.push(await lock(file, stale, lockTimeoutMs));
      }

      // Someone may have refreshed while we waited for the locks.
      const list = readFrom.map((s) => s.read()).filter(Boolean).sort((a, b) => b.expiresMs - a.expiresMs);
      const ready = usable(list, rejected);
      if (ready) return ready.access;

      const r = region();
      const hosts = r ? [OAUTH_HOSTS[r]] : [OAUTH_HOSTS.global, OAUTH_HOSTS.cn];
      const refreshTokens = [...new Set(list.map((c) => c.refresh).filter((t) => t && !refused.has(t)))];
      for (const refreshToken of refreshTokens) {
        let refusals = 0;
        for (const host of hosts) {
          let token;
          try {
            token = await postRefresh(host, refreshToken);
          } catch (error) {
            // Refused: rotated away already, or minted on the other side. Try the next.
            if (error instanceof KimiError && error.kind === "auth") {
              log(`refresh refused by ${host}: ${error.message}`);
              refusals++;
              continue;
            }
            throw error; // network trouble: stop, retry on the next poll
          }
          const expiresMs = Date.now() + token.expires_in * 1000;
          for (const store of writeTo(refreshToken)) {
            try {
              store.write(token, expiresMs);
            } catch (error) {
              log(`could not save the refreshed login to ${store.label}: ${error.message}`);
            }
          }
          log(`refreshed ${SOURCE_NAMES[source]} via ${host}; new token valid for ${Math.round(token.expires_in / 60)} min`);
          return token.access_token;
        }
        if (refusals === hosts.length) refused.add(refreshToken);
      }
      throw expired();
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

  /** The device identity headers Kimi Code clients send; logins are bound to this device. */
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

  return { source, region, getToken, deviceHeaders, candidates, tokenName: () => layout().name };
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
