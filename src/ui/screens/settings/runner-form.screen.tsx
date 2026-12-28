/**
 * Runner form (Settings > Remote Runner > Runner Management > row / +): create, edit and delete ONE endpoint.
 *
 * A full screen rather than a dialog, matching the repo's convention for multi-field forms (ProviderForm /
 * GitRemote): four inputs, a connection test and a destructive action do not fit a dialog without scrolling.
 *
 * Transport note, because it is the one thing this page must not blur: `https://` gets CA pinning; `http://` gets no
 * transport security at all (the token and every uploaded byte travel in the clear). The warning line below the URL
 * field is permanent for an http endpoint and the Save button does not lecture further - the user has already been
 * told once.
 *
 * "Test connection" sends the values CURRENTLY IN THE FORM, not the saved ones: testing a URL before saving it is the
 * whole point. A token typed into the field wins over the stored one.
 *
 * Order in the registry is display order only (the model addresses an endpoint by id), so this page has no move
 * actions and the list has no per-row menu - rows are a plain tap-through to here.
 */
import React, { useCallback, useEffect, useState } from "react"
import { ScrollView, StyleSheet, View } from "react-native"
import { Button, Divider, Text, TextInput, useTheme } from "react-native-paper"
import type { NativeStackScreenProps } from "@react-navigation/native-stack"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import type { RootStackParamList } from "../../../app/app.ui.navigator"
import { fs } from "../../../app/app.ui.theme"
import { ConfirmDialog } from "../../components/confirm-dialog"
import { keyboardScrollMargin, useKeyboardLift } from "../../use-keyboard-lift"
import { showNotice } from "../../../state/notice"
import { showToast } from "../../../state/toast"
import { kRunnerRegistry, isSecureUrl, parseTags, tagsToText, validateRunnerInput, type RunnerRecord } from "../../../core/runners"
import { runnerHealth } from "../../../core/runner-client"

type Props = NativeStackScreenProps<RootStackParamList, "RunnerForm">

