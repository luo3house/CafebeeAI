/**
 * Scroll-to-latest for inverted FlashList lists (chat message list + Runner CLI transcript): under
 * `inverted` + reversed data the newest item sits at offset 0, so "jump to latest" is
 * `scrollToOffset({ offset: 0, animated: false })` wrapped in requestAnimationFrame to wait for the data commit.
 *
 * Two entry points with the chat page's exact semantics (rule 24):
 * - `scrollToLatest()` - immediate jump (conversation switch / first binding); cancels any pending delayed jump.
 * - `scrollToLatestDelayed()` - 500ms debounce (send / regenerate): the user record and the AI placeholder bubble
 *   insert in quick succession, so an immediate scroll would follow the list through two abrupt jumps.
 *
 * Returning to a screen NEVER scrolls (keep the user's last position) - do not wire either to a focus listener.
 * The Runner CLI page uses the same hook so the jump behaviour cannot drift between the two lists.
 */
import React, { useCallback, useEffect, useRef } from "react"
import type { FlashListRef } from "@shopify/flash-list"

export function useScrollToLatest<T>(listRef: React.RefObject<FlashListRef<T> | null>) {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current)
    }
  }, [])

  const scrollToLatest = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    requestAnimationFrame(() => {
      listRef.current?.scrollToOffset({ offset: 0, animated: false })
    })
  }, [listRef])

  const scrollToLatestDelayed = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      requestAnimationFrame(() => {
        listRef.current?.scrollToOffset({ offset: 0, animated: false })
      })
    }, 500)
  }, [listRef])

  return { scrollToLatest, scrollToLatestDelayed }
}
