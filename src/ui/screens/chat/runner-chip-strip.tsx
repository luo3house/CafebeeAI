/**
 * Conversation runner strip (rule 42): one horizontal row of environment chips between the message list and the
 * input area (same slot family as the skill hint strip; zero height when there is nothing to show). The data is the
 * CONVERSATION'S IN-MEMORY LIVE ENVIRONMENT only (2026-11-28 rework) - typically 0 or 1 chip, the first six
 * characters of the environment id - and nothing historical: the tool parts' `runnerRef` is ToolDetail display only
 * and is never scanned here. Chip tap = the Runner CLI for this conversation's environment; the gear at the right
 * end opens the GLOBAL Runner Summary (every session's live environment). This FC subscribes on its own (ChatScreen
 * must stay off the message-flush path); `runnerflow` publishes are low-frequency, so there is no coalescing gate.
 */
import React, { useCallback, useEffect, useRef, useState } from "react"
import { ScrollView, StyleSheet, View } from "react-native"
import { useFocusEffect } from "@react-navigation/native"
import { IconButton, Text, useTheme } from "react-native-paper"
import { subscribe } from "valtio"
import { fs } from "../../../app/app.ui.theme"
import { liveBinding, noteRunnerHook, runnerflow } from "../../../state/runnerflow"
import type { RunnerRef } from "../../../core/chats"
import { TagButton } from "../../components/tag-button"

export interface RunnerChipStripProps {
  projectId: string
  convId: string
  /** Chip tap: the Runner CLI for this conversation's live environment */
  onOpenExec: () => void
  /** Gear: the global Runner Summary (all sessions' live environments) */
  onOpenSummary: () => void
}

export function RunnerChipStrip({ projectId, convId, onOpenExec, onOpenSummary }: RunnerChipStripProps) {
  const theme = useTheme()
  const [binding, setBinding] = useState<RunnerRef | null>(null)

  const compute = useCallback(() => {
    setBinding(projectId && convId ? liveBinding(projectId, convId) : null)
  }, [projectId, convId])
  const computeRef = useRef(compute)
  computeRef.current = compute

  // Fresh compute on mount / conversation switch; later updates ride `runnerflow` publishes (env create/close).
  useEffect(() => {
    computeRef.current()
    return subscribe(runnerflow, () => computeRef.current())
  }, [projectId, convId])

  useFocusEffect(
    useCallback(() => {
      noteRunnerHook()
      computeRef.current()
    }, [])
  )

  if (!binding) return null

  return (
    <View style={styles.wrap}>
      {/* Fixed label OUTSIDE the ScrollView: it must not scroll away with the chips */}
      <Text style={[styles.title, { color: theme.colors.onSurfaceVariant, fontSize: fs(theme, 11) }]} numberOfLines={1}>
        Active Runners
      </Text>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        style={styles.scroll}
        contentContainerStyle={styles.row}
      >
        <TagButton label={binding.envId.slice(0, 6)} tone="neutral" onPress={onOpenExec} />
      </ScrollView>
      <IconButton icon="cog-outline" size={16} style={styles.gear} onPress={onOpenSummary} />
    </View>
  )
}

const styles = StyleSheet.create({
  wrap: { flexDirection: "row", alignItems: "center", paddingHorizontal: 8, paddingTop: 2, paddingBottom: 2 },
  title: { marginRight: 8, fontWeight: "600" },
  scroll: { flex: 1 },
  row: { gap: 6, paddingVertical: 2 },
  gear: { margin: 0 },
})
