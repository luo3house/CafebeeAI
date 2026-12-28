/**
 * Chat Simulator (Debug page entry): reproduces the ChatScreen bottom shell (runner chip strip, skill hint strip,
 * floating StreamIndicator, ChatInputBar) with fake toggles, driven by commands typed into the real input bar.
 * The real components are reused; RunnerChipStrip.debugBinding / SkillHintStrip.debugSkillNames bypass their live
 * data sources. All state is page-local plus a sandbox draftStore key (`debug-sim/sim`), never written to
 * chatSessions, runnerflow or disk, and cleared on unmount.
 * Commands (case-insensitive, whole text, no newlines): runner on/off, skill on/off, loading on/off,
 * reply <text>, clear, reset, help. Anything else is sent as a normal message (user bubble + canned reply).
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Clipboard, KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, View } from "react-native"
import { useTheme } from "react-native-paper"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { fs, type MD3Theme } from "../../../app/app.ui.theme"
import type { ChatMessage, RunnerRef } from "../../../core/chats"
import { completeTrailingSlash } from "../../../core/skills"
import { draftStore, sessionKey } from "../../../state/chat"
import { showToast } from "../../../state/toast"
import { MessageBubble, type MessageBubbleCallbacks } from "../../components/message-bubble"
import { useKeyboardLift } from "../../use-keyboard-lift"
import { ChatInputBar } from "../chat/chat-input-bar"
import { RunnerChipStrip } from "../chat/runner-chip-strip"
import { SkillHintStrip } from "../chat/skill-hint-strip"
import { StreamIndicator } from "../chat/stream-indicator"

const SANDBOX_PROJECT_ID = "debug-sim"
const SANDBOX_CONV_ID = "sim"
const SANDBOX_KEY = sessionKey(SANDBOX_PROJECT_ID, SANDBOX_CONV_ID)

const FAKE_SKILLS = ["summarize", "translate", "code-review"]
const FAKE_RUNNER: RunnerRef = { runnerId: "debug", envId: "a1b2c3d4e5f6" }
const SIMULATED_REPLY = "This is a simulated assistant reply."
const EMPTY_HINT = "Type help for a list of simulator commands."

const TOGGLE_TARGETS = ["runner", "skill", "loading"] as const
type ToggleTarget = (typeof TOGGLE_TARGETS)[number]
const FIXED_COMMANDS = ["clear", "reset", "help"] as const

type ParsedCommand =
  | { kind: "toggle"; target: ToggleTarget; on: boolean }
  | { kind: "reply"; text: string }
  | { kind: "reply-usage" }
  | { kind: "clear" }
  | { kind: "reset" }
  | { kind: "help" }

/** Help text is generated from the same command tables the parser uses (no second hand-written list). */
function buildHelpText(): string {
  return [
    "Simulator commands:",
    ...TOGGLE_TARGETS.map((t) => `- ${t} on / ${t} off`),
    "- reply <text>",
    ...FIXED_COMMANDS.map((c) => `- ${c}`),
  ].join("\n")
}

/**
 * Whole-text command match, case-insensitive. Leading/trailing whitespace is tolerated; inner spacing is exact
 * (single space). Anything containing a newline is never a command (multi-line paste = ordinary message).
 */
function parseCommand(raw: string): ParsedCommand | null {
  if (/[\r\n]/.test(raw)) return null
  const text = raw.trim()
  if (!text) return null
  const lower = text.toLowerCase()
  const reply = /^reply (.+)$/i.exec(text)
  if (reply) return { kind: "reply", text: reply[1].trim() }
  if (lower === "reply") return { kind: "reply-usage" }
  for (const target of TOGGLE_TARGETS) {
    if (lower === `${target} on`) return { kind: "toggle", target, on: true }
    if (lower === `${target} off`) return { kind: "toggle", target, on: false }
  }
  if (lower === "clear") return { kind: "clear" }
  if (lower === "reset") return { kind: "reset" }
  if (lower === "help") return { kind: "help" }
  return null
}

const NOOP = () => {}

