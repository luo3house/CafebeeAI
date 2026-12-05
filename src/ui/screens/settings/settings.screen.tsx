/**
 * Settings home: the nine entry rows first (agreed order; copy and icons unchanged, the Debug row
 * keeps its APP_DEBUG gate), then the Appearance preference blocks inlined from the removed
 * second-level Appearance screen (theme / default reasoning display mode / font size — moved verbatim,
 * zero behavior change; setters still persist through state/settings.ts), then Data & Backup (the
 * rule-38 full-app YAML transfer dialogs) and the About App section.
 */
import React from "react"
import { ScrollView, StyleSheet, View } from "react-native"
import { List, Divider, RadioButton, Switch } from "react-native-paper"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { useSnapshot } from "valtio"
import { useYamlTransfer } from "../../components/yaml-transfer"
import { ALL_KINDS } from "../../../core/transfer"
import {
  settings,
  setThemeMode,
  setReasoningMode,
  setFontScale,
  setExperimentalAutoNudge,
  setExperimentalNudgeText,
  DEFAULT_NUDGE_TEXT,
  FONT_SCALE_PRESETS,
  type ThemeMode,
} from "../../../state/settings"
import Config from "react-native-config"

export function SettingsScreen({ navigation }: { navigation: any }) {
  const insets = useSafeAreaInsets()
  const snap = useSnapshot(settings)

  const fontPresets = [
    { scale: FONT_SCALE_PRESETS[0], label: "Small" },
    { scale: FONT_SCALE_PRESETS[1], label: "Default" },
    { scale: FONT_SCALE_PRESETS[2], label: "Large" },
    { scale: FONT_SCALE_PRESETS[3], label: "Extra large" },
  ]

  // Rule 41 (experimental): the nudge prompt preview - the user's override when set, otherwise the built-in default.
  const customNudge = snap.experimentalNudgeText.trim()
  const nudgePreview = customNudge || DEFAULT_NUDGE_TEXT
  const nudgeDescription = `${customNudge ? "" : "(default) "}${nudgePreview.length > 48 ? `${nudgePreview.slice(0, 48)}…` : nudgePreview}`

  // Full-app transfer (rule 38): the one surface that imports/exports EVERY kind in one stream.
  const backup = useYamlTransfer({
    navigation,
    accepted: ALL_KINDS,
    filePrefix: "backup",
    noun: "app data",
    withSecrets: true,
    exportDescription:
      "Writes one backup stream: v1/provider documents, v1/git_credential documents, v1/system_prompt documents, v1/skill documents, the single v1/app_settings document (theme, reasoning mode, font size, auto-approve, completion notifications), and the single v1/tls_ca document for the runner CA when one exists. Secret values are written as \"-- DEDUCTED --\" placeholders unless you include them.",
    importDescription:
      "Apply a full or partial v1/* backup: every document whose kind this app knows is routed to its registry (the kind pages can also import single-kind streams on their own). Ids are preserved whenever they are free.",
  })

  return (
    <ScrollView style={styles.screen} contentContainerStyle={{ paddingBottom: insets.bottom }}>
      {/* The nine entries — agreed order, copy/icons unchanged, Debug stays APP_DEBUG-gated. */}
      <List.Section>
        <List.Item
          style={styles.listItem}
          title="Providers"
          description="Configure OpenAI-compatible endpoints, keys, and custom headers"
          left={(p) => <List.Icon {...p} icon="server-network" />}
          onPress={() => navigation.navigate("Providers")}
        />
        <Divider />
        <List.Item
          style={styles.listItem}
          title="Projects"
          description="Create, rename, and delete projects"
          left={(p) => <List.Icon {...p} icon="folder-cog-outline" />}
          onPress={() => navigation.navigate("ProjectManage")}
        />
        <Divider />
        <List.Item
          style={styles.listItem}
          title="System Prompts"
          description="Reusable default-first prompt presets for the chat quick switcher"
          left={(p) => <List.Icon {...p} icon="note-text-outline" />}
          onPress={() => navigation.navigate("SystemPrompts")}
        />
        <Divider />
        <List.Item
          style={styles.listItem}
          title="Skills"
          description="Text snippets expanded by /name in the chat input"
          left={(p) => <List.Icon {...p} icon="lightning-bolt-outline" />}
          onPress={() => navigation.navigate("Skills")}
        />
        <Divider />
        <List.Item
          style={styles.listItem}
          title="Skill Hub"
          description="Browse and add built-in skill templates"
          left={(p) => <List.Icon {...p} icon="compass-outline" />}
          onPress={() => navigation.navigate("SkillHub")}
        />
        <Divider />
        <List.Item
          style={styles.listItem}
          title="Approval"
          description="Let AI file writes run without per-step confirmation"
          left={(p) => <List.Icon {...p} icon="shield-check-outline" />}
          onPress={() => navigation.navigate("SettingsApproval")}
        />
        <Divider />
        <List.Item
          style={styles.listItem}
          title="Background & Notifications"
          description="Completion notifications and battery optimization"
          left={(p) => <List.Icon {...p} icon="bell-outline" />}
          onPress={() => navigation.navigate("SettingsBackground")}
        />
        <Divider />
        <List.Item
          style={styles.listItem}
          title="Remote Runner"
          description="Run commands on a machine you own"
          left={(p) => <List.Icon {...p} icon="server-network" />}
          onPress={() => navigation.navigate("SettingsRunner")}
        />
        <Divider />
        <List.Item
          style={styles.listItem}
          title="Global Git Config"
          description="Credentials, commit author, and trusted SSH hosts"
          left={(p) => <List.Icon {...p} icon="git" />}
          onPress={() => navigation.navigate("GitConfig")}
        />
        {/* Gate key is APP_DEBUG - never DEBUG: AGP owns BuildConfig.DEBUG implicitly, and
            dotenv.gradle's String declaration collides with it (generated BuildConfig breaks
            javac in both flavors). See AGENTS.md gotcha. */}
        {Config.APP_DEBUG === "1" && (
          <>
            <Divider />
            <List.Item
              style={styles.listItem}
              title="Debug"
              description="Developer debugging tools"
              left={(p) => <List.Icon {...p} icon="bug-outline" />}
              onPress={() => navigation.navigate("Debug")}
            />
          </>
        )}
      </List.Section>

      {/* Appearance blocks — moved verbatim from the removed second-level Appearance screen. */}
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

      {/* Experimental (rule 41): auto-nudge when the model goes silent right after tool results. */}
      <List.Section>
        <List.Subheader>Experimental</List.Subheader>
        <List.Item
          style={styles.listItem}
          title="Auto-nudge after empty reply"
          description="When the model goes silent right after tool results, automatically send a follow-up prompt"
          left={(p) => <List.Icon {...p} icon="autorenew" />}
          onPress={() => setExperimentalAutoNudge(!snap.experimentalAutoNudge)}
          right={() => (
            <View style={styles.switchWrap}>
              <Switch value={snap.experimentalAutoNudge} onValueChange={setExperimentalAutoNudge} />
            </View>
          )}
        />
        <Divider />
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

      <List.Section>
        <List.Subheader>Data & Backup</List.Subheader>
        <List.Item
          style={styles.listItem}
          title="Export all data"
          description="One YAML stream: providers, git credentials, prompts, skills, settings, runners"
          left={(p) => <List.Icon {...p} icon="export-variant" />}
          onPress={backup.openExport}
        />
        <Divider />
        <List.Item
          style={styles.listItem}
          title="Import data"
          description="Apply a backup file or pasted text; each document routes to its kind"
          left={(p) => <List.Icon {...p} icon="file-import" />}
          onPress={backup.openImport}
        />
      </List.Section>

      <List.Section>
        <List.Subheader>About App</List.Subheader>
        <List.Item
          style={styles.listItem}
          title="About"
          description={Config.APP_VERSION ? `v${Config.APP_VERSION}` : "-"}
          left={(p) => <List.Icon {...p} icon="information-outline" />}
          onPress={() => navigation.navigate("About")}
        />
      </List.Section>

      {backup.dialogs}
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  listItem: { minHeight: 44, paddingVertical: 2 },
  radioRow: { paddingVertical: 3 },
  switchWrap: { justifyContent: "center", marginRight: 4 },
})
