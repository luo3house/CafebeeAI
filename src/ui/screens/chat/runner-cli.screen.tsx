/**
 * Runner CLI page (rule 42): the USER's own exec console on the conversation's live runner environment - the place
 * to run credential-bearing steps (host-defined shell functions like `release_xxx`) that must never travel through
 * the model. Deliberately NOT chat data: the transcript is page-memory only and never becomes a Conversation /
 * message / export / backup artifact, because the output may carry secrets.
 *
 * Layout mirrors the chat screen (the user asked for exact parity): FlashList `inverted` + the double-mirror
 * workaround (scrollbar back to the right, cells counter-mirrored), newest run at the bottom; each response carries
 * the chat-style footer (gear + small status text) whose whole row opens a Menu for per-response copy - the old
 * whole-transcript copy button is gone; the input bar replicates ChatInputBar's recipe (MD3 filled native multiline
 * auto-grow field + send/stop IconButton on the right) plus [up]/[down] history buttons that overwrite the field
 * with an earlier command (page-memory only). Bubble/output bodies respond to NO taps (chat rule 12 parity): the
 * ONLY entry to view/copy is the footer gear row's menu (`Open` = the TextEditor readOnly viewer).
 *
 * Lifecycle (rule 42): leaving the page (unmount) aborts the running command -> the connection drops -> the runner
 * kills the process group; pushing the copy viewer on top does NOT unmount this page (native-stack keeps it), and
 * backgrounding does NOT kill - a release legitimately runs for minutes. Commands run PARALLEL with the model's own
 * calls by decision (no app-side queue); the runner still serializes exec per environment, so a command may wait
 * behind a running build - that is normal, not an error. There is deliberately NO "Reset environment" here: an
 * environment dies on the runner's idle TTL (rule 40) and rebuilding one is the model's job, not a user action.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  Clipboard,
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  StyleSheet,
  TextInput,
  View,
} from "react-native"
import type { FlashListRef } from "@shopify/flash-list"
import { FlashList } from "@shopify/flash-list"
import { useFocusEffect, useNavigation } from "@react-navigation/native"
import { Icon, IconButton, Menu, Text, useTheme } from "react-native-paper"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { useSnapshot } from "valtio"
import { fs, type MD3Theme } from "../../../app/app.ui.theme"
import { RUNNER_LIMITS } from "../../../core/runner-protocol"
import { kRunnerRegistry } from "../../../core/runners"
import { liveBinding, noteRunnerHook, runnerflow, runUserExec } from "../../../state/runnerflow"
import { showToast } from "../../../state/toast"
import { AppPressable } from "../../components/app-pressable"
import { mirrorTransformStyle, MirroredScrollComponent } from "../../components/mirrored-scroll"
import { useKeyboardLift } from "../../use-keyboard-lift"
import { useScrollToLatest } from "../../use-scroll-to-latest"

interface CliRow {
  id: string
  cmd: string
  output: string
  truncated: boolean
  status: "running" | "done" | "error" | "cancelled"
  exitCode?: number
  error?: string
  /** Text selection is open only while Read mode is on (the same Read/Edit gate as the shared TextEditor) */
  selectionEnabled: boolean
}

/** Display buffer per run: keep the TAIL (that is where a failure is), drop the head with a marker. */
const OUTPUT_TAIL_CHARS = 64 * 1024
const TRUNCATION_MARKER = "[... output truncated: showing the last 64 KB]"
const INPUT_LINE_HEIGHT = 21
const INPUT_MAX_HEIGHT = 120

function pushTail(current: string, alreadyTruncated: boolean, chunk: string): { text: string; truncated: boolean } {
  const next = current + chunk
  if (next.length <= OUTPUT_TAIL_CHARS) return { text: next, truncated: alreadyTruncated }
  return { text: next.slice(next.length - OUTPUT_TAIL_CHARS), truncated: true }
}

function outputTextFor(row: CliRow): string {
  return row.error ? `${row.output}${row.output ? "\n\n" : ""}${row.error}` : row.output
}

