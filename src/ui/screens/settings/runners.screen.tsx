/**
 * Runner Management (Settings > Remote runner > Runner Management).
 *
 * CRUD for the runner registry (`core/runners.ts`): one Card per endpoint, `dots-horizontal` for
 * [Edit][Move up][Move down][Delete], header `+` to add. Follows rule 27's management-list conventions
 * (Card + Card.Title, list padding 12, empty state centered `onSurfaceVariant`).
 *
 * ORDER IS FUNCTIONAL, not cosmetic: a model-requested tag resolves to the FIRST entry declaring it, so the move
 * actions are part of the contract rather than a convenience. Removing the last entry silently disables the three
 * runner tools (rule 40), which the empty state says out loud.
 *
 * Secrets: only a boolean "token set" ever reaches this screen - the token itself lives in EncryptedStorage and is
 * written by the form (rule 29). The form is an AppDialog with auto-focusing inputs (rule 21) and full-row
 * CheckRow/RadioRow controls (rule: option-row).
 */
import React, { useCallback, useLayoutEffect, useState } from "react"
import { FlatList, RefreshControl, StyleSheet, View } from "react-native"
import { Card, Divider, IconButton, List, Menu, Text, TextInput, useTheme } from "react-native-paper"
import { useFocusEffect } from "@react-navigation/native"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { fs } from "../../../app/app.ui.theme"
import { AppDialog } from "../../components/app-dialog"
import { dialogCompact } from "../../components/dialog-compact"
import { DialogButton } from "../../components/dialog-button"
import { ConfirmDialog } from "../../components/confirm-dialog"
import { useModalInputFocus } from "../../use-modal-input-focus"
import { showNotice } from "../../../state/notice"
import { showToast } from "../../../state/toast"
import {
  kRunnerRegistry,
  validateRunnerInput,
  parseTags,
  tagsToText,
  type RunnerRecord,
} from "../../../core/runners"

interface FormState {
  id?: string
  name: string
  baseUrl: string
  tags: string
  template: string
  /** Empty = keep the stored token on edit (a masked placeholder is shown instead) */
  token: string
  tokenSet: boolean
}

const EMPTY_FORM: FormState = { name: "", baseUrl: "", tags: "", template: "", token: "", tokenSet: false }

