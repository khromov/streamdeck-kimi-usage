// node scripts/render.mjs <outdir>
// Writes the icon SVGs and a preview.html of every key state; scripts/build-images.sh
// turns them into the PNGs Stream Deck needs.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as kimi from "../com.khromov.kimi-usage.sdPlugin/bin/kimi.js";

const out = process.argv[2];
if (!out) throw new Error("usage: node scripts/render.mjs <outdir>");
mkdirSync(out, { recursive: true });

// Two rounded bars, the key's own motif. Monochrome for the sidebar/category list.
const glyph = (size, color) => `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 20 20">
  <rect x="2" y="4.5" width="16" height="4" rx="2" fill="none" stroke="${color}" stroke-width="1.3"/>
  <rect x="2" y="4.5" width="11" height="4" rx="2" fill="${color}"/>
  <rect x="2" y="11.5" width="16" height="4" rx="2" fill="none" stroke="${color}" stroke-width="1.3"/>
  <rect x="2" y="11.5" width="6" height="4" rx="2" fill="${color}"/>
</svg>`;

const pluginIcon = (size) => `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 144 144">
  <rect width="144" height="144" rx="28" fill="#1c1c1e"/>
  <text x="72" y="52" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="30" font-weight="700" fill="#f2f2f7">KIMI</text>
  <rect x="22" y="70" width="100" height="16" rx="8" fill="#3a3a3c"/>
  <rect x="22" y="70" width="72" height="16" rx="8" fill="#34c759"/>
  <rect x="22" y="98" width="100" height="16" rx="8" fill="#3a3a3c"/>
  <rect x="22" y="98" width="30" height="16" rx="8" fill="#ffd60a"/>
</svg>`;

const files = {
  "action.svg": glyph(20, "#d8d8d8"),
  "action@2x.svg": glyph(40, "#d8d8d8"),
  "category.svg": glyph(28, "#ffffff"),
  "category@2x.svg": glyph(56, "#ffffff"),
  "plugin.svg": pluginIcon(256),
  "plugin@2x.svg": pluginIcon(512),
  "key.svg": kimi.renderMessage(["Kimi", "Loading"]).replace('width="144" height="144"', 'width="72" height="72"'),
  "key@2x.svg": kimi.renderMessage(["Kimi", "Loading"]),
};
for (const [name, svg] of Object.entries(files)) writeFileSync(join(out, name), svg);

// Preview sheet: every state at device scale.
const now = new Date("2026-03-03T09:00:00Z");
const at = (min) => new Date(now.getTime() + min * 60_000).toISOString();
const usage = (r5, m5, r7, m7) => kimi.parseUsage({
  usages: { limit_5h: { used_ratio: r5, reset_time: at(m5) }, limit_7d: { used_ratio: r7, reset_time: at(m7) } },
});
const healthy = usage(0.27, 137, 0.6, 6 * 1440 + 130);
const tight = usage(0.82, 44, 0.93, 2 * 1440 + 300);
const empty = usage(1, 12, 0.995, 1440 + 61);
const monthly = kimi.parseUsage({ usages: { limit_5h: { used_ratio: 0.05, reset_time: at(290) }, limit_month_total: { used_ratio: 0.41, reset_time: at(17 * 1440) } } });
const tiles = [
  ["both", kimi.renderBoth(healthy, { now })],
  ["both, low", kimi.renderBoth(tight, { now })],
  ["both, out", kimi.renderBoth(empty, { now })],
  ["both, stale", kimi.renderBoth(healthy, { now, stale: true })],
  ["monthly plan", kimi.renderBoth(monthly, { now })],
  ["5h only", kimi.renderSingle(healthy, "5h", { now })],
  ["weekly only", kimi.renderSingle(tight, "weekly", { now })],
  ["5h only, out", kimi.renderSingle(empty, "5h", { now })],
  ["both, used", kimi.renderBoth(healthy, { now, used: true })],
  ["both, out, used", kimi.renderBoth(empty, { now, used: true })],
  ["5h only, used", kimi.renderSingle(healthy, "5h", { now, used: true })],
  ["weekly only, used", kimi.renderSingle(tight, "weekly", { now, used: true })],
  ["no key", kimi.renderMessage(["Kimi", "Set", "API key"], "warn")],
  ["bad key", kimi.renderMessage(["Kimi", "Bad", "API key"], "error")],
  ["offline", kimi.renderMessage(["Kimi", "Offline"], "warn")],
  ["loading", kimi.renderMessage(["Kimi", "Loading"])],
];
writeFileSync(join(out, "preview.html"), `<!doctype html><html><body style="margin:0;padding:16px;background:#000;font:13px Helvetica;color:#aaa;display:grid;grid-template-columns:repeat(4,160px);gap:16px">
${tiles.map(([label, svg]) => `<div><img width="144" height="144" style="border-radius:14px;display:block" src="${kimi.toDataUrl(svg)}"><div style="margin-top:4px">${label}</div></div>`).join("\n")}
</body></html>`);
console.log(`wrote ${Object.keys(files).length} icons and preview.html to ${out}`);

// README screenshots: a row of keys, and the settings panel with sample data.
const plan = (r5, m5, rLong, mLong, long = "limit_7d") => kimi.parseUsage({
  usages: { limit_5h: { used_ratio: r5, reset_time: at(m5) }, [long]: { used_ratio: rLong, reset_time: at(mLong) } },
});
const shots = [
  ["5-hour + weekly", kimi.renderBoth(plan(0.27, 137, 0.6, 6 * 1440 + 130), { now })],
  ["5-hour + monthly", kimi.renderBoth(plan(0.17, 284, 0.01, 31 * 1440 + 20, "limit_month_total"), { now })],
  ["running low", kimi.renderSingle(plan(0.82, 44, 0.3, 3 * 1440), "5h", { now })],
  ["used up", kimi.renderBoth(plan(1, 12, 0.93, 2 * 1440 + 300), { now })],
];
writeFileSync(join(out, "keys.html"), `<!doctype html><html><body style="margin:0;background:transparent">
<div style="display:inline-flex;gap:22px;padding:22px 22px 14px;background:#0b0b0c;border-radius:22px;font:600 13px -apple-system,Helvetica,sans-serif;color:#8e8e93">
${shots.map(([label, svg]) => `<div style="text-align:center"><img width="144" height="144" style="display:block;border-radius:16px;box-shadow:0 0 0 2px #26262a" src="${kimi.toDataUrl(svg)}"><div style="margin-top:8px">${label}</div></div>`).join("\n")}
</div></body></html>`);

const panel = readFileSync(new URL("../com.khromov.kimi-usage.sdPlugin/ui/settings.html", import.meta.url), "utf8").replace("</head>", `<style>html{background:#2d2d2d}body{width:356px;padding:12px 12px 12px 0}</style></head>`).replace("</body>", `<script>
  globals = { source: "kimi-code", region: "auto", refreshMinutes: 2 }; globalsLoaded = true;
  settings = { window: "both" }; fill();
  showStatus({ tone: "ok", text: "5h: 73% left, resets in 2h 17m\\nWeekly: 40% left, resets in 6d 2h", via: "Kimi Code login · Global (api.kimi.ai)", updated: "14:05" });
</script></body>`);
writeFileSync(join(out, "settings.html"), panel);
