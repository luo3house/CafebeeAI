/**
 * FlashList `inverted` mirror workaround, shared by the chat message list and the Runner CLI transcript list
 * (rule 42 parity): FlashList implements `inverted` by mirroring the whole list on the X axis (Android `scaleX:-1`,
 * iOS a 180-degree rotation), which drags the inner ScrollView's native scrollbar to the LEFT. The ScrollView gets a
 * second mirror here (pulling the scrollbar back to the right) and every cell content an equal counter-mirror
 * (`mirrorTransformStyle` applied to the cell root).
 *
 * `renderScrollComponent` MUST receive the module-level `MirroredScrollComponent` - an inline function changes the
 * component type on every render and rebuilds the ScrollView. The component REPLACES `props.style` with the mirror
 * (merging it, as an early version did, leaves the scrollbar mirrored).
 */
import React from "react"
import { ScrollView, type ScrollViewProps } from "react-native"

export const mirrorTransformStyle = { transform: [{ scaleX: -1 }] }

export function MirroredScrollComponent(props: ScrollViewProps) {
  return <ScrollView {...props} style={mirrorTransformStyle} />
}