export function RunnersScreen({ navigation }: { navigation: any }) {
  const theme = useTheme()
  const insets = useSafeAreaInsets()
  const [items, setItems] = useState<RunnerRecord[]>([])
  const [refreshing, setRefreshing] = useState(false)
  const [form, setForm] = useState<FormState | null>(null)
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState<RunnerRecord | null>(null)
  const [menuFor, setMenuFor] = useState<string | null>(null)

  const refresh = useCallback(() => setItems([...kRunnerRegistry().list()]), [])
  useFocusEffect(refresh)

  const inputRef = useModalInputFocus(form !== null)

  useLayoutEffect(() => {
    navigation.setOptions({
      headerRight: () => (
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          <IconButton icon="shield-check-outline" size={20} onPress={() => navigation.navigate("RunnerCa")} />
          <IconButton icon="plus" size={22} onPress={() => setForm({ ...EMPTY_FORM })} />
        </View>
      ),
    })
  }, [navigation])

  const openEdit = async (record: RunnerRecord) => {
    const token = await kRunnerRegistry().tokenOf(record.id)
    setForm({
      id: record.id,
      name: record.name,
      baseUrl: record.baseUrl,
      tags: tagsToText(record.tags),
      template: record.template,
      token: "",
      tokenSet: !!token,
    })
  }

  const save = async () => {
    if (!form) return
    const result = validateRunnerInput(form)
    if (!result.ok) {
      showNotice(result.message, { title: "Check the form" })
      return
    }
    setSaving(true)
    try {
      if (form.id) {
        // An untouched token field must not wipe the stored secret: undefined = leave it alone.
        await kRunnerRegistry().update(form.id, result.value, form.token.trim() ? form.token : undefined)
        showToast("Runner saved")
      } else {
        await kRunnerRegistry().create(result.value, form.token)
        showToast("Runner added")
      }
      setForm(null)
      refresh()
    } catch (err: any) {
      showNotice(String(err?.message ?? err), { title: "Save failed" })
    } finally {
      setSaving(false)
    }
  }

  const doDelete = async () => {
    if (!deleting) return
    try {
      await kRunnerRegistry().remove(deleting.id)
      setDeleting(null)
      showToast("Runner deleted")
      refresh()
    } catch (err: any) {
      showNotice(String(err?.message ?? err), { title: "Delete failed" })
    }
  }

  const move = async (record: RunnerRecord, direction: -1 | 1) => {
    await kRunnerRegistry().move(record.id, direction)
    refresh()
  }

  return (
    <View style={[styles.screen, { paddingBottom: insets.bottom }]}>
      <FlatList
        data={items}
        keyExtractor={(r) => r.id}
        contentContainerStyle={styles.listContent}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => {
              setRefreshing(true)
              refresh()
              setRefreshing(false)
            }}
          />
        }
        ListEmptyComponent={
          <Text style={[styles.empty, { color: theme.colors.onSurfaceVariant, fontSize: fs(theme, 14) }]}>
            No runners configured yet. Add the HTTPS address of a machine you own; until one exists the AI is not
            offered the runner tools at all.
          </Text>
        }
        renderItem={({ item, index }) => (
          <Card style={styles.card}>
            <Card.Title
              title={item.name}
              titleNumberOfLines={1}
              subtitle={[item.baseUrl, item.template, item.tags.map((t) => `#${t}`).join(" ")].filter(Boolean).join(" · ")}
              subtitleNumberOfLines={1}
              left={(props) => <List.Icon {...props} icon="server-network" />}
              right={() => (
                <View style={styles.cardActions}>
                  <Menu
                    visible={menuFor === item.id}
                    onDismiss={() => setMenuFor(null)}
                    anchor={<IconButton icon="dots-horizontal" size={20} onPress={() => setMenuFor(item.id)} />}
                  >
                    <Menu.Item
                      title="Edit"
                      leadingIcon="pencil-outline"
                      onPress={() => {
                        setMenuFor(null)
                        void openEdit(item)
                      }}
                    />
                    <Menu.Item
                      title="Move up"
                      leadingIcon="arrow-up"
                      disabled={index === 0}
                      onPress={() => {
                        setMenuFor(null)
                        void move(item, -1)
                      }}
                    />
                    <Menu.Item
                      title="Move down"
                      leadingIcon="arrow-down"
                      disabled={index === items.length - 1}
                      onPress={() => {
                        setMenuFor(null)
                        void move(item, 1)
                      }}
                    />
                    <Divider />
                    <Menu.Item
                      title="Delete"
                      leadingIcon="delete-outline"
                      onPress={() => {
                        setMenuFor(null)
                        setDeleting(item)
                      }}
                    />
                  </Menu>
                </View>
              )}
            />
          </Card>
        )}
      />

      <AppDialog visible={form !== null} onDismiss={() => (saving ? undefined : setForm(null))}>
        {form ? (
          <>
            <AppDialog.Title style={dialogCompact.title}>{form.id ? "Edit runner" : "New runner"}</AppDialog.Title>
            <AppDialog.Content style={dialogCompact.content}>
              <TextInput
                ref={inputRef}
                mode="outlined"
                dense
                label="Name"
                value={form.name}
                onChangeText={(v) => setForm({ ...form, name: v })}
                style={styles.field}
              />
              <TextInput
                mode="outlined"
                dense
                label="Base URL"
                placeholder="https://10.0.0.5:8787"
                autoCapitalize="none"
                autoCorrect={false}
                value={form.baseUrl}
                onChangeText={(v) => setForm({ ...form, baseUrl: v })}
                style={styles.field}
              />
              <TextInput
                mode="outlined"
                dense
                label="Environment template"
                placeholder="node20"
                autoCapitalize="none"
                autoCorrect={false}
                value={form.template}
                onChangeText={(v) => setForm({ ...form, template: v })}
                style={styles.field}
              />
              <TextInput
                mode="outlined"
                dense
                label="Tags (comma separated)"
                placeholder="node, build"
                autoCapitalize="none"
                autoCorrect={false}
                value={form.tags}
                onChangeText={(v) => setForm({ ...form, tags: v })}
                style={styles.field}
              />
              <TextInput
                mode="outlined"
                dense
                label="Access token"
                placeholder={form.tokenSet ? "Stored - type to replace" : "Optional"}
                autoCapitalize="none"
                autoCorrect={false}
                secureTextEntry
                value={form.token}
                onChangeText={(v) => setForm({ ...form, token: v })}
                style={styles.field}
              />
              <Text style={[styles.hint, { color: theme.colors.onSurfaceVariant, fontSize: fs(theme, 12) }]}>
                Tags are app-side only: the AI asks for a tag, the first runner declaring it wins, and the runner
                itself only learns the template. Parsed: {parseTags(form.tags).map((t) => `#${t}`).join(" ") || "none"}
              </Text>
            </AppDialog.Content>
            <AppDialog.Actions style={dialogCompact.actions}>
              <DialogButton onPress={() => setForm(null)} disabled={saving}>
                Cancel
              </DialogButton>
              <DialogButton mode="contained" loading={saving} disabled={saving} onPress={() => void save()}>
                Save
              </DialogButton>
            </AppDialog.Actions>
          </>
        ) : null}
      </AppDialog>

      <ConfirmDialog
        visible={deleting !== null}
        title={`Delete "${deleting?.name ?? ""}"?`}
        body="Its access token is removed from secure storage too. Removing the last runner turns the runner tools off for the AI."
        confirmLabel="Delete"
        danger
        onConfirm={() => void doDelete()}
        onCancel={() => setDeleting(null)}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  listContent: { padding: 12 },
  empty: { textAlign: "center", marginTop: 24 },
  card: { marginVertical: 4 },
  cardActions: { flexDirection: "row", alignItems: "center", marginRight: 4 },
  field: { marginBottom: 8 },
  hint: { lineHeight: 16, marginTop: 2 },
})