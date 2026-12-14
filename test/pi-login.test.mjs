// Tests for borrowing pi's Kimi login. Everything runs in a temp dir with fake
// tokens and a fake OAuth server; nothing touches the real ~/.pi or ~/.kimi-code.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createPiLogin, defaultPaths, lock } from "../com.khromov.kimi-usage.sdPlugin/bin/pi-login.js";

const HOUR = 3_600_000;

function setup({ pi, sidecar, region, otherProviders = { anthropic: { type: "oauth", access: "keep-me", refresh: "keep-me-too", expires: 1 } } } = {}) {
  const home = mkdtempSync(join(os.tmpdir(), "kimi-pi-login-"));
  const paths = defaultPaths(home, {});
  if (pi !== undefined) {
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(paths.piAuth, JSON.stringify({ ...otherProviders, ...(pi ? { "kimi-coding": pi } : {}) }, null, 2));
  }
  if (sidecar) {
    mkdirSync(join(home, ".kimi-code", "credentials"), { recursive: true });
    writeFileSync(paths.sidecar, JSON.stringify(sidecar));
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
  assert.equal(login.hasLogin(), false);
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
  assert.equal(existsSync(paths.sidecar), false);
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

  const side = JSON.parse(readFileSync(paths.sidecar, "utf8"));
  assert.equal(side.access_token, "new-access-1");
  assert.equal(side.refresh_token, "new-refresh-1");
  assert.equal(statSync(paths.piAuth).mode & 0o777, 0o600);
  assert.equal(statSync(paths.sidecar).mode & 0o777, 0o600);
  assert.equal(existsSync(`${paths.piAuth}.lock`), false);
  assert.equal(existsSync(`${paths.refreshLock}.lock`), false);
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
  assert.equal(existsSync(paths.sidecar), false);
  assert.equal(existsSync(`${paths.piAuth}.lock`), false);
});

test("a network error stops at once and writes nothing", async () => {
  const { paths } = setup({ pi: piEntry("a", "r1", Date.now() - 1000), sidecar: sideEntry("b", "r2", Date.now() - 1000) });
  const before = readFileSync(paths.piAuth, "utf8");
  const server = oauthServer(["r1", "r2"], { network: true });
  await assert.rejects(createPiLogin({ paths, fetchImpl: server.fetchImpl }).getToken(), { kind: "network" });
  assert.equal(server.calls.length, 1);
  assert.equal(readFileSync(paths.piAuth, "utf8"), before);
});

test("without a pi region both sides are tried", async () => {
  const { paths } = setup({ pi: piEntry("a", "r1", Date.now() - 1000) });
  const server = oauthServer([]);
  await assert.rejects(createPiLogin({ paths, fetchImpl: server.fetchImpl }).getToken(), { kind: "login" });
  assert.deepEqual(server.calls.map((c) => new URL(c.url).host), ["auth.kimi.ai", "auth.kimi.com"]);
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