export function RunnerFormScreen({ navigation, route }: Props) {
  const runnerId = route.params?.runnerId
  const theme = useTheme()
  const insets = useSafeAreaInsets()
  const keyboardLift = useKeyboardLift()

  const [record, setRecord] = useState<RunnerRecord | undefined>(undefined)
  const [name, setName] = useState("")
  const [baseUrl, setBaseUrl] = useState("")
  const [tags, setTags] = useState("")
  const [token, setToken] = useState("")
  const [tokenSet, setTokenSet] = useState(false)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [deleteConfirm, setDeleteConfirm] = useState(false)
  const [lastCheck, setLastCheck] = useState<string | null>(null)

  useEffect(() => {
    if (!runnerId) return
    const found = kRunnerRegistry().get(runnerId)
    if (!found) return
    setRecord(found)
    setName(found.name)
    setBaseUrl(found.baseUrl)
    setTags(tagsToText(found.tags))
    void kRunnerRegistry()
      .tokenOf(found.id)
      .then((stored) => setTokenSet(!!stored))
      .catch(() => {})
  }, [runnerId])

  const insecure = !!baseUrl.trim() && !isSecureUrl(baseUrl)

  const onSave = useCallback(async () => {
    const result = validateRunnerInput({ name, baseUrl, tags })
    if (!result.ok) {
      showNotice(result.message, { title: "Check the form" })
      return
    }
    // The token is required to USE a runner (every route, health included, rejects a missing one), so the form refuses
    // to save without one. The check lives here rather than in `validateRunnerInput` because the YAML import may
    // legitimately create a skeleton entry without a secret.
    if (!token.trim() && !tokenSet) {
      showNotice("Enter the access token first.", { title: "Missing access token" })
      return
    }
    setSaving(true)
    try {
      const registry = kRunnerRegistry()
      if (record) {
        // An untouched token field must not wipe the stored secret: undefined = leave it alone.
        await registry.update(record.id, result.value, token.trim() ? token : undefined)
        showToast("Runner saved")
      } else {
        await registry.create(result.value, token)
        showToast("Runner added")
      }
      navigation.goBack()
    } catch (err: any) {
      showNotice(String(err?.message ?? err), { title: "Save failed" })
    } finally {
      setSaving(false)
    }
  }, [name, baseUrl, tags, token, tokenSet, record, navigation])

  /**
   * Health check against the CURRENT form values. There is no protocol-version gate any more, so a successful
   * response is reported as facts (version / host / TLS) and a scheme/TLS mismatch is called out rather than
   * treated as a failure.
   */
  const onTest = useCallback(async () => {
    const trimmed = baseUrl.trim().replace(/\/+$/, "")
    if (!/^https?:\/\/[^\s/]+/i.test(trimmed)) {
      showNotice("Enter a Base URL starting with http:// or https:// first.", { title: "Missing Base URL" })
      return
    }
    if (!token.trim() && !tokenSet) {
      showNotice("Enter the access token first.", { title: "Missing access token" })
      return
    }
    setTesting(true)
    setLastCheck(null)
    try {
      // On edit, `record` is passed through so an untouched token field falls back to the STORED token; only the
      // values the user is currently typing override it, and a brand-new endpoint gets a throwaway probe record.
      const probe: RunnerRecord = record ?? {
        id: "probe",
        name: name.trim() || "Probe",
        baseUrl: trimmed,
        tags: parseTags(tags),
        createdAt: 0,
      }
      const health = await runnerHealth(probe, { baseUrl: trimmed, token: token.trim() || undefined })
      if (!health.ok || !health.value) {
        setLastCheck(null)
        const message = health.error ?? "The runner did not answer."
        showNotice(
          health.code === "auth_failed"
            ? `${message}\n\nCheck the access token field, or update the token in the runner's config.yaml.`
            : message,
          { title: "Connection failed" }
        )
        return
      }
      const h = health.value
      const parts = [`version: ${h.version || "unknown"}`, `host: ${h.host || "unknown"}`, h.tls ? "TLS: on" : "TLS: off"]
      setLastCheck(`Connected · ${parts.join(" · ")}`)
      if (!h.tls && isSecureUrl(trimmed)) {
        showNotice(
          "The address uses https:// but the runner reports TLS off. Set ssl_enable: 1 on the runner, or change this address to http://.",
          { title: "TLS mismatch" }
        )
        return
      }
      if (h.tls && !isSecureUrl(trimmed)) {
        showNotice(
          "The runner is serving TLS but this address is http://. Change it to https:// (the app then pins your CA).",
          { title: "TLS mismatch" }
        )
        return
      }
      showToast(`Connected · ${h.host || "runner"}`)
    } catch (err: any) {
      setLastCheck(null)
      showNotice(String(err?.message ?? err), { title: "Connection failed" })
    } finally {
      setTesting(false)
    }
  }, [baseUrl, token, tokenSet, record, name, tags])

  const onDelete = useCallback(async () => {
    if (!record) return
    setDeleteConfirm(false)
    try {
      await kRunnerRegistry().remove(record.id)
      showToast("Runner deleted")
      navigation.goBack()
    } catch (err: any) {
      showNotice(String(err?.message ?? err), { title: "Delete failed" })
    }
  }, [record, navigation])

  return (
    <>
      <View style={{ flex: 1, marginBottom: keyboardScrollMargin(keyboardLift) }} pointerEvents="box-none">
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={[styles.content, { paddingBottom: 24 + insets.bottom }]}
          keyboardShouldPersistTaps="handled"
        >
          <TextInput mode="outlined" dense label="Name" value={name} onChangeText={setName} />
          <TextInput
            mode="outlined"
            dense
            label="Base URL"
            value={baseUrl}
            onChangeText={setBaseUrl}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            placeholder="https://10.0.0.5:8787"
          />
          {insecure ? (
            <Text style={[styles.warning, { color: theme.colors.error, fontSize: fs(theme, 12) }]}>
              http:// sends the access token, the uploaded code and every downloaded file unencrypted. Use it only on a
              network you trust; https:// with a leaf from Runner CA is the intended setup.
            </Text>
          ) : null}
          <TextInput
            mode="outlined"
            dense
            label="Tags (comma separated)"
            value={tags}
            onChangeText={setTags}
            autoCapitalize="none"
            autoCorrect={false}
            placeholder="node, build"
          />
          <Text style={[styles.hint, { color: theme.colors.onSurfaceVariant, fontSize: fs(theme, 12) }]}>
            Descriptive only: the AI reads these through list_runners and decides which endpoint to use. Nothing here
            is routed automatically. Parsed: {parseTags(tags).map((t) => `#${t}`).join(" ") || "none"}
          </Text>
          <TextInput
            mode="outlined"
            dense
            label="Access token"
            value={token}
            onChangeText={setToken}
            autoCapitalize="none"
            autoCorrect={false}
            secureTextEntry
            placeholder={tokenSet ? "Stored - type to replace" : "Required"}
          />

          <Button
            mode="outlined"
            icon="lan-connect"
            loading={testing}
            disabled={testing || saving}
            onPress={() => void onTest()}
            style={styles.testBtn}
          >
            Test connection
          </Button>
          {lastCheck ? (
            <Text style={[styles.hint, { color: theme.colors.onSurfaceVariant, fontSize: fs(theme, 12) }]}>{lastCheck}</Text>
          ) : null}

          <Divider style={styles.divider} />

          <Button mode="contained" icon="content-save" loading={saving} disabled={saving || testing} onPress={() => void onSave()}>
            {record ? "Save changes" : "Add runner"}
          </Button>
          {record ? (
            <Button
              mode="text"
              compact
              icon="trash-can-outline"
              textColor={theme.colors.error}
              onPress={() => setDeleteConfirm(true)}
              style={styles.deleteBtn}
            >
              Delete runner
            </Button>
          ) : null}
        </ScrollView>
      </View>

      <ConfirmDialog
        visible={deleteConfirm}
        title={`Delete "${record?.name ?? ""}"?`}
        body="Its access token is removed from secure storage too. Removing the last runner turns the runner tools off for the AI. Environments already created on that machine are left to its own idle cleanup."
        confirmLabel="Delete"
        danger
        onConfirm={() => void onDelete()}
        onCancel={() => setDeleteConfirm(false)}
      />
    </>
  )
}

const styles = StyleSheet.create({
  content: { padding: 16, gap: 12 },
  hint: { lineHeight: 16 },
  warning: { lineHeight: 16 },
  testBtn: { marginTop: 2 },
  divider: { marginVertical: 6 },
  deleteBtn: { alignSelf: "center" },
})