/**
 * Provider/model picker page: Root Stack full-screen page, header/back handled by the native header (leaving falls back to resolve(null)).
 * Always a flattened list over all Providers, each item prefixed with its Provider name;
 * choosing determines both provider and model (returns `${providerId}\u0001${model}`), then auto-navigates back to the chat page.
 * - Opening the page never fetches: it shows the persisted modelNamesCache only; pull-to-refresh re-fetches every provider.
 * - Top search box: 200ms debounce auto-filters the current list (matching Provider name/model name), with a clear button.
 */
import React, { useEffect, useRef, useState } from "react"
import { FlatList, KeyboardAvoidingView, Platform, RefreshControl, StyleSheet, Text, View } from "react-native"
import { TextInput, Chip, Divider, useTheme } from "react-native-paper"
import { fs } from "../../../app/app.ui.theme"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { useSnapshot } from "valtio"
import { modelPicker, closeModelPicker } from "../../../state/modelpicker"
import { kProviderRegistry, listModels, type LLMProvider } from "../../../core/providers"
import { useKeyboardLift } from "../../use-keyboard-lift"

const SEP = "\u0001"

type ListItem =
  | { kind: "group"; id: string; name: string; count: number }
  | { kind: "model"; id: string; providerId: string; providerName: string; name: string }

export function ModelPickerScreen({ navigation }: { navigation: any }) {
  const theme = useTheme()
  const insets = useSafeAreaInsets()
  const snap = useSnapshot(modelPicker)
  const [providers, setProviders] = useState<LLMProvider[]>([])
  const [refreshing, setRefreshing] = useState(false)
  const [query, setQuery] = useState("")
  const [search, setSearch] = useState("")
  const settledRef = useRef(true)
  const keyboardLift = useKeyboardLift()

  // Debounce: takes effect automatically 200ms after typing pauses (no Enter/button needed)
  useEffect(() => {
    const t = setTimeout(() => setSearch(query.trim().toLowerCase()), 200)
    return () => clearTimeout(t)
  }, [query])

  useEffect(() => {
    if (!snap.visible) return
    settledRef.current = false
    setProviders(kProviderRegistry().getAll())
    setQuery("")
    setSearch("")
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snap.visible])

  // On hardware back/swipe-back etc. without a choice, fall back to resolve(null) so the send flow never hangs
  useEffect(() => {
    return () => {
      if (!settledRef.current) closeModelPicker(null)
    }
  }, [])

  useEffect(() => {
    navigation.setOptions({ title: "Select Model (all Providers)" })
  }, [navigation])

  const settle = (value: string | null) => {
    settledRef.current = true
    closeModelPicker(value)
    navigation.goBack()
  }

  // Pull-to-refresh: re-fetch every provider one by one; failures / empty results silently keep the old cache
  const onRefresh = async () => {
    setRefreshing(true)
    const all = kProviderRegistry().getAll()
    for (const p of all) {
      try {
        const found = await listModels(p)
        if (found.length) {
          await kProviderRegistry().updateModelNames(p.id, found)
          setProviders(kProviderRegistry().getAll())
        }
      } catch {
        // keep the previous cache for this provider
      }
    }
    setRefreshing(false)
  }

  const clearSearch = () => {
    setQuery("")
    setSearch("")
  }

  const hit = (text: string) => !search || text.toLowerCase().includes(search)
  const byName = (a: string, b: string) => a.localeCompare(b)
  const listPad = { padding: 12, paddingBottom: 12 + insets.bottom + keyboardLift }

  const items: ListItem[] = (() => {
    const out: ListItem[] = []
    for (const p of providers) {
      const allNames = (p.modelNamesCache ?? []).filter((m) => typeof m === "string" && m.length)
      const pHit = !search || p.name.toLowerCase().includes(search) || p.baseURL.toLowerCase().includes(search)
      const names = allNames.filter((m) => hit(m) || pHit).sort(byName)
      if (search && names.length === 0) continue
      out.push({ kind: "group", id: `group-${p.id}`, name: p.name, count: names.length })
      for (const m of names) {
        out.push({ kind: "model", id: `${p.id}${SEP}${m}`, providerId: p.id, providerName: p.name, name: m })
      }
    }
    return out
  })()

  return (
    <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === "ios" ? "padding" : undefined}>
      <View style={styles.searchRow}>
        <TextInput
          mode="outlined"
          dense
          placeholder="Search models…"
          value={query}
          onChangeText={setQuery}
          left={<TextInput.Icon icon="magnify" />}
          right={query.length > 0 ? <TextInput.Icon icon="close-circle" onPress={clearSearch} /> : null}
        />
      </View>

      <FlatList
        data={items}
        keyExtractor={(it) => it.id}
        style={styles.list}
        contentContainerStyle={listPad}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
        renderItem={({ item }) => {
          if (item.kind === "group") {
            return (
              <View style={{ marginTop: 8 }}>
                <View style={{ flexDirection: "row", alignItems: "center" }}>
                  <Text style={{ fontSize: fs(theme, 12), fontWeight: "700", color: theme.colors.onSurface }} numberOfLines={1}>
                    {item.name}
                  </Text>
                  <Text style={{ fontSize: fs(theme, 11), color: theme.colors.onSurfaceVariant, marginLeft: 6 }}>{`${item.count} models`}</Text>
                </View>
                <Divider />
              </View>
            )
          }
          return (
            <Chip onPress={() => settle(`${item.providerId}${SEP}${item.name}`)} style={styles.chip} icon="memory">
              {`${item.providerName} / ${item.name}`}
            </Chip>
          )
        }}
        ListEmptyComponent={
          <Text style={{ color: theme.colors.onSurfaceVariant, paddingVertical: 6, fontSize: fs(theme, 14) }}>
            {search ? "No matching models" : providers.length === 0 ? "No Providers yet. Add one in Settings first." : "No model lists available"}
          </Text>
        }
      />
    </KeyboardAvoidingView>
  )
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  searchRow: { paddingHorizontal: 12, paddingTop: 8, paddingBottom: 4 },
  list: { flex: 1 },
  chip: { marginVertical: 3 },
})
