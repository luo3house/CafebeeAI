# AGENTS.md

Operating contract for coding agents working in this repository. It is short on purpose: the rules it indexes live
in `docs/agents/`, and this file only carries what every change needs - the commands, the constraints that cross
every subsystem, the on-disk layout, and a one-line pointer per rule.

Read the rule you are about to touch before editing its subsystem. When you learn something new that a later agent
would otherwise rediscover the hard way, append it to [docs/agents/gotchas.md](docs/agents/gotchas.md) and, if it
changes behaviour, to the rule it belongs to.

**Updating this file**: rule numbers are a stable interface (`src/**` comments, `.github/workflows/*.yml` and
`packages/**` cite them), so they are never renumbered and never reused - a retired rule keeps its number as a
tombstone, a new rule takes the next free number. State what holds now; put dates and superseded designs in
[docs/agents/history.md](docs/agents/history.md). Keep the guard clauses ("never re-add", "do not fix back") next
to the rule they protect.

## Quick start

Requires Node >= 22.11.0 (`package.json` `engines`; `packages/cafebeeai-runner` needs >= 22.12.0).

```sh
npm install
npm start            # Metro on port 13081
npm run android      # devDebug build & run; reads .env.dev via cross-env ENVFILE
npm run lint         # eslint . --quiet
npm run tsc          # tsc --noEmit
```

- `npm run build:apk` / `build:apk:canary` are **CI only**: the release buildType throws a `GradleException` when
  `android/key.properties` is absent, so a local run always fails. That is deliberate - a debug-signed "release" APK
  must never be distributable (rule 32).
- Always pass `ENVFILE` explicitly for any gradle task outside the npm scripts: `react-native-config` resolves ONE
  dotenv per invocation, and a bare `./gradlew` sniffs the flavor from the task name (the canary task name contains
  "github", so it would resolve the STABLE `.env.github`).
