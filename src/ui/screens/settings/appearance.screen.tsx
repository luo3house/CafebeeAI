/**
 * Second-level Appearance screen (Settings > Appearance): theme mode, default reasoning display mode,
 * and font size radio groups — moved verbatim out of the Settings home page (pure display restructure,
 * zero behavior change; setters still persist through state/settings.ts). The three inner subheaders
 * stay (they name sections, not the page).
 */
import React from "react"
import { ScrollView, StyleSheet } from "react-native"
import { List, RadioButton } from "react-native-paper"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { useSnapshot } from "valtio"
import { settings, setThemeMode, setReasoningMode, setFontScale, FONT_SCALE_PRESETS, type ThemeMode } from "../../../state/settings"

export function SettingsAppearanceScreen() {
  const snap = useSnapshot(settings)
  const insets = useSafeAreaInsets()

  const fontPresets = [
    { scale: FONT_SCALE_PRESETS[0], label: "Small" },
    { scale: FONT_SCALE_PRESETS[1], label: "Default" },
    { scale: FONT_SCALE_PRESETS[2], label: "Large" },
    { scale: FONT_SCALE_PRESETS[3], label: "Extra large" },
  ]

  return (
    <ScrollView style={styles.screen} contentContainerStyle={{ paddingBottom: insets.bottom }}>
      <List.Section>
        <List.Subheader>Theme</List.Subheader>
        <RadioButton.Group onValueChange={(v) => setThemeMode(v as ThemeMode)} value={snap.themeMode}>
          <RadioButton.Item style={styles.radioRow} label="System" value="system" />
          <RadioButton.Item style={styles.radioRow} label="Newsprint" value="newsprint" />
          <RadioButton.Item style={styles.radioRow} label="Light" value="light" />
          <RadioButton.Item style={styles.radioRow} label="Dark" value="dark" />
        </RadioButton.Group>
      </List.Section>

      <List.Section>
        <List.Subheader>Default reasoning display mode</List.Subheader>
        <RadioButton.Group onValueChange={(v) => setReasoningMode(v as "min" | "inline" | "scroll" | "full")} value={snap.reasoningMode}>
          <RadioButton.Item style={styles.radioRow} label="Minimize (default, shows only the character count)" value="min" />
          <RadioButton.Item style={styles.radioRow} label="Expand all (shows the full reasoning inline)" value="inline" />
          <RadioButton.Item style={styles.radioRow} label="Scroll (height-limited view, auto-scrolls to the latest)" value="scroll" />
          <RadioButton.Item style={styles.radioRow} label="Full page (tap to open a full-screen page)" value="full" />
        </RadioButton.Group>
      </List.Section>

      <List.Section>
        <List.Subheader>Font size</List.Subheader>
        <RadioButton.Group onValueChange={(v) => setFontScale(Number(v))} value={String(snap.fontScale)}>
          {fontPresets.map((p) => (
            <RadioButton.Item key={p.scale} style={styles.radioRow} label={`${p.label} (${Math.round(p.scale * 100)}%)`} value={String(p.scale)} />
          ))}
        </RadioButton.Group>
      </List.Section>
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  radioRow: { paddingVertical: 3 },
})
