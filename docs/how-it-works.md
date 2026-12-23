# How it works

## Logins

The key's **Login** setting picks where the login comes from:

- **Kimi Code CLI**: the official CLI's login (`kimi login`). Region follows that login.
- **pi**: pi's Kimi login ([pi-provider-kimi-code](https://github.com/Leechael/pi-provider-kimi-code),
  `/login kimi-coding`). Region follows `~/.pi/providers/kimi-coding/config.json`.
- **API key**: a Kimi Code API key (Kimi Code Console → API Keys). **Region** applies only here:
  Auto-detect tries kimi.ai (global) first, then kimi.com (mainland China).

**Show** and **Bars** are set per key; the other settings are shared by every Kimi key.
Bars show what is left by default, or what is used if you pick **Quota used**. Either way
they are green, yellow at 30% left, orange at 10% left, red when used up. Grey numbers mean the last check failed and you are
looking at the last good data. It checks every 2 minutes (1–10, configurable), after
the Mac wakes, right after a window resets, and when you press the key.

## Borrowed logins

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
scripts/build-images.sh                # PNG icons and README screenshots (needs Chrome)
ln -s "$PWD/com.khromov.kimi-usage.sdPlugin" \
  ~/Library/Application\ Support/com.elgato.StreamDeck/Plugins/   # install (restart Stream Deck)
```
