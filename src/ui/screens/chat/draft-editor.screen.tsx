/**
 * Full-screen draft editor (the input bar's expand button): edits the SAME draft as the input bar -
 * every keystroke writes through `setDraft`, so the text is echoed back into the input bar in real time
 * (the underlying ChatScreen stays mounted under native-stack; its draftStore subscription repaints it).
 * Back and Save BOTH leave the page with the text already in the input - there is deliberately NO discard
 * path (text is never lost); Save is the explicit "done" affordance. Layout mirrors the shared TextEditor
 * recipe (uncontrolled monospace input); the input bar collapses the keyboard before navigating here and
 * does not force focus on return.
 */
import React, { useCallback, useEffect, useRef } from "react"
import { StyleSheet, TextInput as NativeTextInput } from "react-native"
import { IconButton, useTheme } from "react-native-paper"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { fs } from "../../../app/app.ui.theme"
import { draftStore, getEntry, setDraft, sessionKey } from "../../../state/chat"
import { runtime } from "../../../state/runtime"
import { useKeyboardLift } from "../../use-keyboard-lift"

export function DraftEditorScreen({ navigation }: { navigation: any }) {
  const theme = useTheme()
  const insets = useSafeAreaInsets()
  const lift = useKeyboardLift()
  const key = sessionKey(runtime.currentProjectId ?? "", runtime.currentConversationId ?? "")
  const textRef = useRef(draftStore[key] ?? "")

  // Save and Back are the same exit (the text is already echoed live) - the icon is the explicit "done"
  const leave = useCallback(() => navigation.goBack(), [navigation])
  useEffect(() => {
    navigation.setOptions({
      title: "Edit message",
      headerRight: () => <IconButton icon="content-save" size={22} onPress={leave} />,
    })
  }, [navigation, leave])

  return (
    <NativeTextInput
      defaultValue={textRef.current}
      onChangeText={(t) => {
        textRef.current = t
        // Real-time echo into the input bar: same channel as typing there (draft -> draftStore -> ui state)
        const entry = getEntry(runtime.currentProjectId, runtime.currentConversationId)
        if (entry) setDraft(entry, t)
        else draftStore[key] = t
      }}
      multiline
      scrollEnabled
      autoCapitalize="sentences"
      autoCorrect
      placeholder="Type a message…"
      placeholderTextColor={theme.colors.onSurfaceVariant}
      selectionColor={theme.colors.primary}
      textAlignVertical="top"
      style={[
        styles.input,
        {
          color: theme.colors.onSurface,
          fontSize: fs(theme, 15),
          lineHeight: fs(theme, 21),
          paddingBottom: (lift > 0 ? lift : insets.bottom) + 8,
        },
      ]}
    />
  )
}

const styles = StyleSheet.create({
  input: {
    flex: 1,
    paddingHorizontal: 12,
    paddingTop: 12,
  },
})
