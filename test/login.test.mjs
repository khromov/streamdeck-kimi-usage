// Tests for borrowing pi's or the Kimi Code CLI's login. Everything runs in a temp dir with fake
// tokens and a fake OAuth server; nothing touches the real ~/.pi or ~/.kimi-code.
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createLogin, defaultPaths, kimiCodeTokenName, lock, readKimiCodeConfig } from "../com.khromov.kimi-usage.sdPlugin/bin/login.js";

const HOUR = 3_600_000;
const sidecarOf = (paths, name = "kimi-code") => join(paths.kimiCodeHome, "credentials", `${name}.json`);
const lockOf = (paths, name = "kimi-code") => join(paths.kimiCodeHome, "oauth", `${name}.lock`);
const createPiLogin = (opts) => createLogin({ source: "pi", ...opts });

function setup({ pi, sidecar, region, otherProviders = { anthropic: { type: "oauth", access: "keep-me", refresh: "keep-me-too", expires: 1 } } } = {}) {
  const home = mkdtempSync(join(os.tmpdir(), "kimi-pi-login-"));
  const paths = defaultPaths(home, {});
  if (pi !== undefined) {
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(paths.piAuth, JSON.stringify({ ...otherProviders, ...(pi ? { "kimi-coding": pi } : {}) }, null, 2));
  }
  if (sidecar) {
    mkdirSync(join(home, ".kimi-code", "credentials"), { recursive: true });
    writeFileSync(sidecarOf(paths), JSON.stringify(sidecar));
  }
  if (region) {
    mkdirSync(join(home, ".pi", "providers", "kimi-coding"), { recursive: true });
    writeFileSync(paths.piKimiConfig, JSON.stringify({ protocol: "openai", region }));
  }
  mkdirSync(join(home, ".kimi-code"), { recursive: true });
  writeFileSync(paths.deviceId, "device-123");
  return { home, paths };
}

/** Fake OAuth server: refresh tokens in `valid` are accepted once (then rotated). */
function oauthServer(valid, { calls = [], network = false } = {}) {
  const live = new Set(valid);
  let n = 0;
  const fetchImpl = async (url, init) => {
    const body = new URLSearchParams(init.body);
    calls.push({ url, refresh: body.get("refresh_token"), grant: body.get("grant_type"), client: body.get("client_id"), headers: init.headers });
    if (network) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    if (!live.has(body.get("refresh_token"))) {
      return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
    }
    live.delete(body.get("refresh_token"));
    n++;
    return new Response(JSON.stringify({ access_token: `new-access-${n}`, refresh_token: `new-refresh-${n}`, expires_in: 900, token_type: "Bearer" }), { status: 200 });
  };
  return { fetchImpl, calls };
}

const piEntry = (access, refresh, expires) => ({ type: "oauth", access, refresh, expires, extraModelInfo: { keep: true } });
const sideEntry = (access, refresh, expiresMs) => ({ access_token: access, refresh_token: refresh, expires_at: Math.floor(expiresMs / 1000), token_type: "Bearer" });

test("no login anywhere", async () => {
  const { paths } = setup();
  const login = createPiLogin({ paths, fetchImpl: oauthServer([]).fetchImpl });
  await assert.rejects(login.getToken(), { kind: "nologin" });
});

test("a valid token is used as-is: no OAuth call, no writes, no locks left", async () => {
  const { paths } = setup({ pi: piEntry("pi-access", "pi-refresh", Date.now() + HOUR) });
  const before = statSync(paths.piAuth).mtimeMs;
  const server = oauthServer([]);
  const token = await createPiLogin({ paths, fetchImpl: server.fetchImpl }).getToken();
  assert.equal(token, "pi-access");
  assert.equal(server.calls.length, 0);
  assert.equal(statSync(paths.piAuth).mtimeMs, before);
  assert.equal(existsSync(sidecarOf(paths)), false);
  assert.equal(existsSync(`${paths.piAuth}.lock`), false);
});

test("the newest of pi's and kimi-code's tokens wins", async () => {
  const { paths } = setup({
    pi: piEntry("pi-access", "pi-refresh", Date.now() + 10 * 60_000),
    sidecar: sideEntry("side-access", "side-refresh", Date.now() + HOUR),
  });
  assert.equal(await createPiLogin({ paths, fetchImpl: oauthServer([]).fetchImpl }).getToken(), "side-access");
});

