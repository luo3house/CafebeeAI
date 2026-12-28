/**
 * Follow-up queue strip (rule 24): queued follow-ups of the bound conversation, rendered as the first child of
 * ChatScreen's inputWrap (above ChatInputBar and below the StreamIndicator float, which sits at inputWrap's top
 * edge). Self-subscribing leaf FC on followUpStore (mirroring draftStore / SkillHintStrip) so the chat shell stays
 * off the queue's render path. One truncated line per entry in arrival order, with copy (content-copy ->
 * Clipboard + "Copied" toast) and delete (delete-outline, immediate, NO confirm dialog). Zero height when empty;
 * capped at ~3 rows with inner vertical scrolling; keyboardShouldPersistTaps="handled" so taps land while typing.
 */
import React from "react"
import { Clipboard, ScrollView, StyleSheet, Text, View } from "react-native"
import { IconButton, useTheme } from "react-native-paper"
import { useSnapshot } from "valtio"
import { fs } from "../../../app/app.ui.theme"
import { followUpStore, getEntry, removeFollowUp, sessionKey } from "../../../state/chat"
import { showToast } from "../../../state/toast"

/** Paper IconButton box for size 16: glyph 16 + 8dp padding on each side (fixed, font scale does not apply) */
const ROW_HEIGHT = 32
const MAX_VISIBLE_ROWS = 3

export function FollowUpStrip({ projectId, convId }: { projectId: string; convId: string }) {
  const theme = useTheme()
  const snap = useSnapshot(followUpStore)
  const key = projectId && convId ? sessionKey(projectId, convId) : ""
  const items = key ? snap[key] ?? [] : []
  if (items.length === 0) return null

  return (
    <View style={styles.wrap}>
      <ScrollView style={{ maxHeight: ROW_HEIGHT * MAX_VISIBLE_ROWS }} showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
        {items.map((text, idx) => (
          <View key={idx} style={styles.row}>
            <Text numberOfLines={1} style={[styles.text, { color: theme.colors.onSurface, fontSize: fs(theme, 13), lineHeight: fs(theme, 18) }]}>
              {text}
            </Text>
            <IconButton
              icon="content-copy"
              size={16}
              style={styles.icon}
              accessibilityLabel="Copy follow-up"
              onPress={() => {
                Clipboard.setString(text)
                showToast("Copied")
              }}
            />
            <IconButton
              icon="delete-outline"
              size={16}
              style={styles.icon}
              accessibilityLabel="Delete follow-up"
              onPress={() => {
                const entry = getEntry(projectId, convId)
                if (entry) removeFollowUp(entry, idx)
              }}
            />
          </View>
        ))}
      </ScrollView>
    </View>
  )
}

const styles = StyleSheet.create({
  wrap: { paddingHorizontal: 8, paddingTop: 2, paddingBottom: 2 },
  row: { flexDirection: "row", alignItems: "center", gap: 2, minHeight: ROW_HEIGHT },
  text: { flex: 1 },
  icon: { margin: 0 },
})
