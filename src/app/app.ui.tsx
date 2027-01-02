/**
 * Root App component: GestureHandler + SafeArea + Paper Provider (theme-aware) + navigation + global hosts.
 * Launch screen (rule 45): the native splash is hidden after BOTH the first navigation ready and the app
 * bootstrap settled, each capped at 2 s so a slow disk/secret read never holds the splash forever.
 */
import React, { useEffect, useState } from "react"
import { StatusBar } from "react-native"
import BootSplash from "react-native-bootsplash"
import { GestureHandlerRootView } from "react-native-gesture-handler"
import { SafeAreaProvider } from "react-native-safe-area-context"
import { PaperProvider } from "react-native-paper"
import { useActiveTheme } from "./app.ui.theme"
import { RootNavigator } from "./app.ui.navigator"
import { GlobalHosts } from "../ui/host/global-hosts"
import { kApp } from "./app"

/** Max wait for each splash gate (navigation ready / kApp().ready) before hiding anyway */
const SPLASH_WAIT_MS = 2000

/** Resolves when `promise` settles or after `ms`, whichever comes first (never rejects) */
function withDeadline(promise: Promise<unknown>, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    const settle = () => {
      clearTimeout(timer)
      resolve()
    }
    promise.then(settle, settle)
  })
}

export function App() {
  const theme = useActiveTheme()
  const [navReady] = useState(() => {
    let resolve!: () => void
    const promise = new Promise<void>((r) => {
      resolve = r
    })
    return { promise, resolve }
  })

  useEffect(() => {
    void Promise.all([withDeadline(navReady.promise, SPLASH_WAIT_MS), withDeadline(kApp().ready, SPLASH_WAIT_MS)]).then(() =>
      BootSplash.hide({ fade: true }).catch(() => {})
    )
  }, [navReady])

  return (
    <GestureHandlerRootView style={{ flex: 1, backgroundColor: theme.colors.background }}>
      <SafeAreaProvider>
        <StatusBar barStyle={theme.dark ? "light-content" : "dark-content"} backgroundColor={theme.colors.background} />
        <PaperProvider theme={theme}>
          <RootNavigator onReady={navReady.resolve} />
          <GlobalHosts />
        </PaperProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  )
}
