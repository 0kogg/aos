#!/usr/bin/env python3
"""Publish Aurora service hostnames on the existing `nuc` Cloudflare Tunnel.

Idempotent: reads the tunnel's current ingress rules, appends the missing
hostnames before the catch-all rule, and creates the proxied CNAMEs that point
at the tunnel (same thing the Zero Trust dashboard does when you add a public
hostname by hand).

Usage:
    CF_API_TOKEN=... CF_ACCOUNT_ID=... CF_TUNNEL_ID=... AURORA_DOMAIN=example.com \
        python3 cloudflare-hostnames.py [--dry-run]

Token needs:
    Account  -> Cloudflare Tunnel -> Edit
    Zone     -> DNS               -> Edit   (for the zone(s) in HOSTNAMES)

No credentials are stored in this repo; pass them via the environment.
"""

import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

ACCOUNT_ID = os.environ.get("CF_ACCOUNT_ID", "").strip()
TUNNEL_ID = os.environ.get("CF_TUNNEL_ID", "").strip()
DOMAIN = os.environ.get("AURORA_DOMAIN", "").strip()
TUNNEL_TARGET = f"{TUNNEL_ID}.cfargotunnel.com" if TUNNEL_ID else ""

# (public hostname, service running on the NUC host network)
def hostnames():
    return [
        (f"msg.{DOMAIN}", "http://127.0.0.1:8082"),    # ams-ws
        (f"media.{DOMAIN}", "http://127.0.0.1:8083"),  # ams-media
        (f"mls.{DOMAIN}", "http://127.0.0.1:8084"),    # ams-mls
        (f"sync.{DOMAIN}", "http://127.0.0.1:8085"),   # asy-sync
    ]

API = "https://api.cloudflare.com/client/v4"
DRY_RUN = "--dry-run" in sys.argv


def token():
    value = os.environ.get("CF_API_TOKEN", "").strip()
    if not value:
        sys.exit("CF_API_TOKEN is not set")
    return value


def call(method, path, body=None):
    url = API + path
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("Authorization", "Bearer " + token())
    req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            payload = json.loads(resp.read() or b"{}")
    except urllib.error.HTTPError as err:
        payload = json.loads(err.read() or b"{}")
        raise SystemExit(f"{method} {path} -> {err.code}: {json.dumps(payload)}")
    if not payload.get("success", True):
        raise SystemExit(f"{method} {path} failed: {json.dumps(payload.get('errors'))}")
    return payload.get("result")


def zone_id(name):
    result = call("GET", "/zones?name=" + urllib.parse.quote(name))
    if not result:
        sys.exit(f"zone {name} not found in this account")
    return result[0]["id"]


def ensure_dns(zone, hostname):
    existing = call(
        "GET", f"/zones/{zone}/dns_records?name=" + urllib.parse.quote(hostname)
    )
    for record in existing or []:
        if record["type"] == "CNAME" and record["content"] == TUNNEL_TARGET:
            return "dns already ok"
    if DRY_RUN:
        return "dns would be created"
    if existing:
        record = existing[0]
        call(
            "PATCH",
            f"/zones/{zone}/dns_records/{record['id']}",
            {
                "type": "CNAME",
                "name": hostname,
                "content": TUNNEL_TARGET,
                "proxied": True,
            },
        )
        return "dns updated"
    call(
        "POST",
        f"/zones/{zone}/dns_records",
        {
            "type": "CNAME",
            "name": hostname,
            "content": TUNNEL_TARGET,
            "proxied": True,
        },
    )
    return "dns created"


def main():
    if not ACCOUNT_ID:
        sys.exit("CF_ACCOUNT_ID is not set")
    if not TUNNEL_ID:
        sys.exit("CF_TUNNEL_ID is not set")
    if not DOMAIN:
        sys.exit("AURORA_DOMAIN is not set")
    entries = hostnames()
    config = call("GET", f"/accounts/{ACCOUNT_ID}/cfd_tunnel/{TUNNEL_ID}/configurations")
    ingress = list((config or {}).get("config", {}).get("ingress") or [])

    # Cloudflare requires a catch-all as the last rule.
    if not ingress or ingress[-1].get("hostname"):
        ingress.append({"service": "http_status:404"})

    added = 0
    for hostname, service in entries:
        if any(rule.get("hostname") == hostname for rule in ingress):
            print(f"ingress {hostname:<20} already present")
            continue
        ingress.insert(len(ingress) - 1, {"hostname": hostname, "service": service})
        added += 1
        print(f"ingress {hostname:<20} -> {service}")

    if added:
        if DRY_RUN:
            print(f"would update tunnel ingress (+{added})")
        else:
            call(
                "PUT",
                f"/accounts/{ACCOUNT_ID}/cfd_tunnel/{TUNNEL_ID}/configurations",
                {"config": {"ingress": ingress}},
            )
            print(f"tunnel ingress updated (+{added})")
    else:
        print("tunnel ingress unchanged")

    zones = {}
    for hostname, _ in entries:
        zone_name = ".".join(hostname.split(".")[-2:])
        if zone_name not in zones:
            zones[zone_name] = zone_id(zone_name)
        print(f"dns     {hostname:<20} {ensure_dns(zones[zone_name], hostname)}")


if __name__ == "__main__":
    main()