function exitLabel(row: CliRow): string {
  if (row.status === "running") return "Running"
  if (row.status === "cancelled") return "Cancelled"
  if (row.status === "error") return row.exitCode !== undefined ? `Failed · exit ${row.exitCode}` : "Failed"
  return `exit ${row.exitCode ?? 0}`
}

/* FlashList inverted double-mirror workaround (scrollbar back to the right + per-cell counter-mirror) is the
   shared `components/mirrored-scroll` module - the same one the chat message list uses. */

export function RunnerCliScreen({ route }: { route: any }) {
  const theme = useTheme<MD3Theme>()
  const insets = useSafeAreaInsets()
  const navigation = useNavigation<any>()
  const keyboardLift = useKeyboardLift()
  const params: { projectId?: string; convId?: string } | undefined = route?.params
  const projectId = params?.projectId ?? ""
  const convId = params?.convId ?? ""

  const [rows, setRows] = useState<CliRow[]>([])
  const [input, setInput] = useState("")
  const [contentHeight, setContentHeight] = useState(0)
  const [menuFor, setMenuFor] = useState<string | null>(null)
  /** Executed-history walk position into `rows[].cmd` (0 = oldest); null = live, i.e. not inside the history. */
  const [histIndex, setHistIndex] = useState<number | null>(null)
  const listRef = useRef<FlashListRef<CliRow>>(null)
  const { scrollToLatestDelayed } = useScrollToLatest(listRef)

  // runnerflow ticks this screen (bindings are published there); the pair itself is read raw at render.
  const flowSnap = useSnapshot(runnerflow)
  const binding = liveBinding(projectId, convId)
  const live = !!flowSnap.active[`${projectId}:${convId}`]
  const runnerName = binding ? kRunnerRegistry().get(binding.runnerId)?.name ?? "" : ""
  const busy = rows.length > 0 && rows[rows.length - 1].status === "running"

  const runningRef = useRef<{ id: string; ac: AbortController } | null>(null)
  const bufRef = useRef<{ text: string; truncated: boolean }>({ text: "", truncated: false })
  const flushTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  // Leave the page = kill the command (rule 42): abort -> the runner drops the connection -> process group dies.
  useEffect(
    () => () => {
      if (flushTimer.current) clearTimeout(flushTimer.current)
      runningRef.current?.ac.abort()
    },
    []
  )

  // Page focus is a runner-cleanup hook: prune expired runner env records (debounced).
  useFocusEffect(
    useCallback(() => {
      noteRunnerHook()
    }, [])
  )

  // Auto-grow reset (the chat-input gotcha): a programmatic clear must not trust onContentSizeChange to shrink.
  useEffect(() => {
    if (input === "") setContentHeight(0)
  }, [input])

  const patchRow = (id: string, patch: Partial<CliRow>) => {
    setRows((rs) => rs.map((r) => (r.id === id ? { ...r, ...patch } : r)))
  }

  const openViewer = (label: string, text: string) => {
    navigation.navigate("TextEditor", { label, initialText: text, readOnly: true })
  }

  /**
   * Executed-history walk ([up]/[down] beside the field): the source is this page's `rows[].cmd` in execution
   * order (duplicates kept, failed/cancelled included) and it is PAGE-MEMORY only - a command line may carry
   * secrets, so no history is ever persisted (same status as the transcript). The field is OVERWRITTEN outright:
   * whatever was typed is discarded, there is no draft slot. Up stops at the oldest entry; Down past the newest
   * clears the field; any manual edit or a send resets the walk to live.
   */
  const stepHistory = (dir: -1 | 1) => {
    const cmds = rows.map((r) => r.cmd)
    if (cmds.length === 0) return
    if (dir === -1) {
      const next = histIndex === null ? cmds.length - 1 : Math.max(0, histIndex - 1)
      setHistIndex(next)
      setInput(cmds[next])
      setContentHeight(0)
      return
    }
    if (histIndex === null) return
    const next = histIndex + 1
    if (next >= cmds.length) {
      setHistIndex(null)
      setInput("")
      return
    }
    setHistIndex(next)
    setInput(cmds[next])
    setContentHeight(0)
  }

  const run = async () => {
    const cmd = input.trim()
    if (!cmd || busy || !projectId || !convId) return
    Keyboard.dismiss()
    const id = `c_${Date.now().toString(36)}`
    setInput("")
    setContentHeight(0)
    setHistIndex(null)
    bufRef.current = { text: "", truncated: false }
    setRows((rs) => [...rs, { id, cmd, output: "", truncated: false, status: "running", selectionEnabled: true }])
    // Chat parity: pull to the newest row after send (shared scrollToLatestDelayed).
    scrollToLatestDelayed()
    const ac = new AbortController()
    runningRef.current = { id, ac }

    const scheduleFlush = () => {
      if (flushTimer.current) return
      flushTimer.current = setTimeout(() => {
        flushTimer.current = null
        const current = runningRef.current
        if (current) patchRow(current.id, { output: bufRef.current.text, truncated: bufRef.current.truncated })
      }, 150)
    }

    // The user's command gets the full runner-side clamp window (a release legitimately runs for minutes); the
    // runner enforces it and reports exec_timeout - this page owns no watchdog (rule 6).
    const result = await runUserExec(
      projectId,
      convId,
      cmd,
      RUNNER_LIMITS.execMaxMs,
      (text) => {
        bufRef.current = pushTail(bufRef.current.text, bufRef.current.truncated, text)
        scheduleFlush()
      },
      ac.signal
    )

    if (flushTimer.current) {
      clearTimeout(flushTimer.current)
      flushTimer.current = null
    }
    runningRef.current = null
    patchRow(id, {
      output: bufRef.current.text,
      truncated: bufRef.current.truncated,
      status: result.cancelled ? "cancelled" : result.ok ? "done" : "error",
      exitCode: result.exitCode,
      error: result.ok ? undefined : result.error,
    })
  }

  const statusText = live
    ? `${runnerName} · env ${(binding?.envId ?? "").slice(0, 6)} · Ready`
    : "No runner environment · Not set up yet"
  const inputFontSize = fs(theme, 15)
  const inputLineHeight = fs(theme, INPUT_LINE_HEIGHT)
  const inputMinHeight = inputLineHeight + 8 * 2

  // Newest run at the bottom: the FlashList takes the transcript REVERSED (the chat page's data convention).
  const dataForList = useMemo(() => [...rows].reverse(), [rows])

  const renderItem = ({ item }: { item: CliRow }) => (
    <View style={styles.cellMirror}>
      <View style={styles.rowBlock}>
        {/* Command bubble: user-bubble style, NO body tap (rule 12 parity) - viewing/copying goes through the
            footer gear row's menu only. */}
        <View style={styles.cmdTouch}>
          <View style={[styles.cmdBubble, { backgroundColor: theme.colors.primaryContainer }]}>
            <Text
              selectable={item.selectionEnabled}
              style={[styles.mono, { color: theme.colors.onPrimaryContainer, fontSize: fs(theme, 12) }]}
            >
              {item.cmd}
            </Text>
          </View>
        </View>

        {/* Output block: same no-body-tap rule - the menu's `Open` is the fullscreen view. */}
        <View style={styles.outTouch}>
          <View style={[styles.outBlock, { backgroundColor: theme.colors.surfaceVariant }]}>
            {item.truncated ? (
              <Text
                selectable={item.selectionEnabled}
                style={[styles.mono, { color: theme.colors.onSurfaceVariant, fontSize: fs(theme, 11) }]}
              >
                {TRUNCATION_MARKER}
              </Text>
            ) : null}
            {item.output ? (
              <Text
                selectable={item.selectionEnabled}
                style={[styles.mono, { color: theme.colors.onSurface, fontSize: fs(theme, 12) }]}
              >
                {item.output}
              </Text>
            ) : null}
            {item.error ? (
              <Text
                selectable={item.selectionEnabled}
                style={[styles.mono, { color: theme.colors.error, fontSize: fs(theme, 12) }]}
              >
                {item.error}
              </Text>
            ) : null}
          </View>
        </View>

        {/* Chat-style response footer (rule 12 shape): gear + small status text. Verbatim from message-bubble:
            no `alignSelf` on the anchor (the outer View stretches to the row, so the WHOLE row is the tap area,
            not just the gear+label glyphs); the gear is a plain Icon - an IconButton inside the AppPressable
            would be a nested pressable. */}
        <Menu
          visible={menuFor === item.id}
          onDismiss={() => setMenuFor(null)}
          anchor={
            <AppPressable style={styles.footerTouch} hoverOpacity={0.6} onPress={() => setMenuFor(item.id)}>
              <View style={[styles.inlineRow, styles.footer]}>
                <Icon source="cog-outline" size={14} color={theme.colors.onSurfaceVariant} />
                <Text style={{ color: theme.colors.onSurfaceVariant, fontSize: fs(theme, 11) }}>{exitLabel(item)}</Text>
              </View>
            </AppPressable>
          }
          contentStyle={{ borderRadius: 8 }}
        >
          <Menu.Item
            leadingIcon="content-copy"
            title="Copy output"
            onPress={() => {
              setMenuFor(null)
              const text = outputTextFor(item)
              if (!text) return
              Clipboard.setString(text)
              showToast("Copied")
            }}
          />
          <Menu.Item
            leadingIcon="content-copy"
            title="Copy command"
            onPress={() => {
              setMenuFor(null)
              Clipboard.setString(item.cmd)
              showToast("Copied")
            }}
          />
          <Menu.Item
            leadingIcon="file-outline"
            title="Open"
            onPress={() => {
              setMenuFor(null)
              openViewer("Runner output", outputTextFor(item))
            }}
          />
        </Menu>
      </View>
    </View>
  )

  return (
    <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === "ios" ? "padding" : undefined}>
      <View style={[styles.statusRow, { borderBottomColor: theme.colors.outlineVariant }]}>
        <View style={styles.statusTextWrap}>
          <Text style={[styles.statusText, { color: theme.colors.onSurface, fontSize: fs(theme, 13) }]} numberOfLines={1}>
            {statusText}
          </Text>
          {!live ? (
            <Text
              style={[styles.statusHint, { color: theme.colors.onSurfaceVariant, fontSize: fs(theme, 11) }]}
              numberOfLines={1}
            >
              Ask the model to set the environment up first.
            </Text>
          ) : null}
        </View>
      </View>

      <View style={styles.listWrap}>
        <FlashList
          ref={listRef}
          data={dataForList}
          nestedScrollEnabled
          inverted
          keyExtractor={(item) => item.id}
          renderItem={renderItem}
          renderScrollComponent={MirroredScrollComponent}
          contentContainerStyle={styles.rowsWrap}
        />
      </View>

      {/* Input bar = ChatInputBar recipe (rule 42): MD3 filled field + send/stop IconButton on the right */}
      <View style={[styles.inputWrap, { marginBottom: keyboardLift, paddingBottom: insets.bottom }]}>
        <View style={styles.inputRow}>
          {/* Executed-history walk ([up]/[down]): overwrite the field with an earlier command, page-memory only */}
          <View style={styles.side}>
            <IconButton
              icon="arrow-up"
              size={22}
              style={styles.iconBtn}
              disabled={rows.length === 0}
              onPress={() => stepHistory(-1)}
            />
            <IconButton
              icon="arrow-down"
              size={22}
              style={styles.iconBtn}
              disabled={rows.length === 0}
              onPress={() => stepHistory(1)}
            />
          </View>
          <View style={[styles.field, { backgroundColor: theme.colors.surfaceVariant }]}>
            <TextInput
              multiline
              value={input}
              onChangeText={(t) => {
                // Any manual edit leaves the history walk (next [up] starts from the newest entry again).
                setHistIndex(null)
                setInput(t)
              }}
              placeholder="Type a command…"
              placeholderTextColor={theme.colors.onSurfaceVariant}
              // A command line is NOT prose: RN's Android default is autoCapitalize="sentences", which turns
              // `git status` into `Git status` and breaks the command outright. The chat input legitimately relies
              // on that default; this field must opt out of it exactly like every other code-entry field in the
              // repo (text-editor / git-clone / runner-form): no capitalization, no autocorrect, no spellcheck.
              autoCapitalize="none"
              autoCorrect={false}
              spellCheck={false}
              style={[
                styles.input,
                { fontSize: inputFontSize, lineHeight: inputLineHeight, color: theme.colors.onSurface },
                contentHeight > 0
                  ? { height: Math.min(INPUT_MAX_HEIGHT, Math.max(inputMinHeight, contentHeight)) }
                  : undefined,
              ]}
              onContentSizeChange={(e) => setContentHeight(e.nativeEvent.contentSize.height)}
              selectionColor={theme.colors.primary}
              cursorColor={theme.colors.primary}
              underlineColorAndroid="transparent"
              maxFontSizeMultiplier={1.5}
            />
          </View>
          <View style={styles.side}>
            <IconButton
              icon={busy ? "stop" : "send"}
              size={22}
              style={styles.iconBtn}
              onPress={() => {
                if (busy) runningRef.current?.ac.abort()
                else void run()
              }}
            />
          </View>
        </View>
      </View>
    </KeyboardAvoidingView>
  )
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  cellMirror: mirrorTransformStyle,
  statusRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  statusTextWrap: { flex: 1 },
  statusText: { fontWeight: "600" },
  statusHint: { marginTop: 2 },
  listWrap: { flex: 1 },
  rowsWrap: { paddingVertical: 8 },
  rowBlock: { width: "100%", paddingHorizontal: 16, paddingVertical: 4, gap: 6 },
  // Sizing frames only (plain Views - the bodies take no taps, rule 12 parity).
  cmdTouch: { alignSelf: "flex-end", maxWidth: "82%" },
  cmdBubble: { borderRadius: 16, paddingVertical: 8, paddingHorizontal: 12 },
  outTouch: { width: "100%" },
  outBlock: { alignSelf: "stretch", borderRadius: 4, padding: 8, gap: 4 },
  mono: { fontFamily: "monospace", includeFontPadding: false },
  // Chat-style response footer (rule 12 shape), copied from message-bubble.tsx: `footerTouch` carries ONLY the
  // vertical touch padding - no `alignSelf`, so the outer View stretches across the row and the WHOLE row opens
  // the menu (with alignSelf:"flex-start" only the gear+label glyphs were tappable). `footer` holds the top margin.
  footer: { marginTop: 4, gap: 6 },
  footerTouch: { paddingVertical: 2 },
  inlineRow: { flexDirection: "row", alignItems: "center", gap: 4 },
  inputWrap: { width: "100%" },
  // Chat parity: vertical breathing belongs to the input row itself; inputWrap owns only insets.bottom +
  // keyboardLift (the old `paddingBottom: 6` here was overwritten by the inline insets.bottom and vanished).
  inputRow: { flexDirection: "row", alignItems: "flex-end", paddingHorizontal: 8, paddingTop: 6, paddingBottom: 6, gap: 6 },
  field: { flex: 1, borderRadius: 4, overflow: "hidden" },
  input: {
    paddingHorizontal: 10,
    paddingTop: 8,
    paddingBottom: 8,
    textAlignVertical: "top",
    includeFontPadding: false,
    backgroundColor: "transparent",
    overflow: "scroll",
  },
  side: { flexDirection: "row", alignItems: "center", justifyContent: "center" },
  iconBtn: { margin: 0 },
})
