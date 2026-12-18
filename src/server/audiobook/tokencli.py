"""Create or show the access token as a pairing QR code. Run it at the laptop itself.

    uv run audiobook-token new            # create and store a token, show the QR code
    uv run audiobook-token new --replace  # replace it (paired phones must pair again)
    uv run audiobook-token show           # show the QR code for the stored token

Must run in the user's own desktop session: Windows Credential Manager is not
available from an SSH session that logged in with a key. The token goes into the
URL fragment (#pair=...), which browsers never send to the server.
"""

from __future__ import annotations

import argparse
import io
import sys

from . import auth, tailnet
from .serve import port_from_env


def pairing_url(dns_name: str, port: int, token: str) -> str:
    return f"https://{dns_name}:{port}/#pair={token}"


def _show(url: str) -> None:
    import qrcode

    qr = qrcode.QRCode(border=2, error_correction=qrcode.constants.ERROR_CORRECT_M)
    qr.add_data(url)
    qr.make(fit=True)
    out = io.StringIO()
    qr.print_ascii(out=out, invert=True)
    if sys.platform == "win32":
        sys.stdout.reconfigure(encoding="utf-8")
    print(out.getvalue())
    print("Scan this with the phone's own camera app (not a third-party QR app, which may")
    print("keep the link in its history) and open the link in the browser.")
    print("Then close this window: the code is the key to the server.")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="audiobook-token")
    sub = parser.add_subparsers(dest="cmd", required=True)
    new = sub.add_parser("new", help="create and store a new token")
    new.add_argument("--replace", action="store_true", help="replace an existing token")
    sub.add_parser("show", help="show the pairing QR code for the stored token")
    args = parser.parse_args(argv)

    existing = auth.load_token()
    if args.cmd == "new":
        if existing and not args.replace:
            print("A token already exists. Use `show`, or `new --replace` to replace it.")
            return 1
        token = auth.new_token()
        auth.store_token(token)
        if auth.load_token() != token:
            print("The token could not be stored in the keyring.")
            return 1
        print("New token stored. Restart the server so it picks up the new token.")
    else:
        if not existing:
            print("No token yet. Run `audiobook-token new`.")
            return 1
        token = existing

    me = tailnet.identity()
    port = port_from_env()
    _show(pairing_url(me.dns_name, port, token))
    return 0


if __name__ == "__main__":
    sys.exit(main())