test("all expired: refresh once and hand the new pair to pi and kimi-code", async () => {
  const { paths } = setup({
    pi: piEntry("old-access", "pi-refresh", Date.now() - 1000),
    sidecar: sideEntry("older-access", "side-refresh", Date.now() - HOUR),
    region: "global",
  });
  const server = oauthServer(["pi-refresh"]);
  const token = await createPiLogin({ paths, fetchImpl: server.fetchImpl }).getToken();
  assert.equal(token, "new-access-1");

  assert.equal(server.calls.length, 1);
  assert.equal(server.calls[0].url, "https://auth.kimi.ai/api/oauth/token"); // pi's region only
  assert.equal(server.calls[0].grant, "refresh_token");
  assert.equal(server.calls[0].client, "17e5f671-d194-4dfb-9706-5516cb48c098");
  assert.equal(server.calls[0].headers["X-Msh-Device-Id"], "device-123");

  const auth = JSON.parse(readFileSync(paths.piAuth, "utf8"));
  assert.deepEqual(auth.anthropic, { type: "oauth", access: "keep-me", refresh: "keep-me-too", expires: 1 }); // untouched
  assert.equal(auth["kimi-coding"].access, "new-access-1");
  assert.equal(auth["kimi-coding"].refresh, "new-refresh-1");
  assert.deepEqual(auth["kimi-coding"].extraModelInfo, { keep: true }); // pi's extras kept
  assert.ok(auth["kimi-coding"].expires > Date.now() + 14 * 60_000);

  const side = JSON.parse(readFileSync(sidecarOf(paths), "utf8"));
  assert.equal(side.access_token, "new-access-1");
  assert.equal(side.refresh_token, "new-refresh-1");
  assert.equal(statSync(paths.piAuth).mode & 0o777, 0o600);
  assert.equal(statSync(sidecarOf(paths)).mode & 0o777, 0o600);
  assert.equal(existsSync(`${paths.piAuth}.lock`), false);
  assert.equal(existsSync(`${paths.kimiCodeHome}/oauth/kimi-code.lock`), false);
});

test("a rotated-away refresh token is skipped for the other store's", async () => {
  const { paths } = setup({
    pi: piEntry("a", "dead-refresh", Date.now() - 1000),
    sidecar: sideEntry("b", "live-refresh", Date.now() - 2000),
    region: "global",
  });
  const server = oauthServer(["live-refresh"]);
  assert.equal(await createPiLogin({ paths, fetchImpl: server.fetchImpl }).getToken(), "new-access-1");
  assert.deepEqual(server.calls.map((c) => c.refresh), ["dead-refresh", "live-refresh"]);
  assert.equal(JSON.parse(readFileSync(paths.piAuth, "utf8"))["kimi-coding"].refresh, "new-refresh-1");
});

test("every refresh refused: 'login' error and nothing written", async () => {
  const { paths } = setup({ pi: piEntry("a", "dead", Date.now() - 1000), region: "global" });
  const before = readFileSync(paths.piAuth, "utf8");
  await assert.rejects(createPiLogin({ paths, fetchImpl: oauthServer([]).fetchImpl }).getToken(), { kind: "login" });
  assert.equal(readFileSync(paths.piAuth, "utf8"), before);
  assert.equal(existsSync(sidecarOf(paths)), false);
  assert.equal(existsSync(`${paths.piAuth}.lock`), false);
});

test("a network error tries each login server once and writes nothing", async () => {
  const { paths } = setup({ pi: piEntry("a", "r1", Date.now() - 1000), sidecar: sideEntry("b", "r2", Date.now() - 1000) });
  const before = readFileSync(paths.piAuth, "utf8");
  const server = oauthServer(["r1", "r2"], { network: true });
  await assert.rejects(createPiLogin({ paths, fetchImpl: server.fetchImpl }).getToken(), { kind: "network" });
  // no region: kimi.com, then kimi.ai; an unreachable server is not asked again this round
  assert.deepEqual(server.calls.map((c) => new URL(c.url).host), ["auth.kimi.com", "auth.kimi.ai"]);
  assert.equal(readFileSync(paths.piAuth, "utf8"), before);
});

test("without a pi region both sides are tried, pi's default (kimi.com) first", async () => {
  const { paths } = setup({ pi: piEntry("a", "r1", Date.now() - 1000) });
  const server = oauthServer([]);
  await assert.rejects(createPiLogin({ paths, fetchImpl: server.fetchImpl }).getToken(), { kind: "login" });
  assert.deepEqual(server.calls.map((c) => new URL(c.url).host), ["auth.kimi.com", "auth.kimi.ai"]);
});

