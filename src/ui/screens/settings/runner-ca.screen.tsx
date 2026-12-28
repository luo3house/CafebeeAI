/**
 * Runner CA (Settings > Remote Runner > Runner CA): the app-owned CA plus the leaves it signs (rule 40).
 *
 * Layout: a CA card (subject / validity / state + [Generate CA] or [Re-sign all…] explained inline), then the leaf
 * list with header `+`. The CA private key never leaves the device and never appears on this page - it is only
 * read by `core/runner-ca.ts` when signing, and travels in the `v1/tls_ca` backup document (Settings > Export all
 * data, "Include secrets").
 *
 * Two things this page must keep saying, because both are easy to get wrong:
 * 1. There is NO Android certificate to install. Trust is the pinned CA public key inside the runner HTTP client,
 *    so the only output here is the leaf PEM pair you paste into the runner host.
 * 2. Re-generating the CA invalidates every leaf ever signed (they no longer chain). Existing leaf records are
 *    marked invalid, not deleted, so the list shows exactly what must be re-issued (D24).
 *
 * PEM viewing/export uses the shared TextEditor in readOnly mode (rule 30): an Android non-editable TextInput
 * cannot select text, and the whole point of that screen is "select and copy".
 */
import React, { useCallback, useLayoutEffect, useState } from "react"
import { FlatList, RefreshControl, StyleSheet, View } from "react-native"
import { Card, Divider, IconButton, List, Menu, Text, useTheme } from "react-native-paper"
import { useFocusEffect } from "@react-navigation/native"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { fs } from "../../../app/app.ui.theme"
import { AppDialog } from "../../components/app-dialog"
import { DialogTextInput } from "../../components/dialog-text-input"
import { dialogCompact } from "../../components/dialog-compact"
import { DialogButton } from "../../components/dialog-button"
import { ConfirmDialog } from "../../components/confirm-dialog"
import { useModalInputFocus } from "../../use-modal-input-focus"
import { dialogLiftStyle, useKeyboardLift } from "../../use-keyboard-lift"
import { showNotice } from "../../../state/notice"
import { showToast } from "../../../state/toast"
import { kRunnerCaStore, type RunnerLeaf } from "../../../core/runner-ca"
import { formatDate, isIpv4, LEAF_VALID_DAYS, NoEntropyError } from "../../../core/runner-tls"

interface LeafForm {
  id?: string
  name: string
  san: string
}

const STATE_LABEL: Record<"valid" | "expired" | "invalid", string> = {
  valid: "Valid",
  expired: "Expired",
  invalid: "Invalidated",
}

