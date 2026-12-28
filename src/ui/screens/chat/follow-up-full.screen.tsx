/**
 * Full follow-up page: shows one queued follow-up's raw Markdown on its own fullscreen (carries its own Appbar;
 * navigation config uses headerShown:false; the snapshot lives in state/follow-up.ts's followUpViewer, same
 * pattern as AnswerFull / ReasoningFull). Body is non-compact MarkdownBlock with selection enabled.
 * The header's right copy action is the ONLY action: it opens a ConfirmDialog ("Copy original text"), then
 * copies the raw queued string verbatim (untrimmed, unexpanded) + "Copied" toast and stays on the page.
 * No bottom action bar.
 */
import React, { useState } from "react"
import { Clipboard, ScrollView, StyleSheet, View } from "react-native"
import { Appbar, useTheme } from "react-native-paper"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { useSnapshot } from "valtio"
import { followUpViewer } from "../../../state/follow-up"
import { showToast } from "../../../state/toast"
import { MarkdownBlock } from "../../components/markdown"
import { ConfirmDialog } from "../../components/confirm-dialog"

export function FollowUpFullScreen({ navigation }: { navigation: any }) {
  const theme = useTheme()
  const insets = useSafeAreaInsets()
  const snap = useSnapshot(followUpViewer)
  const [copyConfirmOpen, setCopyConfirmOpen] = useState(false)

  return (
    <View style={[styles.flex, { backgroundColor: theme.colors.background, paddingBottom: insets.bottom }]}>
      <Appbar.Header mode="small" style={{ elevation: 0 }}>
        <Appbar.BackAction onPress={() => navigation.goBack()} />
        <Appbar.Content title="Follow-up" />
        <Appbar.Action icon="content-copy" accessibilityLabel="Copy original text" onPress={() => setCopyConfirmOpen(true)} />
      </Appbar.Header>
      <ScrollView style={styles.flex} contentContainerStyle={{ padding: 12 }}>
        <MarkdownBlock content={snap.text} selectable color={theme.colors.onSurface} />
      </ScrollView>
      <ConfirmDialog
        visible={copyConfirmOpen}
        title="Copy original text"
        body="Copy the original Markdown source to the clipboard?"
        confirmLabel="Copy"
        cancelLabel="Cancel"
        onConfirm={() => {
          setCopyConfirmOpen(false)
          Clipboard.setString(snap.text)
          showToast("Copied")
        }}
        onCancel={() => setCopyConfirmOpen(false)}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
})
