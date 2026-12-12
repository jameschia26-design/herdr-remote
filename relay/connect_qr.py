#!/usr/bin/env python3
# /// script
# requires-python = ">=3.10"
# dependencies = ["qrcode"]
# ///
"""Print any short string as a terminal QR -- the connect link, or an SSH public key.

    uv run relay/connect_qr.py "https://host.tailnet.ts.net:8375/?token=..."
    uv run relay/connect_qr.py "$(cat ~/.ssh/id_ed25519.pub)"

Scanning cannot install a key into a remote `authorized_keys`; that needs a write on the target, so
a key QR is only good for carrying the text somewhere you can paste it. The connect link is the
case that matters here.

The link carries the relay token, which is shell-adjacent access to the machine running herdr:
anyone who can read this terminal, the scrollback, or a screenshot of it has it too. That is the
same exposure as the printed URL it replaces -- pairing is the one moment the secret has to travel
-- and the relay answers 401 for anything else, so the cost of losing it is one regenerated line
in secrets.env.
"""
import sys

import qrcode

if len(sys.argv) != 2:
    raise SystemExit('usage: connect_qr.py "<connect url>"')

# Error correction M and a one-module quiet zone: the URL is ~110 characters, so M keeps the
# code small enough to scan off a laptop screen while tolerating a thumb over a corner.
# Windows consoles still default to cp1252, where the half-block glyphs do not exist. Nothing else
# here touches encoding, so this is the whole fix -- and a POSIX terminal is already UTF-8.
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

qr = qrcode.QRCode(border=1)
qr.add_data(sys.argv[1])
qr.make()
qr.print_ascii(invert=True)
