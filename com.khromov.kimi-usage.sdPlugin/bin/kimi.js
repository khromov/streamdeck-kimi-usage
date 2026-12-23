// Fetch, parse and draw the Kimi Code quota. No Stream Deck code lives here,
// so test/test.mjs can exercise all of it with plain Node.

export const USER_AGENT = "streamdeck-kimi-usage/1.1";

// Kimi runs two separate sides; an API key only works on the side it was
// created on. "global" is kimi.ai, "cn" (mainland China) is kimi.com.
export const HOSTS = { global: "api.kimi.ai", cn: "api.kimi.com" };

export class KimiError extends Error {
  /** kind: "auth" | "rate" | "http" | "network" | "parse", and for pi's login: "nologin" | "login" | "busy" */
  constructor(kind, message, status) {
    super(message);
    this.kind = kind;
    this.status = status;
  }
}

/** The order of regions to try. "auto" tries the last side that worked first. */
export function regionsToTry(region, lastGood) {
  if (region === "global" || region === "cn") return [region];
  return lastGood === "cn" ? ["cn", "global"] : ["global", "cn"];
}

/**
 * GET /coding/v1/usages. In auto mode a 401/403 on one side moves on to the
 * other, because that is what a key from the other side gets back.
 * Resolves to { region, usage }.
 */
export async function fetchUsage({ apiKey, region = "auto", lastGood, headers = {}, timeoutMs = 15000, fetchImpl = fetch }) {
  // A pasted key with a stray "…" or space would make fetch throw before sending anything.
  if (!/^[\x21-\x7e]+$/.test(apiKey ?? "")) throw new KimiError("auth", "the key contains characters an API key cannot have");
  let lastError;
  for (const r of regionsToTry(region, lastGood)) {
    try {
      const payload = await fetchOnce(HOSTS[r], apiKey, headers, timeoutMs, fetchImpl);
      return { region: r, usage: parseUsage(payload) };
    } catch (error) {
      lastError = error;
      if (!(error instanceof KimiError && error.kind === "auth")) throw error;
    }
  }
  throw lastError;
}

async function fetchOnce(host, apiKey, extraHeaders, timeoutMs, fetchImpl) {
  let res;
  try {
    res = await fetchImpl(`https://${host}/coding/v1/usages`, {
      headers: {
        "User-Agent": USER_AGENT,
        ...extraHeaders,
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const reason = error?.name === "TimeoutError" ? "timeout" : error?.cause?.code || error?.message || String(error);
    // Error text ends up in the log and the settings panel: never let it carry the key.
    throw new KimiError("network", `${host}: ${String(reason).split(apiKey).join("<key>")}`);
  }
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    const detail = errorDetail(text);
    const message = `${host}: HTTP ${res.status}${detail ? ` (${detail})` : ""}`;
    if (res.status === 401 || res.status === 403) throw new KimiError("auth", message, res.status);
    if (res.status === 429) throw new KimiError("rate", message, res.status);
    throw new KimiError("http", message, res.status);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new KimiError("parse", `${host}: response is not JSON`);
  }
}

function errorDetail(text) {
  try {
    const e = JSON.parse(text)?.error;
    return [e?.type, e?.message].filter(Boolean).join(": ").slice(0, 160);
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------- parsing

/**
 * Normalizes both payload shapes Kimi has served into
 *   { fiveHour, weekly, monthly }, each null or { usedRatio: 0..1, resetAt: Date|null }.
 *
 * Current shape:  { usages: { limit_5h: { used_ratio, reset_time }, limit_7d: {...}, limit_month_total: {...} } }
 * Legacy shape:   { usage: { limit, remaining, resetTime },                       <- weekly
 *                   limits: [ { window: { duration: 300, timeUnit }, detail: { limit, remaining, resetTime } } ] }
 */
export function parseUsage(payload) {
  if (!isRecord(payload)) throw new KimiError("parse", "unexpected response");
  const out = { fiveHour: null, weekly: null, monthly: null };

  if (isRecord(payload.usages)) {
    out.fiveHour = quotaEntry(payload.usages.limit_5h);
    out.weekly = quotaEntry(payload.usages.limit_7d);
    out.monthly = quotaEntry(payload.usages.limit_month_total);
  }

  if (!out.fiveHour && !out.weekly && !out.monthly) {
    if (Array.isArray(payload.limits)) {
      payload.limits.forEach((item, index) => {
        const detail = isRecord(item?.detail) ? item.detail : item;
        const window = legacyRow(detail);
        if (!window) return;
        const minutes = windowMinutes(item?.window);
        const slot =
          minutes === null ? (index === 0 ? "fiveHour" : null)
          : minutes <= 24 * 60 ? "fiveHour"
          : minutes <= 8 * 24 * 60 ? "weekly"
          : "monthly";
        if (slot && !out[slot]) out[slot] = window;
      });
    }
    const top = legacyRow(payload.usage);
    if (top && !out.weekly) out.weekly = top;
  }

  if (!out.fiveHour && !out.weekly && !out.monthly) {
    throw new KimiError("parse", "no quota windows in response");
  }
  return out;
}

function quotaEntry(value) {
  if (!isRecord(value)) return null;
  const ratio = toNumber(value.used_ratio);
  if (ratio === null) return null;
  return { usedRatio: clamp(ratio, 0, 1), resetAt: parseDate(value.reset_time ?? value.resetTime) };
}

function legacyRow(value) {
  if (!isRecord(value)) return null;
  const limit = toNumber(value.limit);
  const used = toNumber(value.used);
  const remaining = toNumber(value.remaining);
  if (limit === null || limit <= 0) return null;
  const usedCount = used ?? (remaining !== null ? limit - remaining : null);
  if (usedCount === null) return null;
  const reset = ["resetTime", "reset_time", "resetAt", "reset_at", "resetsAt", "resets_at"]
    .map((key) => value[key])
    .find((v) => v !== undefined && v !== null && v !== "");
  return { usedRatio: clamp(usedCount / limit, 0, 1), resetAt: parseDate(reset) };
}

function windowMinutes(window) {
  if (!isRecord(window)) return null;
  const duration = toNumber(window.duration);
  const unit = String(window.timeUnit ?? window.time_unit ?? "").toUpperCase();
  if (!duration || !unit) return null;
  if (unit.includes("MINUTE")) return duration;
  if (unit.includes("HOUR")) return duration * 60;
  if (unit.includes("DAY")) return duration * 24 * 60;
  if (unit.includes("WEEK")) return duration * 7 * 24 * 60;
  return null;
}

function parseDate(value) {
  if (value === undefined || value === null || value === "") return null;
  let date;
  if (typeof value === "number" || /^\d+$/.test(String(value))) {
    const n = Number(value);
    if (!(n > 0)) return null; // 0 is "not set", not 1970
    date = new Date(n < 1e12 ? n * 1000 : n);
  } else {
    date = new Date(String(value));
  }
  return Number.isNaN(date.getTime()) ? null : date;
}

function toNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || !value.trim()) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, n));
}