export function RunnerCaScreen({ navigation }: { navigation: any }) {
  const theme = useTheme()
  const insets = useSafeAreaInsets()
  const [leaves, setLeaves] = useState<RunnerLeaf[]>([])
  const [refreshing, setRefreshing] = useState(false)
  const [leafForm, setLeafForm] = useState<LeafForm | null>(null)
  const [caForm, setCaForm] = useState<{ commonName: string } | null>(null)
  const [pendingCa, setPendingCa] = useState<string | null>(null)
  const [deleting, setDeleting] = useState<RunnerLeaf | null>(null)
  const [menuFor, setMenuFor] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const store = kRunnerCaStore()
  const ca = store.getCa()

  const refresh = useCallback(() => setLeaves([...kRunnerCaStore().listLeaves()]), [])
  useFocusEffect(refresh)

  const inputRef = useModalInputFocus(leafForm !== null || caForm !== null)
  const keyboardLift = useKeyboardLift()
  const dlgStyle = dialogLiftStyle(keyboardLift)

  useLayoutEffect(() => {
    navigation.setOptions({
      headerRight: () => (
        <IconButton
          icon="plus"
          size={22}
          disabled={!ca}
          onPress={() => setLeafForm({ name: "", san: "" })}
        />
      ),
    })
  }, [navigation, ca])

  /** Both key-generation paths can fail on missing entropy; that message is the whole point. */
  const guardEntropy = (err: unknown) => {
    if (err instanceof NoEntropyError) {
      showNotice(err.message, { title: "No secure random source" })
      return
    }
    showNotice(String((err as Error)?.message ?? err), { title: "Certificate error" })
  }

  const startGenerateCa = () => setCaForm({ commonName: ca ? ca.commonName : "CafebeeAI Runner CA" })

  /** The name is passed in explicitly: the confirm dialog closes the form first, so reading `caForm` here lies. */
  const doGenerateCa = async (commonName: string) => {
    setBusy(true)
    try {
      const replaced = store.hasCa()
      await store.generateCa(commonName)
      setCaForm(null)
      setPendingCa(null)
      refresh()
      showToast(replaced ? "Runner CA replaced" : "Runner CA generated")
    } catch (err) {
      guardEntropy(err)
    } finally {
      setBusy(false)
    }
  }

  const confirmGenerateCa = () => {
    if (!caForm) return
    // First CA: nothing to lose. Replacement: every signed leaf stops chaining, so it takes a confirm - and the
    // form closes so the two dialogs never stack.
    if (ca) {
      setPendingCa(caForm.commonName)
      setCaForm(null)
    } else {
      void doGenerateCa(caForm.commonName)
    }
  }

  const saveLeaf = async () => {
    if (!leafForm) return
    setBusy(true)
    try {
      const leaf = await store.issueLeaf({
        id: leafForm.id,
        name: leafForm.name,
        san: leafForm.san,
        days: LEAF_VALID_DAYS,
      })
      setLeafForm(null)
      refresh()
      showToast(leafForm.id ? "Certificate re-issued" : "Certificate issued")
      await openBundle(leaf)
    } catch (err) {
      guardEntropy(err)
    } finally {
      setBusy(false)
    }
  }

  /** Show cert + key in the readOnly TextEditor so the user can select and copy the pair. */
  const openBundle = async (leaf: RunnerLeaf) => {
    const bundle = await store.leafBundle(leaf.id)
    if (!bundle) {
      showNotice("The private key for this certificate is missing. Re-issue it.", { title: "Key unavailable" })
      return
    }
    navigation.navigate("TextEditor", {
      label: `Leaf: ${leaf.name}`,
      initialText: `${bundle.certPem}\n\n${bundle.keyPem}\n`,
      readOnly: true,
    })
  }

  const openCaCert = () => {
    if (!ca) return
    navigation.navigate("TextEditor", { label: "Runner CA certificate", initialText: ca.certPem, readOnly: true })
  }

  const doDelete = async () => {
    if (!deleting) return
    try {
      await store.removeLeaf(deleting.id)
      setDeleting(null)
      refresh()
      showToast("Certificate deleted")
    } catch (err: any) {
      showNotice(String(err?.message ?? err), { title: "Delete failed" })
    }
  }

  const stateOf = (leaf: RunnerLeaf) => store.leafState(leaf)

  return (
    <View style={[styles.screen, { paddingBottom: insets.bottom }]}>
      <FlatList
        data={leaves}
        keyExtractor={(leaf) => leaf.id}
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
        ListHeaderComponent={
          <View style={styles.headerBlock}>
            <Card style={styles.caCard}>
              <List.Item
                title={ca ? ca.commonName : "No runner CA yet"}
                description={
                  ca
                    ? `Valid until ${formatDate(ca.notAfter)}${store.caExpired() ? " (expired)" : ""}`
                    : "Generate one to be able to sign leaf certificates for your runners"
                }
                descriptionNumberOfLines={2}
                left={(props) => <List.Icon {...props} icon="shield-key-outline" />}
                right={() => (ca ? <IconButton icon="certificate-outline" size={20} onPress={openCaCert} /> : null)}
              />
              <View style={styles.caActions}>
                <DialogButton mode={ca ? "outlined" : "contained"} onPress={startGenerateCa}>
                  {ca ? "Regenerate CA" : "Generate CA"}
                </DialogButton>
              </View>
              <Text style={[styles.hint, { color: theme.colors.onSurfaceVariant, fontSize: fs(theme, 12) }]}>
                The CA private key stays in secure storage on this device and is only included in a backup when you
                export with "Include secrets". Nothing is installed into Android's trust store: the app itself pins
                this CA, so the runner only needs a leaf certificate.
              </Text>
              <Divider style={styles.divider} />
              <Text style={[styles.hint, { color: theme.colors.onSurfaceVariant, fontSize: fs(theme, 12) }]}>
                Re-generating the CA invalidates every certificate below. Paste a new leaf into the runner host over
                its own secure channel - there is no automatic delivery.
              </Text>
            </Card>
            <Text style={[styles.sectionLabel, { color: theme.colors.onSurfaceVariant, fontSize: fs(theme, 12) }]}>
              Certificates
            </Text>
          </View>
        }
        ListEmptyComponent={
          <Text style={[styles.empty, { color: theme.colors.onSurfaceVariant, fontSize: fs(theme, 14) }]}>
            {ca
              ? "No certificates yet. Issue one with the certificate's IP address so the runner can serve HTTPS."
              : "Generate the CA first, then issue a certificate for each runner."}
          </Text>
        }
        renderItem={({ item }) => {
          const state = stateOf(item)
          const stateColor = state === "valid" ? theme.colors.onSurfaceVariant : theme.colors.error
          return (
            <Card style={styles.card}>
              <Card.Title
                title={item.name}
                titleNumberOfLines={1}
                subtitle={`${item.san} · until ${formatDate(item.notAfter)}`}
                subtitleNumberOfLines={1}
                left={(props) => (
                  <List.Icon
                    {...props}
                    icon="file-certificate-outline"
                    color={state === "valid" ? undefined : theme.colors.error}
                  />
                )}
                right={() => (
                  <View style={styles.cardActions}>
                    <Text style={[styles.stateLabel, { color: stateColor, fontSize: fs(theme, 11) }]}>
                      {STATE_LABEL[state]}
                    </Text>
                    <Menu
                      visible={menuFor === item.id}
                      onDismiss={() => setMenuFor(null)}
                      anchor={<IconButton icon="dots-horizontal" size={20} onPress={() => setMenuFor(item.id)} />}
                    >
                      <Menu.Item
                        title="Copy PEM pair"
                        leadingIcon="content-copy"
                        onPress={() => {
                          setMenuFor(null)
                          void openBundle(item)
                        }}
                      />
                      <Menu.Item
                        title="Re-issue"
                        leadingIcon="refresh"
                        onPress={() => {
                          setMenuFor(null)
                          setLeafForm({ id: item.id, name: item.name, san: item.san })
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
          )
        }}
      />

      <AppDialog visible={caForm !== null} onDismiss={() => (busy ? undefined : setCaForm(null))} style={dlgStyle}>
        {caForm ? (
          <>
            <AppDialog.Title style={dialogCompact.title}>{ca ? "Regenerate runner CA" : "Generate runner CA"}</AppDialog.Title>
            <AppDialog.Content style={dialogCompact.content}>
              <DialogTextInput
                ref={inputRef}
                mode="outlined"
                dense
                label="Common name"
                defaultValue={caForm.commonName}
                onChangeText={(v) => setCaForm({ commonName: v })}
              />
            </AppDialog.Content>
            <AppDialog.Actions style={dialogCompact.actions}>
              <DialogButton onPress={() => setCaForm(null)} disabled={busy}>
                Cancel
              </DialogButton>
              <DialogButton mode="contained" loading={busy} disabled={busy} onPress={confirmGenerateCa}>
                Generate
              </DialogButton>
            </AppDialog.Actions>
          </>
        ) : null}
      </AppDialog>

      <AppDialog visible={leafForm !== null} onDismiss={() => (busy ? undefined : setLeafForm(null))} style={dlgStyle}>
        {leafForm ? (
          <>
            <AppDialog.Title style={dialogCompact.title}>
              {leafForm.id ? "Re-issue certificate" : "New certificate"}
            </AppDialog.Title>
            <AppDialog.Content style={dialogCompact.content}>
              <DialogTextInput
                ref={inputRef}
                mode="outlined"
                dense
                label="Name"
                defaultValue={leafForm.name}
                onChangeText={(v) => setLeafForm({ ...leafForm, name: v })}
                style={styles.field}
              />
              <DialogTextInput
                mode="outlined"
                dense
                label="IP address or hostname"
                placeholder="10.0.0.5"
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="numbers-and-punctuation"
                defaultValue={leafForm.san}
                onChangeText={(v) => setLeafForm({ ...leafForm, san: v })}
                style={styles.field}
              />
              <Text style={[styles.hint, { color: theme.colors.onSurfaceVariant, fontSize: fs(theme, 12) }]}>
                {isIpv4(leafForm.san)
                  ? "Signed with an IP SAN for this address."
                  : "Signed with a DNS SAN. Use the exact address the app will connect to."}{" "}
                An address change means re-issuing the certificate (valid for {LEAF_VALID_DAYS} days).
              </Text>
            </AppDialog.Content>
            <AppDialog.Actions style={dialogCompact.actions}>
              <DialogButton onPress={() => setLeafForm(null)} disabled={busy}>
                Cancel
              </DialogButton>
              <DialogButton mode="contained" loading={busy} disabled={busy} onPress={() => void saveLeaf()}>
                {leafForm.id ? "Re-issue" : "Issue"}
              </DialogButton>
            </AppDialog.Actions>
          </>
        ) : null}
      </AppDialog>

      <ConfirmDialog
        visible={pendingCa !== null}
        title="Replace the runner CA?"
        body="Every certificate signed by the current CA stops working. The app will refuse the runner until you paste a newly issued leaf into it."
        confirmLabel="Replace"
        danger
        onConfirm={() => {
          if (pendingCa !== null) void doGenerateCa(pendingCa)
        }}
        onCancel={() => setPendingCa(null)}
      />
      <ConfirmDialog
        visible={deleting !== null}
        title={`Delete "${deleting?.name ?? ""}"?`}
        body="The certificate and its private key are removed from this device. A runner still using this leaf keeps working until you paste a different one."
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
  headerBlock: { gap: 8 },
  caCard: { marginVertical: 4 },
  caActions: { paddingHorizontal: 12, paddingBottom: 4, alignItems: "flex-start" },
  divider: { marginTop: 8 },
  hint: { lineHeight: 16, paddingHorizontal: 12, paddingBottom: 8 },
  sectionLabel: { fontWeight: "600", marginTop: 8, marginLeft: 4, marginBottom: 2 },
  empty: { textAlign: "center", marginTop: 24 },
  card: { marginVertical: 4 },
  cardActions: { flexDirection: "row", alignItems: "center", marginRight: 4 },
  stateLabel: { fontWeight: "600" },
  field: { marginBottom: 8 },
})