# cafebeeai-runner

A **temporary sandbox on a machine you own**, reachable by the CafebeeAI app over HTTP or HTTPS. The app uploads a
zip of project files, runs shell commands here, and pulls results back. It exists because a phone has no toolchain.

## What this is not

Read this before deploying. These are design decisions, not gaps to be filled later:

- **No isolation.** Commands run as the same unprivileged user as this server: no container, no chroot, no
  namespaces, no cgroups, no `ulimit` guard.
- **No resource limits.** A command can fork-bomb the host or fill the disk. `max_envs` caps *how many environments*
  exist, not what they do.
- **A command can read this server's config**, including the bearer token and the leaf private key, along with
  anything else that user can read (`~/.ssh`, `/etc`, ...).
- **`setsid` / `nohup` escapes are not cleaned up.** Killing a command kills its whole process group
  (`kill(-pid)`); a process that deliberately leaves the group survives, and `release` will not find it.
- macOS hosts are weaker still (no aggregate memory cap, no cgroup equivalent).

## Trust model

Two transports, chosen by `ssl_enable`:

| `ssl_enable` | Transport | Meaning |
|---|---|---|
| `1` (default) | HTTPS | The server presents a **leaf certificate signed by the app's CA**. The app pins that CA's public key, so nothing is installed into either trust store and a self-signed chain is the normal case, not a workaround. |
| `0` | HTTP | **No transport security at all.** The bearer token, the uploaded source code and every downloaded artifact travel in the clear. Only for a network you actually trust. |

`/v1/health` reports `tls: true|false`, so a mismatched setup (`https://` in the app against a plain-HTTP runner, or
the reverse) is visible instead of looking like a mysterious handshake failure.

Changing the runner's IP means **re-issuing the leaf** in the app (or switching that endpoint to `http://`, accepting
the cleartext trade-off). Generate the leaf in **Settings → Remote Runner → Runner CA** and copy the PEM pair into
`leaf.crt` / `leaf.key`.

## Deploy

```sh
# 1. Build the single-file bundle (the package is standalone: install INSIDE it, never at the repo root)
cd packages/cafebeeai-runner
npm install
npm run build            # -> dist/runner.js (self-contained; only Node >= 22.12 is required on the host)

# 2. Copy to the host (rename the config to the default file name)
scp dist/runner.js leaf.crt leaf.key you@host:~/cafebeeai/
scp runner.config.yaml you@host:~/cafebeeai/config.yaml

# 3. On the host - config defaults to ./config.yaml in the working directory
cd ~/cafebeeai && node runner.js
# explicit path still works: CONFIG_FILE=/path/to/runner.config.yaml node runner.js
```

The config file comes from `CONFIG_FILE` (`CAFEBEEAI_RUNNER_CONFIG` accepted as an alias) and defaults to
`config.yaml` in the current working directory. There are no command-line flags, because a path argument is
world-readable in `/proc` and the token lives in that file.

`runner.config.example.yaml` documents every key. Summary:

| key | default | meaning |
|---|---|---|
| `listen_host` | `0.0.0.0` | bind address |
| `listen_port` | `8787` | bind port |
| `ssl_enable` | `1` | `1` = HTTPS, `0` = plain HTTP. **Integers only** — `true`/`false` is rejected |
| `ssl_crt` / `ssl_key` | — | the leaf pair from the app; required when `ssl_enable` is 1, ignored when 0 |
| `token` | — | bearer token; must equal the token typed into the app's runner form |
| `workspace_root` | `./workspaces` | where environments are created |
| `idle_ttl_min` | `30` | idle minutes before an environment is destroyed (minimum 1) |
| `max_envs` | `4` | concurrent environments; the least recently used idle one is evicted |
| `before_script` | `[]` | shell lines prepended to **every** exec |

Relative paths resolve against the config file's own directory. The config is YAML — see
`runner.config.example.yaml`.

## `before_script`

Every command runs through `/bin/sh -c`, and the script it receives is:

```sh
set -e
<your before_script lines>
<the model's command>
```

Consequences worth knowing:

- **It runs on every command.** Toolchain selection (`nvm use 20`, `export PATH=...`) belongs here; `npm install`
  does not — the model runs that itself, once.
- **`set -e` is the contract**: if a setup line fails, the model's command never runs and that line's exit status is
  what comes back. No special error code is needed, and the setup output stays visible so the failure is diagnosable.
- **Output is not silenced.** Setup noise (a printed version number) reaches the model, which is useful: it learns
  which toolchain it actually got.
- The lines are **shell code, not data**: no quoting or path resolution is applied.

This replaces the old per-template prescript. There are no templates any more — an environment is created as an
empty directory, and the model installs whatever the project needs.

## Wire protocol

`docs/runner-protocol.md` in the app repo is the authoritative spec; `src/protocol.ts` mirrors it in code. Summary:

```
GET  /v1/health                     -> { version, host, uptimeSec, tls }
POST /v1/envs                       (no body)               -> { env_id, expires_at }
POST /v1/envs/:id/upload?path=DIR   (raw zip body)          -> { files, bytes, expires_at }
POST /v1/envs/:id/exec              { cmd, timeout_ms? }    -> SSE: stdout/stderr/exit/error (exit/error carry expires_at)
POST /v1/envs/:id/download          { path }                -> zip stream
POST /v1/envs/:id/release                                   -> { released: true }   (idempotent)
```

**Every route needs `Authorization: Bearer <token>` — `/v1/health` included.** There is no anonymous liveness route:
health doubles as the token check (the app's "Test connection" button), and an unauthenticated one would be an online
token oracle.

**There is no protocol-version handshake.** `/v1/health` reports this package's own `version`, which is display-only —
nothing branches on it. The rule that replaces the old gate: **the app and the runner must come from the same
commit.** An old app against a new runner (or the reverse) fails as missing fields, not as a clean error.

Hard semantics:

- **`expires_at`** (ISO 8601 UTC) is the idle-expiry hint `lastUsedAt + idle_ttl` at the moment of the response; it is
  not a guarantee (LRU eviction and restarts can remove the env earlier). Environments are reaped after `idle_ttl_min`
  minutes idle; one with a command in flight is never reaped.
- **Closing the connection kills the command** (whole process group). That is how the app's stop/preempt works.
- **One exec at a time per environment**, queued — so "kill the current command" is unambiguous.
- **Timeouts kill the whole group.** The app clamps `timeout_ms` to `[10s, 1800s]`; this server clamps again.
- **Uploads overwrite files they list and never delete files they do not list** — the model uses `rm`.
- **Caps are hard failures** (20 MB / 2000 files up, 50 MB / 200 files down, zip-bomb check on the declared size),
  never silent truncation.
- Errors are always `{ error: { code, message } }` with a code from the shared taxonomy, en-US.

## Smoke test

```sh
TOKEN=... ; curl -k -H "Authorization: Bearer $TOKEN" https://127.0.0.1:8787/v1/health
TOKEN=... ; curl -k -H "Authorization: Bearer $TOKEN" -X POST \
  https://127.0.0.1:8787/v1/envs
```

`-k` is expected over HTTPS: the leaf is signed by the app's CA, which your machine does not trust. The app does not
need `-k` because it pins the CA itself. With `ssl_enable: 0` use `http://` and drop `-k`.

## Acceptance status

There are **no automated tests** (the app repo ships none). Acceptance is `npm run typecheck` plus a manual run
against a real client. The TLS chain, the SSE reader, abort-to-process-group kill and the zip caps have never been
executed end-to-end in this repo's history — expect the first real connection to surface defects.