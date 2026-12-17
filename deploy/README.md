# NUC deployment (Aurora core)

Target: **NUC7i3BNH** - i3-7100U (2C/4T), 16 GB RAM, 256 GB SATA M.2 OS disk,
1 TB HDD (`/dev/sdb`) for media/bulk data.

## 1. Host prep

Install Docker Engine + Compose plugin, then mount the 1 TB HDD:

```bash
sudo apt update && sudo apt install -y docker.io docker-compose-v2 git
sudo usermod -aG docker "$USER" && newgrp docker

# Format the HDD once (check the device name first: lsblk)
sudo mkfs.ext4 -L aurora-bulk /dev/sdb1
echo 'UUID='"$(sudo blkid -s UUID -o value /dev/sdb1)"' /mnt/bulk ext4 defaults,noatime 0 2' | sudo tee -a /etc/fstab
sudo mkdir -p /mnt/bulk
sudo mount -a
sudo chown "$USER":"$USER" /mnt/bulk
mkdir -p /mnt/bulk/minio
```

> Only format `/dev/sdb1` if it is the blank 1 TB HDD. If it already has a
> filesystem you want to keep, skip `mkfs` and just add the mount entry.

Clone the repo and fill in secrets:

```bash
sudo mkdir -p /opt/aurora && sudo chown "$USER":"$USER" /opt/aurora
git clone <repo-url> /opt/aurora
cd /opt/aurora/deploy
cp .env.example .env
```

Generate values for `.env`:

```bash
openssl rand -base64 32   # PG_PASSWORD
openssl rand -base64 64   # JWT_SECRET  (must match workers `wrangler secret put JWT_SECRET`)
openssl rand -base64 32   # MINIO_SECRET_KEY
```

## 2. Cloudflare Tunnel

Create a tunnel in Cloudflare Zero Trust, copy its token into `.env` as
`TUNNEL_TOKEN`, and add public hostnames pointing at the compose network:

| Hostname | Service |
|----------|---------|
| `msg.example.com` | `http://127.0.0.1:8082` |
| `media.example.com` | `http://127.0.0.1:8083` |
| `mls.example.com` | `http://127.0.0.1:8084` |
| `sync.example.com` | `http://127.0.0.1:8085` |

A tunnel connector running in host-network mode can reach the loopback ports
above directly (no extra `cloudflared` needed). `deploy/cloudflare-hostnames.py`
creates those hostnames and their proxied CNAMEs via the API when given a
Cloudflare API token with `Cloudflare Tunnel: Edit` and `DNS: Edit`:

```bash
CF_API_TOKEN=... CF_ACCOUNT_ID=... CF_TUNNEL_ID=... AURORA_DOMAIN=example.com \
  python3 cloudflare-hostnames.py          # apply
CF_API_TOKEN=... CF_ACCOUNT_ID=... CF_TUNNEL_ID=... AURORA_DOMAIN=example.com \
  python3 cloudflare-hostnames.py --dry-run
```

`api.example.com` and `example.com` are Worker custom domains, not routed
through the NUC: `api.` serves the REST API + `/admin`, `example.com` serves
the public waitlist page (`/`, `/waitlist`). `msg.`/`media.`/`mls.`/`sync.`
stay on the tunnel. Set the Worker's `JWT_SECRET` to the same value as the
core so both trust the same HS256 tokens.

## 3. Start

```bash
docker compose -f docker-compose.prod.yml --env-file .env up -d --build
docker compose -f docker-compose.prod.yml ps
docker compose -f docker-compose.prod.yml logs -f ams-ws
```

The first build compiles the Rust workspace inside Docker and takes a few
minutes on the NUC. `cloudflared` is behind the `ingress` profile so the core
can start before the tunnel token exists; once `TUNNEL_TOKEN` is set in `.env`:

```bash
docker compose -f docker-compose.prod.yml --env-file .env --profile ingress up -d
```

The MinIO image is `pgsty/minio` (the maintained community build; official
`minio/minio` images are no longer published on Docker Hub), pinned to a
release tag.

Postgres runs every `core/migrations/*.sql` file on first boot (the directory
is mounted into `/docker-entrypoint-initdb.d`). Existing `pgdata` volumes are
not re-initialized, so apply new migrations manually after pulling schema
changes:

```bash
docker compose -f docker-compose.prod.yml --env-file .env exec -T postgres \
  psql -v ON_ERROR_STOP=1 -U aurora -d aurora \
  < ../core/migrations/0002_sync.sql
```

The migration files use `IF NOT EXISTS`, so re-applying them is safe.

## 4. Verify

```bash
curl http://127.0.0.1:8082/healthz   # ams-ws
curl http://127.0.0.1:8083/healthz   # ams-media
curl http://127.0.0.1:8084/healthz   # ams-mls
curl http://127.0.0.1:8085/healthz   # asy-sync
curl http://127.0.0.1:9000/minio/health/live
curl https://msg.example.com/healthz  # through the tunnel
```

MinIO console (local only): `http://127.0.0.1:9001` using
`MINIO_ACCESS_KEY` / `MINIO_SECRET_KEY`. The `aurora-media` and `aurora-sync`
buckets are created on first boot of `ams-media` / `asy-sync`.

## Hardening

- Only `ams-ws`/`ams-media`/`ams-mls`/`asy-sync`/MinIO publish ports, all bound
  to `127.0.0.1`; Postgres and Redis stay on the internal compose network.
- Every service runs with `no-new-privileges:true`; the Rust services run as an
  unprivileged `aurora` user.
- `.env` is `chmod 600`; `JWT_SECRET` must be ≥ 32 chars (96-hex generated) and
  must match the Workers secret.
- Rust services add baseline security headers and never return internal error
  text to clients. Keep `MINIO_ACCESS_KEY`/`MINIO_SECRET_KEY` and
  `PG_PASSWORD` rotated if `.env` is ever exposed; re-run `ALTER USER aurora
  PASSWORD ...` when changing `PG_PASSWORD`.

## Memory budget

| Service | Limit |
|---------|-------|
| postgres | 2 GB |
| redis | 512 MB |
| minio (data on `/mnt/bulk`) | 512 MB |
| ams-ws | 384 MB |
| ams-media | 768 MB |
| ams-push | 256 MB |
| ams-mls | 256 MB |
| asy-sync | 256 MB |
| cloudflared | 64 MB |
| **total** | **~5.0 GB** |

The NUC has 16 GB, so this leaves plenty of headroom for the OS, page cache,
and the CI runner.
