# CafebeeAI runner protocol (v1)

Wire spec for the **remote runner**: a temporary sandbox on a machine the user owns, which the app drives over
HTTP or HTTPS. Mirrored in code by two hand-synchronized files - change all three together:

| File | Side |
|---|---|
| `docs/runner-protocol.md` (this file) | authoritative prose |
| `src/core/runner-protocol.ts` | app constants/types |
| `packages/cafebeeai-runner/src/protocol.ts` | service constants/types |

There is no shared source file because Metro cannot import across packages.

## Trust model

Two transports, chosen by the runner's own `ssl_enable`:

| `ssl_enable` | Transport | What it means |
|---|---|---|
| `1` (default) | HTTPS | The runner serves a **leaf certificate signed by an app-owned CA**. The app's native client (`packages/react-native-runner-http`, OkHttp) trusts **only that CA's public key**. |
| `0` | HTTP | **No transport security.** The bearer token, every uploaded source file and every downloaded artifact travel in the clear. Only for a network the user actually trusts. |

- With HTTPS, nothing is installed into either trust store (no `network_security_config`, no CA on the phone), and the
  app's LLM traffic keeps the **system** trust store - so the pinning path opens no global MITM surface.
- With HTTP there is nothing to pin. The app warns on the runner form before such an endpoint is saved, and
  `/v1/health` reports `tls: false` so a scheme/TLS mismatch is visible instead of looking like a broken handshake.
- **SAN is not validated** on the pinned path. The leaf carries an IP SAN, but a runner's address legitimately
  changes; identity is the CA signature. The UI only warns on a mismatch.
- A leaf is valid for **365 days** (max 825); the CA for **10 years**. Re-issuing a leaf also covers an IP change.
- Re-generating the CA invalidates every leaf ever signed. Old leaf records are marked invalid, never deleted.

The CA private key never leaves the device. The runner holds only one leaf's cert + key.

## Version reporting (no handshake)

`/v1/health` reports the runner package's own `version`. It is **informational only** - nothing branches on it, and
there is no protocol-version field any more. The rule that replaces the old gate:

> **The app and the runner must come from the same commit.**

An old app against a new runner (or the reverse) surfaces as missing fields rather than a clean version error. That is
an accepted trade-off for a single-tenant, self-hosted tool with no released third-party clients.

## Authentication

**Every route, including `GET /v1/health`, requires:**

```
Authorization: Bearer <token>
```

The token is a single shared secret per endpoint (single-tenant, self-hosted by design). A mismatch is `auth_failed`.
There is no anonymous liveness route: an unauthenticated health endpoint would double as an online token oracle, so
the same check guards every route.

## Endpoints

### `GET /v1/health` - liveness + token check

```json
{ "version": "0.1.0", "host": "box", "uptimeSec": 42, "tls": true }
```

