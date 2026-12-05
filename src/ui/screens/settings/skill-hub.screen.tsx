/**
 * Skill Hub page (rule 36): read-only catalog of app-built-in skill templates (`core/skill-hub.ts`). The app
 * ships skills WITHOUT forcing them into the user's Skills list - each row offers [Add], which opens the name
 * dialog (prefilled `suggestedName`, `validateSkillName`, invalid/duplicate errors keep the dialog open) and
 * copies the content as a NORMAL skill via `kSkillStore().create`: a snapshot with no link back to the hub
 * (no `sourceId`, no "already added" check - repeats allowed, name uniqueness is the only constraint).
 * Row tap = shared TextEditor readOnly preview of the full text; the catalog itself is static (no create /
 * rename / delete / hide of hub entries). Add success stays on this page + toast. Rule 27 list conventions;
 * the [Add] button is a side-by-side layer OUTSIDE the row pressable (AppPressable must not nest a Paper Button).
 */
import React, { useCallback, useState } from "react"
import { FlatList, RefreshControl, StyleSheet, View } from "react-native"
import { Button, Card, List, Text, TextInput, useTheme } from "react-native-paper"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { fs } from "../../../app/app.ui.theme"
import { AppDialog } from "../../components/app-dialog"
import { dialogCompact } from "../../components/dialog-compact"
import { DialogButton } from "../../components/dialog-button"
import { AppPressable } from "../../components/app-pressable"
import { showNotice } from "../../../state/notice"
import { showToast } from "../../../state/toast"
import { SKILL_NAME_MAX, kSkillStore, validateSkillName } from "../../../core/skills"
import { SKILL_HUB, type SkillHubEntry } from "../../../core/skill-hub"
import { useModalInputFocus } from "../../use-modal-input-focus"
import { dialogLiftStyle, useKeyboardLift } from "../../use-keyboard-lift"

export function SkillHubScreen({ navigation }: { navigation: any }) {
  const theme = useTheme()
  const insets = useSafeAreaInsets()
  const [refreshing, setRefreshing] = useState(false)
  const [adding, setAdding] = useState<SkillHubEntry | null>(null)
  const [addName, setAddName] = useState("")

  // Static catalog: refresh simply repaints; kept for the rule-25 list-page contract.
  const refresh = useCallback(() => setRefreshing(false), [])

  const addInputRef = useModalInputFocus(adding !== null)
  const keyboardLift = useKeyboardLift()
  const dlgStyle = dialogLiftStyle(keyboardLift)

  const openPreview = (item: SkillHubEntry) => {
    navigation.navigate("TextEditor", { label: item.suggestedName, initialText: item.content, readOnly: true })
  }

  const openAdd = (item: SkillHubEntry) => {
    setAddName(item.suggestedName)
    setAdding(item)
  }

  const commitAdd = async () => {
    const target = adding
    if (!target) return
    const err = validateSkillName(addName, (lower) => kSkillStore().nameTaken(lower))
    if (err) {
      showNotice(err, { title: "Invalid name" })
      return
    }
    const name = addName.trim()
    await kSkillStore().create(name, target.content)
    setAdding(null)
    showToast(`Added skill ${name}`)
  }

  return (
    <View style={[styles.screen, { paddingBottom: insets.bottom }]}>
      <FlatList
        data={SKILL_HUB}
        keyExtractor={(e) => e.id}
        contentContainerStyle={styles.listContent}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => {
              setRefreshing(true)
              refresh()
            }}
          />
        }
        renderItem={({ item }) => (
          <Card style={styles.card}>
            <View style={styles.row}>
              <AppPressable style={styles.rowMain} onPress={() => openPreview(item)}>
                <View style={styles.rowContent}>
                  <List.Icon icon="lightning-bolt-outline" color={theme.colors.onSurfaceVariant} />
                  <View style={styles.rowText}>
                    <Text
                      numberOfLines={1}
                      style={[styles.rowTitle, { color: theme.colors.onSurface, fontSize: fs(theme, 14) }]}
                    >
                      {item.suggestedName}
                    </Text>
                    <Text
                      numberOfLines={1}
                      style={[styles.rowSubtitle, { color: theme.colors.onSurfaceVariant, fontSize: fs(theme, 12) }]}
                    >
                      {item.description}
                    </Text>
                  </View>
                </View>
              </AppPressable>
              <View style={styles.rowAction}>
                <Button compact mode="contained" onPress={() => openAdd(item)}>
                  Add
                </Button>
              </View>
            </View>
          </Card>
        )}
      />

      <AppDialog visible={adding !== null} onDismiss={() => setAdding(null)} style={dlgStyle}>
        <AppDialog.Title style={dialogCompact.title}>Add skill</AppDialog.Title>
        <AppDialog.Content style={dialogCompact.content}>
          <TextInput
            ref={addInputRef}
            mode="outlined"
            dense
            label={`Slash name (letters / digits / - _, max ${SKILL_NAME_MAX})`}
            value={addName}
            onChangeText={setAddName}
            autoCapitalize="none"
            autoCorrect={false}
          />
          <Text style={{ fontSize: fs(theme, 11), color: theme.colors.onSurfaceVariant, marginTop: 6 }}>
            Copies the skill text into your skills list as "/{addName.trim() || "name"}". You can rename, edit, or
            delete it later like any other skill.
          </Text>
        </AppDialog.Content>
        <AppDialog.Actions style={dialogCompact.actions}>
          <DialogButton onPress={() => setAdding(null)}>Cancel</DialogButton>
          <DialogButton mode="contained" onPress={() => void commitAdd()}>
            Add
          </DialogButton>
        </AppDialog.Actions>
      </AppDialog>
    </View>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  listContent: { padding: 12 },
  card: { marginVertical: 4 },
  row: { flexDirection: "row", alignItems: "center" },
  rowMain: { flex: 1 },
  rowContent: { flexDirection: "row", alignItems: "center", minHeight: 56, paddingRight: 8 },
  rowText: { flex: 1, marginRight: 8 },
  rowTitle: {},
  rowSubtitle: { marginTop: 2 },
  rowAction: { marginRight: 12 },
})
