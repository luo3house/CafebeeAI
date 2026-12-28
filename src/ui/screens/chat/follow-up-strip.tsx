/**
 * Follow-up queue strip (rule 24): queued follow-ups of the bound conversation, rendered inside ChatScreen's
 * `inputGroup` directly above ChatInputBar and below the runner/skill strips (the StreamIndicator floats at the
 * top edge of the WHOLE `inputGroup`, above every strip). Self-subscribing leaf FC on followUpStore (mirroring draftStore / SkillHintStrip) so the chat shell stays
 * off the queue's render path. One truncated line per entry in arrival order: a non-interactive leading
 * `email-send-outline` (16, onSurfaceVariant) in a ROW_HEIGHT square box - symmetrical with the right-hand
 * 32dp IconButton boxes (wrap padding 8 + button padding 8 = 16 visible inset on both edges; `forward-to-inbox-outline`
 * does not exist in the bundled MaterialCommunityIcons glyphmap, `email-send-outline` does) - then expand
 * (fullscreen, always present, left of copy; opens FollowUpFull with a snapshot of this entry via
 * state/follow-up.ts; default focusable and NO explicit Keyboard.dismiss() - the page push itself collapses the
 * keyboard), copy (content-copy -> Clipboard + "Copied" toast) and delete (delete-outline, immediate, NO confirm
 * dialog). Zero height when empty; capped at ~3 rows with inner vertical scrolling. Keyboard stays untouched on
 * copy/delete: taps land and the IME stays open via keyboardShouldPersistTaps="always" and focusable={false} on
 * those two IconButtons (Paper's default focusable steals TextInput focus on Android and collapses the keyboard).
 */
import React from "react"
import { Clipboard, ScrollView, StyleSheet, Text, View } from "react-native"
import { Icon, IconButton, useTheme } from "react-native-paper"
import { useNavigation } from "@react-navigation/native"
import type { NativeStackNavigationProp } from "@react-navigation/native-stack"
import { useSnapshot } from "valtio"
import { fs } from "../../../app/app.ui.theme"
import { followUpStore, getEntry, removeFollowUp, sessionKey } from "../../../state/chat"
import { openFollowUpViewer } from "../../../state/follow-up"
import { showToast } from "../../../state/toast"
import type { RootStackParamList } from "../../../app/app.ui.navigator"

/** Paper IconButton box for size 16: glyph 16 + 8dp padding on each side (fixed, font scale does not apply) */
const ROW_HEIGHT = 32
const MAX_VISIBLE_ROWS = 3

export function FollowUpStrip({ projectId, convId }: { projectId: string; convId: string }) {
  const theme = useTheme()
  const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>()
  const snap = useSnapshot(followUpStore)
  const key = projectId && convId ? sessionKey(projectId, convId) : ""
  const items = key ? snap[key] ?? [] : []
  if (items.length === 0) return null

  return (
    <View style={styles.wrap}>
      <ScrollView style={{ maxHeight: ROW_HEIGHT * MAX_VISIBLE_ROWS }} showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="always">
        {items.map((text, idx) => (
          <View key={idx} style={styles.row}>
            <View style={styles.lead} accessible={false}>
              <Icon source="email-send-outline" size={16} color={theme.colors.onSurfaceVariant} />
            </View>
            <Text numberOfLines={1} style={[styles.text, { color: theme.colors.onSurface, fontSize: fs(theme, 13), lineHeight: fs(theme, 18) }]}>
              {text}
            </Text>
            <IconButton
              icon="fullscreen"
              size={16}
              style={styles.icon}
              accessibilityLabel="View full follow-up"
              onPress={() => {
                openFollowUpViewer(text)
                navigation.navigate("FollowUpFull")
              }}
            />
            <IconButton
              icon="content-copy"
              size={16}
              style={styles.icon}
              focusable={false}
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
              focusable={false}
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
  lead: { width: ROW_HEIGHT, height: ROW_HEIGHT, alignItems: "center", justifyContent: "center" },
  text: { flex: 1 },
  icon: { margin: 0 },
})