test("a token the API refused is not handed out again", async () => {
  const { paths } = setup({ pi: piEntry("revoked", "r1", Date.now() + HOUR), region: "global" });
  const server = oauthServer(["r1"]);
  assert.equal(await createPiLogin({ paths, fetchImpl: server.fetchImpl }).getToken({ rejected: "revoked" }), "new-access-1");
});

test("waits for pi's lock and uses what pi refreshed meanwhile", async () => {
  const { paths } = setup({ pi: piEntry("old", "r1", Date.now() - 1000), region: "global" });
  mkdirSync(`${paths.piAuth}.lock`); // pi is mid-refresh
  setTimeout(() => {
    writeFileSync(paths.piAuth, JSON.stringify({ "kimi-coding": piEntry("pi-fresh", "pi-r2", Date.now() + HOUR) }));
    import("node:fs").then((fs) => fs.rmdirSync(`${paths.piAuth}.lock`));
  }, 400);
  const server = oauthServer(["r1"]);
  assert.equal(await createPiLogin({ paths, fetchImpl: server.fetchImpl }).getToken(), "pi-fresh");
  assert.equal(server.calls.length, 0);
});

test("lock: an abandoned lock is taken over, a live one times out as 'busy'", async () => {
  const dir = mkdtempSync(join(os.tmpdir(), "kimi-lock-"));
  const file = join(dir, "auth.json");
  mkdirSync(`${file}.lock`);
  const old = new Date(Date.now() - 60_000);
  utimesSync(`${file}.lock`, old, old);
  const release = await lock(file, 30_000, 1000);
  assert.ok(statSync(`${file}.lock`).mtimeMs > Date.now() - 5000);
  await assert.rejects(lock(file, 30_000, 600), { kind: "busy" });
  release();
  assert.equal(existsSync(`${file}.lock`), false);
});

// ---------------------------------------------------------------- Kimi Code CLI

const GLOBAL_NAME = "kimi-code-env-0e4f99c69cc27850";
const GLOBAL_CONFIG = `[providers."managed:kimi-code"]
type = "kimi"
base_url = "https://api.kimi.ai/coding/v1"
api_key = ""

[providers."managed:kimi-code".oauth]
storage = "file"
key = "oauth/${GLOBAL_NAME}"
oauth_host = "https://auth.kimi.ai"

[services.moonshot_search.oauth]
key = "oauth/something-else"
`;

function setupKimiCode({ config = GLOBAL_CONFIG, marker, tokens = {}, pi } = {}) {
  const { home, paths } = setup({ pi });
  if (config !== null) writeFileSync(paths.kimiCodeConfig, config);
  if (marker) writeFileSync(paths.kimiCodeRegion, `${marker}\n`);
  mkdirSync(join(paths.kimiCodeHome, "credentials"), { recursive: true });
  for (const [name, t] of Object.entries(tokens)) writeFileSync(sidecarOf(paths, name), JSON.stringify(t));
  return { home, paths };
}

test("the CLI's global token name matches what kimi-code 2.10 computes", () => {
  assert.equal(kimiCodeTokenName("global"), GLOBAL_NAME);
  assert.equal(kimiCodeTokenName("cn"), "kimi-code");
});

test("config.toml decides which CLI login and region", () => {
  assert.deepEqual(readKimiCodeConfig(GLOBAL_CONFIG), { name: GLOBAL_NAME, region: "global", oauthHost: "https://auth.kimi.ai" });
  assert.deepEqual(readKimiCodeConfig(`[providers."managed:kimi-code".oauth]\nkey = "oauth/kimi-code"\n`), { name: "kimi-code", region: "cn", oauthHost: "https://auth.kimi.com" });
  assert.equal(readKimiCodeConfig(`[providers.other.oauth]\nkey = "oauth/x"\n`), null);
  assert.equal(readKimiCodeConfig(`[providers."managed:kimi-code".oauth]\nkey = "oauth/../../etc"\n`), null);
});

test("kimi-code: uses the CLI's own file, not pi's", async () => {
  const { paths } = setupKimiCode({
    tokens: { [GLOBAL_NAME]: sideEntry("cli-access", "cli-refresh", Date.now() + HOUR), "kimi-code": sideEntry("pi-side", "x", Date.now() + 2 * HOUR) },
  });
  const login = createLogin({ source: "kimi-code", paths, fetchImpl: oauthServer([]).fetchImpl });
  assert.equal(login.region(), "global");
  assert.equal(await login.getToken(), "cli-access");
});

