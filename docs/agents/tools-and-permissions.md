# Tools and permissions

## Tool table

The single index for rules 3 / 4 / 5 / 43 / 44. Classes and the full tool list come from `src/core/agent-modes.ts`
(`READ_TOOLS` / `WRITE_TOOLS` / `RUNNER_TOOLS`); root tolerance and the content gate come from `src/llm/tools.ts`
and `src/core/file-sniff.ts`.

| Tool | Class | `"."` = Project root | Content gate | Pending card | Hard limits |
| --- | --- | --- | --- | --- | --- |
| `read_file` | READ | yes (`resolveDirPath`) | NUL probe, refuses binary/UTF-16 | generic gate | 8 MB read, 64 KB output truncation |
| `list_files` | READ | yes (`resolveDirPath`) | none | generic gate | 4 levels deep |
| `search_files` | READ | yes (`resolveDirPath`) | NUL probe + `isLikelyBinaryExtension` shortcut | generic gate | 256 KB per file, 8 MB total scan |
| `git_diff` | READ | yes, and the one tool that does not refuse `.git` | none (reads no file) | generic gate | 500 entries |
| `write_file` | WRITE | no (`resolveToolPath` refuses `.`) | none (confirmation is the gate) | rich hub card | — |
| `edit_file` | WRITE | no (`resolveToolPath` refuses `.`) | NUL probe, refuses binary/UTF-16 | rich hub card | 512 KB |
| `delete_file` | WRITE | no (`resolveToolPath` refuses `.`) | none | rich hub card | — |
| `download_file` | WRITE | no (`resolveToolPath` refuses `.`) | none (any file type may be stored) | rich hub card | 50 MB streamed, 300 s stall watchdog |
| `zip_directory` | WRITE | yes (`resolveZipRelPath`, empty = root) | none | rich hub card | 128 MB / 10 000 files |
| `run_javascript` | WRITE | not a path tool | none | rich hub card | 32 757 B code, 10 s wall clock, 64 KB result |
| `list_runners` | RUNNER | not a path tool | none | generic gate | 5 s per health probe, in parallel |
| `runner_upload` | RUNNER | yes (`collectSelection`, the rule-43 grammar) | none | rich hub card | 20 MB / 2 000 files |
| `runner_exec` | RUNNER | not a path tool | none | generic gate | timeout clamped to 10-1800 s, output tail 32 KB |
| `runner_download` | RUNNER | project-relative destination | none | rich hub card | 50 MB / 200 files |

Path resolution is per tool on purpose (rule 3): `resolveToolPath` cannot express the Project root at all
(`normalizeRelativePath(".")` is `""`, which its `!normalized` guard rejects), so the tools whose `"."` means
"the whole Project" resolve through `resolveDirPath` or `resolveZipRelPath`. `normalizeRelativePath` clamps `..`
(pops the segment) rather than rejecting it, so no path can ever climb above the Project root.

## Rule 3 — Tool scope is locked to the Project directory

**Tool scope locked to the Project directory**: `read_file` / `write_file` / `list_files` / `search_files` / `git_diff` / `edit_file` / `delete_file` / `download_file` / `zip_directory` (a retired tool name such as the removed `show_form` survives only in imported history and renders as the generic read-only unknown card, rule 16); paths are normalized and then verified to be inside the project root, and the reserved `.git` segment is rejected (prevents `../` escapes and the model eating repo internals; app state lives outside the Project in `project-meta/`, so nothing else needs reserving; **all other hidden files/directories are allowed**, e.g. `.env`/`.gitignore`/`.github/` - the Project files page lists and manages them the same way, Rule 19). **Root tolerance is per tool, not global**: `read_file` / `edit_file` / `list_files` / `search_files` resolve through `resolveDirPath` (`llm/tools.ts`, built on `core/paths` `normalizeProjectPath`) so `path: "."` means the Project root - they check existence / directory-ness immediately afterwards. `write_file` / `delete_file` keep the strict `resolveToolPath` (`"."` stays an `Invalid path: .` error) because a root-tolerant path there would write the Project root or `unlinkRecursive` it. **`git_diff` accesses no file at all**, so it is also the one tool that does not refuse the `.git` segment - such a path can only filter to an empty listing (see Rule 34).

## Rule 4 — Agent Mode tool gate

**Tool approval = the Agent Mode gate (per-tool, per-conversation)**: every tool call resolves the conversation's
bound mode (`Conversation.agentModeId`, sticky like the model binding) and asks it one question - run it, ask the
human, or refuse it (`src/core/agent-modes.ts`, `src/state/toolflow.ts`).

