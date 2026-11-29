/**
 * Hidden host for the build sandbox WebView (rule 40). One container process-wide, mounted zero-size like
 * eval-host (a `display:none` WebView pauses JS), but with the opposite lifecycle: it STAYS mounted while the
 * container is warm (installed node_modules is the expensive part) and is torn down by the idle timer, by stop,
 * or by a boot failure.
 *
 * Differences from eval-host that are not cosmetic:
 * - `source={{ uri }}` instead of `source={{ html }}`: the page must live on a real loopback origin to be a
 *   secure, cross-origin-isolated context (WebContainer needs a service worker + SharedArrayBuffer).
 * - `domStorageEnabled` is ON: the container keeps its file system in IndexedDB.
 * - navigation is limited to the loopback origin; nothing else may load.
 */
import React, { useCallback, useEffect, useMemo, useRef } from "react"
import { StyleSheet, View } from "react-native"
import { WebView } from "react-native-webview"
import { useSnapshot } from "valtio"
import {
  buildflow,
  onPageReady,
  onPageStage,
  onPageHeartbeat,
  onPageFileChunk,
  onPageDone,
  onPageLoadFailed,
  registerSender,
  unregisterSender,
} from "../../state/buildflow"

/**
 * The page is served from `http://127.0.0.1:<random port>`; patterns rather than the concrete origin, since the
 * port only exists after the loopback server starts (the per-request guard below stays authoritative).
 * Module-level constant: an inline array would be a new value on every render.
 */
const LOOPBACK_WHITELIST = ["http://127.0.0.1:*"]

export function BuildHost() {
  const snap = useSnapshot(buildflow)
  if (!snap.sessionId || !snap.origin) return null
  return <BuildRunner key={snap.sessionId} sessionId={snap.sessionId} origin={snap.origin} />
}

function BuildRunner({ sessionId, origin }: { sessionId: string; origin: string }) {
  const ref = useRef<WebView>(null)
  const readyRef = useRef(false)

  // The flow pushes mount chunks through here; window.__rn exists as soon as the page script has run.
  const send = useCallback((msg: Record<string, unknown>) => {
    const target = ref.current
    if (!target) return
    target.injectJavaScript(`window.__rn && window.__rn(${JSON.stringify(msg).replace(/</g, "\\u003c")});true;`)
  }, [])

  useEffect(() => {
    registerSender(sessionId, send)
    return () => unregisterSender(sessionId)
  }, [sessionId, send])

  const onMessage = useCallback(
    (event: any) => {
      let msg: any
      try {
        msg = JSON.parse(String(event?.nativeEvent?.data ?? ""))
      } catch {
        return
      }
      if (!msg || typeof msg !== "object") return
      switch (msg.t) {
        case "ready":
          if (readyRef.current) return
          readyRef.current = true
          void onPageReady(sessionId)
          return
        case "stage":
          onPageStage(sessionId, String(msg.stage ?? ""))
          return
        case "heartbeat":
          onPageHeartbeat(sessionId)
          return
        case "fileChunk":
          void onPageFileChunk(sessionId, String(msg.path ?? ""), Number(msg.seq ?? 0), String(msg.b64 ?? ""))
          return
        case "fileEnd":
          return
        case "done":
          void onPageDone(sessionId, msg)
          return
        default:
          return
      }
    },
    [sessionId]
  )

  const onError = useCallback(() => onPageLoadFailed(sessionId), [sessionId])

  // Only the loopback origin is loadable; anything else is refused (the page never navigates anyway).
  const onShouldStartLoadWithRequest = useCallback(
    (req: any) => {
      const url = String(req?.url ?? "")
      return url.startsWith(origin)
    },
    [origin]
  )

  const source = useMemo(() => ({ uri: origin }), [origin])

  return (
    <View pointerEvents="none" style={styles.host}>
      <WebView<{}>
        ref={ref}
        source={source}
        originWhitelist={LOOPBACK_WHITELIST}
        onShouldStartLoadWithRequest={onShouldStartLoadWithRequest}
        onMessage={onMessage}
        onError={onError}
        javaScriptEnabled
        // The container keeps its file system in IndexedDB; domStorageEnabled is the switch this WebView build
        // exposes for persistent page storage (there is no separate `databaseEnabled` prop in v14 typings).
        domStorageEnabled
        setSupportMultipleWindows={false}
        allowFileAccess={false}
        allowFileAccessFromFileURLs={false}
        allowUniversalAccessFromFileURLs={false}
        mixedContentMode="never"
        // the container is a real browser runtime: give it a normal, non-identifiable UA profile
        cacheEnabled
        style={styles.hidden}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  host: {
    position: "absolute",
    width: 1,
    height: 1,
    opacity: 0,
    overflow: "hidden",
  },
  hidden: {
    width: 1,
    height: 1,
  },
})