# History

Changelog narrative moved out of the rules on purpose: a rule states what holds **now**, this file records what
changed and what no longer exists. Guard clauses ("never re-add", "do not fix back") stay in the rules themselves.

## Timeline

- **2026-11-15** - plaintext `secrets.json` dropped; provider keys and custom header values moved to
  EncryptedStorage (rule 29). Breaking, no migration: `load()` deletes a leftover file and keys are re-entered once.
- **2026-11-17** - brand rename PocketLLM -> CafebeeAI as a clean break (rule 32 data-layout keys); no migration
  shims for old installs or old export zips. The `react-native-pocket-git` package identity is deliberately not
  renamed (library namespace is brand-independent).
- **2026-11-18** - per-project app state moved out of the Project directory into `project-meta/<uuid>/`; breaking,
  no migration. Same day, two CI failures were root-caused and are now gotchas: jetifier inflating the AAR chain
  under a 2 GB heap, and a `DEBUG` dotenv key colliding with AGP's implicit `BuildConfig.DEBUG`.
- **2026-11-19** - zod upgraded `^3.25` -> `^4.6` to clear GHSA-mrhx-c7xc-m3w5; zero `src/` lines changed, but
  Metro needed `@babel/plugin-transform-export-namespace-from` for zod's ESM build.
- **2026-11-23** - rules 35 and 36 introduced (system prompt registry, then skills).
- **2026-11-24** - rule 38 unified YAML transfer engine landed and rule 30's standalone providers script became a
  kind adapter; rule 31 flipped to persisted app settings (`app-settings.json`).
- **2026-11-26** - skill expansion reworked to send-time only (`expandSkillsOnEdit` deleted, candidate strip became
  tappable); the file-type gate became a content probe (rule 5); rule 39 notifications and battery guidance added.
- **2026-11-27** - rule 40 remote runner complete on both ends; npm caching removed from CI while NDK + Gradle
  caching were added (rule 32); per-flavor Android source sets removed; the PKCS#8 EC DER depth bug was found on the
  first real `v1/tls_ca` import.
- **2026-11-28** - the largest single-day rework: agent-mode permission became tri-state `deny / ask / approve` with
  a fifth `Disabled` built-in (rule 4); `show_form` and its whole form pipeline removed; the system prompt became an
  app-level singleton (rule 35); rule 41 auto-nudge plus the empty-reply and `MAX_STEPS` verdict fixes; rule 42
  runner user exec console with force close; rule 43 `zip_directory`; `runnerEnabled` removed (the four runner tools
  are always offered); `runner_id` became required; `build_project` and the WebContainer sandbox tree removed; the
  ~40 MB `runner_download` OOM fixed with windowed bridge primitives.
- **2026-11-29** - built-in agent modes became view-only (locked editor, Duplicate as the path to a changeable copy).
- **2026-12-28** - the chat bottom block became ONE `inputGroup` (runner strip + skill strip + follow-up strip +
  input bar + `+` panel) and the floating `StreamIndicator` now anchors at its top edge, so it no longer overlaps
  a chip strip (rule 24); the streaming assistant bubble's visible "Generating…" line was removed and replaced by
  a fixed-height blank placeholder (icon + text at `opacity: 0`, rule 12) - the indicator is the single
  in-progress status surface.
- **2026-12-25** - runner env responses (`POST /v1/envs`, `upload`, exec `exit` / `error`) now carry `expires_at`
  (ISO 8601 UTC, `lastUsedAt + idle_ttl`, a hint only); the app stores the latest value per env and forgets expired
  records on app-level hooks (app resume, conversation show, runner screen focus, after runner operations; trailing
  1.5s / max wait 2s debounce). Local forget only - no `/release`, no in-flight exemption, no polling timer; the next
  tool call creates a fresh empty env. Protocol change is breaking (no back-compat shim, same-commit rule).
- **2026-12-29** - canary CI now sweeps all old `github-canary-*` releases (paginated prefix-filtered
  `gh release delete --yes`, tags kept, stable untouched) after the APK passes `apksigner` verification and before
  publishing, so only the newest canary remains (rule 32); an existing same-version tag is force-moved to the built
  commit so the release still points at `$GITHUB_SHA`.

## Retired features

