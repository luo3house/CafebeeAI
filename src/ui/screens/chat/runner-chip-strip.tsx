/**
 * Conversation runner strip (rule 42): one horizontal row of environment chips between the message list and the
 * input area (same slot family as the skill hint strip; zero height when there is nothing to show). Each chip is the
 * FIRST SIX CHARACTERS of an environment id this conversation has touched, keyed (runnerId, envId), newest
 * association first with the LIVE environment pinned to the top. The data comes from the tool parts' display-only
 * `runnerRef` (rule 42) unioned with `runnerflow`'s live binding, recomputed on a 5s-debounce / 8s-maxWait gate -
 * a summary of involvement, not telemetry, so slow coalescing is deliberate.
 * Chip tap = the row's [Exec] semantics (live -> Runner CLI page, historical -> guidance notice); the gear at the
 * right end opens the vertical Runner Summary page. This FC subscribes on its own (ChatScreen must stay off the
 * message-flush path) and recomputes immediately on mount / conversation switch / focus, so a runner added in
 * Settings appears without waiting for a message flush (the registry is not a valtio store).
 */
import React, { useCallback, useEffect, useRef, useState } from "react"
import { ScrollView, StyleSheet, View } from "react-native"
import { useFocusEffect } from "@react-navigation/native"
import { IconButton, Text, useTheme } from "react-native-paper"
import { subscribe } from "valtio"
import { fs } from "../../../app/app.ui.theme"
import { chatSessions, getEntry } from "../../../state/chat"
import { liveBinding, runnerflow, summarizeRunnerRefs, type RunnerRefSummaryItem } from "../../../state/runnerflow"
import { settings } from "../../../state/settings"
import { kRunnerRegistry } from "../../../core/runners"
import type { ChatMessage } from "../../../core/chats"
import { TagButton } from "../../components/tag-button"

/** Summary refresh coalescing (the agreed spec): trailing 5s, no update waits longer than 8s. */
const DEBOUNCE_MS = 5000
const MAX_WAIT_MS = 8000

export interface RunnerChipStripProps {
  projectId: string
  convId: string
  onOpenExec: (item: RunnerRefSummaryItem) => void
  onOpenSummary: () => void
}

export function RunnerChipStrip({ projectId, convId, onOpenExec, onOpenSummary }: RunnerChipStripProps) {
  const theme = useTheme()
  const [items, setItems] = useState<RunnerRefSummaryItem[]>([])
  const [visible, setVisible] = useState(false)

  const compute = useCallback(() => {
    const enabled = settings.runnerEnabled && kRunnerRegistry().isUsable()
    if (!enabled || !projectId || !convId) {
      setItems([])
      setVisible(false)
      return
    }
    const messages = (getEntry(projectId, convId)?.messages ?? []) as ChatMessage[]
    const next = summarizeRunnerRefs(messages, liveBinding(projectId, convId))
    setItems(next)
    setVisible(next.length > 0)
  }, [projectId, convId])
  const computeRef = useRef(compute)
  computeRef.current = compute

  // Fresh compute on mount / conversation switch; later refreshes ride the coalescing gate below.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    let lastFire = 0
    const fire = () => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      lastFire = Date.now()
      computeRef.current()
    }
    const schedule = () => {
      const since = Date.now() - lastFire
      if (since >= MAX_WAIT_MS) {
        fire()
        return
      }
      if (timer) clearTimeout(timer)
      timer = setTimeout(fire, Math.min(DEBOUNCE_MS, MAX_WAIT_MS - since))
    }
    const unsubMessages = subscribe(chatSessions, schedule)
    const unsubFlow = subscribe(runnerflow, schedule)
    fire()
    return () => {
      unsubMessages()
      unsubFlow()
      if (timer) clearTimeout(timer)
    }
  }, [projectId, convId])

  // Focus return: the registry is non-reactive (a runner added in Settings must appear without a message flush).
  useFocusEffect(
    useCallback(() => {
      computeRef.current()
    }, [])
  )

  if (!visible) return null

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
        {items.map((item) => (
          <TagButton
            key={`${item.runnerId}:${item.envId}`}
            label={item.envId.slice(0, 6)}
            tone="neutral"
            onPress={() => onOpenExec(item)}
          />
        ))}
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
