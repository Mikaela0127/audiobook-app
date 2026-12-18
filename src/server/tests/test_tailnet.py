"""Bind-address checks: only Tailscale's 100.64.0.0/10 IPv4 range is accepted."""

import pytest

from audiobook.tailnet import Identity, TailnetError, fetch_cert, identity_from_status, is_tailnet_ipv4


@pytest.mark.parametrize("ip", ["100.64.0.1", "100.101.102.103", "100.127.255.254"])
def test_tailnet_addresses(ip):
    assert is_tailnet_ipv4(ip)


@pytest.mark.parametrize(
    "ip", ["0.0.0.0", "127.0.0.1", "192.168.1.10", "100.63.255.255", "100.128.0.1", "fd7a:115c:a1e0::1", "x"]
)
def test_other_addresses(ip):
    assert not is_tailnet_ipv4(ip)


def test_identity_picks_v4_and_strips_dot():
    me = identity_from_status(
        {
            "BackendState": "Running",
            "Self": {"TailscaleIPs": ["fd7a:115c:a1e0::1", "100.100.1.2"], "DNSName": "Box.tail.ts.net."},
            "CertDomains": ["box.tail.ts.net"],
        }
    )
    assert (me.ip, me.dns_name, me.cert_domains) == ("100.100.1.2", "box.tail.ts.net", ("box.tail.ts.net",))


def test_identity_without_tailnet_ip_fails():
    with pytest.raises(TailnetError):
        identity_from_status({"BackendState": "Running", "Self": {"TailscaleIPs": ["192.168.1.2"], "DNSName": "a.b."}})


def test_identity_requires_running_backend():
    with pytest.raises(TailnetError):
        identity_from_status({"BackendState": "Stopped", "Self": {"TailscaleIPs": ["100.100.1.2"], "DNSName": "a.b."}})


@pytest.mark.parametrize("name", ["*.ts.net", "a:b.ts.net", "-x.ts.net", "a..b", "nodot", "a/b.ts.net"])
def test_identity_rejects_odd_dns_names(name):
    with pytest.raises(TailnetError):
        identity_from_status({"BackendState": "Running", "Self": {"TailscaleIPs": ["100.100.1.2"], "DNSName": name}})


def test_fetch_cert_requires_cert_domain(tmp_path):
    with pytest.raises(TailnetError, match="HTTPS certificates"):
        fetch_cert(Identity("100.100.1.2", "box.tail.ts.net", ()), tmp_path)
