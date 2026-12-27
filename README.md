# ShuviX

An AI agent that works where you work — with the tools and context to actually get things done, inside boundaries you control.

## Desktop app

A desktop AI assistant that connects to mainstream LLMs and acts on your computer on your behalf: reading and editing files, running commands, and reaching into your tools to carry out real tasks — all scoped to what you allow.

→ [`apps/desktop`](./apps/desktop/README.md)

## Chrome extension

ShuviX next to any page in your own Chrome. Each tab can open a side panel with its own conversation; the conversation runs in the desktop app, with your models, keys and policies, and can read and operate your signed-in tabs — asking before it touches a site you have not used in that conversation.

→ [`apps/extension`](./apps/extension/README.md)

## Run ShuviX on a Linux server (Docker)

ShuviX ships a multi-architecture container image (`linux/amd64` and `linux/arm64`) on
GitHub Container Registry for running headless on a Linux server, NAS, or VM and accessing
it from a browser.

> **Put a gateway in front of it.** In container mode, ShuviX disables its desktop
> `network-admission` policies and delegates authentication and access control to your own
> reverse proxy or gateway (Nginx, Caddy, Traefik, Tailscale, Cloudflare Tunnel, etc.). Do
> not expose the container port directly to the public internet without authentication.

### Quick start (Docker Compose)

Save a `docker-compose.yml` (see [`docker/docker-compose.yml`](./docker/docker-compose.yml)):

```yaml
services:
  shuvix:
    image: ghcr.io/wangdongdongc/shuvix:latest
    container_name: shuvix
    restart: unless-stopped
    ports:
      # Bind to localhost and expose through your own reverse proxy / gateway
      - '127.0.0.1:7766:7766'
    environment:
      - PUID=1000
      - PGID=1000
      - TZ=UTC
      - SHUVIX_PORT=7766
    volumes:
      - ./config:/config
      - ./data:/data
      - ./workspace:/workspace
    shm_size: '256m'
```

Start it with `docker compose up -d`, then open it via an SSH tunnel or your reverse proxy
(supports HTTP/HTTPS and WebSocket `ws://`/`wss://`).

### Mounts and environment variables

- `/config` (`SHUVIX_CONFIG_DIR`): replaces `~/.shuvix` — stores agents, skills, policies,
  hooks, bots, knowledge bases, file library, artifacts, and widgets.
- `/data` (`SHUVIX_DATA_DIR`): replaces `~/.config/shuvix` — stores `shuvix.db`, session
  transcripts, temporary workspaces, logs, and the container user's `HOME` (`/data/home`).
- `/workspace` (`SHUVIX_WORKSPACE_DIR`): fixed project workspace root. In the browser UI,
  creating or opening a project is scoped to direct subdirectories of `/workspace`.
- `PUID` / `PGID` (default `1000` / `1000`): linuxserver-style UID/GID mapping applied to
  the `shuvix` user and `/config` & `/data` ownership on startup. Set `SHUVIX_CHOWN_WORKSPACE=1`
  if you also want `/workspace` recursively chowned on start.
- `SHUVIX_PORT` (default `7766`): port listened to inside the container.

### Updating

Container instances do not self-update. Pull the newer image tag and recreate the container:

```sh
docker compose pull && docker compose up -d
```

- On a desktop Mac or Linux machine, `shuvix --headless [--port <n>]` (or
  `SHUVIX_HEADLESS=1`) still runs headless locally without Docker; `shuvix --help` lists
  the flags. Headless and desktop ShuviX share the same data, so only one of them runs at a
  time.
- Not available from a browser: markdown co-editing windows, the floating chat and the
  in-app browser window.

## Scope

ShuviX is a **self-hosted, local-first** AI assistant. It runs on your own
machine and acts through tools you can inspect and allow, bringing your
choice of LLM to your files, terminal, and everyday tools. You own the
instance; the data lives on your machines — not ours.

### Non-goals

What ShuviX deliberately does **not** try to be:

- **A vendor-hosted cloud.** ShuviX is something you run, not a service we run
  for you. No multi-tenant backend, no "your data on our servers," no
  per-seat subscription. Self-hosting is the point.
- **A model provider.** Bring your own API keys. ShuviX won't bundle, host, or
  proxy models, and there's no paid inference tier.
- **A corporate teamwork suite.** Not real-time multiplayer editing, and not a
  Slack/Notion-style collaboration platform.
- **An enterprise product.** Not chasing the compliance, audit trails, and
  org-admin machinery that enterprise procurement demands.
- **A fully autonomous agent.** Human-in-the-loop is the point. System-touching
  actions pass through sandbox boundaries and ask you first.
- **An IDE.** It can read and edit code, but it won't grow into an editor with
  debugging, refactoring, and language servers. Use it alongside your editor.
- **A closed plugin ecosystem.** Extensibility rides on open standards — MCP and
  Skills. No proprietary marketplace.