test("kimi-code: before any login, the installer's region marker picks the file", async () => {
  const { paths } = setupKimiCode({ config: null, marker: "global", tokens: { [GLOBAL_NAME]: sideEntry("a", "r", Date.now() + HOUR) } });
  const login = createLogin({ source: "kimi-code", paths, fetchImpl: oauthServer([]).fetchImpl });
  assert.equal(login.region(), "global");
  assert.equal(await login.getToken(), "a");
});

test("kimi-code: a revoked login (the CLI's empty tombstone) means 'log in'", async () => {
  const { paths } = setupKimiCode({ tokens: { [GLOBAL_NAME]: { access_token: "", refresh_token: "", expires_at: 0, scope: "", token_type: "Bearer", expires_in: 0 } } });
  await assert.rejects(createLogin({ source: "kimi-code", paths, fetchImpl: oauthServer([]).fetchImpl }).getToken(), { kind: "nologin" });
});

test("kimi-code: refresh writes only the CLI's file, under the CLI's lock, keeping its format", async () => {
  const { paths } = setupKimiCode({
    pi: piEntry("pi-access", "pi-refresh", Date.now() - 1000),
    tokens: { [GLOBAL_NAME]: { ...sideEntry("old", "cli-refresh", Date.now() - 1000), scope: "kimi-code" } },
  });
  const piBefore = readFileSync(paths.piAuth, "utf8");
  const server = oauthServer(["cli-refresh"]);
  const token = await createLogin({ source: "kimi-code", paths, fetchImpl: server.fetchImpl }).getToken();
  assert.equal(token, "new-access-1");
  assert.equal(server.calls[0].url, "https://auth.kimi.ai/api/oauth/token");
  const saved = JSON.parse(readFileSync(sidecarOf(paths, GLOBAL_NAME), "utf8"));
  assert.deepEqual(Object.keys(saved).sort(), ["access_token", "expires_at", "expires_in", "refresh_token", "scope", "token_type"]);
  assert.equal(saved.refresh_token, "new-refresh-1");
  assert.equal(saved.scope, "kimi-code");
  assert.equal(statSync(sidecarOf(paths, GLOBAL_NAME)).mode & 0o777, 0o600);
  assert.equal(readFileSync(paths.piAuth, "utf8"), piBefore); // pi's separate login untouched
  assert.equal(existsSync(lockOf(paths, GLOBAL_NAME)), false);
  assert.ok(existsSync(join(paths.kimiCodeHome, "oauth", GLOBAL_NAME))); // lock target exists, like the CLI's
});

test("kimi-code waits for the CLI's own lock", async () => {
  const { paths } = setupKimiCode({ tokens: { [GLOBAL_NAME]: sideEntry("old", "r1", Date.now() - 1000) } });
  mkdirSync(join(paths.kimiCodeHome, "oauth"), { recursive: true });
  mkdirSync(lockOf(paths, GLOBAL_NAME)); // the CLI is mid-refresh
  setTimeout(() => {
    writeFileSync(sidecarOf(paths, GLOBAL_NAME), JSON.stringify(sideEntry("cli-fresh", "r2", Date.now() + HOUR)));
    import("node:fs").then((fs) => fs.rmdirSync(lockOf(paths, GLOBAL_NAME)));
  }, 400);
  const server = oauthServer(["r1"]);
  assert.equal(await createLogin({ source: "kimi-code", paths, fetchImpl: server.fetchImpl }).getToken(), "cli-fresh");
  assert.equal(server.calls.length, 0);
});

test("kimi-code on kimi.com shares kimi-code.json with pi: a shared login stays in step", async () => {
  const { paths } = setupKimiCode({
    config: `[providers."managed:kimi-code".oauth]\nkey = "oauth/kimi-code"\n`,
    pi: piEntry("a", "shared-refresh", Date.now() - 1000),
    tokens: { "kimi-code": sideEntry("a", "shared-refresh", Date.now() - 1000) },
  });
  const server = oauthServer(["shared-refresh"]);
  await createLogin({ source: "kimi-code", paths, fetchImpl: server.fetchImpl }).getToken();
  assert.equal(server.calls[0].url, "https://auth.kimi.com/api/oauth/token");
  assert.equal(JSON.parse(readFileSync(paths.piAuth, "utf8"))["kimi-coding"].refresh, "new-refresh-1");
  assert.equal(JSON.parse(readFileSync(sidecarOf(paths), "utf8")).refresh_token, "new-refresh-1");
});