`tls` mirrors the runner's `ssl_enable` and is used for nothing but the scheme/TLS mismatch warning - it is a fact for
the UI, never a routing decision. Nothing about host configuration crosses the wire: `before_script` is no longer
reported (host setup is host business; the runner's own startup banner still prints it locally).

### `POST /v1/envs`

**No request body.** An environment is an empty workspace; there is nothing to specify.

→ `200 { "env_id": "…", "expires_at": "2026-12-25T10:49:59.000Z" }`

`expires_at` is the environment's **idle-expiry hint**, ISO 8601 UTC, computed from `lastUsedAt + idle_ttl` at the
moment the response is produced. It is a hint, not a guarantee: LRU eviction (`max_envs`) and a runner restart can
remove the environment earlier, and a command in flight keeps the reaper away longer. The app uses it only to prune
its own stale env records; `env_gone` + manifest replay remains the final truth.

There are **no templates and no prescript**. Whatever the workspace needs, the model installs itself with `runner_exec`.
Host-level toolchain selection belongs to `before_script` (see below), which is configuration rather than a per-
environment step.

At capacity (`max_envs`) the least-recently-used **idle** environment is evicted; if every environment is busy it is
`runner_busy`.

> Tags are an **app-side** concept and purely descriptive: the model reads them through its own `list_runners` tool and
> decides which endpoint to use. The runner never sees tags, and the app never routes on them.

### `POST /v1/envs/:id/upload?path=<dir>`

Body: **raw zip bytes** (`content-type: application/zip`). No multipart.

→ `200 { "files": 12, "bytes": 48213, "expires_at": "2026-12-25T10:49:59.000Z" }`

`expires_at` is the same idle-expiry hint as on `POST /v1/envs` (refreshed by this upload).

- `path` is workspace-relative; absolute paths and `..` are `invalid_path`.
- **Overwrite semantics**: files present in the archive are replaced; files **not** listed are left alone. The model
  uses `rm` to delete.
- Caps: **20 MB** compressed, **2000** files, and the declared uncompressed total is checked **before** expanding
  (`zip_bomb`). Caps are hard failures naming the actual numbers, never silent truncation.

### `POST /v1/envs/:id/exec`

```json
{ "cmd": "npm run build", "timeout_ms": 300000 }
```

Response: `text/event-stream`. Each event is one `data:` line:

| event | payload |
|---|---|
| stdout | `{ "t": "stdout", "b64": "<base64 UTF-8 bytes>" }` |
| stderr | `{ "t": "stderr", "b64": "…" }` |
| exit | `{ "t": "exit", "code": 0, "expires_at": "2026-12-25T10:49:59.000Z" }` |
| error | `{ "t": "error", "code": "exec_timeout", "message": "…", "expires_at": "…" }` |

`expires_at` on `exit` / `error` is the idle-expiry hint after the command finished (`lastUsedAt + idle_ttl`, ISO 8601
UTC). `exec_cancelled` carries no `expires_at` (the connection is already gone). `download` is a zip stream and
carries no expiry hint; `release` and `/v1/health` are unchanged.

Base64 on the wire keeps binary output intact; the app decodes and shows the model the **last 32 KB** with a
truncation marker.

Hard semantics:

1. **Closing the connection kills the command** - the whole process group. This is how the app's stop/preempt works,
   so there is no separate cancel route.
2. **Timeouts kill the whole process group** (`detached: true` + `kill(-pid)`). `timeout_ms` is clamped to
   **[10s, 1800s]** on both sides; default 300s.
3. **One exec at a time per environment** - additional calls queue. That keeps "kill the current command"
   unambiguous.
4. **`setsid` / `nohup` escapes are NOT guaranteed cleaned.** A process that leaves the group survives `release`;
   this is stated rather than papered over.
5. No flow-level timeout exists anywhere: the request owns `timeout_ms`, the app owns nothing (rule 6).

#### `before_script`

The host may configure `before_script: string[]`. Every command is then run as one `/bin/sh -c` script:

```sh
set -e
<before_script lines>
<the model's command>
```

- It runs on **every** command, so it is for cheap, idempotent setup (`export PATH=...`, `nvm use 20`) - never
  `npm install`.
- **`set -e` is the contract**: a failing setup line means the model's command never runs, and that line's exit status
  is what comes back. No special error code exists for it.
- The setup output is **not silenced**: it reaches the model and the human, so a setup failure stays diagnosable.
- The lines are shell code, not data - no quoting or path resolution is applied.

### `POST /v1/envs/:id/download`

```json
{ "path": "dist" }
```

→ `200 application/zip` (a stream; the app writes it straight to a cache file).

Entry names are relative to `path` (`dist/index.js` arrives as `index.js`), so the app's `project_dir` mapping
preserves sub-structure. Caps: **50 MB** / **200 files**.

### `POST /v1/envs/:id/release`

→ `200 { "released": true }`

**Idempotent**: releasing an environment that already expired is success, not 404. The app calls this on an explicit
UI reset, on conversation deletion, on project deletion and when a conversation moves to a different runner. It is NOT
a model-facing tool.

## TTL and liveness

Environments are reaped after **30 minutes idle** by default (runner-side `idle_ttl_min`, minimum 1 minute). An
environment with a command **in flight is never reaped**.

The runner reports the expiry hint as `expires_at` on create / upload / exec responses (see above). The app keeps the
latest value per env and, on app-level hooks (app resume, conversation show, runner screen focus, after runner
operations - debounced), forgets records whose hint has passed. That local forget never calls `/release` (the runner
reclaims on its own) and is a memory-leak cleanup only; the next tool call simply creates a fresh empty environment.

There is no heartbeat. (The old one only updated a local timestamp and never sent a request, so it could not stop the
reaper anyway.) `env_gone` (410/404 on an env route) is **self-healed by the app** instead: it keeps the last
successful upload manifest, recreates the environment and replays those uploads, then retries the operation once,
reporting `Environment was recreated; N files re-uploaded`. A replay that cannot read the Project is a real error.
With no prescript to re-run, rebuilding is cheap.

## Error taxonomy

Every non-2xx JSON response is `{ "error": { "code": "…", "message": "…" } }` (en-US). Codes:

`auth_failed` · `net_unreachable` · `tls_untrusted` · `env_gone` · `exec_timeout` · `exec_cancelled` ·
`upload_too_large` · `download_too_large` · `zip_bomb` · `runner_busy` · `runner_missing` · `invalid_path` ·
`bad_request` · `internal`

`runner_missing` is produced by the **app** (a `runner_id` matching no registry entry), never by the server; it is in
the shared table so the model sees one stable vocabulary. None of these trigger the app's automatic retry loop (rule 6)
except a single retry of `net_unreachable`.

## What the runner is not

No container, no chroot, no cgroups, no `ulimit`, no user separation. A command runs as the runner's own unprivileged
user and **can read the runner's config** (token, leaf key), bind ports, or fork-bomb the host. macOS hosts are weaker
still (no aggregate memory cap).

## Self-check

```sh
# The leaf chains to the CA (run on the host, with the CA cert copied over)
openssl verify -CAfile ca.pem leaf.crt

# SAN / keyUsage / validity
openssl x509 -in leaf.crt -noout -text | grep -A1 "Subject Alternative Name\|Key Usage"

# Liveness over HTTPS (the app does not need -k: it pins the CA itself)
TOKEN=... ; curl -k -H "Authorization: Bearer $TOKEN" https://127.0.0.1:8787/v1/health

# Liveness over plain HTTP (ssl_enable: 0)
TOKEN=... ; curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8787/v1/health
```

If an HTTPS handshake fails, **check in that order**: `openssl verify` → `openssl x509 -text` (SAN + extensions) →
only then suspect the client's pinning. A certificate bug and a pinning bug look identical from the app. A `tls` value
on `/v1/health` that contradicts the URL scheme is the first thing to look at.