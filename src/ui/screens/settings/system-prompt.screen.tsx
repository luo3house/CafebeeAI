/**
 * App-level System Prompt editor (rule 35 single-prompt rewrite): one global prompt shared by every
 * conversation, edited as a YAML document (`value: string` under a `# {{var}} - description` comment block).
 * Save = parse + strict validation (single document / exactly one `value` key / non-blank string) then
 * persist to `<appRoot>/system-prompt.json` (the file IS its own `v1/system_prompt` transfer document).
 * When nothing is saved yet the editor opens with the default template as the editable `value` content.
 * Header menu "Reset to default template" refills the editor with the default text - a reset still needs
 * a manual save to reach disk (the save icon is the only writer).
 * Layout follows the shared TextEditor recipe: uncontrolled monospace input (defaultValue + ref), a
 * Read/Edit toggle (read mode = selectable monospace Text), save icon in edit mode only.
 */
import React, { useCallback, useEffect, useRef, useState } from "react"
import { ScrollView, StyleSheet, Text, TextInput as NativeTextInput, View } from "react-native"
import { Button, IconButton, Menu, useTheme } from "react-native-paper"
import type { NativeStackScreenProps } from "@react-navigation/native-stack"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import type { RootStackParamList } from "../../../app/app.ui.navigator"
import { fs } from "../../../app/app.ui.theme"
import { DEFAULT_PROMPT_VALUE, kSystemPromptStore, parsePromptYaml, renderPromptYaml } from "../../../core/system-prompts"
import { showNotice } from "../../../state/notice"
import { showToast } from "../../../state/toast"
import { useKeyboardLift } from "../../use-keyboard-lift"

type Props = NativeStackScreenProps<RootStackParamList, "SystemPrompt">

export function SystemPromptScreen({ navigation }: Props) {
  const theme = useTheme()
  const insets = useSafeAreaInsets()
  const lift = useKeyboardLift()
  const [saving, setSaving] = useState(false)
  const [mode, setMode] = useState<"read" | "edit">("edit")
  const [menuVisible, setMenuVisible] = useState(false)
  /** Remount key for the uncontrolled input: Reset replaces the whole document at once */
  const [editorKey, setEditorKey] = useState(0)
  const [readSnapshot, setReadSnapshot] = useState("")
  const textRef = useRef("")
  const seededRef = useRef(false)

  // Seed the editor once per mount: the saved value, or the default template as the editable content.
  useEffect(() => {
    if (seededRef.current) return
    seededRef.current = true
    const saved = kSystemPromptStore().getValue()
    textRef.current = renderPromptYaml(saved ?? DEFAULT_PROMPT_VALUE)
    setReadSnapshot(textRef.current)
    setEditorKey((k) => k + 1)
  }, [])

  const doSave = useCallback(async () => {
    setSaving(true)
    try {
      const verdict = parsePromptYaml(textRef.current)
      if (!verdict.ok) {
        showNotice(verdict.message, { title: "Validation failed" })
        return
      }
      await kSystemPromptStore().setValue(verdict.value)
      showToast("Saved")
      navigation.goBack()
    } catch (err: any) {
      showNotice(String(err?.message ?? err), { title: "Save failed" })
    } finally {
      setSaving(false)
    }
  }, [navigation])

  const doReset = useCallback(() => {
    setMenuVisible(false)
    textRef.current = renderPromptYaml(DEFAULT_PROMPT_VALUE)
    setReadSnapshot(textRef.current)
    setEditorKey((k) => k + 1)
    setMode("edit")
  }, [])

  const toggleMode = useCallback(() => {
    setMode((prev) => {
      if (prev === "edit") {
        setReadSnapshot(textRef.current)
        return "read"
      }
      return "edit"
    })
  }, [])

  useEffect(() => {
    navigation.setOptions({
      title: "System Prompt",
      headerRight: () => (
        <View style={styles.headerActions}>
          {mode === "edit" ? <IconButton icon="content-save" size={22} disabled={saving} onPress={() => void doSave()} /> : null}
          <Menu
            visible={menuVisible}
            onDismiss={() => setMenuVisible(false)}
            anchor={<IconButton icon="dots-horizontal" size={22} onPress={() => setMenuVisible(true)} />}
          >
            <Menu.Item
              title="Reset to default template"
              onPress={doReset}
              titleStyle={{ color: theme.colors.onSurface }}
            />
          </Menu>
          <Button
            mode="text"
            compact
            onPress={toggleMode}
            labelStyle={{ color: theme.colors.onSurface }}
          >
            {mode === "read" ? "Read" : "Edit"}
          </Button>
        </View>
      ),
    })
  }, [navigation, saving, doSave, doReset, mode, toggleMode, menuVisible, theme.colors.onSurface])

  if (mode === "read") {
    return (
      <ScrollView style={styles.page} contentContainerStyle={[styles.readContent, { paddingBottom: 40 + insets.bottom }]}>
        <Text selectable style={[styles.readText, { color: theme.colors.onSurface, fontSize: fs(theme, 13), lineHeight: fs(theme, 18) }]}>
          {readSnapshot}
        </Text>
      </ScrollView>
    )
  }

  return (
    <NativeTextInput
      key={`edit-${editorKey}`}
      defaultValue={textRef.current}
      onChangeText={(t) => {
        textRef.current = t
      }}
      multiline
      scrollEnabled
      autoCapitalize="none"
      autoCorrect={false}
      spellCheck={false}
      placeholder="Type or paste the system prompt YAML here..."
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
