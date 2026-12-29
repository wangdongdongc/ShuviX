# ShuviX

An AI agent that works where you work — with the tools and context to actually get things done, inside boundaries you control.

## Desktop app

A desktop AI assistant that connects to mainstream LLMs and acts on your computer on your behalf: reading and editing files, running commands, and reaching into your tools to carry out real tasks — all scoped to what you allow.

→ [`apps/desktop`](./apps/desktop/README.md)

## Chrome extension

ShuviX next to any page in your own Chrome. Each tab can open a side panel with its own conversation; the conversation runs in the desktop app, with your models, keys and policies, and can read and operate your signed-in tabs — asking before it touches a site you have not used in that conversation.

→ [`apps/extension`](./apps/extension/README.md)

## Run ShuviX on a Linux server (Docker)

On Linux servers, ShuviX separates the **control plane** from the **execution environment**:

- **Control plane (`ghcr.io/wangdongdongc/shuvix`)**: a slim, read-only-friendly container
  holding `/config` and `/data`, serving the Web/WS UI, LLM orchestration, policies,
  knowledge bases, and secret redaction. It does **not** run agent shell commands or mount
  `/workspace`.
- **Execution environment (`shuvix-execd`)**: any Linux container of your choice **or** a
  Linux host running the standalone static `shuvix-execd` daemon. All agent commands,
  workspace file operations, Git, interactive terminal PTY, and external `stdio` MCP servers
  run there over an encrypted PSK-authenticated channel.

This lets you update the ShuviX control plane freely (`docker compose pull shuvix && docker
compose up -d shuvix`) without ever recreating your persistent development container or
losing installed packages and toolchains.

> **Put a gateway in front of it.** In container mode, ShuviX disables its desktop
> `network-admission` policies and delegates authentication and access control to your own
> reverse proxy or gateway (Nginx, Caddy, Traefik, Tailscale, Cloudflare Tunnel, etc.). Do
> not expose the control-plane port or `shuvix-execd` directly to the public internet.

### Option 1: Dual-container quick start (NAS / VPS)

Generate a shared 32-byte hex PSK and start the control plane alongside the language-neutral
reference execution container (`ghcr.io/wangdongdongc/shuvix-runner`, see
[`docker/docker-compose.yml`](./docker/docker-compose.yml)):

```sh
echo "SHUVIX_EXECD_PSK=$(openssl rand -hex 32)" > .env
docker compose up -d
```

- `shuvix-runner` intentionally pre-installs only minimal OS/CLI utilities (`bash`, `git`,
  `curl`, `ripgrep`, `jq`, `openssh-client`, optional `sudo`) — no Node/Python/Go/Rust is
  forced on you. Install whatever toolchains you need inside it and keep it long-lived.
- Routine control-plane upgrades never touch `shuvix-runner`:
  ```sh
  docker compose pull shuvix && docker compose up -d shuvix
  ```
- When you want to pick up a newer `shuvix-execd` binary without recreating `shuvix-runner`,
  the shared `execd-bin` volume automatically exports the latest static binary; simply run:
  ```sh
  docker restart shuvix-runner
  ```

### Option 2: Bring your own container image or run `shuvix-execd` on a Linux host

You do **not** have to use `shuvix-runner`. Any Linux container (e.g. `ubuntu:24.04`, a
devcontainer, or your own image) or a Linux development machine with a full native toolchain
can serve as ShuviX's default execution environment as long as it runs the standalone static
`shuvix-execd` binary (published per architecture on GitHub Releases, zero glibc dependency):

1. **TCP over a private network (e.g. Docker Compose internal network)**:

   ```sh
   shuvix-execd --listen tcp://0.0.0.0:7767 --psk-env SHUVIX_EXECD_PSK
   ```

   Control plane env:
   - `SHUVIX_DEFAULT_EXECD_URL=tcp://<runner-host>:7767`
   - `SHUVIX_DEFAULT_EXECD_PSK=<64-hex-chars>` (or `SHUVIX_DEFAULT_EXECD_PSK_FILE=<path>`)

