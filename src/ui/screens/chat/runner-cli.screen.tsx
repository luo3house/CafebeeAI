/**
 * Runner CLI page (rule 42): the USER's own exec console on the conversation's live runner environment - the place
 * to run credential-bearing steps (host-defined shell functions like `release_xxx`) that must never travel through
 * the model. Chat-like layout (command = user bubble, output = tiled block + `exit N` line) but NOT chat data: the
 * transcript is page-memory only and never becomes a Conversation / message / export / backup artifact, because the
 * output may carry secrets. Row tap opens the shared TextEditor in readOnly mode for faithful selection/copy -
 * markdown rendering would mangle raw output.
 *
 * Lifecycle (rule 42): leaving the page (unmount) aborts the running command -> the connection drops -> the runner
 * kills the process group; pushing the copy viewer on top does NOT unmount this page (native-stack keeps it), and
 * backgrounding does NOT kill - a release legitimately runs for minutes. Commands run PARALLEL with the model's own
 * calls by decision (no app-side queue); the runner still serializes exec per environment, so a command may wait
 * behind a running build - that is normal, not an error.
 */
import React, { useEffect, useLayoutEffect, useRef, useState } from "react"
import {
  Clipboard,
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from "react-native"
import { useNavigation } from "@react-navigation/native"
import { Button, IconButton, Text, useTheme } from "react-native-paper"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { useSnapshot } from "valtio"
import { fs, type MD3Theme } from "../../../app/app.ui.theme"
import { RUNNER_LIMITS } from "../../../core/runner-protocol"
import { kRunnerRegistry } from "../../../core/runners"
import { liveBinding, releaseEnv, runnerflow, runUserExec } from "../../../state/runnerflow"
import { showNotice } from "../../../state/notice"
import { showToast } from "../../../state/toast"
import { AppPressable } from "../../components/app-pressable"
import { ConfirmDialog } from "../../components/confirm-dialog"
import { useKeyboardLift } from "../../use-keyboard-lift"

interface CliRow {
  id: string
  cmd: string
  output: string
  truncated: boolean
  status: "running" | "done" | "error" | "cancelled"
  exitCode?: number
  error?: string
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
  const [resetOpen, setResetOpen] = useState(false)

  // runnerflow ticks this screen (bindings are published there); the pair itself is read raw at render.
  const flowSnap = useSnapshot(runnerflow)
  const binding = liveBinding(projectId, convId)
  const live = !!flowSnap.active[`${projectId}:${convId}`]
  const runnerName = binding ? kRunnerRegistry().get(binding.runnerId)?.name ?? "" : ""
  const busy = rows.length > 0 && rows[rows.length - 1].status === "running"

  const runningRef = useRef<{ id: string; ac: AbortController } | null>(null)
  const bufRef = useRef<{ text: string; truncated: boolean }>({ text: "", truncated: false })
  const flushTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const scrollRef = useRef<ScrollView>(null)

  // Leave the page = kill the command (rule 42): abort -> the runner drops the connection -> process group dies.
  useEffect(
    () => () => {
      if (flushTimer.current) clearTimeout(flushTimer.current)
      runningRef.current?.ac.abort()
    },
    []
  )

  // Auto-grow reset (the chat-input gotcha): a programmatic clear must not trust onContentSizeChange to shrink.
  useEffect(() => {
    if (input === "") setContentHeight(0)
  }, [input])

  const patchRow = (id: string, patch: Partial<CliRow>) => {
    setRows((rs) => rs.map((r) => (r.id === id ? { ...r, ...patch } : r)))
  }

  const copyAll = () => {
    const text = rows.map((r) => [`$ ${r.cmd}`, outputTextFor(r), exitLabel(r)].join("\n")).join("\n\n")
    if (!text) return
    Clipboard.setString(text)
    showToast("Copied")
  }

  useLayoutEffect(() => {
    navigation.setOptions({
      title: "Runner CLI",
      headerRight: () => <IconButton icon="content-copy" size={22} disabled={rows.length === 0} onPress={copyAll} />,
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navigation, rows])

  const openViewer = (label: string, text: string) => {
    navigation.navigate("TextEditor", { label, initialText: text, readOnly: true })
  }

  const run = async () => {
    const cmd = input.trim()
    if (!cmd || busy || !projectId || !convId) return
    Keyboard.dismiss()
    const id = `c_${Date.now().toString(36)}`
    setInput("")
    setContentHeight(0)
    bufRef.current = { text: "", truncated: false }
    setRows((rs) => [...rs, { id, cmd, output: "", truncated: false, status: "running" }])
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

  const doReset = async () => {
    setResetOpen(false)
    try {
      await releaseEnv(projectId, convId)
    } catch (err: any) {
      showNotice(String(err?.message ?? err), { title: "Reset failed" })
    }
  }

  const statusText = live
    ? `${runnerName} · env ${(binding?.envId ?? "").slice(0, 6)} · Ready`
    : "No runner environment · Not set up yet"
  const inputFontSize = fs(theme, 15)
  const inputLineHeight = fs(theme, INPUT_LINE_HEIGHT)
  const inputMinHeight = inputLineHeight + 8 * 2

  return (
    <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === "ios" ? "padding" : undefined}>
      <View style={[styles.statusRow, { borderBottomColor: theme.colors.outlineVariant }]}>
        <View style={styles.statusTextWrap}>
          <Text
            style={[styles.statusText, { color: theme.colors.onSurface, fontSize: fs(theme, 13) }]}
            numberOfLines={1}
          >
            {statusText}
          </Text>
          {!live ? (
            <Text style={[styles.statusHint, { color: theme.colors.onSurfaceVariant, fontSize: fs(theme, 11) }]} numberOfLines={1}>
              Ask the model to set the environment up first.
            </Text>
          ) : null}
        </View>
        <Button compact mode="outlined" disabled={!live} onPress={() => setResetOpen(true)}>
          Reset environment
        </Button>
      </View>

      <ScrollView
        ref={scrollRef}
        style={styles.flex}
        contentContainerStyle={styles.rowsWrap}
        onContentSizeChange={() => scrollRef.current?.scrollToEnd({ animated: false })}
      >
        {rows.map((r) => (
          <View key={r.id} style={styles.rowBlock}>
            <AppPressable style={styles.cmdTouch} onPress={() => openViewer("Runner command", r.cmd)}>
              <View style={[styles.cmdBubble, { backgroundColor: theme.colors.primaryContainer }]}>
                <Text
                  selectable={false}
                  style={[styles.mono, { color: theme.colors.onPrimaryContainer, fontSize: fs(theme, 12) }]}
                >
                  {r.cmd}
                </Text>
              </View>
            </AppPressable>
            <AppPressable style={styles.outTouch} onPress={() => openViewer("Runner output", outputTextFor(r))}>
              <View style={[styles.outBlock, { backgroundColor: theme.colors.surfaceVariant }]}>
                {r.truncated ? (
                  <Text
                    selectable={false}
                    style={[styles.mono, { color: theme.colors.onSurfaceVariant, fontSize: fs(theme, 11) }]}
                  >
                    {TRUNCATION_MARKER}
                  </Text>
                ) : null}
                {r.output ? (
                  <Text selectable={false} style={[styles.mono, { color: theme.colors.onSurface, fontSize: fs(theme, 12) }]}>
                    {r.output}
                  </Text>
                ) : null}
                {r.error ? (
                  <Text selectable={false} style={[styles.mono, { color: theme.colors.error, fontSize: fs(theme, 12) }]}>
                    {r.error}
                  </Text>
                ) : null}
              </View>
            </AppPressable>
            <Text style={[styles.exitLine, { color: theme.colors.onSurfaceVariant, fontSize: fs(theme, 11) }]}>
              {exitLabel(r)}
            </Text>
          </View>
        ))}
      </ScrollView>

      <View style={[styles.inputWrap, { marginBottom: keyboardLift, paddingBottom: insets.bottom }]}>
        <View style={styles.inputRow}>
          <View style={[styles.field, { backgroundColor: theme.colors.surfaceVariant }]}>
            <TextInput
              multiline
              value={input}
              onChangeText={setInput}
              placeholder="Type a command…"
              placeholderTextColor={theme.colors.onSurfaceVariant}
              style={[
                styles.input,
                { fontSize: inputFontSize, lineHeight: inputLineHeight, color: theme.colors.onSurface },
                contentHeight > 0 ? { height: Math.min(INPUT_MAX_HEIGHT, Math.max(inputMinHeight, contentHeight)) } : undefined,
              ]}
              onContentSizeChange={(e) => setContentHeight(e.nativeEvent.contentSize.height)}
              selectionColor={theme.colors.primary}
              cursorColor={theme.colors.primary}
              underlineColorAndroid="transparent"
              maxFontSizeMultiplier={1.5}
            />
          </View>
          <View style={styles.side}>
            {busy ? (
              <Button compact mode="outlined" onPress={() => runningRef.current?.ac.abort()}>
                Stop
              </Button>
            ) : (
              <Button compact mode="contained" disabled={!input.trim()} onPress={() => void run()}>
                Run
              </Button>
            )}
          </View>
        </View>
      </View>

      <ConfirmDialog
        visible={resetOpen}
        title="Reset environment"
        body="The remote workspace of this conversation is deleted on the runner. The model will have to set the environment up again before anything can run."
        confirmLabel="Reset"
        danger
        onConfirm={() => void doReset()}
        onCancel={() => setResetOpen(false)}
      />
    </KeyboardAvoidingView>
  )
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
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
  rowsWrap: { padding: 12, gap: 12 },
  rowBlock: { width: "100%" },
  // AppPressable sizing rule: the tap area is the CHILD, so the sized block lives here, not on the style frame.
  cmdTouch: { alignSelf: "flex-end", maxWidth: "82%" },
  cmdBubble: { borderRadius: 8, paddingVertical: 6, paddingHorizontal: 10 },
  outTouch: { width: "100%", marginTop: 6 },
  outBlock: { alignSelf: "stretch", borderRadius: 4, padding: 8, gap: 4 },
  mono: { fontFamily: "monospace", includeFontPadding: false },
  exitLine: { marginTop: 4, textAlign: "left" },
  inputWrap: { paddingHorizontal: 8, paddingTop: 6 },
  inputRow: { flexDirection: "row", alignItems: "flex-end", gap: 6 },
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
})