- **Permission is a three-value enum**, not a switch: `approve` = the call runs immediately and no card ever
  appears; `ask` = the call pauses on a pending approval card and the human decides; `deny` = the call does not
  run, a terminal `Rejected` card appears, nobody is asked and no "Needs attention" notification fires.
  A missing or unknown tool key reads as `ask` - the conservative default. `normalizeTools` is the ONLY
  normalization entry point and migrates legacy booleans losslessly (`true` -> `approve`, `false` -> `ask`), so an
  old `tool-modes.json` keeps its modes.
- **One string for every refusal**: `This call was rejected` (`state/toolflow.ts` `USER_REJECTED_ERROR`). A mode's
  `deny` and a human's Reject are deliberately indistinguishable to the model, so it never reads "the user just
  said no" out of an automatic refusal and re-asks. There is no tool-name placeholder in it.
- **Five built-in modes**, reserved all-zero-uuid ids `...0001`-`...0005`, read-only, never exported, in fixed list
  order: **Untrusted** (`ask` on all 14 - "I do not trust this conversation" is a policy, not a hole), **Read**
  (READ `approve`, WRITE + RUNNER `deny` - the default for new sessions), **Edit** (READ + WRITE `approve`, RUNNER
  `deny`), **All** (everything `approve`), **Disabled** (everything `deny`). A built-in is a FIXED POLICY with no
  editable map: anything its allow-list does not cover is `deny`, and Untrusted is the sole exception using an
  all-`ask` map. **Built-ins cannot be edited** - `View permissions` opens the editor locked (inert segments, no
  save icon, a note pointing at Duplicate), and `readOnly` is derived from `mode.builtin`, never from a route flag.
- **Custom modes carry a full 14-key map** and are edited on the `AgentModeEdit` page ("Approve tools"): rows in
  fixed READ -> WRITE -> RUNNER order, each row = tool name + its `TOOL_SUMMARIES` subtitle on the left and an
  inline **three-segment pill** on the right (icons only, Paper `Icon` - three word labels do not fit beside
  `runner_download`, and emoji are banned by rule 20; one outer radius with plain 1px separators, never a `Switch`).
  The name is not edited here (create arrives with `route.params.name` from the picker's name dialog, rename lives
  in the picker's row menu); the header save icon is the only writer and Back discards without a second confirm.
- **Binding and switching**: absent/deleted id falls back to Read lazily at read time (nothing is rewritten); new
  conversations start from the app's last-used mode (a CacheDir cache file `agent-mode-last.json`, so losing it
  merely falls back to Read). A mode switch takes effect on not-yet-executed calls immediately, including mid-turn
  tool steps; already-pending cards never change.
- **Picker and management are the same full-screen page** (`AgentModePicker`): the roundel in the input bar opens
  it bound to the conversation and highlights the bound mode; the Settings "Agent Mode" row opens it as pure
  management where every row behaves identically and NO row is highlighted, because the last-used mode is a cache
  for new conversations rather than a setting. Trash deletes with a ConfirmDialog (deleting the active mode -> Read);
  header `+` -> name dialog -> an editor starting from all-`ask`; copying an existing mode goes through the row
  menu's Duplicate, never an implicit template.
- **Transfer** kind `v1/agentmode` (`{ id?, name, tools }`): unknown `tools` keys ignored, built-in ids rejected,
  case-insensitive name collision = skip + report (rule 38).
- **There is no app-level auto-approve toggle** - the retired `auto_approve_writes` key is read by nothing and the
  old "Auto-approve" page is gone. Switching modes shows no ConfirmDialog.
- **Card forms**: `write_file` / `edit_file` / `delete_file` / `download_file` / `zip_directory` /
  `run_javascript` / `runner_upload` / `runner_download` keep their rich hub cards when gated; `read_file` /
  `list_files` / `search_files` / `git_diff` / `list_runners` / `runner_exec` pause on the **generic gate card**
  (`GenericGateToolCard`: title + a `Target:` line + [Reject][Approve]; body tap opens ToolDetail carrying the
  approvalNote "The call runs after approval."; Approve runs the call with its original arguments - reads are
  non-destructive, nothing is frozen).
- **Approve executes the frozen snapshot** on the rich cards: approval writes exactly the card's content to disk
  without re-checking a file fingerprint (`delete_file` freezes path + the file/folder flag and the unlink runs
  only at execution time; `download_file` freezes **URL + target path** and the body is fetched at execution time;
  `run_javascript` freezes the `code` snapshot). If a file changed externally while confirmation was pending, the
  user tells the model "I've updated XX, please take another look" to drive a re-read.
