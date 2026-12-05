/**
 * "Export to Downloads" action + its conflict dialog (shared by the Project files row menu and the
 * FilePreview header menu).
 *
 * A menu tap copies the file into the device's public Download directory; when a file with the same name
 * is already there the user chooses - nothing is ever overwritten silently:
 *   [Overwrite]  (danger-toned: it discards the existing download)
 *   [Keep both]  (writes "name (n).ext" next to it)
 *   [Cancel]     (backdrop / back key included - nothing is written)
 * Success = Snackbar (the final name when it had to be renamed); failures (oversized / denied / write
 * error) = the problem-notice dialog. No retry button (rule 1 / rule 6).
 */
import React, { useCallback, useState } from "react"
import { StyleSheet, Text } from "react-native"
import { useTheme } from "react-native-paper"
import { fs } from "../../app/app.ui.theme"
import { AppDialog } from "./app-dialog"
import { dialogCompact } from "./dialog-compact"
import { DialogButton } from "./dialog-button"
import { showNotice } from "../../state/notice"
import { showToast } from "../../state/toast"
import { assertExportableSize, exportFileToDownloads, probeDownloadsConflict, type ExportConflictMode } from "../../core/export-downloads"

export interface ExportTarget {
  name: string
  path: string
}

export interface ExportToDownloadsControls {
  /** Copy a file (asks first when Download already holds that name) */
  start: (target: ExportTarget) => void
  /** Mount exactly once per screen */
  dialogs: React.ReactElement
}

export function useExportToDownloads(): ExportToDownloadsControls {
  const theme = useTheme()
  /** Visible while the "already exists" choice is pending; `busy` marks the running write. */
  const [conflict, setConflict] = useState<ExportTarget | null>(null)
  const [busy, setBusy] = useState<ExportConflictMode | null>(null)

  const run = useCallback(async (target: ExportTarget, mode: ExportConflictMode) => {
    setBusy(mode)
    try {
      const result = await exportFileToDownloads(target.name, target.path, mode)
      setConflict(null)
      showToast(result.renamed ? `Saved to Downloads as ${result.name}` : "Saved to Downloads")
    } catch (err: any) {
      setConflict(null)
      showNotice(String(err?.message ?? err), { title: "Export failed" })
    } finally {
      setBusy(null)
    }
  }, [])

  const start = useCallback(
    async (target: ExportTarget) => {
      try {
        // Oversized files are refused before any dialog/copy (the same 512 MB ceiling as "Open with...")
        await assertExportableSize(target.path)
        // A same-name file in Download turns into the overwrite / keep-both choice (never a silent replace)
        if (await probeDownloadsConflict(target.name)) {
          setConflict(target)
          return
        }
        await run(target, "overwrite")
      } catch (err: any) {
        showNotice(String(err?.message ?? err), { title: "Export failed" })
      }
    },
    [run],
  )

  const dialogs = (
    <AppDialog visible={conflict !== null} onDismiss={() => (busy ? undefined : setConflict(null))}>
      <AppDialog.Title style={dialogCompact.title}>File already exists</AppDialog.Title>
      <AppDialog.Content style={dialogCompact.content}>
        <Text style={{ color: theme.colors.onSurface, fontSize: fs(theme, 14) }}>
          {`${conflict?.name ?? ""} already exists in Downloads. Overwrite it, or keep both?`}
        </Text>
      </AppDialog.Content>
      <AppDialog.Actions style={[dialogCompact.actions, styles.stackActions]}>
        <DialogButton
          mode="contained"
          buttonColor={theme.colors.error}
          textColor={theme.colors.onError}
          loading={busy === "overwrite"}
          disabled={busy !== null}
          onPress={() => conflict && void run(conflict, "overwrite")}
        >
          Overwrite
        </DialogButton>
        <DialogButton mode="contained" loading={busy === "keepBoth"} disabled={busy !== null} onPress={() => conflict && void run(conflict, "keepBoth")}>
          Keep both
        </DialogButton>
        <DialogButton disabled={busy !== null} onPress={() => setConflict(null)}>
          Cancel
        </DialogButton>
      </AppDialog.Actions>
    </AppDialog>
  )

  return { start: (target: ExportTarget) => void start(target), dialogs }
}

const styles = StyleSheet.create({
  // stacked full-width actions (same shape as the transfer dialogs: a horizontal row overflows the card)
  stackActions: { flexDirection: "column", alignItems: "stretch", gap: 6, paddingBottom: 16 },
})