export function ChatSimulatorScreen() {
  const theme = useTheme<MD3Theme>()
  const insets = useSafeAreaInsets()
  const keyboardLift = useKeyboardLift()
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [skillOn, setSkillOn] = useState(false)
  const [runnerOn, setRunnerOn] = useState(false)
  const [loadingOn, setLoadingOn] = useState(false)
  const scrollRef = useRef<ScrollView>(null)
  const idRef = useRef(0)

  const makeMessage = useCallback((role: ChatMessage["role"], text: string, state?: ChatMessage["state"]): ChatMessage => ({
    id: `sim-${++idRef.current}`,
    role,
    parts: [{ type: "text", text }],
    createdAt: Date.now(),
    ...(state ? { state } : {}),
  }), [])

  const append = useCallback((...added: ChatMessage[]) => {
    setMessages((prev) => [...prev, ...added])
  }, [])

  // Sandbox draft: never persisted; empty on mount and unmount (Q13)
  useEffect(() => {
    delete draftStore[SANDBOX_KEY]
    return () => {
      delete draftStore[SANDBOX_KEY]
    }
  }, [])

  // Scroll to bottom whenever messages are appended (Q17)
  useEffect(() => {
    if (messages.length === 0) return
    scrollRef.current?.scrollToEnd({ animated: true })
  }, [messages.length])

  const onChangeDraft = useCallback((text: string) => {
    draftStore[SANDBOX_KEY] = text
  }, [])

  const onCompleteSkill = useCallback((name: string) => {
    const next = completeTrailingSlash(draftStore[SANDBOX_KEY] ?? "", name)
    if (next !== null) draftStore[SANDBOX_KEY] = next
  }, [])

  const onStop = useCallback(() => setLoadingOn(false), [])

  // Debug sandbox has no real queue: mimic the append action by clearing the draft
  const onAppend = useCallback(() => {
    draftStore[SANDBOX_KEY] = ""
  }, [])

  const onSend = useCallback(
    (raw: string) => {
      if (!raw.trim()) return
      const command = parseCommand(raw)
      // Q5: every send (command or plain message) clears the input box right away
      draftStore[SANDBOX_KEY] = ""
      if (!command) {
        append(makeMessage("user", raw.trim()), makeMessage("assistant", SIMULATED_REPLY, "done"))
        return
      }
      switch (command.kind) {
        case "clear":
          // Q13: clear only clears the messages - toggles stay as they are
          setMessages([])
          break
        case "toggle":
          if (command.target === "runner") setRunnerOn(command.on)
          else if (command.target === "skill") setSkillOn(command.on)
          else setLoadingOn(command.on)
          break
        case "reply":
          append(makeMessage("assistant", command.text, "done"))
          break
        case "reply-usage":
          showToast("Usage: reply <text>")
          break
        case "reset":
          setMessages([])
          setSkillOn(false)
          setRunnerOn(false)
          setLoadingOn(false)
          break
        case "help":
          append(makeMessage("assistant", buildHelpText(), "done"))
          break
      }
    },
    [append, makeMessage]
  )

  const callbacks = useMemo<MessageBubbleCallbacks>(
    () => ({
      onCopyText: (text) => {
        Clipboard.setString(text)
        showToast("Copied")
      },
      onOpenFull: NOOP,
      onExportPair: NOOP,
      onRegenerate: NOOP,
      onRollback: NOOP,
      onDeleteMessage: NOOP,
      onDeleteFromHere: NOOP,
    }),
    []
  )

  const last = messages[messages.length - 1]
  const lastAssistantId = last && last.role === "assistant" ? last.id : ""
  const statusText = [
    `skill: ${skillOn ? `on (${FAKE_SKILLS.join(", ")})` : "off"}`,
    `runner: ${runnerOn ? `on (${FAKE_RUNNER.envId.slice(0, 6)})` : "off"}`,
    `loading: ${loadingOn ? "on" : "off"}`,
  ].join(" | ")

  return (
    <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === "ios" ? "padding" : undefined}>
      <View style={[styles.statusRow, { borderBottomColor: theme.colors.outlineVariant }]}>
        <Text style={[styles.statusText, { color: theme.colors.onSurfaceVariant, fontSize: fs(theme, 11) }]} numberOfLines={2}>
          {statusText}
        </Text>
      </View>

      <ScrollView
        ref={scrollRef}
        style={styles.flex}
        contentContainerStyle={messages.length === 0 ? styles.emptyContent : styles.messagesContent}
        keyboardShouldPersistTaps="handled"
      >
        {messages.length === 0 ? (
          <Text style={[styles.emptyText, { color: theme.colors.onSurfaceVariant, fontSize: fs(theme, 14) }]}>{EMPTY_HINT}</Text>
        ) : (
          messages.map((m) => (
            <MessageBubble
              key={m.id}
              message={m}
              isLastAssistant={m.id === lastAssistantId}
              interactive={m.id === lastAssistantId}
              waitingHuman={false}
              callbacks={callbacks}
            />
          ))
        )}
      </ScrollView>

      {/* Same inputGroup structure as ChatScreen: the indicator floats at the top edge of the whole
          bottom block (strips included), never over a chip strip. */}
      <View style={[styles.inputGroup, { marginBottom: keyboardLift, paddingBottom: insets.bottom }]}>
        <View pointerEvents="none" style={styles.indicatorFloat}>
          <StreamIndicator streaming={loadingOn} humanWait={false} />
        </View>
        <RunnerChipStrip
          projectId={SANDBOX_PROJECT_ID}
          convId={SANDBOX_CONV_ID}
          onOpenExec={NOOP}
          onOpenSummary={NOOP}
          debugBinding={runnerOn ? FAKE_RUNNER : null}
        />
        <SkillHintStrip draftKey={SANDBOX_KEY} onComplete={onCompleteSkill} debugSkillNames={skillOn ? FAKE_SKILLS : []} />
        <ChatInputBar
          draftKey={SANDBOX_KEY}
          onChangeText={onChangeDraft}
          streaming={loadingOn}
          humanWait={false}
          moreVisible={false}
          onToggleMore={NOOP}
          onPickMode={NOOP}
          modeInitial="R"
          onExpand={NOOP}
          onSend={onSend}
          onStop={onStop}
          onAppend={onAppend}
        />
      </View>
    </KeyboardAvoidingView>
  )
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  statusRow: {
    paddingHorizontal: 12,
    paddingVertical: 4,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  statusText: { fontSize: 11 },
  messagesContent: { paddingVertical: 8 },
  emptyContent: { flexGrow: 1, justifyContent: "center", alignItems: "center", padding: 24 },
  emptyText: { fontSize: 14, textAlign: "center" },
  inputGroup: { width: "100%" },
  indicatorFloat: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: "100%",
    marginBottom: 8,
  },
})
