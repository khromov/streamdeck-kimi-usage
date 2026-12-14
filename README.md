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

Drag **Kimi Usage** onto a key. That's it if you use pi with
[pi-provider-kimi-code](https://github.com/Leechael/pi-provider-kimi-code)
and have run `/login kimi-coding`: the plugin borrows that login, and the
region follows pi's (`~/.pi/providers/kimi-coding/config.json`).

Otherwise paste a Kimi Code API key (Kimi Code Console → API Keys) into
**API key**. Region **Auto-detect** then tries kimi.ai (global) first, then
kimi.com (mainland China); a key only works on the side it was created on.
Settings are shared by every Kimi key.

### Sharing pi's login

Kimi rotates refresh tokens, so the plugin behaves like one more pi process
(`bin/pi-login.js`, mirroring pi-provider-kimi-code):

- It uses whichever stored access token is still valid, from `~/.pi/agent/auth.json`
  or the shared `~/.kimi-code/credentials/kimi-code.json`. No lock, no writes.
- Only when all of them have expired does it take pi's locks (`auth.json.lock`,
  then `~/.kimi-code/oauth/kimi-code.lock`, proper-lockfile style), re-read, refresh
  once, and write the new pair to both files, leaving every other entry in
  `auth.json` as it was.
- If Kimi refuses the login, the key says so ("Login expired" means run
  `/login kimi-coding` in pi); it never retries in a loop.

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