test("a refused refresh token is never sent again", async () => {
  const { paths } = setupKimiCode({ tokens: { [GLOBAL_NAME]: sideEntry("old", "dead", Date.now() - 1000) } });
  const server = oauthServer([]);
  const login = createLogin({ source: "kimi-code", paths, fetchImpl: server.fetchImpl });
  await assert.rejects(login.getToken(), { kind: "login" });
  await assert.rejects(login.getToken(), { kind: "login" });
  assert.equal(server.calls.length, 1);
});

// ---------------------------------------------------------------- review findings (2026-12-15)

test("lock: a lock another process took over is neither touched nor removed", async () => {
  const dir = mkdtempSync(join(os.tmpdir(), "kimi-lock-"));
  const file = join(dir, "x");
  const release = await lock(file, 5_000, 1000);
  rmdirSync(`${file}.lock`);
  mkdirSync(`${file}.lock`); // our lock looked stale to someone, who took it
  const theirs = new Date(Date.now() - 2000);
  utimesSync(`${file}.lock`, theirs, theirs);
  const theirMtime = statSync(`${file}.lock`).mtimeMs;
  await new Promise((r) => setTimeout(r, 1300)); // a keep-fresh tick
  assert.equal(statSync(`${file}.lock`).mtimeMs, theirMtime, "bumping their mtime makes proper-lockfile throw ECOMPROMISED");
  release();
  assert.ok(existsSync(`${file}.lock`), "released someone else's lock");
});

test("invalid_grant nested in an error object counts as refused, so the next token is tried", async () => {
  const { paths } = setup({ pi: piEntry("a", "dead", Date.now() - 1000), sidecar: sideEntry("b", "live", Date.now() - 2000), region: "global" });
  const fetchImpl = async (url, init) => {
    const rt = new URLSearchParams(init.body).get("refresh_token");
    return rt === "live"
      ? new Response(JSON.stringify({ access_token: "A2", refresh_token: "R2", expires_in: 900 }))
      : new Response(JSON.stringify({ error: { code: "invalid_grant", message: "x" } }), { status: 400 });
  };
  assert.equal(await createPiLogin({ paths, fetchImpl }).getToken(), "A2");
});

test("a save that fails keeps the rotated pair in memory and saves it on the next poll", async () => {
  const { paths } = setupKimiCode({ tokens: { [GLOBAL_NAME]: sideEntry("old", "R1", Date.now() - 1000) } });
  const server = oauthServer(["R1"]);
  const login = createLogin({ source: "kimi-code", paths, fetchImpl: server.fetchImpl });
  const creds = join(paths.kimiCodeHome, "credentials");
  chmodSync(creds, 0o500); // the disk refuses the write
  try {
    assert.equal(await login.getToken(), "new-access-1");
  } finally {
    chmodSync(creds, 0o700);
  }
  assert.deepEqual(readdirSync(creds).filter((f) => f.endsWith(".tmp")), [], "left a temp copy of the tokens");
  assert.equal(await login.getToken(), "new-access-1"); // still usable from memory, and now saved
  assert.equal(JSON.parse(readFileSync(sidecarOf(paths, GLOBAL_NAME), "utf8")).refresh_token, "new-refresh-1");
  assert.equal(server.calls.length, 1, "R1 was already rotated; it must not be sent again");
});

test("a late save never overwrites a newer login", async () => {
  const { paths } = setupKimiCode({ tokens: { [GLOBAL_NAME]: sideEntry("old", "R1", Date.now() - 1000) } });
  const login = createLogin({ source: "kimi-code", paths, fetchImpl: oauthServer(["R1"]).fetchImpl });
  const creds = join(paths.kimiCodeHome, "credentials");
  chmodSync(creds, 0o500);
  try {
    await login.getToken();
  } finally {
    chmodSync(creds, 0o700);
  }
  writeFileSync(sidecarOf(paths, GLOBAL_NAME), JSON.stringify(sideEntry("relogin", "fresh-login", Date.now() + HOUR))); // `kimi login` again
  await login.getToken();
  assert.equal(JSON.parse(readFileSync(sidecarOf(paths, GLOBAL_NAME), "utf8")).refresh_token, "fresh-login");
});