| Retired | Replaced by |
| --- | --- |
| `show_form` tool, `formflow` store, `llm/form-doc.ts`, the `TOOL_CALL_FORM_BRIDGE_PREFIX` dotenv key | nothing - historical parts render as the generic read-only unknown card (rule 16) |
| `build_project` / WebContainer sandbox (`react-native-sandbox-srv`, `buildflow`, `sandbox-doc`, `playground-doc`) | the remote runner (rule 40); no on-device build fallback exists |
| system prompt registry (picker dialog, CRUD page, per-conversation `systemPromptId`, built-in Ask/Code rows, `system-prompts.json`) | one app-level prompt in `system-prompt.json` (rule 35) |
| `auto_approve_writes` setting and the "Auto-approve" page | the agent-mode gate (rule 4) |
| two-state per-tool switch map (ON = run, OFF = ask) | tri-state `deny / ask / approve` (rule 4) |
| `runner_enabled` switch and its enable ConfirmDialog | the four runner tools are always in `buildTools()` (rule 40) |
| "Reset environment" UI action | force **[Close]** on the Runner CLI / Runner Summary -> `closeEnvironment` (rule 42) |
| `expandSkillsOnEdit` per-edit draft rewriting and its `diffRegion` logic | `expandSkillsAtSend` at send time (rule 36) |
| "don't ask again in this session" and `WriteToolScope` | removed together with the approval dialog |
| Paper `Dialog` / `Modal` | `AppDialog` (rule 1, plus the new-architecture gotcha) |
| `dangerContained` TagButton tone and the red overwrite Approve | theme-toned affirmative pill (rule 16) |
| `hand-back-right-off` rejected icon | `close-circle-outline` for every card (rule 16) |
| `ConversationDialog` Modal | the full-screen `Conversations` page (rule 18) |
| app-owned `OpenFileModule` and its FileProvider / `file_paths.xml` | blob-util `open.file` over a cache snapshot (rule 19) |
| "attach a file to the message" in the input bar | Files panel import + `read_file` (rule 5) |
| dot-entry hiding on the Project files page | every entry is listed; only `.git` is reserved (rule 19) |
| `react-native-sse` | the hand-written XHR + SSE parser (rule 6 / gotchas) |
| the singleton `chatSession` | the `chatSessions` registry (rule 28) |
| `iconkitchen/` export directory as the icon source | absent from this checkout - see Known repo issues |

## Rule tombstones

Rule numbers are a stable interface: `src/**` comments, `.github/workflows/*.yml` and `packages/**` cite them by
number. Numbers are therefore never reused and never renumbered. A rule that is retired keeps its number as a
one-line tombstone in the root `AGENTS.md` rule index pointing here, and new rules take the next free number
(44 = `run_javascript`). No rule has been retired yet - every number 1-44 is live.

## Known drift in code comments

Documentation-only defects found while auditing `AGENTS.md`. They are **not** fixed by this pass (no code was
touched); each row is a one-line comment or string correction waiting for a follow-up commit.

