# Learn app

A phone app (PWA) for the `/course`, `/teach` and `/explain` skills. TimServer runs Claude and reads/writes the Obsidian vault; the phone shows lessons, quizzes and progress.

First set up the vault and skills: see [OBSIDIAN.md](OBSIDIAN.md).

## Start it (one time)

```bash
# 1. Run the server permanently (starts on boot)
mkdir -p ~/.config/systemd/user
cp ~/learn-app/learn-app.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now learn-app

# 2. Give it HTTPS inside your tailnet (needed to install it as an app). Tailnet only, not public.
tailscale serve --bg 8787        # may need: sudo tailscale set --operator=$USER
tailscale serve status           # shows the https://timserver.<tailnet>.ts.net address

# 3. The token (one time on the phone)
cat ~/learn-app/data/token
```

On the phone (Tailscale on): open `https://timserver.<tailnet>.ts.net/?token=<token>` in Chrome, then ⋮ → **Install app**.

## Change the look

- `public/theme.css`: all colours, fonts and sizes are variables at the top.
- Or in the app: ⚙️ → Custom CSS (saved to `data/custom.css`, loaded after theme.css).

## What it tracks (`data/tracker.json`)

- **Usage:** minutes per subject per day (time between your actions, idle gaps capped at 5 min), streak.
- **Time since done:** days since each topic was last studied (quiz results + Progress.md date).
- **Usefulness 0–100:** how useful studying a topic is *right now*: review overdue, low accuracy, wrong-while-sure answers, weak spots, open re-reads, and how basic it is (earlier in the plan = more later topics build on it). The reasons are shown under each topic.
- **Re-read basics:** when you miss a topic twice in a row, or Claude sees that a more basic topic is the real gap, a card links you to that topic's note in the vault.

## Safety

- API calls need the token. The server listens on 127.0.0.1 only; tailscale serve exposes it to your own devices.
- Claude can only touch the vault, and can only create new notes or edit files in `Lessons/` and `Explanations/`. Existing notes are read-only.
- Uses the Claude login on this machine (`~/.claude`). Set `ANTHROPIC_API_KEY` in the service file to use an API key instead. `MODEL=...` picks a model.

## Dev

`node server.js` (PORT, HOST, VAULT, APP_TOKEN, MODEL env vars) · `node --test` for the tracker tests.
