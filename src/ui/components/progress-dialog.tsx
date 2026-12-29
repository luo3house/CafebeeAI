/**
 * Shared dismissible progress dialog (AppDialog + ActivityIndicator + one stage line + [Close]).
 * Dismissing (backdrop / back key / Close) only hides the dialog - the caller's operation keeps running
 * and reports its own completion through the normal toast / notice / share sheet surfaces.
 */
import React from "react"
import { ActivityIndicator, StyleSheet, View } from "react-native"
import { Text, useTheme } from "react-native-paper"
import { fs } from "../../app/app.ui.theme"
import { AppDialog } from "./app-dialog"
import { dialogCompact } from "./dialog-compact"
import { DialogButton } from "./dialog-button"

export interface ProgressDialogProps {
  visible: boolean
  title: string
  message: string
  onDismiss: () => void
}

export function ProgressDialog({ visible, title, message, onDismiss }: ProgressDialogProps) {
  const theme = useTheme()
  return (
    <AppDialog visible={visible} onDismiss={onDismiss}>
      <AppDialog.Title style={dialogCompact.title}>{title}</AppDialog.Title>
      <AppDialog.Content style={dialogCompact.content}>
        <View style={styles.progressRow}>
          <ActivityIndicator size="small" color={theme.colors.primary} />
          <Text style={{ color: theme.colors.onSurface, fontSize: fs(theme, 13), flex: 1 }} numberOfLines={2}>
            {message}
          </Text>
        </View>
      </AppDialog.Content>
      <AppDialog.Actions style={dialogCompact.actions}>
        <DialogButton onPress={onDismiss}>Close</DialogButton>
      </AppDialog.Actions>
    </AppDialog>
  )
}

const styles = StyleSheet.create({
  progressRow: { flexDirection: "row", alignItems: "center", gap: 10 },
})
