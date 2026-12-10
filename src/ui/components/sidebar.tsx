/**
 * Sidebar (Drawer content): project switching + Projects + Settings entry (conversation switching is centralized in the chat page header).
 */
import React, { useEffect } from "react"
import { ScrollView, StyleSheet, Text, View, useWindowDimensions } from "react-native"
import { Drawer, Divider, Icon, IconButton, useTheme } from "react-native-paper"
import Config from "react-native-config"
import { APP_NAME } from "../../app/app.constants"
import { fs, type MD3Theme } from "../../app/app.ui.theme"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { useSnapshot } from "valtio"
import type { DrawerContentComponentProps } from "@react-navigation/drawer"
import { runtime } from "../../state/runtime"
import { staticFs } from "../../state/staticfs"
import { AppPressable } from "./app-pressable"
import { kChatStore } from "../../core/chats"
import { listProjects } from "../../core/projects"
import { bindConversation } from "../../state/chat"
import { unreadStore, refreshUnreadTargets } from "../../state/unread"

export function Sidebar(props: DrawerContentComponentProps) {
  const { navigation } = props
  const theme = useTheme<MD3Theme>()
  const snap = useSnapshot(runtime)
  const fsSnap = useSnapshot(staticFs)
  const unreadSnap = useSnapshot(unreadStore)
  const insets = useSafeAreaInsets()
  const dims = useWindowDimensions()

  useEffect(() => {
    const refreshAll = async () => {
      const projects = await listProjects()
      runtime.projects = projects
      if (runtime.currentProjectId) {
        const briefs = await kChatStore().list(runtime.currentProjectId)
        runtime.conversations = briefs.map((b) => b.conversation)
      }
    }
    void refreshAll()
  }, [snap.currentProjectId])

  // Unread-bell snapshot: recomputed for all projects every time the drawer opens (props.state changes on
  // DRAWER_OPEN) - fire-and-forget, never a resident watcher (rule 18 sidebar bell)
  useEffect(() => {
    void refreshUnreadTargets()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.state, snap.currentProjectId])

  const switchProject = async (id: string) => {
    if (id === snap.currentProjectId) {
      navigation.closeDrawer()
      return
    }
    runtime.currentProjectId = id
    runtime.currentConversationId = null
    const briefs = await kChatStore().list(id)
    runtime.conversations = briefs.map((b) => b.conversation)
    if (briefs.length) {
      // Auto-binding landing conversation on project switch: does not mark read (the landing badge must not be swallowed, R8 decision)
      await bindConversation(id, briefs[0].conversation.id, { markRead: false })
    }
    navigation.navigate("ChatC")
    navigation.closeDrawer()
  }

  /** Sidebar bell: explicit entry into the project's most recently updated unseen conversation (marks read) */
  const openUnreadConversation = async (projectId: string, convId: string) => {
    // Mirrors the notification tap path (state/notification-nav): sync the project's conversation list first
    const briefs = await kChatStore().list(projectId)
    runtime.currentProjectId = projectId
    runtime.conversations = briefs.map((b) => b.conversation)
    await bindConversation(projectId, convId, { markRead: true })
    void refreshUnreadTargets()
    navigation.navigate("ChatC")
    navigation.closeDrawer()
  }

  return (
    // Layout contract: the Projects list scrolls, everything else is pinned. The entry rows
    // (Projects / Settings / About) live OUTSIDE the ScrollView with a fixed bottom slot - a long
    // project list must never push "About" out of the reachable area again. The panel carries a
    // definite height (window height) so the middle region has a real scroll viewport no matter
    // how the drawer wrapper sizes itself.
    <View style={[styles.panel, { height: dims.height }]}>
      <View style={[styles.brandRow, { paddingTop: insets.top }]}>
        <Text style={[styles.brand, { color: theme.colors.onSurface, fontSize: fs(theme, 18) }]}>{Config.APP_NAME || APP_NAME}</Text>
        <IconButton icon="folder-plus-outline" size={20} onPress={() => navigation.navigate("ProjectManage")} />
        <IconButton icon="cog-outline" size={20} onPress={() => navigation.navigate("SettingsHome")} />
      </View>

      <ScrollView style={styles.scroller} contentContainerStyle={styles.scrollContent}>
        <Drawer.Section showDivider={false} title="Projects">
          {snap.projects.map((project) => {
            const serving = fsSnap.status === "running" && fsSnap.projectId === project.id
            const unreadTarget = unreadSnap[project.id] ?? null
            return (
              <Drawer.Item
                key={project.id}
                label={project.displayName}
                icon="folder-outline"
                active={project.id === snap.currentProjectId}
                onPress={() => switchProject(project.id)}
                right={
                  serving || unreadTarget
                    ? () => (
                        <View style={styles.rightRow}>
                          {serving ? (
                            <AppPressable
                              style={styles.servingWrap}
                              pressedStyle={styles.servingPressed}
                              onPress={() => {
                                navigation.navigate("StaticFs", { projectId: project.id })
                                navigation.closeDrawer()
                              }}
                            >
                              <Icon source="wifi" size={20} color={theme.colors.tertiary} />
                            </AppPressable>
                          ) : null}
                          {unreadTarget ? (
                            <AppPressable
                              style={styles.servingWrap}
                              pressedStyle={styles.servingPressed}
                              onPress={() => {
                                void openUnreadConversation(project.id, unreadTarget)
                              }}
                            >
                              <Icon source="bell-outline" size={20} color={theme.colors.primary} />
                            </AppPressable>
                          ) : null}
                        </View>
                      )
                    : undefined
                }
              />
            )
          })}
        </Drawer.Section>
      </ScrollView>

      <View style={[styles.footer, { paddingBottom: insets.bottom }]}>
        <Divider style={{ marginVertical: 6 }} />
        <Drawer.Item label="Projects" icon="folder-cog-outline" onPress={() => navigation.navigate("ProjectManage")} />
        <Drawer.Item label="Settings" icon="cog-outline" onPress={() => navigation.navigate("SettingsHome")} />
        <Drawer.Item label="About" icon="information-outline" onPress={() => navigation.navigate("About")} />
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  panel: {
    // definite height (set inline to the window height) - the scroll viewport must be bounded
  },
  brandRow: {
    flexDirection: "row",
    alignItems: "center",
  },
  brand: { flex: 1, fontWeight: "800", fontSize: 18, paddingLeft: 16 },
  scroller: { flex: 1 },
  scrollContent: { paddingHorizontal: 8 },
  footer: { paddingHorizontal: 8 },
  servingWrap: { paddingHorizontal: 12, justifyContent: "center", alignSelf: "center" },
  servingPressed: { opacity: 0.6 },
  rightRow: { flexDirection: "row", alignItems: "center" },
})
