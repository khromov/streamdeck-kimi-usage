# Kimi Usage for Stream Deck

A Stream Deck key that shows how much of your **Kimi Code** quota is left:
the rolling 5-hour window and the weekly one (or monthly, on plans that have
that instead).

![Key states](docs/preview.png)

- **5-hour + weekly** on one key, or one window per key, big.
- Bars show what is **left**: green, yellow at 30%, orange at 10%, red when used up.
- The countdown is the time until that window resets.
- Grey numbers mean the last check failed and you are looking at the last good data.
- Press the key to check now. Otherwise it checks every 2 minutes (1–10, configurable),
  after the Mac wakes, and right after a window resets.

## Setup

Drag **Kimi Usage** onto a key and pick where its login comes from (**Login**):

- **Kimi Code CLI** — the official CLI's login (`kimi login`). Region follows that login.
- **pi** — pi's Kimi login ([pi-provider-kimi-code](https://github.com/Leechael/pi-provider-kimi-code),
  `/login kimi-coding`). Region follows `~/.pi/providers/kimi-coding/config.json`.
- **API key** — a Kimi Code API key (Kimi Code Console → API Keys). **Region** applies only here:
  Auto-detect tries kimi.ai (global) first, then kimi.com (mainland China).

Settings are shared by every Kimi key.

### Borrowed logins

Kimi rotates refresh tokens, so the plugin behaves like one more process of the
program that owns the login (`bin/login.js`, checked against pi-provider-kimi-code
and kimi-code 2.10):

- It uses a stored access token that is still valid. No lock, no writes.
- Only when all of them have expired does it take the owner's locks (pi's
  `auth.json.lock`, then `~/.kimi-code/oauth/<name>.lock`; proper-lockfile's
  mkdir/mtime scheme, including its "lock taken over" check), re-read, refresh once,
  and write the new pair to every store that held the old one. Other entries in
  `auth.json` are left alone; pi's file is only written while holding pi's lock.
- If a save fails, the pair stays in memory and is saved on the next check, unless
  that store has moved on to a newer login.
- A refresh token a login server refused is never sent to it again; the key then
  says "Login expired" (`/login kimi-coding` in pi, or `kimi login`).
- Quitting Stream Deck mid-refresh waits for the new pair to be saved.

Paths are the defaults (`~/.pi/agent`, `~/.kimi-code`): Stream Deck does not see
`PI_CODING_AGENT_DIR` / `KIMI_CODE_HOME` set in a shell profile.

## How it works

`GET https://api.kimi.ai/coding/v1/usages` (or `api.kimi.com`) with
`Authorization: Bearer <key>`. Two response shapes are understood:

- current: `usages.limit_5h` / `limit_7d` / `limit_month_total`, each
  `{ used_ratio: 0..1, reset_time }`
- legacy: `usage` (weekly) and `limits[]` with a `window` of 300 minutes
  (5-hour), each `{ limit, remaining, resetTime }`

No dependencies and no build step: Stream Deck's bundled Node 24 has `fetch`
and `WebSocket`, and `bin/plugin.js` speaks the plugin protocol directly.
`bin/kimi.js` holds the fetching, parsing and SVG drawing.

The log is at `com.khromov.kimi-usage.sdPlugin/logs/kimi-usage.log` (the API key is never logged).

## Development

```sh
node --test test/                      # unit tests
scripts/build-images.sh docs/preview.png   # PNG icons + preview sheet (needs Chrome)
ln -s "$PWD/com.khromov.kimi-usage.sdPlugin" \
  ~/Library/Application\ Support/com.elgato.StreamDeck/Plugins/   # install (restart Stream Deck)
```
