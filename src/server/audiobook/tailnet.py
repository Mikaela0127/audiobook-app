"""What this machine is on the tailnet: its 100.x address, its MagicDNS name, its cert."""

from __future__ import annotations

import ipaddress
import json
import os
import re
import shutil
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

# Tailscale assigns IPv4 addresses from the CGNAT range 100.64.0.0/10.
TAILNET_V4 = ipaddress.ip_network("100.64.0.0/10")
_WINDOWS_EXE = Path(r"C:\Program Files\Tailscale\tailscale.exe")
# A MagicDNS name such as laptop.tail1234.ts.net: lowercase labels only, so it is
# safe as a file name, as a CLI argument and as a TrustedHost entry (no * or :).
_DNS_NAME_RE = re.compile(r"\A[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+\Z")


class TailnetError(RuntimeError):
    pass


@dataclass(frozen=True)
class Identity:
    ip: str
    dns_name: str  # e.g. laptop.tail1234.ts.net, without the trailing dot
    cert_domains: tuple[str, ...]


def tailscale_exe() -> str:
    # On Windows, use the installed path first: shutil.which also searches the
    # current directory.
    if sys.platform == "win32" and _WINDOWS_EXE.exists():
        return str(_WINDOWS_EXE)
    found = shutil.which("tailscale")
    if found:
        return found
    raise TailnetError("tailscale CLI not found")


def _run(args: list[str], timeout: float) -> subprocess.CompletedProcess:
    flags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0  # pythonw: no flashing console
    try:
        return subprocess.run(
            [tailscale_exe(), *args],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            creationflags=flags,
            stdin=subprocess.DEVNULL,
        )
    except (subprocess.TimeoutExpired, OSError) as exc:
        raise TailnetError(f"tailscale {args[0]} did not run: {exc}") from exc


def is_tailnet_ipv4(address: str) -> bool:
    try:
        ip = ipaddress.ip_address(address)
    except ValueError:
        return False
    return ip.version == 4 and ip in TAILNET_V4


def identity_from_status(status: dict) -> Identity:
    if status.get("BackendState") != "Running":
        raise TailnetError(f"Tailscale is not running (state {status.get('BackendState')!r})")
    self_node = status.get("Self") or {}
    v4 = [a for a in self_node.get("TailscaleIPs") or [] if is_tailnet_ipv4(a)]
    if not v4:
        raise TailnetError("this machine has no Tailscale IPv4 address (is Tailscale up?)")
    dns_name = (self_node.get("DNSName") or "").rstrip(".").lower()
    if not dns_name:
        raise TailnetError("no MagicDNS name for this machine (is MagicDNS enabled?)")
    if not _DNS_NAME_RE.fullmatch(dns_name):
        raise TailnetError(f"unexpected MagicDNS name {dns_name!r}")
    domains = tuple(d.rstrip(".").lower() for d in status.get("CertDomains") or ())
    return Identity(v4[0], dns_name, domains)


def identity() -> Identity:
    proc = _run(["status", "--json"], timeout=20)
    if proc.returncode != 0:
        raise TailnetError(f"tailscale status failed: {proc.stderr.strip()[:300]}")
    try:
        status = json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        raise TailnetError(f"tailscale status gave no JSON: {exc}") from exc
    return identity_from_status(status)


def fetch_cert(me: Identity, tls_dir: Path) -> tuple[Path, Path]:
    """Run `tailscale cert` (renews only when needed) and return (cert, key) paths."""
    dns_name = me.dns_name
    if not _DNS_NAME_RE.fullmatch(dns_name):
        raise TailnetError(f"unexpected DNS name {dns_name!r}")
    if dns_name not in me.cert_domains:
        raise TailnetError(
            "HTTPS certificates are not enabled for this tailnet "
            "(Tailscale admin console > DNS > HTTPS Certificates)"
        )
    tls_dir.mkdir(parents=True, exist_ok=True)
    cert = tls_dir / f"{dns_name}.crt"
    key = tls_dir / f"{dns_name}.key"
    proc = _run(
        ["cert", "--cert-file", str(cert), "--key-file", str(key), dns_name], timeout=180
    )
    if proc.returncode != 0:
        raise TailnetError(
            "tailscale cert failed (are HTTPS certificates enabled in the admin console?): "
            + proc.stderr.strip()[:500]
        )
    if os.name != "nt":
        key.chmod(0o600)
    return cert, key
