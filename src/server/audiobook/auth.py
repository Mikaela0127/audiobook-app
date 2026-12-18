"""Access token: kept in Windows Credential Manager, held by the phone as a cookie.

Tailnet membership is the main gate; the token keeps other tailnet devices out by
accident. The phone pairs once (POST /api/pair with the token from the QR code) and
then sends the token back in a `__Host-` cookie: Secure, HttpOnly, SameSite=Strict,
host-only, path /.
"""

from __future__ import annotations

import hmac
import secrets

KEYRING_SERVICE = "audiobook-app"
KEYRING_USER = "access-token"
COOKIE_NAME = "__Host-ab_token"
COOKIE_MAX_AGE = 400 * 24 * 3600  # browsers cap cookie lifetime at 400 days
TOKEN_BYTES = 32
MIN_TOKEN_CHARS = 32


def new_token() -> str:
    return secrets.token_urlsafe(TOKEN_BYTES)


def load_token() -> str | None:
    """Read the token from the OS keyring. Raises if the keyring is unreachable."""
    import keyring

    return keyring.get_password(KEYRING_SERVICE, KEYRING_USER)


def store_token(token: str) -> None:
    import keyring

    keyring.set_password(KEYRING_SERVICE, KEYRING_USER, token)


def token_matches(expected: str, given: str | None) -> bool:
    if not given or not isinstance(given, str) or not given.isascii():
        return False
    return hmac.compare_digest(expected.encode("utf-8"), given.encode("utf-8"))
