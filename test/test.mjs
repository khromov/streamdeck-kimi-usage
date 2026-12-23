// node test/test.mjs — no dependencies.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as kimi from "../com.khromov.kimi-usage.sdPlugin/bin/kimi.js";

const NOW = new Date("2026-03-03T09:00:00Z");

// Current payload shape (upstream kimi-code #3787).
const CURRENT = {
  usages: {
    limit_5h: { used_ratio: 0.27, reset_time: "2026-03-03T11:16:04.416717Z" },
    limit_7d: { used_ratio: "0.6", reset_time: "2026-03-09T11:16:04.416717Z" },
  },
  // legacy rows are still served alongside; they must not win
  usage: { limit: "100", remaining: "1", resetTime: "2026-03-09T11:16:04Z" },
};

// Legacy shape, as posted on forum.moonshot.ai (topic 191, post 7).
const LEGACY = {
  usage: { limit: "100", remaining: "100", resetTime: "2026-03-09T11:16:04.416717Z" },
  limits: [
    {
      window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
      detail: { limit: "100", remaining: "35", resetTime: "2026-03-03T11:16:04.416717Z" },
    },
  ],
};

test("parses the current usages shape", () => {
  const u = kimi.parseUsage(CURRENT);
  assert.equal(kimi.percentLeft(u.fiveHour), 73);
  assert.equal(kimi.percentLeft(u.weekly), 40);
  assert.equal(u.fiveHour.resetAt.toISOString(), "2026-03-03T11:16:04.416Z");
  assert.equal(u.monthly, null);
});

test("parses the legacy usage/limits shape", () => {
  const u = kimi.parseUsage(LEGACY);
  assert.equal(kimi.percentLeft(u.fiveHour), 35);
  assert.equal(kimi.percentLeft(u.weekly), 100);
  assert.equal(kimi.formatCountdown(u.fiveHour.resetAt, NOW), "2h 17m");
  assert.equal(kimi.formatCountdown(u.weekly.resetAt, NOW), "6d 2h");
});

test("legacy rows classify by window length, not position", () => {
  const u = kimi.parseUsage({
    limits: [
      { window: { duration: 7, timeUnit: "TIME_UNIT_DAY" }, detail: { limit: 10, used: 5 } },
      { window: { duration: 5, timeUnit: "TIME_UNIT_HOUR" }, detail: { limit: 10, used: 1 } },
    ],
  });
  assert.equal(kimi.percentLeft(u.weekly), 50);
  assert.equal(kimi.percentLeft(u.fiveHour), 90);
});

test("monthly plans without a weekly cap show the monthly window", () => {
  const u = kimi.parseUsage({ usages: { limit_5h: { used_ratio: 0 }, limit_month_total: { used_ratio: 0.5 } } });
  assert.equal(kimi.longWindow(u).label, "M");
  assert.equal(kimi.percentLeft(kimi.longWindow(u).window), 50);
});

test("rejects payloads with no quota", () => {
  assert.throws(() => kimi.parseUsage({}), { kind: "parse" });
  assert.throws(() => kimi.parseUsage([]), { kind: "parse" });
  assert.throws(() => kimi.parseUsage({ usages: { limit_5h: { used_ratio: "x" } } }), { kind: "parse" });
});

test("percent left rounds down, never overstates", () => {
  const left = (r) => kimi.percentLeft({ usedRatio: r });
  assert.equal(left(0), 100);
  assert.equal(left(0.07), 93); // 0.07*100 = 7.000000000000001 in floating point
  assert.equal(left(0.001), 99);
  assert.equal(left(0.999), 0);
  assert.equal(left(1), 0);
});

test("countdown formatting", () => {
  const at = (ms) => new Date(NOW.getTime() + ms);
  assert.equal(kimi.formatCountdown(null, NOW), null);
  assert.equal(kimi.formatCountdown(at(-1), NOW), "now");
  assert.equal(kimi.formatCountdown(at(30_000), NOW), "1m");
  assert.equal(kimi.formatCountdown(at(59 * 60_000), NOW), "59m");
  assert.equal(kimi.formatCountdown(at(60 * 60_000), NOW), "1h 0m");
  assert.equal(kimi.formatCountdown(at((4 * 60 + 59) * 60_000), NOW), "4h 59m");
  assert.equal(kimi.formatCountdown(at(3 * 86_400_000 + 4 * 3_600_000), NOW), "3d 4h");
});

test("bar colours by percent left", () => {
  assert.equal(kimi.colorFor(80), "#34c759");
  assert.equal(kimi.colorFor(30), "#ffd60a");
  assert.equal(kimi.colorFor(10), "#ff9f0a");
  assert.equal(kimi.colorFor(0), "#ff453a");
});

function fakeFetch(routes, calls = []) {
  return async (url, init) => {
    calls.push({ url, auth: init.headers.Authorization });
    const host = new URL(url).host;
    const [status, body] = routes[host] ?? [500, {}];
    if (status === "throw") throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
    return new Response(JSON.stringify(body), { status });
  };
}

const BAD_AUTH = { error: { message: "Invalid Authentication", type: "invalid_authentication_error" } };