- `npm run web` / `npm run build:web` **currently fail**: `webpack.config.js` is absent from the repo. See
  [Known repo issues](docs/agents/history.md#known-repo-issues).
- `npm run debug:fs` is a host-side sandbox debugger (pulls the debuggable app's `<filesDir>` over adb and serves a
  browser UI). It ships nothing in the APK and force-stops the app before any write.
- `npm run splash:generate` regenerates the Android launch-screen assets from `sketch/splash-logo.svg` (rule 45; it
  rewrites `AndroidManifest.xml` without comments - restore them).
- `packages/cafebeeai-runner` is a standalone Node service with no root entry points:
  `cd packages/cafebeeai-runner && npm install && npm run dev | build | typecheck`.

**Verification closure**: `npm run lint && npm run tsc`, plus `npm run typecheck` inside `packages/cafebeeai-runner`
when the service changed. There are **no automated tests of any kind** - acceptance is manual, so say what you
checked by hand. Never run `react-native bundle` as a packaging smoke test.

## Stack and constraints

- Bare React Native CLI 0.85.3 / React 19 / TypeScript 5.8, new architecture on. Only the Android native project is
  committed (no `ios/` directory), but the code stays portable to both platforms.
- UI is react-native-paper (MD3) with three frozen theme blocks - newsprint (default), light, dark - resolved by
  `resolveThemeName(mode, systemScheme)`. Navigation is `@react-navigation/native-stack` + drawer. State is valtio.
- The LLM client is hand-written (`src/llm/openai-client.ts`: XHR streaming + own SSE parser + incremental
  `tool_calls` aggregation) and the agent loop is hand-written (`src/llm/chat.ts`). OpenAI Compatible endpoints only.
- Long lists are `@shopify/flash-list` v2 (inverted, no `estimatedItemSize`).
- Hermes has no `TextEncoder`/`TextDecoder`/`Buffer`/`crypto.getRandomValues`, and RN `fetch` has no streaming
  response body - both shape the code (see [gotchas](docs/agents/gotchas.md)).
- Metro and Babel stay at RN defaults; the one sanctioned extra plugin is
  `@babel/plugin-transform-export-namespace-from` (zod v4's ESM build). Never add resolver/transform hacks to paper
  over a bundling problem - root-cause it.
- App state lives **outside** the Project directory, so a Project is pure user files and the only reserved path
  segment is `.git`.
- **Rule 14 - all copy is en-US**, user-facing and model-facing alike: system prompt, tool and parameter
  descriptions, tool results and `error` fields (including `Tool execution failed`, `Unknown tool:`,
  `This call was rejected`), and every Dialog / Snackbar / badge / card label. Never introduce non-English strings;
  the full list of model-facing constants is in
  [rule 14](docs/agents/tools-and-permissions.md#rule-14--all-copy-is-en-us).

## Source of truth

| Question | Authority |
| --- | --- |
| App version / versionCode / applicationId / entry file | `.env.dev`, `.env.github`, `.env.github_canary` (dotenv only; `package.json` `version` is metadata) |
| The tool list and its permission classes | `src/core/agent-modes.ts` (`READ_TOOLS` / `WRITE_TOOLS` / `RUNNER_TOOLS`) |
| Tool arguments, executors and limits | `src/llm/tools.ts` |
| Runner wire protocol | `docs/runner-protocol.md`, mirrored by hand in `src/core/runner-protocol.ts` and `packages/cafebeeai-runner/src/protocol.ts` |
| Transfer document kinds | `src/core/transfer.ts` (`ALL_KINDS`) |
| App icons | the installed artifacts under `android/app/src/main/res/mipmap-*/` + `sketch/appicon.png` (rule 13) |
| Secrets | EncryptedStorage only, never the sandbox file system (rule 29) |
| Theme tokens | the frozen blocks in `src/app/app.ui.theme.ts` - never a hand-written one-off hex |

## Data layout (private sandbox, invisible to users)

```
iOS: <Library>/Application Support/cafebeeai/     Android: <filesDir>/cafebeeai/
├── providers.json            # global provider registry (no secrets)
├── app-settings.json         # persisted app preferences (rule 31): theme_mode / reasoning_mode / font_scale /
│                             #   completion_notifications / experimental_auto_nudge / experimental_nudge_text;
│                             #   shape == the v1/app_settings transfer doc (rule 38); the retired
│                             #   auto_approve_writes / runner_enabled keys are ignored on read, never written back
├── system-prompt.json        # the ONE app-level System Prompt (rule 35): { kind: "v1/system_prompt", spec: { value } }
│                             #   - the file IS its own transfer document; the legacy system-prompts.json registry
│                             #   file is deleted at startup
├── tool-modes.json           # Agent Mode custom rows ({ modes: [{ id, name, tools }] }, rule 4); built-ins are code
├── skills.json               # global Skills registry (no secrets) - rule 36
├── runners.json              # global remote-runner registry (names/URLs/tags only; no tokens) - rule 40
├── runner-ca.json            # the app-owned runner CA + leaf certificates (public halves only) - rule 40
├── git-credentials.json      # git credential metadata (secret halves in EncryptedStorage) - rule 34
├── git-options.json          # author name/email, sslVerify, hostKeyPolicy - rule 34
├── git-known_hosts           # TOFU-persisted host keys - rule 34
├── project-sweeper.json      # last orphan-sweeper run stamp (one run per 14 days)
├── last-project.json         # last working project id ({ kind: "v1/last_project", project_id }) - device-local
│                             #   UI memory, never exported
├── (secrets)                 # API keys, custom header values, git secrets and runner tokens live in
│                             #   EncryptedStorage (Keychain / EncryptedSharedPreferences), NOT in a file - rule 29
├── project-meta/             # app-owned per-project state, outside the Project dir (see history for the move)
│   └── <uuid-nodashes-lowercase>/
│       ├── config.yaml            # kind: v1/config (preferences / git / static_fs)
│       ├── chats/<uuid>.json      # one file per conversation (conversation + messages), atomic writes
│       └── ui/conversation_<uuid>.json  # draft + lastReadId + followUps (queued follow-ups, rule 24); high-frequency small writes, never in exports
└── projects/
    └── <uuid-nodashes-lowercase>/     # default project = all-zero uuid (cannot be deleted/renamed, "Default")
        └── <user files...>            # PURE user files - no app state lives here
```

Cache (`CacheDir/exports/`, 24 h TTL sweep, never self-deleting right after a share) holds export zips, shared
markdown, "Open with..." snapshots, `download_file` staging and staged transfer YAML. The orphan sweeper and the
export/import zip semantics are in
[Data layout notes](docs/agents/storage-and-transfer.md#data-layout-notes).

## Directory map

```
src/
  flavors/index.dev.js | index.github.js   # entry points (githubCanary reuses index.github.js - no third entry)
  app/        # singletons (kApp bootstrap) / navigator / theme (frozen token blocks, fs()) / constants
  core/       # storage + domain: fs, file-sniff, paths, projects, chats, config, secrets, providers, system-prompts,
              #   skills, skill-hub, agent-modes, git{,-options,-credentials,-cred-yaml,-status}, zip-pack, format,
              #   async-json, ui-state, project-sweeper, last-project, providers-cleanup, export-downloads,
              #   import-export, text-editor, base64, uuid, lazy;
              #   transfer engine = transfer + transfer-registry + app-settings + the per-kind *-transfer modules;
              #   runner = runners, runner-tls, runner-ca, runner-protocol, runner-client, runner-extract
  llm/        # openai-client (XHR + SSE) / chat (agent loop, retry, AGENTS.md injection) / tools / eval-doc
  state/      # valtio stores: runtime, chat (session registry), toolflow, evalflow, runnerflow, unread, answer,
              #   reasoning, follow-up, staticfs, git, notifications, notification-nav, modelpicker, notice, toast,
              #   settings
  ui/
    components/   # markdown, reasoning-block, tool-card, message-bubble, app-dialog, confirm-dialog, dialog-button,
                  #   dialog-compact, app-pressable, option-row, tag-button, code-block, mirrored-scroll,
                  #   yaml-transfer, export-to-downloads, file-type, sidebar
    host/         # global-hosts (Snackbar + problem notice) and eval-host (hidden run_javascript WebViews)
    screens/chat/      # chat, message-list, chat-input-bar, input-more-panel, stream-indicator, conversations,
                       #   model-picker, agent-mode-picker, agent-mode-edit, draft-editor, skill-hint-strip,
                       #   follow-up-strip, follow-up-full, runner-chip-strip, runner-summary, runner-cli,
                       #   tool-detail, answer-full, reasoning-full
    screens/projects/  # project-manage, project-files, file-preview, empty-project-wizard, static-fs, static-fs-root-picker
    screens/settings/  # settings, providers, provider-form, about, system-prompt (singleton editor), skills,
                       #   skill-hub, experimental, background-notifications, battery-optimization,
                       #   git-credentials, git-options, git-trusted-hosts, remote-runner, runners, runner-form,
                       #   runner-ca
    screens/git/       # git-control (Remote/Pull/Push), git-remote, git-clone, git-config
    screens/shared/    # text-editor (validate/onSave contract, monospace, readOnly viewer)
    screens/debug/     # debug showcase + git / zip / notification harnesses (APP_DEBUG-gated)
  vendor/     # pre-existing misc library - do not edit
packages/react-native-pocket-git/       # local JGit TurboModule (rule 34)
packages/react-native-app-notify/       # notifications + battery optimization (rule 39)
packages/react-native-export-downloads/ # "Export to Downloads" (rule 19)
packages/react-native-runner-http/      # SecureRandom + runner HTTP/HTTPS transport, CA-pinned (rule 40)
packages/react-native-netaddrs/         # network interface address enumeration for the file server (rule 33)
packages/cafebeeai-runner/              # the standalone runner SERVICE (rule 40; own tsconfig + deps)
docs/runner-protocol.md                 # runner wire spec
docs/agents/                            # the rule set this file indexes
.github/workflows/                      # quick-check.yml, release.yml, release-canary.yml (rule 32)
android/app/src/main/                   # namespace io.github.luo3house.cafebeeai, no flavor source sets
sketch/appicon.png | appicon.html       # launcher artwork master
.env.dev | .env.github | .env.github_canary   # committed dotenv source of truth; per-dev overrides go to .env.*.local
```

## Key rules

Numbered 1-44; the number is the citation used across the codebase. Full text is one click away.

1. [No imperative native RN UI](docs/agents/ui-conventions.md#rule-1--no-imperative-native-rn-ui) - `Alert` / `ToastAndroid` / `ActionSheetIOS` are banned and so are Paper `Dialog` / `Modal`; use `AppDialog`, `showNotice`, `showToast`, Paper `Menu`.
2. [Pressable is only the event layer](docs/agents/ui-conventions.md#rule-2--pressable-is-only-the-event-layer) - never rely on Pressable `style`; styles go on an outer View (`AppPressable`).
3. [Tool scope is locked to the Project directory](docs/agents/tools-and-permissions.md#rule-3--tool-scope-is-locked-to-the-project-directory) - normalized, inside-root, `.git` reserved; root tolerance is per tool.
4. [Agent Mode tool gate](docs/agents/tools-and-permissions.md#rule-4--agent-mode-tool-gate) - per-tool tri-state `deny` / `ask` / `approve` bound per conversation; five read-only built-ins; one rejection string.
5. [The file-type gate is content, not extension](docs/agents/tools-and-permissions.md#rule-5--the-file-type-gate-is-content-not-extension) - any NUL in the decoded text is binary; UTF-16 refused; pre-read caps 8 MB / 512 KB / 256 KB.
6. [Retry and timeout policy](docs/agents/chat-runtime.md#rule-6--retry-and-timeout-policy) - no retry button; at most 3 in-place sends per request; timeouts bite HTTP requests, never the flow.
7. [Streaming semantics](docs/agents/chat-runtime.md#rule-7--streaming-semantics) - parallel across sessions, one turn per session; stop keeps the partial output plus a marker.
8. [Preference persistence](docs/agents/chat-runtime.md#rule-8--preference-persistence) - `config.yaml`, 500 ms debounce, zod; only a `kind` mismatch counts as empty; pending deltas merge on read.
9. [Exported markdown](docs/agents/chat-runtime.md#rule-9--exported-markdown) - final Q&A text only, `<conversation name>-<timestamp>.md`.
10. [Model selection and the chat input bar](docs/agents/chat-runtime.md#rule-10--model-selection-and-the-chat-input-bar) - session-sticky binding first; `ModelPicker` is a page; the Agent Mode roundel; the expand-editor trigger is geometric, never a raw pixel compare.
11. [Native Text needs an explicit theme color](docs/agents/ui-conventions.md#rule-11--native-text-needs-an-explicit-theme-color) - RN's default does not follow the Paper theme.
12. [Message row layout](docs/agents/ui-conventions.md#rule-12--message-row-layout) - user bubble, assistant article with no bubble, one footer gear row, compact markdown, chat bubbles not selectable.
13. [App icons come from iconkitchen](docs/agents/android-release-ci.md#rule-13--app-icons-come-from-iconkitchen) - app-side files are install artifacts; the About hero re-exports from `sketch/appicon.png`.
14. [All copy is en-US](docs/agents/tools-and-permissions.md#rule-14--all-copy-is-en-us) - model-facing and user-facing alike; the constant list lives with the rule.
15. [Reasoning display modes](docs/agents/ui-conventions.md#rule-15--reasoning-display-modes) - `min` / `inline` / `scroll` / `full`, toggled by icon buttons only; default `min`.
16. [Tool cards](docs/agents/ui-conventions.md#rule-16--tool-cards) - one line per parameter/result/error, fixed status vocabulary and colors, title tap opens `ToolDetail`, unknown tools get the read-only card.
17. [Input more panel](docs/agents/ui-conventions.md#rule-17--input-more-panel) - the "+" toggle, a fixed 2-row grid reservation, and the six current tiles.
18. [Conversation switching and unread badges](docs/agents/ui-conventions.md#rule-18--conversation-switching-and-unread-badges) - header title + list icon, row badges, the sidebar bell; explicit entry marks read, auto-binding never does.
19. [Project files page](docs/agents/files-page.md#rule-19--project-files-page) - every entry listed except `.git`, header-centralized actions, breadcrumbs, diff badges, `FilePreview` with its 5 MB / 512 KB caps.
20. [No emoji in the UI](docs/agents/ui-conventions.md#rule-20--no-emoji-in-the-ui) - MaterialCommunityIcons only, verified against the glyphmap before use.
21. [Dialog input auto-focus](docs/agents/ui-conventions.md#rule-21--dialog-input-auto-focus) - `useModalInputFocus` (300 ms), never `autoFocus`.
22. [Reasoning full page header](docs/agents/ui-conventions.md#rule-22--reasoning-full-page-header) - exactly one header; export-as-markdown + copy at the bottom.
23. [Conversation auto-summarization](docs/agents/chat-runtime.md#rule-23--conversation-auto-summarization) - exactly once, keyed on `summaryAt`; a manual name is never overwritten.
24. [Chat scroll position and the stream indicator](docs/agents/chat-runtime.md#rule-24--chat-scroll-position-and-the-stream-indicator) - delayed scroll on send, immediate on switch, never on focus; the indicator hides while waiting on a human.
25. [Pull-to-refresh and focus refresh](docs/agents/ui-conventions.md#rule-25--pull-to-refresh-and-focus-refresh) - every list page.
26. [Answer full page](docs/agents/ui-conventions.md#rule-26--answer-full-page) - selectable non-compact markdown plus copy.
27. [Management-page list standard](docs/agents/ui-conventions.md#rule-27--management-page-list-standard) - `Card` + `Card.Title` rows, page actions in `headerRight`, no full-width buttons or stats cards.
28. [Multi-session registry](docs/agents/chat-runtime.md#rule-28--multi-session-registry) - one `SessionEntry` per `(projectId, convId)`, no concurrency cap, LRU 10, debounced persist, a separate UI-state file, terminal-only read markers.
29. [Secrets live in EncryptedStorage](docs/agents/storage-and-transfer.md#rule-29--secrets-live-in-encryptedstorage) - own manifest, `rebuild()` guarantees zero orphan secrets.
30. [Providers transfer and the shared TextEditor](docs/agents/storage-and-transfer.md#rule-30--providers-transfer-and-the-shared-texteditor) - uncontrolled editor, `readOnly` viewer, the `validate` / `onSave` contract.
31. [App-level font scale](docs/agents/ui-conventions.md#rule-31--app-level-font-scale) - `fs(theme, px)` is the single entry point; a raw RN `Text` without an explicit size never follows the setting.
32. [GitHub Release and dotenv source of truth](docs/agents/android-release-ci.md#rule-32--github-release-and-dotenv-source-of-truth) - dotenv is authoritative, signed builds are CI-only, `npm install` never `npm ci`, only NDK + Gradle are cached.
33. [Static file server](docs/agents/integrations.md#rule-33--static-file-server) - one Lighttpd slot process-wide, an explicit bind address, an app-side IPv4 address list, config locked while running, in-project serve-root override.
34. [Git client](docs/agents/integrations.md#rule-34--git-client) - JGit via `react-native-pocket-git`, Pull/Push/clone only, credentials in EncryptedStorage, status classification shared with `git_diff`.
35. [System Prompt](docs/agents/chat-runtime.md#rule-35--system-prompt) - one app-level prompt edited as a YAML `value:` document; variables substitute at wire-build time only.
36. [Skills and the Skill Hub](docs/agents/chat-runtime.md#rule-36--skills-and-the-skill-hub) - `/name ` expands at send only, the candidate strip completes the token, hub `[Add]` copies a snapshot.
37. [Project AGENTS.md auto-injection](docs/agents/integrations.md#rule-37--project-agentsmd-auto-injection) - a leading wire-only system message, < 1 MiB, never history, never exported.
38. [Unified app-level YAML transfer](docs/agents/storage-and-transfer.md#rule-38--unified-app-level-yaml-transfer) - eight kinds, the `-- DEDUCTED --` sentinel, a three-phase atomic import, six surfaces.
39. [Completion notifications and battery optimization](docs/agents/integrations.md#rule-39--completion-notifications-and-battery-optimization) - opt-in local notifications, one per conversation, whitelist guidance only.
40. [Remote runner](docs/agents/integrations.md#rule-40--remote-runner) - four tools with a required `runner_id`, id-based routing, CA-pinned HTTPS, caps are hard failures, `env_gone` self-heals.
41. [Experimental auto-nudge](docs/agents/chat-runtime.md#rule-41--experimental-auto-nudge) - a network-layer nudge after a silent reply, at most 2 per turn, default off.
42. [Runner user exec console](docs/agents/integrations.md#rule-42--runner-user-exec-console) - the human's own exec in the conversation's environment; the transcript is page memory only; Close is a force close.
43. [zip_directory](docs/agents/tools-and-permissions.md#rule-43--zip_directory) - the `base` + `paths` grammar shared with `runner_upload`; 128 MB / 10 000 files.
44. [run_javascript](docs/agents/tools-and-permissions.md#rule-44--run_javascript) - a hidden one-shot WebView, browser DOM (not Node), sealed network, 32 757 B code / 10 s / 64 KB result.
45. [Launch screen](docs/agents/android-release-ci.md#rule-45--launch-screen) - `react-native-bootsplash` from `sketch/splash-logo.svg`; system day/night only (`values-night` hand-written); hide after nav ready + `kApp().ready`, each capped at 2 s.

## Docs map

| File | Covers |
| --- | --- |
| [docs/agents/tools-and-permissions.md](docs/agents/tools-and-permissions.md) | the 14-tool table, rules 3, 4, 5, 14, 43, 44 |
| [docs/agents/chat-runtime.md](docs/agents/chat-runtime.md) | rules 6, 7, 8, 9, 10, 23, 24, 28, 35, 36, 41 |
| [docs/agents/ui-conventions.md](docs/agents/ui-conventions.md) | rules 1, 2, 11, 12, 15, 16, 17, 18, 20, 21, 22, 25, 26, 27, 31 + theme and navigation conventions |
| [docs/agents/files-page.md](docs/agents/files-page.md) | rule 19 |
| [docs/agents/storage-and-transfer.md](docs/agents/storage-and-transfer.md) | rules 29, 30, 38 + data layout notes + the `lazyInit` singleton convention |
| [docs/agents/android-release-ci.md](docs/agents/android-release-ci.md) | rules 13, 32, 45 |
| [docs/agents/integrations.md](docs/agents/integrations.md) | rules 33, 34, 37, 39, 40, 42 |
| [docs/agents/gotchas.md](docs/agents/gotchas.md) | every hard-won library and platform trap, flat and linkable |
| [docs/agents/history.md](docs/agents/history.md) | timeline, retired features, rule tombstones, known comment drift, known repo issues |
| [docs/runner-protocol.md](docs/runner-protocol.md) | the runner wire protocol (rule 40) |