| # | Location | Current text | Should say | Severity |
| --- | --- | --- | --- | --- |
| D1 | `src/ui/screens/settings/settings.screen.tsx:38` | export dialog copy lists "(theme, reasoning mode, font size, **auto-approve**, completion notifications)" and only six kinds | the persisted keys are theme / reasoning mode / font scale / completion notifications / the two `experimental_*` keys; the stream carries all eight kinds (missing `v1/agentmode`, `v1/runner`) | high - user-visible copy |
| D2 | `src/core/app-settings.ts:3` | header names "auto-approve writes" as a persisted preference | contradicts the schema comment at L34-36: the key exists only for old-backup tolerance | medium |
| D3 | `src/core/app-settings.ts:7-8` | "The one-time ConfirmDialog before enabling auto-approve STAYS (rule 4)" | that dialog and page are gone; rule 4 is the tri-state agent mode | medium |
| D4 | `src/app/app.ts:57` | "theme / reasoning mode / font scale / auto-approve hydrate" | `hydrateAppSettings` reads theme, reasoning mode, font scale, notifications and the experimental keys | medium |
| D5 | `src/ui/screens/chat/chat.screen.tsx:13` | "keystroke expansion runs in onChangeDraft via `expandSkillsOnEdit`" | no such export exists; expansion is send-time only (`expandSkillsAtSend`), as L214 of the same file states | medium |
| D6 | `src/state/runnerflow.ts:61` | "a \"Reset environment\" action and, later, a status line" | no `resetEnvironment`; the API is `closeEnvironment` / `releaseForConversation` / `releaseForProject`, and the proxy holds only `active` | medium |
| D7 | `src/state/toolflow.ts:7` | "reads as OFF (approval required)" | tri-state vocabulary: unknown/missing reads as `ask` (L3-5 of the same file already say so) | low |
| D8 | `src/ui/components/tool-card.tsx:226` | "when the mode auto-approved the call" | when the mode's permission is `approve` | low |
| D9 | `src/ui/components/yaml-transfer.tsx:2-3` | "the four kind pages (Providers / Git Credentials / System Prompts / Skills header icons)" | six call sites: Providers, Git Credentials, Skills, Agent Mode, Runners and Settings; the System Prompt page has no transfer icons | medium |
| D10 | `src/ui/screens/settings/skills.screen.tsx:4` | "Flows mirror the System Prompts page" | the singleton System Prompt editor (rule 35), not the retired registry page | low |
| D11 | `src/core/transfer.ts:6,19,146` | "Seven kinds are live" / "seven kind modules" / "Settings accepts all seven" | `ALL_KINDS` carries eight kinds (`v1/agentmode` is missing); there are eight kind modules (app-settings is inline in transfer-registry) | medium |
| D12 | `src/ui/screens/chat/agent-mode-edit.screen.tsx:2,13,66` | "13 rows" / "the 13 permissions" / "all 13 keys" | `ALL_TOOLS` has 14 tools | medium |
| D13 | `src/ui/screens/chat/agent-mode-picker.screen.tsx:77` | fallback string `"ask 13"` | 14 tools (`"ask 14"`) | low |
| D14 | `src/ui/screens/settings/runners.screen.tsx:80-81` | empty-state copy says the AI is "not offered the runner tools at all" until a runner exists | the four runner tools are always in `buildTools()` (rule 40); only `list_runners` reports no configured runner | medium - user-visible copy |
| D15 | `src/ui/screens/settings/settings.screen.tsx:178` | "Export all data" description lists "providers, git credentials, prompts, skills, settings, runners" | the stream is all eight kinds: also `v1/agentmode` and `v1/tls_ca` (runner CA) | high - user-visible copy |
| D16 | `src/ui/components/yaml-transfer.tsx:57` | `withSecrets` comment says "(providers / git credentials / full backup)" | also `runners` (`runners.screen.tsx:41` passes `withSecrets: true`) | medium |
| D17 | `src/core/transfer-registry.ts:6-7` | "Backup stream order (frozen)" ends at `runner registry` | the actual `renderAcceptedYaml` order ends with `agent modes` (and the header also omits the `v1/agentmode` kind from its list) | medium |
| D18 | `src/ui/screens/settings/settings.screen.tsx:45` | "The nine entries" | ten non-Debug entry rows (Providers, Projects, System Prompt, Skills, Skill Hub, Agent Mode, Background & Notifications, Remote Runner, Global Git Config, Experimental) | low |

## Known repo issues

Facts about the repository state, not about comments:

- **`webpack.config.js` is absent**, so `npm run web` and `npm run build:web` (`package.json:11-12`, both pointing at
  `--config webpack.config.js`) fail outright. The webpack toolchain devDependencies are still installed
  (`webpack`, `webpack-cli`, `webpack-dev-server`, `html-webpack-plugin`, `file-loader`, `url-loader`,
  `style-loader`). Either the config is restored or the two scripts and their dependencies are removed; the root
  `AGENTS.md` Quick start states the failure plainly so nobody re-discovers it.
- **`iconkitchen/` is absent**, although rule 13 names it the single source of app icons. What the repo carries is
  the installed artifacts (`android/app/src/main/res/mipmap-*/ic_launcher*`, `android/play_store_512.png`) and the
  master `sketch/appicon.png` + `sketch/appicon.html`. Rule 13 keeps its instruction (regenerate the export set
  before editing artifacts) and now also records that the directory is missing from this checkout.
- **`README.md` had drifted from the feature set**: it listed `show_form` among the tools, omitted `git_diff` /
  `zip_directory` / `run_javascript` / the runner quartet, carried the old brand in the hero image `alt`, and had no
  Git / Agent Mode / Skills / runner / notification entries. Fixed in this pass (Functions rewritten).
- **`package.json` `version` is `1.0.0`** while `.env.github` carries the released version. Rule 32 already says the
  field is metadata kept in sync by hand and dotenv is authoritative, so this is expected drift rather than a defect;
  it is recorded here because the rule no longer quotes concrete version numbers.
