# CafebeeAI runner protocol (v1)

Wire spec for the **remote runner**: a temporary workbench on a machine the user owns, which the app drives over HTTPS.
Mirrored in code by two hand-synchronized files - change all three together:

| File | Side |
|---|---|
| `docs/runner-protocol.md` (this file) | authoritative prose |
| `src/core/runner-protocol.ts` | app constants/types |
| `packages/cafebeeai-runner/src/protocol.ts` | service constants/types |

There is no shared source file because Metro cannot import across packages.

## Trust model

The runner serves a **leaf certificate signed by an app-owned CA**. The app's native HTTP client (`packages/react-native-runner-http`, OkHttp) trusts **only that CA's public key**:

- Nothing is installed into either trust store (no `network_security_config`, no CA on the phone).
- The app's LLM traffic keeps the **system** trust store, so this feature opens no global MITM surface.
- **SAN is not validated.** The leaf carries an IP SAN, but a runner's address legitimately changes; identity is the
  CA signature. The app only warns on a mismatch.
- A leaf is valid for **365 days** (max 825); the CA for **10 years**. Re-issuing a leaf also covers an IP change.
- Re-generating the CA invalidates every leaf ever signed. Old leaf records are marked invalid, never deleted.

The CA private key never leaves the device. The runner holds only one leaf's cert + key.

## Authentication

Every route except `GET /v1/health` requires:

```
Authorization: Bearer <token>
```

The token is a single shared secret per endpoint (single-tenant, self-hosted by design). A mismatch is `auth_failed`.

## Endpoints

### `GET /v1/health` - unauthenticated

```json
{ "protocol": 1, "version": "0.1.0", "templates": ["node20"], "host": "box", "uptimeSec": 42 }
```

`protocol` is the version gate: a value other than `1` is a **hard failure** (`protocol_mismatch`), never a
best-effort parse. `templates` is the list of names `POST /v1/envs` accepts.

### `POST /v1/envs`

```json
{ "template": "node20" }
```

→ `200 { "env_id": "…", "template": "node20", "prescriptMs": 1203 }`

Runs the template's prescript once in a fresh workspace. A non-zero prescript exit **fails creation**
(`prescript_failed`, message carries the output tail). Unknown template = `template_missing` listing what exists.
At capacity (`maxEnvs`) the least-recently-used **idle** environment is evicted; if every environment is busy it is
`runner_busy`.

> Tags are an **app-side** concept. The app matches a tag to a registry entry and sends only `{ template }`.
> The runner never sees tags.

### `POST /v1/envs/:id/upload?path=<dir>`

Body: **raw zip bytes** (`content-type: application/zip`). No multipart.

→ `200 { "files": 12, "bytes": 48213 }`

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
| exit | `{ "t": "exit", "code": 0 }` |
| error | `{ "t": "error", "code": "exec_timeout", "message": "…" }` |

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
UI reset, on conversation deletion and on project deletion. It is NOT a model-facing tool.

## TTL and liveness

Environments are reaped after **30 minutes idle** by default (runner-side `idleTtlMs`, minimum 1 minute). Two
exceptions:

- an environment with a command **in flight is never reaped**;
- while a confirmation card is **pending** the app heartbeats (60s), because a pending card runs nothing but the
  human may take minutes.

`env_gone` (410/404 on an env route) is **self-healed by the app**: it keeps the last successful upload manifest,
recreates the environment and replays those uploads, then retries the operation once, reporting
`Environment was recreated; N files re-uploaded`. A replay that cannot read the Project is a real error.

## Error taxonomy

Every non-2xx JSON response is `{ "error": { "code": "…", "message": "…" } }` (en-US). Codes:

`auth_failed` · `protocol_mismatch` · `net_unreachable` · `tls_untrusted` · `env_gone` · `exec_timeout` ·
`exec_cancelled` · `upload_too_large` · `download_too_large` · `zip_bomb` · `prescript_failed` · `template_missing` ·
`runner_busy` · `invalid_path` · `bad_request` · `internal`

None trigger the app's automatic retry loop (rule 6) except a single retry of `net_unreachable`.

## What the runner is not

No container, no chroot, no cgroups, no `ulimit`, no user separation. A command runs as the runner's own unprivileged
user and **can read the runner's config** (token, leaf key), bind ports, or fork-bomb the host. macOS hosts are weaker
still (no aggregate memory cap). The honest framing everywhere is "temporary workbench on your own machine" - never
"sandbox".

## Self-check

```sh
# The leaf chains to the CA (run on the host, with the CA cert copied over)
openssl verify -CAfile ca.pem leaf.crt

# SAN / keyUsage / validity
openssl x509 -in leaf.crt -noout -text | grep -A1 "Subject Alternative Name\|Key Usage"

# Liveness (the app does not need -k: it pins the CA itself)
curl -k https://127.0.0.1:8787/v1/health
```

If a handshake fails, **check in that order**: `openssl verify` → `openssl x509 -text` (SAN + extensions) → only then
suspect the client's pinning. A certificate bug and a pinning bug look identical from the app.