- **stop / preempt / delete return `user_cancelled`** (the card shows "Cancelled"; an in-flight download
  additionally cancels the native task through the turn's abort signal handed to `ToolExecContext.signal`).
  Pending items and cancellations are scoped by `(projectId, convId)` (`cancelWriteConfirmationsFor`), so parallel
  sessions never hurt each other.

## Rule 5 — The file-type gate is content, not extension

**File-type gate = CONTENT, not extension** (`src/core/file-sniff.ts` `detectContentKind`): `read_file` / `edit_file` / `search_files` decide by looking at the text they already read, because an extension whitelist can never be complete (it rejected `Makefile`, extension-less scripts, `.conf` and `.svg`, while passing a PNG renamed to `.md`). The rule is the git one - **any NUL in the decoded text means binary** (VS Code's text-buffer gate agrees) - with two deliberate deviations: the scan covers the whole string instead of git's 8000-byte window (the pre-read caps below make that affordable; git's window is a per-blob performance compromise we do not share), and a leading UTF-8 BOM is skipped. **Pre-read caps bound the cost of deciding**: `read_file` refuses above **8 MB**, `edit_file` above **512 KB** (aligned with the Files page's edit cap - `edit_file` reads the whole file and rewrites it), `search_files` keeps 256 KB/file + an 8 MB total scan budget. `read_file` still **truncates the output above 64KB** with a notice. **Refusals are en-US and actionable**: `Cannot read binary file: <path>` / `Cannot edit binary file` / `Unsupported text encoding (UTF-16LE|UTF-16BE): <path>` (UTF-16 is REFUSED, never decoded - `readText` already destroyed the bytes, and "convert it to UTF-8" is the fix; the endianness is guessed from NUL alternation, so a wrong guess only changes the wording). **Deliberately NOT detected**: 8-bit legacy encodings (GBK / latin-1 / Shift-JIS) contain no NUL and pass, exactly as before - no new rejection was invented - and Chinese-only UTF-16 is invisible at string level. **There is no magic-number table, no content MIME sniffer and no magika** (see [Gotchas](gotchas.md) for why each was rejected); `mimeForFile` stays synchronous and name-only. `write_file` is NOT content-gated - user confirmation is its gate - and `download_file` may store **any** file type (CDN assets include fonts/images; the probe gates what enters the prompt, not what lands in the Project). Attachments appear only in **historical messages** (the input bar no longer offers "attach a file to the message"; files are imported via the Files panel -> project files page, and the model reads them with `read_file`).

## Rule 14 — All copy is en-US

**All project text is en-US - user-facing and model-facing alike (public release)**: model-facing strings include the default system prompt in `core/system-prompts.ts`, tool descriptions / parameter descriptions in `tools.ts`, and the results returned to the model plus `error` fields (including the `[Attached file: …]` prefix, `Tool execution failed`, `Unknown tool:`, `This call was rejected`). User-visible text (Dialog / Snackbar / bubble status badges / error records / tool card labels) is likewise en-US. **When adding a tool or editing a prompt, never introduce non-English copy** - nothing but English may reach the model or the UI.

## Rule 43 — zip_directory

**`zip_directory` = compress a Project selection into a .zip written inside the Project** (`llm/tools.ts` executor + `core/zip-pack.ts` packing core). **The `base` + `paths` grammar below is SHARED with `runner_upload`** (rule 40; one wording, two tools):
   - **Grammar**: `base` (REQUIRED, project-relative, `.` = project root) = naming root = default selection root; `paths` (optional, project-relative files or directories, a directory includes its contents recursively) = subset selection, **omitted or `[]` = everything under `base`**. Every `paths` item must resolve INSIDE `base` (`base` itself is legal = its contents, **no wrapper**); an outside item is a hard error naming both paths (`Path "x" is outside the base "y"` - never silently renamed or skipped). **Entry name = item path minus the `base` prefix** (injective: two different files can never collide on an entry name; overlapping selections like `src` + `src/a.ts` de-duplicate by entry name). `base` is the wrapper-layer switch - a required `base` makes the "first level is not the directory name" rule explicit on every call. Empty directories are not stored; `.git` is refused as an argument and skipped at every walk depth (`RESERVED_SEGMENTS`); every other dot entry packs like any file (rule 19); `..` is clamped by `normalizeRelativePath`.
   - **Output** (zip_directory only): project-relative `.zip`; default `<base>.zip` placed next to the base directory (`base="."` → `<sanitized project display name>.zip` at the root, `sanitizeFilename`); a missing `.zip` suffix is appended; when the output lands **inside** the packed tree it is excluded from the walk (never zips its own stale self).
   - **Write confirmation card** (toolflow bridge; the agent-mode gate governs; Reject = `This call was rejected`): the frozen snapshot is base + paths + output (rule 4), the walk + `zipSync` + write run at Approve, and the request-time count-only plan (statOf, no content read) feeds the approvalNote = overwrite warning (when the target exists) + `N files · M bytes as of request time. The archive is created after approval.`. Pending card body tap = the unified **ToolDetail** screen (approvalNote rides the route param, like delete/download). Done label = the archive size (`formatBytes`, the third rule-16 indicator exception alongside write's line count and download's size); card icon `folder-zip-outline`; detail row `Target: <base> → <output>`. Result `{ ok, path, files, bytes }` (`bytes` = archive size).
   - **Caps (fail fast, the message names the actual numbers)**: `ZIP_DIR_LIMITS` = **128 MB / 10 000 files** (`core/zip-pack.ts`), counted over the union of the selection; `zipSync({ level: 6 })` is whole-batch (peak ≈ 2× input), so the caps stay conservative - a streaming fflate `Zip` writer is the upgrade path if real packs ever outgrow them. The tool is Write-class in the agent mode, like the other file tools.
   - **Path resolution is `resolveZipRelPath` (`core/zip-pack.ts`), NOT `resolveToolPath`**: the latter throws `Invalid path: .` for the project root (`normalizeRelativePath(".")` is `""` and the `!normalized` guard rejects it), and the root is a primary zip target. `resolveZipRelPath(root, rel)`: empty normalized path = root, `..` clamped by `normalizeRelativePath` (can never climb above root), `.git` segments → `null` refused. `collectSelection({ root, base, paths, ... })` is the single walker both tools share (its `verb` parameter only rewords cap/empty errors: "zip"/"pack" vs "upload").
   - **Debug page `ZipDemoSection`** (`ui/screens/debug/zip-demo.section.tsx`, GitDemoSection-style step rows): deterministic offline fixture in `CacheDir/zip_demo` (dot file / nested dir / empty dir / `.git`), asserts base naming (no wrapper, dot in, `.git`/empty out) → root-based subset selection → overlap de-dup → outside-base refusal naming both paths → `zipSync`→`unzipSync` round trip → output self-exclusion → both caps (tiny custom limits) → path-guard clamp/refusal → cleanup. Zero user data.

## Rule 44 — run_javascript

**`run_javascript` = evaluate model-authored JavaScript in a hidden one-shot sandboxed WebView**
(`src/llm/tools.ts` executor + `src/state/evalflow.ts` queue + `src/llm/eval-doc.ts` page + the hidden host
`src/ui/host/eval-host.tsx` mounted under `GlobalHosts`).

- **Environment**: a browser DOM environment (`window` / `document` / timers / DOM APIs), **NOT Node.js** - no
  `require`, no `process`, no `fs`. The network is sealed (fetch / XHR / WebSocket unavailable) and native dialogs
  are impossible (rule 1). The code runs as an async function body: `return` produces the result and top-level
  `await` is allowed. The result is serialized in-page - functions, DOM nodes, cycles and BigInt become
  descriptive placeholders.
- **Limits** (`EVAL_LIMITS` in `llm/eval-doc.ts`): **32 757 bytes of code** (UTF-8, gated before anything mounts),
  a **10 s wall clock**, and a **64 KB result cap** (a larger result is truncated with a flag, never failed).
  The wall clock covers WebView mount + execution and starts when a slot opens - **the queue wait is not counted**.
- **Concurrency**: a FIFO queue with at most `MAX_ACTIVE = 3` mounted WebViews process-wide; a queued call simply
  waits and its card shows `Running`. Every settle path (result / error / timeout / stop / preempt) tears the
  WebView down by unmounting its runner. Abort and cancel settle with the `user_cancelled` error like the other
  resource-holding tools; a timeout returns `Evaluation timed out after 10 seconds`.
- **Host visibility**: the WebViews are mounted 1x1 with `opacity: 0` - a `display: none` / hidden WebView pauses
  JS on iOS. The host lives under `GlobalHosts` so background turns can evaluate while any screen is on top.
- **Permission and confirmation**: WRITE class in the agent mode (rule 4), and its confirmation rides the same
  `toolflow` bridge as the write tools with a frozen `code` snapshot - Approve executes exactly that code.
- The sandbox is an honest boundary at the "convention + result cap" level, not a security sandbox: model code can
  call `window.ReactNativeWebView.postMessage` directly, and the `settled` guard is what keeps the tool answer
  single-valued.
