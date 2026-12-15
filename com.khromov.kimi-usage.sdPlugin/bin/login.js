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
//     region ~/.pi/providers/kimi-coding/config.json (pi's default: kimi.com)
//
// Kimi rotates refresh tokens: whoever refreshes must hand the new pair to
// everyone else, or the others are logged out. So the plugin acts like one
// more process of the tool that owns the login:
//
//   * Use a stored access token that is still valid. No lock, no writes.
//   * Only when every stored token has expired: take the owner's locks (same
//     files, same order, same proper-lockfile mkdir/mtime scheme), re-read,
//     and if still expired refresh once and write the new pair back to every
//     store that held the old one. pi's auth.json is only ever written while
//     holding pi's lock.
//   * If a save fails, the new pair is kept in memory and saved on the next poll.
//   * A refresh token a login server refused is never sent to it again.

import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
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

const regionOfHost = (host) => (host === OAUTH_HOSTS.global ? "global" : host === OAUTH_HOSTS.cn ? "cn" : null);

/**
 * The Kimi Code CLI's current login, from config.toml's
 * [providers."managed:kimi-code".oauth] section: { name, region, oauthHost },
 * or null if there is no such section.
 */
export function readKimiCodeConfig(text) {
  text ??= "";
  const header = /^[ \t]*\[[ \t]*providers[ \t]*\.[ \t]*(["'])managed:kimi-code\1[ \t]*\.[ \t]*oauth[ \t]*\][ \t]*(?:#.*)?$/m.exec(text);
  if (!header) return null;
  const rest = text.slice(header.index + header[0].length);
  const end = rest.search(/^[ \t]*\[/m);
  const section = end === -1 ? rest : rest.slice(0, end);
  const value = (field) => {
    const m = new RegExp(`^[ \\t]*${field}[ \\t]*=[ \\t]*(?:"([^"]*)"|'([^']*)')`, "m").exec(section);
    return m ? (m[1] ?? m[2]) : undefined;
  };
  const key = value("key");
  // The CLI's resolveKimiTokenStorageName: "oauth/<name>" -> "<name>".
  const name = !key || key === "oauth/kimi-code" ? "kimi-code" : key.startsWith("oauth/") ? key.slice(6) : key;
  if (!/^[A-Za-z0-9._-]+$/.test(name) || name.startsWith(".")) return null;
  // The CLI leaves oauth_host out only for the default kimi.com login.
  const raw = value("oauth_host")?.trim().replace(/\/+$/, "");
  const oauthHost = raw ? (/^https:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(raw) ? raw : null) : name === "kimi-code" ? OAUTH_HOSTS.cn : null;
  return { name, region: regionOfHost(oauthHost), oauthHost };
}

const tokenFile = (paths, name) => join(paths.kimiCodeHome, "credentials", `${name}.json`);
const lockTarget = (paths, name) => join(paths.kimiCodeHome, "oauth", name);

export function createLogin({ source, paths = defaultPaths(), fetchImpl = fetch, log = () => {}, lockTimeoutMs = 30_000 }) {
  if (!(source in SOURCE_NAMES)) throw new Error(`unknown login source ${source}`);
  /** `${host}\n${refreshToken}` pairs a login server refused. */
  const refused = new Set();
  /** A refreshed pair some store could not save yet: { token, expiresMs, usedRefresh, pending: Set<store> }. */
  let unsaved = null;
  let refreshes = 0;

  const readJson = (path) => {
    try {
      return JSON.parse(readFileSync(path, "utf8"));
    } catch {
      return null;
    }
  };

  /** Which login, on which side: { name, region, hosts }. */
  function target() {
    if (source === "pi") {
      const value = readJson(paths.piKimiConfig)?.region;
      const region = value === "global" ? "global" : value === "mainland-cn" ? "cn" : null;
      // pi defaults to kimi.com; kimi.ai is tried second in case pi's region came from its environment.
      return { name: "kimi-code", region, hosts: region ? [OAUTH_HOSTS[region]] : [OAUTH_HOSTS.cn, OAUTH_HOSTS.global] };
    }
    let config = null;
    try {
      config = readKimiCodeConfig(readFileSync(paths.kimiCodeConfig, "utf8"));
    } catch {}
    if (config) {
      const hosts = config.oauthHost ? [config.oauthHost] : [OAUTH_HOSTS.cn, OAUTH_HOSTS.global];
      return { name: config.name, region: config.region, hosts };
    }
    let marker = "";
    try {
      marker = readFileSync(paths.kimiCodeRegion, "utf8").trim();
    } catch {}
    const region = marker === "global" ? "global" : "cn"; // the CLI's default is kimi.com
    return { name: kimiCodeTokenName(region), region, hosts: [OAUTH_HOSTS[region]] };
  }

  // ---- stores: where tokens live

  function fileStore(name) {
    const path = tokenFile(paths, name);
    return {
      label: `kimi-code:${name}`,
      state() {
        const t = readJson(path);
        if (!t) return { kind: "missing" };
        // The CLI leaves an empty token (a "tombstone") when a login was revoked.
        if (!t.access_token) return { kind: "revoked" };
        return { kind: "valid", access: t.access_token, refresh: t.refresh_token, expiresMs: (Number(t.expires_at) || 0) * 1000 };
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
    state() {
      const auth = readJson(paths.piAuth);
      const e = auth?.[PI_PROVIDER_ID];
      if (e?.type !== "oauth") return { kind: "missing" };
      if (!e.access) return { kind: "revoked" };
      return { kind: "valid", access: e.access, refresh: e.refresh, expiresMs: Number(e.expires) || 0 };
    },
    write(token, expiresMs) {
      const auth = readJson(paths.piAuth);
      if (!auth || typeof auth !== "object" || auth[PI_PROVIDER_ID]?.type !== "oauth") return;
      auth[PI_PROVIDER_ID] = { ...auth[PI_PROVIDER_ID], type: "oauth", access: token.access_token, refresh: token.refresh_token, expires: expiresMs };
      writeAtomic(paths.piAuth, JSON.stringify(auth, null, 2));
    },
  };

  function layout() {
    const t = target();
    const file = fileStore(t.name);
    return {
      ...t,
      file,
      // pi reads both; the Kimi Code CLI only its own file.
      readFrom: source === "pi" ? [piStore, file] : [file],
      // Lock order is always pi's auth.json, then the kimi-code lock. pi's lock is taken
      // whenever auth.json exists, because its file may be written (see save()).
      locks: [...(existsSync(paths.piAuth) ? [[paths.piAuth, 30_000]] : []), [lockTarget(paths, t.name), 5_000]],
    };
  }

  /** Every usable stored login (plus an unsaved refreshed one), newest first. */
  function candidates(lay = layout()) {
    const list = lay.readFrom.map((s) => s.state()).filter((s) => s.kind === "valid");
    if (unsaved) list.push({ access: unsaved.token.access_token, refresh: unsaved.token.refresh_token, expiresMs: unsaved.expiresMs });
    return list.sort((a, b) => b.expiresMs - a.expiresMs);
  }

  /**
   * A token to use now. After the API refused `rejected`, only a token minted
   * later (by pi or the CLI meanwhile) is acceptable; anything else means refresh.
   */
  function usable(list, rejected, now = Date.now()) {
    const floor = rejected ? list.find((c) => c.access === rejected)?.expiresMs ?? 0 : 0;
    return list.find((c) => c.access !== rejected && c.expiresMs > now + FRESH_MARGIN_MS && c.expiresMs > floor);
  }

  async function getToken({ rejected } = {}) {
    if (unsaved) await saveLater().catch((error) => log(`could not save the refreshed login yet: ${error.message}`));
    const lay = layout();
    const list = candidates(lay);
    if (list.length === 0) throw new KimiError("nologin", `no ${SOURCE_NAMES[source]} found`);
    const ready = usable(list, rejected);
    if (ready) return ready.access;
    if (!list.some((c) => c.refresh && lay.hosts.some((h) => !refused.has(`${h}\n${c.refresh}`)))) throw expired();
    return refreshUnderLocks(rejected);
  }

  const expired = () =>
    new KimiError("login", source === "pi"
      ? "pi's Kimi login has expired; sign in again in pi with /login kimi-coding"
      : "the Kimi Code login has expired; sign in again with: kimi login");

  async function withLocks(lay, run) {
    const held = [];
    try {
      for (const [file, stale] of lay.locks) {
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        if (!existsSync(file)) writeFileSync(file, "", { flag: "a" });
        held.push({ file, release: await lock(file, stale, lockTimeoutMs) });
      }
      return await run(held.some((h) => h.file === paths.piAuth));
    } finally {
      for (const { release } of held.reverse()) release();
    }
  }

  function refreshUnderLocks(rejected) {
    const lay = layout();
    return withLocks(lay, async (piLocked) => {
      // Someone may have refreshed while we waited for the locks.
      const list = candidates(lay);
      const ready = usable(list, rejected);
      if (ready) return ready.access;

      let networkError = null;
      const down = new Set();
      for (const refreshToken of [...new Set(list.map((c) => c.refresh).filter(Boolean))]) {
        for (const host of lay.hosts) {
          if (down.has(host) || refused.has(`${host}\n${refreshToken}`)) continue;
          let token;
          try {
            token = await postRefresh(host, refreshToken);
          } catch (error) {
            if (error instanceof KimiError && error.kind === "auth") {
              // Rotated away already, or minted on the other side. Never send it there again.
              refused.add(`${host}\n${refreshToken}`);
              log(`refresh refused by ${host}: ${error.message}`);
            } else {
              networkError ??= error;
              down.add(host); // don't hammer a host that is unreachable this round
              log(`refresh failed at ${host}: ${error.message}`);
            }
            continue;
          }
          refreshes++;
          save(lay, token, refreshToken, piLocked);
          log(`refreshed ${SOURCE_NAMES[source]} via ${host}; new token valid for ${Math.round(token.expires_in / 60)} min`);
          return token.access_token;
        }
      }
      // A peer whose lock we lost may have refreshed in the meantime.
      const late = usable(candidates(lay), rejected);
      if (late) return late.access;
      throw networkError ?? expired();
    });
  }

  /** Hand the new pair to every store that held the old one; keep it in memory for any that failed. */
  function save(lay, token, usedRefresh, piLocked) {
    const expiresMs = Date.now() + token.expires_in * 1000;
    const stores =
      source === "pi"
        ? [...(piLocked ? [piStore] : []), lay.file] // pi's extension writes both on every refresh
        : [lay.file, ...(piLocked && piStore.state().refresh === usedRefresh ? [piStore] : [])]; // pi shared this login
    const pending = new Set();
    for (const store of stores) {
      try {
        store.write(token, expiresMs);
      } catch (error) {
        pending.add(store);
        log(`could not save the refreshed login to ${store.label} (will retry): ${error.message}`);
      }
    }
    unsaved = pending.size ? { token, expiresMs, usedRefresh, pending } : null;
  }

  /** Retry saves that failed. A store that has moved on to another login meanwhile is left alone. */
  function saveLater() {
    return withLocks(layout(), async (piLocked) => {
      for (const store of [...unsaved.pending]) {
        if (store === piStore && !piLocked) continue;
        const now = store.state();
        if (now.kind === "valid" && now.refresh !== unsaved.usedRefresh && now.refresh !== unsaved.token.refresh_token) {
          unsaved.pending.delete(store); // a newer login replaced it: keep that one
          continue;
        }
        store.write(unsaved.token, unsaved.expiresMs);
        unsaved.pending.delete(store);
        log(`saved the refreshed login to ${store.label}`);
      }
      if (unsaved.pending.size === 0) unsaved = null;
    });
  }

  async function postRefresh(host, refreshToken) {
    let res;
    try {
      res = await fetchImpl(`${host}/api/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", ...deviceHeaders() },
        body: new URLSearchParams({ client_id: CLIENT_ID, grant_type: "refresh_token", refresh_token: refreshToken }),
        // Generous: giving up on a refresh Kimi already carried out loses the rotated pair.
        signal: AbortSignal.timeout(30_000),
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
      // The shapes the CLI's extractApiErrorCode understands.
      const code = [typeof body?.error === "string" ? body.error : undefined, body?.error?.code, body?.error?.type, body?.code]
        .find((v) => typeof v === "string" && v) ?? "";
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
      "X-Msh-Os-Version": ascii(os.release()),
    };
    try {
      const id = ascii(readFileSync(paths.deviceId, "utf8"), "");
      if (id) headers["X-Msh-Device-Id"] = id;
    } catch {}
    return headers;
  }

  return {
    source,
    region: () => target().region,
    getToken,
    deviceHeaders,
    candidates: () => candidates(),
    tokenName: () => target().name,
    /** Counts successful refreshes, so callers can tell a just-minted token from a stored one. */
    refreshCount: () => refreshes,
  };
}

// ---------------------------------------------------------------- helpers

function writeAtomic(path, text) {
  // Write through a symlinked auth.json instead of replacing the link with a copy.
  try {
    path = realpathSync(path);
  } catch {}
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (error) {
    try {
      unlinkSync(tmp); // never leave a copy of the tokens behind
    } catch {}
    throw error;
  }
}

const heldLocks = new Set();

/** Release every lock this process holds (used on exit). */
export function releaseAllLocks() {
  for (const release of [...heldLocks]) release();
}

/**
 * proper-lockfile-compatible lock: the lock is the directory `<file>.lock`;
 * the holder keeps its mtime fresh; one older than `staleMs` was abandoned.
 * Like proper-lockfile, a lock whose mtime is no longer ours was taken over:
 * it is then neither touched nor removed. Resolves to a release function.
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
  let ours = statSync(dir).mtimeMs;
  let compromised = false;
  const stillOurs = () => {
    try {
      return statSync(dir).mtimeMs === ours;
    } catch {
      return false;
    }
  };
  const keepFresh = setInterval(() => {
    if (!stillOurs()) {
      compromised = true;
      clearInterval(keepFresh);
      return;
    }
    try {
      const now = new Date();
      utimesSync(dir, now, now);
      ours = statSync(dir).mtimeMs;
    } catch {
      compromised = true;
      clearInterval(keepFresh);
    }
  }, 1000);
  const release = () => {
    clearInterval(keepFresh);
    heldLocks.delete(release);
    if (!compromised && stillOurs()) {
      try {
        rmdirSync(dir);
      } catch {}
    }
  };
  heldLocks.add(release);
  return release;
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

function ascii(value, fallback = "unknown") {
  return String(value).replace(/[^\x20-\x7E]/g, "").trim() || fallback;
}