2. **Unix Domain Socket on a Linux development host** (zero open ports, see
   [`docker/docker-compose.host-execd.yml`](./docker/docker-compose.host-execd.yml)):
   ```sh
   mkdir -p ~/.shuvix-execd && chmod 700 ~/.shuvix-execd
   openssl rand -hex 32 > ~/.shuvix-execd/psk && chmod 600 ~/.shuvix-execd/psk
   shuvix-execd \
     --listen unix://$HOME/.shuvix-execd/execd.sock \
     --unix-mode 0600 \
     --psk-file $HOME/.shuvix-execd/psk
   ```
   Control plane env (mount `~/.shuvix-execd:/run/shuvix` and match `PUID`/`PGID`):
   - `SHUVIX_DEFAULT_EXECD_URL=unix:///run/shuvix/execd.sock`
   - `SHUVIX_DEFAULT_EXECD_PSK_FILE=/run/shuvix/psk`
   - `SHUVIX_DEFAULT_EXECD_ISOLATED=0` (keeps `ask-on-command` approvals active on your host)

### Mounts and environment variables

- `/config` (`SHUVIX_CONFIG_DIR`): replaces `~/.shuvix` on the control plane — stores agents,
  policies, hooks, bots, knowledge bases, file library, artifacts, widgets, and skill toggle
  config (`skills/.config.json`).
- `/data` (`SHUVIX_DATA_DIR`): replaces `~/.config/shuvix` on the control plane — stores
  `shuvix.db`, session transcripts, and control-plane internal metadata.
- **Execution-plane resources** (read and executed inside `shuvix-execd`, never duplicated on
  the control plane):
  - **Workspace instruction files** (`AGENTS.md` / `CLAUDE.md`): read from the execution
    environment's working directory via `shuvix-execd`.
  - **Skills** (`~/.shuvix/skills`, `~/.claude/skills`, `~/.agents/skills`, and
    `<project>/.claude/skills`): scanned and edited via `shuvix-execd` so companion CLI
    scripts run directly in the execution environment. In `docker/docker-compose.yml`,
    `./config/skills` is mounted at `/home/shuvix/.shuvix/skills` in `shuvix-runner`
    (override with `SHUVIX_DEFAULT_EXECD_SKILLS_DIR` if needed); built-in prompt-only skills
    stay bundled with the control plane.
  - **Tool results & command logs** (`shuvix://tool-result/...`): large tool outputs and
    shell logs stay inside the execution environment (`SHUVIX_TOOL_RESULTS_DIR`, defaulting
    to `<temp_dir>/shuvix-tool-results`) and are resolved in place by `shuvix-execd` without
    copying full outputs back to the control plane.
- `SHUVIX_DEFAULT_EXECD_URL` (**required in container mode**): `tcp://host:port` or
  `unix:///path/to/execd.sock` pointing to your `shuvix-execd` execution environment.
- `SHUVIX_DEFAULT_EXECD_PSK` / `SHUVIX_DEFAULT_EXECD_PSK_FILE` (**required by default**):
  64-hex-char pre-shared key authenticating and encrypting the SEP v1 channel.
- `SHUVIX_DEFAULT_EXECD_ISOLATED` (default `0`): set to `1` only if the execution container
  itself is an isolated sandbox where you want `ask-on-command` prompts relaxed.
- `SHUVIX_WORKSPACE_DIR` (optional): when set to an absolute POSIX path (e.g. `/workspace`),
  enables `fixed-root` directory picking scoped to direct subdirectories of that root inside
  the execution environment; omit it on a host `execd` for unrestricted directory browsing.
- `SHUVIX_EXECD_BIN_EXPORT_DIR` (optional): directory (e.g. `/run/shuvix-bin`) where the
  control-plane entrypoint atomically exports the latest static `shuvix-execd` binary for
  in-place runner upgrades.
- `PUID` / `PGID` (default `1000` / `1000`): UID/GID mapping applied on startup.
- `SHUVIX_PORT` (default `7766`): port listened to by the control plane inside the container.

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
