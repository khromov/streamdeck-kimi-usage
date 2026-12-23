# Kimi Usage for Stream Deck

See how much of your [Kimi Code](https://www.kimi.com/code/docs/en/) quota is left, right on a Stream Deck key: the 5-hour window and the weekly (or monthly) one, with a countdown to each reset.

![Kimi Usage keys](docs/keys.png)

If you already use Kimi Code there's nothing to set up: the key borrows the login of the official Kimi Code CLI, or of [pi](https://github.com/Leechael/pi-provider-kimi-code). You can also paste a Kimi Code API key. Press the key to check right away.

## Install

You need macOS and a recent Stream Deck app (the plugin runs on its built-in Node 24; tested on 7.6 with a Stream Deck Neo).

```sh
git clone https://github.com/khromov/streamdeck-kimi-usage.git
ln -s "$PWD/streamdeck-kimi-usage/com.khromov.kimi-usage.sdPlugin" \
  ~/Library/Application\ Support/com.elgato.StreamDeck/Plugins/
```

Restart Stream Deck, drag **Kimi Usage** onto a key, and pick where the login comes from:

![Kimi Usage settings](docs/settings.png)

To uninstall, delete the link from the Plugins folder and restart Stream Deck.

## Good to know

- Bars count down from 100% left. To count up from 0% used instead, set **Bars** to **Quota used** in the key's settings.
- With a Kimi Code CLI or pi login, the key renews that login when it expires, the same way those tools do, so they stay signed in. Details in [docs/how-it-works.md](docs/how-it-works.md).
- Not affiliated with Moonshot AI or Elgato.
