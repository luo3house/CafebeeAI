/**
 * Full follow-up viewer (FollowUpFull): the route only opens the page; content goes through in-memory state.
 * The text is a SNAPSHOT taken when the strip's expand icon is tapped - queue consumption (turn split / send)
 * or deletion never changes or closes the page (same snapshot semantics as answerViewer / reasoningViewer).
 */
import { proxy } from "valtio"

export const followUpViewer = proxy<{
  text: string
}>({
  text: "",
})

export function openFollowUpViewer(text: string) {
  followUpViewer.text = text
}