// ---------------------------------------------------------------- formatting

/** Whole percent left, rounded down so it never claims more than there is. */
export function percentLeft(window) {
  if (!window) return null;
  const usedPercent = Math.ceil(window.usedRatio * 100 - 1e-9);
  return clamp(100 - usedPercent, 0, 100);
}

/** "3d 4h", "2h 14m", "45m", "now" or null. */
export function formatCountdown(resetAt, now = new Date()) {
  if (!resetAt) return null;
  const ms = resetAt.getTime() - now.getTime();
  if (ms <= 0) return "now";
  const minutes = Math.ceil(ms / 60000);
  const d = Math.floor(minutes / 1440);
  const h = Math.floor((minutes % 1440) / 60);
  const m = minutes % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

/** The second row is the weekly window, or the monthly one on plans without a weekly cap. */
export function longWindow(usage) {
  if (usage.weekly) return { label: "W", name: "Weekly", window: usage.weekly };
  if (usage.monthly) return { label: "M", name: "Monthly", window: usage.monthly };
  return { label: "W", name: "Weekly", window: null };
}

/** One line for the settings panel and the log. */
export function describe(usage, now = new Date()) {
  const part = (name, w) => {
    if (!w) return `${name}: n/a`;
    const reset = formatCountdown(w.resetAt, now);
    return `${name}: ${percentLeft(w)}% left${reset ? `, resets in ${reset}` : ""}`;
  };
  const long = longWindow(usage);
  return `${part("5h", usage.fiveHour)} · ${part(long.name, long.window)}`;
}

// ---------------------------------------------------------------- drawing

const FONT = "Helvetica, Arial, sans-serif";
const C = {
  bg: "#1c1c1e",
  bgStale: "#141414",
  text: "#f2f2f7",
  muted: "#8e8e93",
  track: "#3a3a3c",
  ok: "#34c759",
  low: "#ffd60a",
  veryLow: "#ff9f0a",
  empty: "#ff453a",
  idle: "#636366",
  emptyTrack: "#4a1f1d",
};

/** Percent text colour: red once a window is used up, so "out" stands out from "stale". */
function percentColor(left, stale) {
  if (stale) return C.muted;
  return left === 0 ? C.empty : C.text;
}

/** Bar colour for a percent-left value: green, then yellow at 30%, orange at 10%, red when gone. */
export function colorFor(left) {
  if (left === null) return C.idle;
  if (left <= 0) return C.empty;
  if (left <= 10) return C.veryLow;
  if (left <= 30) return C.low;
  return C.ok;
}

function esc(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function svg(body, stale) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144">
  <rect width="144" height="144" fill="${stale ? C.bgStale : C.bg}"/>
  ${body}
</svg>`;
}

/** The number and bar length to show: percent left, or percent used. Colours always follow percent left. */
function shownPercent(left, used) {
  return left !== null && used ? 100 - left : left;
}

function bar(x, y, width, height, left, stale, used) {
  const percent = shownPercent(left, used);
  const fill = percent === null ? 0 : Math.round((width * percent) / 100);
  const color = stale ? C.idle : colorFor(left);
  // Keep a sliver visible above 0% so "almost gone" never looks like "gone".
  const shown = percent !== null && percent > 0 ? Math.max(fill, height) : fill;
  const track = left === 0 && !stale ? C.emptyTrack : C.track;
  return `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${height / 2}" fill="${track}"/>` +
    (shown > 0 ? `<rect x="${x}" y="${y}" width="${shown}" height="${height}" rx="${height / 2}" fill="${color}"/>` : "");
}

function row(y0, label, window, now, stale, used) {
  const text = stale ? C.muted : C.text;
  const left = percentLeft(window);
  const reset = window ? formatCountdown(window.resetAt, now) : null;
  return `
  <text x="12" y="${y0 + 22}" font-family="${FONT}" font-size="22" font-weight="700" fill="${text}">${esc(label)}</text>
  <text x="132" y="${y0 + 22}" text-anchor="end" font-family="${FONT}" font-size="22" font-weight="700" fill="${percentColor(left, stale)}">${left === null ? "—" : `${shownPercent(left, used)}%`}</text>
  ${bar(12, y0 + 30, 120, 12, left, stale, used)}
  ${reset ? `<text x="12" y="${y0 + 58}" font-family="${FONT}" font-size="15" fill="${C.muted}">reset</text>
  <text x="132" y="${y0 + 58}" text-anchor="end" font-family="${FONT}" font-size="15" font-weight="700" fill="${C.muted}">${esc(reset)}</text>` : ""}`;
}

/**
 * Both windows, stacked like the Claude key: 5H on top, W (or M) below.
 * Rows sit close together, leaving ~12px at the bottom: text nearer the edge
 * is distorted by the Neo's key lens.
 * used: count up from 0% used instead of down from 100% left.
 */
export function renderBoth(usage, { now = new Date(), stale = false, used = false } = {}) {
  const long = longWindow(usage);
  return svg(
    `${row(5, "5H", usage.fiveHour, now, stale, used)}
  <line x1="12" y1="69.5" x2="132" y2="69.5" stroke="${C.track}" stroke-width="1"/>
  ${row(71, long.label, long.window, now, stale, used)}`,
    stale,
  );
}

/** One window, big. which: "5h" | "weekly". */
export function renderSingle(usage, which, { now = new Date(), stale = false, used = false } = {}) {
  const long = longWindow(usage);
  const [label, window] = which === "5h" ? ["5H", usage.fiveHour] : [long.label === "M" ? "MONTH" : "WEEK", long.window];
  const left = percentLeft(window);
  const reset = window ? formatCountdown(window.resetAt, now) : null;
  return svg(
    `<text x="72" y="26" text-anchor="middle" font-family="${FONT}" font-size="17" font-weight="700" fill="${C.muted}">KIMI ${label}</text>
  <text x="72" y="80" text-anchor="middle" font-family="${FONT}" font-size="46" font-weight="700" fill="${percentColor(left, stale)}">${left === null ? "—" : `${shownPercent(left, used)}%`}</text>
  ${bar(12, 92, 120, 14, left, stale, used)}
  ${reset ? `<text x="72" y="132" text-anchor="middle" font-family="${FONT}" font-size="17" font-weight="700" fill="${C.muted}">${esc(reset === "now" ? "resets now" : `in ${reset}`)}</text>` : ""}`,
    stale,
  );
}

/** A framed card with a few short lines, for setup and error states. tone: "info" | "warn" | "error". */
export function renderMessage(lines, tone = "info") {
  const accent = tone === "error" ? C.empty : tone === "warn" ? C.veryLow : C.idle;
  const top = 72 - (26 * (lines.length - 1)) / 2;
  const body = lines
    .map((line, i) => `<text x="72" y="${top + 26 * i + 8}" text-anchor="middle" font-family="${FONT}" font-size="21" font-weight="700" fill="${i === 0 ? C.muted : C.text}">${esc(line)}</text>`)
    .join("\n  ");
  return svg(`<rect x="6" y="6" width="132" height="132" rx="12" fill="none" stroke="${accent}" stroke-width="4"/>
  ${body}`);
}

export function toDataUrl(svgText) {
  return `data:image/svg+xml;base64,${Buffer.from(svgText, "utf8").toString("base64")}`;
}
