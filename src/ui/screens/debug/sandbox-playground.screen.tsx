/**
 * Sandbox playground (rule 40, Debug-only): a VISIBLE WebContainer session the developer drives by hand - type
 * shell commands, watch the output, and see a dev server in the preview iframe.
 *
 * Two things this screen must get right, both inherited from the sandbox architecture:
 * - The sandbox is ONE native slot with ONE served document. Opening this screen therefore takes the slot over:
 *   `destroyContainer()` first (a running build ends with user_cancelled), then the loopback server is re-targeted
 *   at the playground document. Leaving the screen stops the server so a later `build_project` call cold-boots.
 * - The WebView needs a real loopback origin with COOP/COEP (`source={{ uri }}`, never `html`) and persistent page
 *   storage; the container keeps its file system in IndexedDB.
 *
 * The page talks to nobody in RN: it owns the container end to end and reports its own failures on screen.
 */
import React, { useCallback, useEffect, useRef, useState } from "react"
import { ActivityIndicator, StyleSheet, Text, View } from "react-native"
import { WebView } from "react-native-webview"
import { Appbar, useTheme } from "react-native-paper"
import { useNavigation } from "@react-navigation/native"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { fs, type MD3Theme } from "../../../app/app.ui.theme"
import { buildPlaygroundDoc } from "../../../llm/playground-doc"
import { destroyContainer } from "../../../state/buildflow"
import { startSandboxServer, stopSandboxServer } from "react-native-sandbox-srv"

/** The loopback origin is only known after start, so the whitelist is a pattern (the per-request guard decides). */
const PLAYGROUND_WHITELIST = ["http://127.0.0.1:*", "https://*.webcontainer.io"]

export function SandboxPlaygroundScreen() {
  const theme = useTheme<MD3Theme>()
  const insets = useSafeAreaInsets()
  const navigation = useNavigation<any>()
  const webRef = useRef<WebView>(null)
  const [origin, setOrigin] = useState("")
  const [error, setError] = useState("")

  useEffect(() => {
    let cancelled = false
    void (async () => {
      // Take over the single sandbox slot (this cancels a running build - the Debug page says so before entering).
      await destroyContainer()
      const started = await startSandboxServer(buildPlaygroundDoc())
      if (cancelled) return
      if (!started) {
        setError("The sandbox origin could not be served. Reopen this screen to try again.")
        return
      }
      setOrigin(started)
    })()
    return () => {
      cancelled = true
      void stopSandboxServer()
    }
  }, [])

  const allowRequest = useCallback(
    (url: string) => {
      if (!url) return false
      if (url.startsWith(origin)) return true
      if (url.startsWith("about:") || url.startsWith("data:") || url.startsWith("blob:")) return true
      // The preview iframe is a `*.webcontainer.io` dev-server URL; nothing else may load.
      return url.includes(".webcontainer.io")
    },
    [origin]
  )

  return (
    <View style={[styles.flex, { backgroundColor: theme.colors.background, paddingBottom: insets.bottom }]}>
      <Appbar.Header mode="small" style={{ elevation: 0 }}>
        <Appbar.BackAction onPress={() => navigation.goBack()} />
        <Appbar.Content title="Sandbox playground" />
        <Appbar.Action icon="refresh" onPress={() => webRef.current?.reload()} />
      </Appbar.Header>

      {error ? (
        <View style={styles.center}>
          <Text style={{ color: theme.colors.error, fontSize: fs(theme, 14), textAlign: "center" }}>{error}</Text>
        </View>
      ) : !origin ? (
        <View style={styles.center}>
          <ActivityIndicator />
          <Text style={{ color: theme.colors.onSurfaceVariant, fontSize: fs(theme, 13), marginTop: 10 }}>Starting the sandbox…</Text>
        </View>
      ) : (
        <WebView<{}>
          ref={webRef}
          source={{ uri: origin }}
          originWhitelist={PLAYGROUND_WHITELIST}
          onShouldStartLoadWithRequest={(req) => allowRequest(String(req?.url ?? ""))}
          javaScriptEnabled
          // WebContainer keeps its virtual file system in IndexedDB (no separate `databaseEnabled` prop in v14).
          domStorageEnabled
          cacheEnabled
          setSupportMultipleWindows={false}
          allowFileAccess={false}
          allowFileAccessFromFileURLs={false}
          allowUniversalAccessFromFileURLs={false}
          mixedContentMode="never"
          style={styles.flex}
        />
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  center: { flex: 1, alignItems: "center", justifyContent: "center", padding: 24 },
})