test("auto region falls back from kimi.ai to kimi.com on 401", async () => {
  const calls = [];
  const fetchImpl = fakeFetch({ "api.kimi.ai": [401, BAD_AUTH], "api.kimi.com": [200, CURRENT] }, calls);
  const r = await kimi.fetchUsage({ apiKey: "k", region: "auto", fetchImpl });
  assert.equal(r.region, "cn");
  assert.deepEqual(calls.map((c) => c.url), ["https://api.kimi.ai/coding/v1/usages", "https://api.kimi.com/coding/v1/usages"]);
  assert.equal(calls[0].auth, "Bearer k");
});

test("auto region tries the last working side first", async () => {
  const calls = [];
  const fetchImpl = fakeFetch({ "api.kimi.com": [200, CURRENT] }, calls);
  await kimi.fetchUsage({ apiKey: "k", region: "auto", lastGood: "cn", fetchImpl });
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0].url).host, "api.kimi.com");
});

test("a fixed region does not fall back", async () => {
  const calls = [];
  const fetchImpl = fakeFetch({ "api.kimi.ai": [401, BAD_AUTH], "api.kimi.com": [200, CURRENT] }, calls);
  await assert.rejects(kimi.fetchUsage({ apiKey: "k", region: "global", fetchImpl }), (e) => {
    assert.equal(e.kind, "auth");
    assert.match(e.message, /invalid_authentication_error/);
    return true;
  });
  assert.equal(calls.length, 1);
});

test("network errors and 429 do not switch regions", async () => {
  const calls = [];
  await assert.rejects(
    kimi.fetchUsage({ apiKey: "k", fetchImpl: fakeFetch({ "api.kimi.ai": ["throw"] }, calls) }),
    { kind: "network" },
  );
  await assert.rejects(
    kimi.fetchUsage({ apiKey: "k", fetchImpl: fakeFetch({ "api.kimi.ai": [429, {}] }, calls) }),
    { kind: "rate" },
  );
  assert.equal(calls.length, 2);
});

test("renders well-formed SVG for every state", () => {
  const u = kimi.parseUsage(CURRENT);
  for (const svg of [
    kimi.renderBoth(u, { now: NOW }),
    kimi.renderBoth(u, { now: NOW, stale: true }),
    kimi.renderSingle(u, "5h", { now: NOW }),
    kimi.renderSingle(u, "weekly", { now: NOW }),
    kimi.renderMessage(["Kimi", "Bad", "API key"], "error"),
  ]) {
    assert.match(svg, /^<svg [^>]+>[\s\S]*<\/svg>$/);
    assert.ok(!svg.includes("undefined") && !svg.includes("NaN"), svg);
  }
  assert.match(kimi.renderBoth(u, { now: NOW }), />73%</);
  assert.match(kimi.renderBoth(u, { now: NOW }), />2h 17m</);
});

test("used mode inverts the number and the bar, but not the colours", () => {
  // Fill of the first bar: the second <rect> with the bar's rounded corners.
  const fills = (svg) => [...svg.matchAll(/<rect x="12" y="\d+" width="(\d+)" height="\d+" rx="\d+" fill="(#\w+)"/g)].map((m) => [Number(m[1]), m[2]]);
  const at = (usedRatio) => ({ fiveHour: { usedRatio, resetAt: null }, weekly: null, monthly: null });
  const draw = (ratio, options) => kimi.renderSingle(at(ratio), "5h", { now: NOW, ...options });

  assert.match(draw(0.27), />73%</);
  assert.deepEqual(fills(draw(0.27)), [[120, "#3a3a3c"], [88, "#34c759"]]);
  assert.match(draw(0.27, { used: true }), />27%</);
  assert.deepEqual(fills(draw(0.27, { used: true })), [[120, "#3a3a3c"], [32, "#34c759"]]);

  assert.match(draw(0, { used: true }), />0%</);
  assert.equal(fills(draw(0, { used: true })).length, 1, "nothing used: track only");
  assert.match(draw(1, { used: true }), />100%</);
  assert.deepEqual(fills(draw(1, { used: true })).at(-1), [120, "#ff453a"]);
  assert.equal(fills(draw(0.93, { used: true })).at(-1)[1], "#ff9f0a");

  const both = kimi.renderBoth(kimi.parseUsage(CURRENT), { now: NOW, used: true });
  assert.match(both, />27%</);
  assert.match(both, />60%</);
  assert.match(kimi.renderBoth({ fiveHour: null, weekly: null, monthly: null }, { now: NOW, used: true }), />—</);
});

test("reset_time 0 means unknown, not 'resets now'", () => {
  const u = kimi.parseUsage({ usages: { limit_5h: { used_ratio: 0.2, reset_time: 0 }, limit_7d: { used_ratio: 0.1, reset_time: "0" } } });
  assert.equal(u.fiveHour.resetAt, null);
  assert.equal(u.weekly.resetAt, null);
});

test("an API key with characters a header cannot carry is a bad key, not 'offline', and is never sent", async () => {
  let sent = 0;
  const fetchImpl = async () => { sent++; return new Response("{}"); };
  for (const key of ["sk-abc…", "sk abc", "sk-abc\n"]) {
    await assert.rejects(kimi.fetchUsage({ apiKey: key, fetchImpl }), { kind: "auth" });
  }
  assert.equal(sent, 0);
});

test("a fetch error never carries the key into the log or panel", async () => {
  const fetchImpl = async (url, init) => { throw new TypeError(`Headers.append: "${init.headers.Authorization}" is an invalid header value.`); };
  await assert.rejects(kimi.fetchUsage({ apiKey: "sk-secret-123", region: "global", fetchImpl }), (e) => !e.message.includes("sk-secret-123"));
});
