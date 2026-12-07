/**
 * Experimental settings (rule 41): opt-in behaviors that are still being validated. Currently the auto-nudge
 * switch (follow-up prompt when the model stays silent right after tool results) + its editable nudge prompt
 * (blank save restores the built-in default). A top-level Settings entry row navigates here (rule 27 list style).
 * The nudge text reaches the model through the wire layer only (never history) - rule 41 for the full contract.
 */
import React from "react"
import { ScrollView, StyleSheet, View } from "react-native"
import { List, Switch } from "react-native-paper"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { useSnapshot } from "valtio"
import {
  settings,
  setExperimentalAutoNudge,
  setExperimentalNudgeText,
  DEFAULT_NUDGE_TEXT,
} from "../../../state/settings"

export function SettingsExperimentalScreen({ navigation }: { navigation: any }) {
  const insets = useSafeAreaInsets()
  const snap = useSnapshot(settings)

  // The nudge prompt preview: the user's override when set, otherwise the built-in default (rule 41).
  const customNudge = snap.experimentalNudgeText.trim()
  const nudgePreview = customNudge || DEFAULT_NUDGE_TEXT
  const nudgeDescription = `${customNudge ? "" : "(default) "}${nudgePreview.length > 48 ? `${nudgePreview.slice(0, 48)}…` : nudgePreview}`

  return (
    <ScrollView style={styles.screen} contentContainerStyle={{ paddingBottom: insets.bottom }}>
      <List.Section>
        <List.Item
          style={styles.listItem}
          title="Auto-nudge after empty reply"
          description="When the model goes silent right after tool results, automatically send a follow-up prompt"
          left={(p) => <List.Icon {...p} icon="alert-circle-outline" />}
          onPress={() => setExperimentalAutoNudge(!snap.experimentalAutoNudge)}
          right={() => (
            <View style={styles.switchWrap}>
              <Switch value={snap.experimentalAutoNudge} onValueChange={setExperimentalAutoNudge} />
            </View>
          )}
        />
        <List.Item
          style={styles.listItem}
          title="Nudge prompt"
          description={nudgeDescription}
          left={(p) => <List.Icon {...p} icon="text-box-outline" />}
          onPress={() =>
            navigation.navigate("TextEditor", {
              label: "Nudge prompt",
              initialText: nudgePreview,
              // Blank text is legal and restores the built-in default; only the hard size cap (mirrors the zod schema) rejects.
              validate: async (text: string) =>
                text.length > 2000
                  ? { ok: false, message: "The nudge prompt must be 2000 characters or fewer." }
                  : { ok: true, value: text },
              onSave: async (value: unknown) => {
                const text = String(value ?? "")
                setExperimentalNudgeText(text.trim() ? text : "")
              },
            })
          }
        />
      </List.Section>
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  listItem: { minHeight: 44, paddingVertical: 2 },
  switchWrap: { justifyContent: "center", marginRight: 4 },
})