test("kimi-code: pi's auth.json is only written under pi's lock", async () => {
  const { paths } = setupKimiCode({
    pi: piEntry("a", "shared", Date.now() - 1000),
    tokens: { [GLOBAL_NAME]: sideEntry("a", "shared", Date.now() - 1000) },
  });
  mkdirSync(`${paths.piAuth}.lock`); // pi is mid-transaction
  setTimeout(() => rmdirSync(`${paths.piAuth}.lock`), 600);
  const server = oauthServer(["shared"]);
  const started = Date.now();
  await createLogin({ source: "kimi-code", paths, fetchImpl: server.fetchImpl }).getToken();
  assert.ok(Date.now() - started >= 550, "did not wait for pi's lock");
  assert.equal(JSON.parse(readFileSync(paths.piAuth, "utf8"))["kimi-coding"].refresh, "new-refresh-1"); // pi shared it: kept in step
});

test("pi: when auth.json appears mid-refresh it is not written (its lock was not held)", async () => {
  const { paths } = setup({ sidecar: sideEntry("a", "r1", Date.now() - 1000), region: "global" });
  const server = oauthServer(["r1"]);
  const slow = async (url, init) => {
    mkdirSync(join(paths.piAuth, ".."), { recursive: true });
    writeFileSync(paths.piAuth, JSON.stringify({ "kimi-coding": piEntry("fresh", "pi-login", Date.now() + HOUR) })); // `/login` in pi now
    return server.fetchImpl(url, init);
  };
  await createPiLogin({ paths, fetchImpl: slow }).getToken();
  assert.equal(JSON.parse(readFileSync(paths.piAuth, "utf8"))["kimi-coding"].refresh, "pi-login");
});

test("a rejected token forces a refresh instead of falling back to an older one", async () => {
  const { paths } = setup({
    pi: piEntry("older", "r1", Date.now() + 10 * 60_000),
    sidecar: sideEntry("newer", "r2", Date.now() + 14 * 60_000),
    region: "global",
  });
  const server = oauthServer(["r2"]);
  assert.equal(await createPiLogin({ paths, fetchImpl: server.fetchImpl }).getToken({ rejected: "newer" }), "new-access-1");
});

test("a refusal is remembered per login server: fixing pi's region lets it through", async () => {
  const { paths } = setup({ pi: piEntry("a", "r1", Date.now() - 1000), region: "mainland-cn" });
  const server = oauthServer(["r1"]);
  const login = createPiLogin({ paths, fetchImpl: async (url, init) => (url.includes("kimi.com") ? new Response('{"error":"invalid_grant"}', { status: 400 }) : server.fetchImpl(url, init)) });
  await assert.rejects(login.getToken(), { kind: "login" });
  writeFileSync(paths.piKimiConfig, JSON.stringify({ region: "global" }));
  assert.equal(await login.getToken(), "new-access-1");
});

test("config.toml: single quotes, header comments and a custom login host", async () => {
  assert.deepEqual(
    readKimiCodeConfig(`[providers.'managed:kimi-code'.oauth] # managed\nkey = '${"oauth/" + GLOBAL_NAME}'\noauth_host = 'https://auth.kimi.ai/'\n`),
    { name: GLOBAL_NAME, region: "global", oauthHost: "https://auth.kimi.ai" },
  );
  assert.deepEqual(readKimiCodeConfig(`[providers."managed:kimi-code".oauth]\nkey = "oauth/kimi-code-env-x"\n`), { name: "kimi-code-env-x", region: null, oauthHost: null });
  const { paths } = setupKimiCode({
    config: `[providers."managed:kimi-code".oauth]\nkey = "oauth/kimi-code-env-x"\noauth_host = "https://auth.example.test"\n`,
    tokens: { "kimi-code-env-x": sideEntry("a", "r1", Date.now() - 1000) },
  });
  const server = oauthServer(["r1"]);
  await createLogin({ source: "kimi-code", paths, fetchImpl: server.fetchImpl }).getToken();
  assert.deepEqual(server.calls.map((c) => c.url), ["https://auth.example.test/api/oauth/token"]);
});

test("a symlinked auth.json is written through, not replaced by a copy", async () => {
  const { home, paths } = setup({ pi: piEntry("a", "r1", Date.now() - 1000), region: "global" });
  const real = join(home, "dotfiles-auth.json");
  renameSync(paths.piAuth, real);
  symlinkSync(real, paths.piAuth);
  await createPiLogin({ paths, fetchImpl: oauthServer(["r1"]).fetchImpl }).getToken();
  assert.ok(lstatSync(paths.piAuth).isSymbolicLink());
  assert.equal(JSON.parse(readFileSync(real, "utf8"))["kimi-coding"].refresh, "new-refresh-1");
});
