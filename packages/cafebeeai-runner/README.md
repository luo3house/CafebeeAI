# cafebeeai-runner

A **temporary workbench on a machine you own**, reachable by the CafebeeAI app over HTTPS. The app uploads a zip of
project files, runs shell commands here, and pulls results back. It exists because a phone has no toolchain; it does
**not** try to be a sandbox.

## What this is not

Read this before deploying. These are design decisions, not gaps to be filled later:

- **No isolation.** Commands run as the same unprivileged user as this server: no container, no chroot, no
  namespaces, no cgroups, no `ulimit` guard.
- **No resource limits.** A command can fork-bomb the host or fill the disk. `maxEnvs` caps *how many* environments
  exist, not what they do.
- **A command can read this server's config**, including the bearer token and the leaf private key, along with
  anything else that user can read (`~/.ssh`, `/etc`, ...).
- **`setsid` / `nohup` escapes are not cleaned up.** Killing a command kills its whole process group
  (`kill(-pid)`); a process that deliberately leaves the group survives, and `release` will not find it.
- macOS hosts are weaker still (no aggregate memory cap, no cgroup equivalent).

The honest framing — in the app's copy too — is "temporary workbench on your own machine". Never call it a sandbox.

## Trust model

This server serves a **leaf certificate signed by the app's CA**. The app pins that CA's public key in its own HTTP
client, so:

- nothing is installed into the host's or the phone's trust store;
- a self-signed chain here is the normal case, not a workaround;
- changing the runner's IP means **re-issuing the leaf** in the app and pasting the new pair here.

Generate the leaf in the app: **Settings → Remote runner → Runner CA**. Copy the PEM pair into `leaf.crt` / `leaf.key`.

## Deploy

```sh
# 1. Build the single-file bundle (on your dev machine, after `npm install` at the repo root)
cd packages/cafebeeai-runner
npm run build            # -> dist/runner.mjs (self-contained; only Node >= 22 is required on the host)

# 2. Copy to the host
scp dist/runner.mjs runner.config.json leaf.crt leaf.key templates/*.sh you@host:~/cafebeeai/

# 3. On the host
node ~/cafebeeai/runner.mjs --config ~/cafebeeai/runner.config.json
```

`runner.config.json` — see `runner.config.example.json`:

| key | meaning |
|---|---|
| `host` / `port` | bind address; `0.0.0.0:8787` by default |
| `certPath` / `keyPath` | the leaf pair from the app (relative paths resolve against the config file) |
| `token` | bearer token; must equal the token typed into the app's Runner Management form |
| `workspaceRoot` | where environments are created |
| `templates` | `{ "<name>": { prescript?, env? } }` — the names the app can ask for |
| `idleTtlMs` | idle reclamation window (default 30 min, minimum 1 min) |
| `maxEnvs` | concurrent environments (default 4; least recently used idle env is evicted) |

The app only sends a **template name** — tags are an app-side concept, and templates are what this server understands.

## Template prescripts

A prescript runs once, in a fresh empty workspace, when an environment is created:

- non-zero exit → creation fails with `prescript_failed` (the output tail is included);
- it runs on **every** new environment, and environments die on the idle TTL, so it is paid again after each idle
  window — keep it fast and idempotent;
- it runs with the runner's privileges, so anything it can do, a model command can do too.

See `templates/node20.sh`.

## Wire protocol

`docs/runner-protocol.md` in the app repo is the authoritative spec; `src/protocol.ts` mirrors it in code. Summary:

```
GET  /v1/health                     -> { protocol, version, templates[], host, uptimeSec }
POST /v1/envs                       { template }            -> { env_id, template, prescriptMs }
POST /v1/envs/:id/upload?path=DIR   (raw zip body)          -> { files, bytes }
POST /v1/envs/:id/exec              { cmd, timeout_ms? }    -> SSE: stdout/stderr/exit/error
POST /v1/envs/:id/download          { path }                -> zip stream
POST /v1/envs/:id/release                                   -> { released: true }   (idempotent)
```

`/v1/health` is the only unauthenticated route. Everything else needs `Authorization: Bearer <token>`.

Hard semantics:

- **Closing the connection kills the command** (whole process group). That is how the app's stop/preempt works.
- **One exec at a time per environment**, queued — so "kill the current command" is unambiguous.
- **Timeouts kill the whole group.** The app clamps `timeout_ms` to `[10s, 1800s]`; this server clamps again.
- **Uploads overwrite files they list and never delete files they do not list** — the model uses `rm`.
- **Caps are hard failures** (20 MB / 2000 files up, 50 MB / 200 files down, zip-bomb check on the declared size),
  never silent truncation.
- Errors are always `{ error: { code, message } }` with a code from the shared taxonomy, en-US.

## Smoke test

```sh
curl -k https://127.0.0.1:8787/v1/health
TOKEN=... ; curl -k -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"template":"node20"}' \
  https://127.0.0.1:8787/v1/envs
```

`-k` is expected: the leaf is signed by the app's CA, which your machine does not trust. The app does not need `-k`
because it pins the CA itself.

## Acceptance status

There are **no automated tests** (the app repo ships none). Acceptance is `npm run typecheck` plus a manual run
against a real client. The TLS chain, the SSE reader, abort-to-process-group kill and the zip caps have never been
executed end-to-end in this repo's history — expect the first real connection to surface defects.