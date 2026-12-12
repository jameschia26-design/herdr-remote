# Tailnet access

Watch and drive herdr on your own machines from your phone, with no public URL, no Cloudflare
account and no tunnel. Tailscale replaces both the tunnel and the TLS certificate.

```
        phone (Tailscale app)                Android/iOS browser
                 │                                    │
        tailnet 100.x / *.ts.net  ────────────────────┘
                 │
    ┌────────────┴─────────────┐
    │  relay  (one machine)    │   https://<host>.<tailnet>.ts.net:8375  ← TLS, token
    │  127.0.0.1:8375  ws://   │   ← loopback only: TUI, Telegram bot, Herdi.app
    └────┬─────────────────────┘
         │ herdr CLI               │ ssh
    ┌────┴────┐              ┌────┴─────┐
    │ machine │              │ machine  │
    │    A    │              │    B     │
    └─────────┘              └──────────┘
```

One relay watches both machines. A is polled locally through the `herdr` binary; B is polled over
SSH by `HERDR_REMOTES`. Both appear in one agent list, each pane tagged with its host.

## Why a second listener instead of `tailscale serve`

`tailscale serve` would work and gives you HTTPS for free, but it writes a reverse-proxy config on
that machine — port 443 and 8443 are often already taken by another service on a busy tailnet — and
its WebSocket proxying has an open issue where connections drop every 10–40 seconds
([tailscale#18827](https://github.com/tailscale/tailscale/issues/18827)). The relay instead speaks
TLS itself, using a certificate `tailscale cert` fetches for the machine's own `ts.net` name:

- loopback listener stays plaintext, so local clients keep using `ws://127.0.0.1:8375`
- tailnet listener is HTTPS on the Tailscale IP, with a certificate every tailnet device already trusts
- a browser on that origin is a **secure context**, which is what the service worker and the Push API
  require: installable PWA, notifications with the tab closed

## One-time tailnet setup

1. Admin console → **DNS**: enable **MagicDNS** and **HTTPS Certificates**.
2. Install the Tailscale app on the phone and sign in to the same tailnet.
3. Each machine runs Tailscale and has `tailscale` on `PATH`.

Check the certificate is available before anything else:

```bash
tailscale cert "$(tailscale status --json | python3 -c 'import json,sys;print(json.load(sys.stdin)["Self"]["DNSName"].rstrip("."))')"
```

It should print two filenames. If it says HTTPS is not enabled, go back to step 1.

## Run it

Linux / macOS:

```bash
cd herdr-remote
./relay/tailnet.sh
```

Windows:

```powershell
cd herdr-remote
.\relay\tailnet.ps1
```

Either one prints two addresses:

```
Certificate: james-pchome.tailnet.ts.net
Generated a relay token (saved to ~/.config/herdr-remote/secrets.env)
Generated web-push keys (saved to ~/.config/herdr-remote/secrets.env)

Phone / browser:  https://james-pchome.tailnet.ts.net:8375/?token=6f3d…a1
Local clients:    ws://127.0.0.1:8375
```

The token is generated once and then read from `secrets.env`, so it survives restarts. Open the
`https://…?token=…` address on the phone: the page plants an HttpOnly cookie and the token stays out
of the address bar from then on.

Both launchers also print that address as a QR below it — point the phone camera at the terminal
instead of typing 64 hex characters. It only appears on an interactive console, never in a log. The
QR does contain the token, so it is exactly as sensitive as the line above it; regenerate by
deleting `HERDR_RELAY_TOKEN` from `secrets.env` and restarting. In Chrome use **Add to Home screen**; in Safari **Share → Add to
Home Screen**. Grant notifications when asked — that is the point of HTTPS here.

## Watching a second machine

On the relay machine, confirm a passwordless SSH login first. `HERDR_REMOTES` runs
`ssh <target> herdr …` with `BatchMode=yes`, so an interactive prompt means it silently fails:

```bash
ssh-keygen -t ed25519 -N ''            # if you have no key yet
ssh-copy-id james-pc25                 # once; use the tailnet name, not a public address
ssh james-pc25 herdr pane list | head  # must answer without a prompt
```

Then start the relay with the target named:

```bash
HERDR_REMOTES=james-pc25 ./relay/tailnet.sh
```

Keep `user@` out of the target unless the usernames differ — whatever you write is what the agent
list shows as the host badge. Several hosts: `HERDR_REMOTES=pc25,pc26`.

To persist it, add the line to `~/.config/herdr-remote/config.env`:

```
HERDR_REMOTES=james-pc25
```

That file is read by both `start.sh` and `tailnet.sh`. `herdr` must be on the remote machine's
`PATH`; otherwise set `HERDR_REMOTE_BIN=/full/path/to/herdr`.

### If SSH to the other machine is not an option

Run a relay on **each** machine (`./relay/tailnet.sh` on both) and save both addresses in the web
app: **Settings → Save this session**. Each machine's QR pairs the phone to that machine. The agent list then shows one machine at a time, switchable
from the session picker. Slower to scan, but no SSH keys and no shared trust.

## What is exposed, and to whom

- The TLS listener binds the **Tailscale IP**, never `0.0.0.0`. It is reachable from the tailnet and
  from nowhere else, which also means: anyone on your tailnet who has the token can type into your
  agents. Treat it like an SSH key, not like a bookmark.
- The token is mandatory for the TLS listener; the relay refuses to start without one.
- The certificate and key live in `~/.config/herdr-remote/certs/` (key mode `0600`).
- Do **not** point `tailscale funnel` at this port. Funnel is the public internet; the tailnet is
  not, and that difference is the whole security model here.

## Certificate renewal

`tailscale cert` is idempotent and instant while the cached certificate is valid, and it renews as
expiry approaches — the scripts simply call it on every start. A relay left running for longer than
the certificate's ~90 days will start failing TLS handshakes; restart it to pick up the fresh
certificate. A restarted service does this for free.

## Troubleshooting

| Symptom | Cause |
|---|---|
| `401 Unauthorized` in the browser | Token missing or wrong: reopen the `…?token=…` address |
| `403 Untrusted WebSocket origin` | Token not set on the relay — it short-circuits the origin check |
| `certificate is not trusted` | Tailnet HTTPS not enabled, or a stale certificate: rerun the script |
| Phone page loads, agents blank | Relay up but `herdr` missing on `PATH` for that user (`HERDR_BIN`) |
| Second machine's panes missing | `ssh <target> herdr pane list` prompts or fails — fix the key first |
| `Address already in use` | Another relay on 8375: set `HERDR_RELAY_PORT` (and `HERDR_TLS_PORT`) |

Logs for a managed install live in `~/.config/herdr-remote/logs/`.
