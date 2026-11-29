/**
 * Generic full-screen text editor: one monospace multiline TextInput fills the page; the PageHeader right side
 * carries a Read/Edit toggle plus (in edit mode, when the caller supplied onSave) a save icon button. Saving
 * triggers the caller-provided async validate (default: fully pass), then awaits onSave(value, text) -
 * validation/save errors surface as a problem-notice confirm dialog and keep the editor open, success goBack()s.
 * The input is UNCONTROLLED (defaultValue + ref written by onChangeText, value read only at save): the page
 * remounts per navigation and editing a 512 KB file never re-renders per keystroke (FilePreview edit gate).
 * Keyboard avoidance via useKeyboardLift (Android API 35+ edge-to-edge; lower levels use native adjustResize).
 *
 * READ/EDIT TOGGLE: the header button always shows the CURRENT mode ("Read" / "Edit") and flips it. Read mode
 * renders the text as a SELECTABLE monospace view instead of the TextInput (an Android editable=false TextInput
 * cannot select) and hides the save button; edit mode shows the input again with the text typed so far (the
 * uncontrolled input is keyed so it remounts against `textRef.current`, never against the stale initialText).
 * `readOnly` params (built-in Ask/Code prompts, the YAML export preview) LOCK the page in read mode: the toggle
 * stays visible but disabled and permanently reads "Read" - those callers have no onSave, so an edit mode would
 * be a dead end.
 */
import React, { useCallback, useEffect, useRef, useState } from "react"
import { ScrollView, StyleSheet, Text, TextInput as NativeTextInput, View } from "react-native"
import { Button, IconButton, useTheme } from "react-native-paper"
import type { NativeStackScreenProps } from "@react-navigation/native-stack"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import type { RootStackParamList } from "../../../app/app.ui.navigator"
import type { TextEditorValidation } from "../../../core/text-editor"
import { fs } from "../../../app/app.ui.theme"
import { showNotice } from "../../../state/notice"
import { useKeyboardLift } from "../../use-keyboard-lift"

type Props = NativeStackScreenProps<RootStackParamList, "TextEditor">

export function TextEditorScreen({ navigation, route }: Props) {
  const { label, initialText = "", validate, onSave, readOnly } = route.params
  const theme = useTheme()
  const insets = useSafeAreaInsets()
  const lift = useKeyboardLift()
  const [saving, setSaving] = useState(false)
  const [mode, setMode] = useState<"read" | "edit">(readOnly ? "read" : "edit")
  /** Snapshot painted by read mode: captured at the moment of the switch so edits stay visible */
  const [readSnapshot, setReadSnapshot] = useState(initialText)
  const textRef = useRef(initialText)

  const doSave = useCallback(async () => {
    if (!onSave) return
    setSaving(true)
    try {
      const value = textRef.current
      const verdict: TextEditorValidation = validate ? await validate(value) : { ok: true, value }
      if (!verdict.ok) {
        showNotice(verdict.message ?? "The text failed validation", { title: "Validation failed" })
        return
      }
      await onSave(verdict.value, value)
      navigation.goBack()
    } catch (err: any) {
      showNotice(String(err?.message ?? err), { title: "Save failed" })
    } finally {
      setSaving(false)
    }
  }, [validate, onSave, navigation])

  const toggleMode = useCallback(() => {
    if (readOnly) return
    setMode((prev) => {
      if (prev === "edit") {
        setReadSnapshot(textRef.current)
        return "read"
      }
      return "edit"
    })
  }, [readOnly])

  useEffect(() => {
    navigation.setOptions({
      title: label,
      headerRight: () => (
        <View style={styles.headerActions}>
          {!readOnly && mode === "edit" ? (
            <IconButton icon="content-save" size={22} disabled={saving} onPress={() => void doSave()} />
          ) : null}
          <Button
            mode="text"
            compact
            disabled={readOnly}
            onPress={toggleMode}
            labelStyle={{ color: readOnly ? theme.colors.onSurfaceVariant : theme.colors.onSurface }}
          >
            {mode === "read" ? "Read" : "Edit"}
          </Button>
        </View>
      ),
    })
  }, [navigation, label, saving, doSave, readOnly, mode, toggleMode, theme.colors.onSurface, theme.colors.onSurfaceVariant])

  if (mode === "read") {
    // Read-only display = a plain selectable monospace Text (an Android editable=false TextInput never selects)
    return (
      <ScrollView style={styles.page} contentContainerStyle={[styles.readContent, { paddingBottom: 40 + insets.bottom }]}>
        <Text
          selectable
          style={[styles.readText, { color: theme.colors.onSurface, fontSize: fs(theme, 13), lineHeight: fs(theme, 18) }]}
        >
          {readSnapshot}
        </Text>
      </ScrollView>
    )
  }

  return (
    <NativeTextInput
      // Keyed + seeded from the ref: switching read -> edit must remount against the text typed so far,
      // never against the stale initialText (defaultValue only applies on mount).
      key="edit"
      defaultValue={textRef.current}
      onChangeText={(t) => {
        textRef.current = t
      }}
      multiline
      scrollEnabled
      autoCapitalize="none"
      autoCorrect={false}
      spellCheck={false}
      placeholder="Type or paste text here..."
      placeholderTextColor={theme.colors.onSurfaceVariant}
      selectionColor={theme.colors.primary}
      textAlignVertical="top"
      style={[
        styles.input,
        {
          color: theme.colors.onSurface,
          fontSize: fs(theme, 13),
          paddingBottom: (lift > 0 ? lift : insets.bottom) + 8,
        },
      ]}
    />
  )
}

const styles = StyleSheet.create({
  input: {
    flex: 1,
    fontFamily: "monospace",
    paddingHorizontal: 12,
    paddingTop: 12,
  },
  page: { flex: 1 },
  headerActions: { flexDirection: "row", alignItems: "center", gap: 2 },
  readContent: { padding: 12 },
  readText: { fontFamily: "monospace" },
})