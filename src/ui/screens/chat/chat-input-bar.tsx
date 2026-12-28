/**
 * Chat bottom input bar: the TextInput only handles typing; the left "+" panel toggle (shows a close icon when expanded)
 * and the right send/stop button are separate Views.
 * Append state (rule 24): while network streaming (streaming && !humanWait) with a non-blank draft, the right-hand
 * button becomes `playlist-plus` ("Append follow-up") and queues the raw draft as a follow-up instead of stopping;
 * an empty draft still shows `stop`. `send-plus` does not exist in the bundled MaterialCommunityIcons glyphmap
 * (verified), `playlist-plus` does. While waiting on a human (`humanWait`) the button stays `send` (send = preempt).
 * The send/stop/append button carries focusable={false}: Paper IconButton forwards it to TouchableRipple -> RN
 * Pressable (focusable defaults to true), and a focusable button steals focus from the TextInput on Android,
 * collapsing the IME - sends and appends must leave the keyboard exactly as the user left it.
 * The bottom safe-area inset is handled by the parent container (ChatScreen's inputGroup, which wraps the strips and the "+" panel) so the "+" panel can be inserted below the input bar.
 * The field does not use Paper TextInput: outlined mode hardcodes minHeight 56 in its internal labelContainer (TextInputOutlined.tsx, kept even without a label),
 * which adds extra vertical whitespace beyond what contentStyle defines and cannot be overridden via props (passing height locks the multiline auto-grow).
 * Instead we replicate the MD3 filled look with a native TextInput: surfaceVariant fill + 4px corner radius, no bottom indicator line (no underline on focus).
 * Auto-grow uses onContentSizeChange to measure content height then explicitly drives clamp(single-line height, 120): never set flex:1/flexGrow on a multiline TextInput —
 * flexBasis:0 makes the outer container start from 0 and the EditText stops growing with content, so the field would not gain height on line wrap.
 * The same measurement decides the expand affordance, but NEVER by comparing the raw measurement with a constant:
 * Android's contentSize overshoots by a pixel or two, and every threshold that lands on a line boundary is
 * crossed one line early. The verdict is the height QUANTIZED to the line grid (visualLineCount) against a
 * multiple of the measured send-button box (EXPAND_HEIGHT_FACTOR), so the send-side column only goes vertical
 * once the field is tall enough to sit next to the stacked buttons - otherwise the row (alignItems flex-end)
 * would be stretched by the column on the very keystroke the icon appeared.
 * Android's onContentSizeChange is unreliable for PROGRAMMATIC value clears (send clears the draft via the controlled `value`):
 * ReactEditText.maybeSetText's empty path runs TextView.setText -> checkForRelayout -> nullLayouts, and the size watcher then
 * measures the stale JS-pinned view height and dedupes it away, so the shrink never reaches JS. Therefore the empty state (and
 * a draftKey switch, which swaps the draft programmatically too) must reset contentHeight here instead of trusting the event.
 * The draft is subscribed HERE (draftStore slice, useSnapshot with {sync:true}): keystrokes re-render only this
 * component, never ChatScreen; sync notification avoids the same-tick stale-snapshot inconsistency valtio's
 * microtask-batched default notify can produce on fast typing. Stream flushes never touch draftStore, so
 * typing stays responsive while a reply is generating.
 */
import React from "react"
import { StyleSheet, Text, TextInput, View, type LayoutChangeEvent } from "react-native"
import { IconButton, useTheme } from "react-native-paper"
import { useSnapshot } from "valtio"
import { fs } from "../../../app/app.ui.theme"
import { AppPressable } from "../../components/app-pressable"
import { draftStore } from "../../../state/chat"

type ChatInputBarProps = {
  /** sessionKey(projectId, convId) of the bound session (identity key into draftStore) */
  draftKey: string
  onChangeText: (text: string) => void
  streaming: boolean
  /** Waiting on a human (this session's pending tool approval): the button is always send —
   *  with text, send = preempt the wait and start a new turn; with empty input, tapping does nothing;
   *  while waiting there is nothing running to stop — the stop entry only appears during network streaming/tool execution (abort = reject the card or type-and-send preempt) */
  humanWait: boolean
  moreVisible: boolean
  onToggleMore: () => void
  /** Agent Mode quick switch: the roundel next to "+" opens the mode picker page. NOT an icon glyph -
   *  it renders the bound mode's first character centered in a round outline circle. */
  onPickMode: () => void
  modeInitial: string
  /** Expand editor: opens the full-screen draft editor (only offered once the field grew past the measured
   *  button box x EXPAND_HEIGHT_FACTOR, i.e. the 4th line at the default font scale) */
  onExpand: () => void
  onSend: (text: string) => void
  onStop: () => void
  /** Queue the raw draft as a follow-up (rule 24; only reachable during network streaming with a non-blank draft) */
  onAppend: (text: string) => void
}

const INPUT_LINE_HEIGHT = 21
const INPUT_MAX_HEIGHT = 120
/** Vertical text padding inside the field (styles.input top/bottom): part of the contentSize the box reports */
const INPUT_VPADDING = 8
/**
 * Floor for ONE IconButton's box. The real box is measured with onLayout (Paper computes it internally and it does
 * NOT follow fontScale), but it must never be taken as smaller than a tap target: two 22dp glyphs stacked are not
 * a button column, and the whole point of the rule is that the field comfortably hosts the column. 44dp is the
 * conventional minimum touch target, so this is the floor rather than a magic number.
 */
const ICON_BUTTON_MIN_BOX = 44
/**
 * Expand trigger = the quantized field height must EXCEED (measured button box x this factor).
 * 1.86 against the typical 44dp box = 81.84dp, which sits between the 3-line (79) and 4-line (100) heights at the
 * default font scale: three lines stay horizontal, the fourth line shows the icon. Deliberately below the exact
 * two-button column (2x = 88) so a slightly wider field still earns the affordance; a larger measured box only
 * pushes the crossover later, never earlier.
 */
const EXPAND_HEIGHT_FACTOR = 1.65

/**
 * Resolve how many visual lines the field's content occupies from an onContentSizeChange height.
 *
 * Why not a plain pixel threshold: "more than k lines" is inputMinHeight + k * lineHeight, which is itself an
 * exact multiple of the box height, while Android's report overshoots by a pixel or two. A 2-line draft measures
 * ~60dp against a 58dp box, so it already crossed the old 58dp threshold and the expand button appeared two
 * lines early (the +slop crossed 79dp at 3 lines just the same). Slop always lands on the wrong side of a `>`
 * comparison at every k, so the verdict is derived from the LINE COUNT and rounding absorbs the slop instead.
 *
 * Convention: Android reports the whole edit-text box (contentSize includes our top/bottom padding), so the
 * single-line base is lineHeight + 2 * vpad and N lines = base + (N - 1) * lineHeight. Even a 10dp drift (half a
 * line) is needed to flip the rounding, so this is robust to the measurement slop; and since the field caps at
 * INPUT_MAX_HEIGHT the interesting range is only 1-5 lines anyway.
 */
function visualLineCount(height: number, lineHeight: number, vpad: number): number {
  if (height <= 0 || lineHeight <= 0) return 0
  const base = lineHeight + vpad * 2
  return Math.max(1, Math.round((height - base) / lineHeight) + 1)
}

export function ChatInputBar({ draftKey, onChangeText, streaming, humanWait, moreVisible, onToggleMore, onPickMode, modeInitial, onExpand, onSend, onStop, onAppend }: ChatInputBarProps) {
  const theme = useTheme()
  const draftSnap = useSnapshot(draftStore, { sync: true })
  const value = draftSnap[draftKey] ?? ""
  const [contentHeight, setContentHeight] = React.useState(0)
  // Measured box height of ONE send-side button (the flipped column stacks two of them: expand + send/stop)
  const [sendBoxHeight, setSendBoxHeight] = React.useState(0)
  const onSendSlotLayout = React.useCallback((e: LayoutChangeEvent) => {
    const measured = e.nativeEvent.layout.height
    if (measured > 0) setSendBoxHeight((prev) => (Math.abs(prev - measured) < 0.5 ? prev : measured))
  }, [])
  // JS-side collapse fallback: after a programmatic clear (send) or a draft swap (conversation switch) Android's
  // onContentSizeChange may not deliver a smaller measurement (see header), so drop the pinned height back to natural
  React.useEffect(() => {
    if (value === "") setContentHeight(0)
  }, [value])
  React.useEffect(() => {
    setContentHeight(0)
  }, [draftKey])
  const showStop = streaming && !humanWait
  // Rule 24: streaming with a non-blank draft = append state (blank draft stays stop; humanWait stays send = preempt)
  const canAppend = showStop && value.trim().length > 0
  const inputFontSize = fs(theme, 15)
  const inputLineHeight = fs(theme, INPUT_LINE_HEIGHT)
  const inputMinHeight = inputLineHeight + INPUT_VPADDING * 2
  // Expand affordance = the field grew past (button box x EXPAND_HEIGHT_FACTOR). Two parts, both required:
  //   1. QUANTIZE the measurement to the line grid - never compare the raw contentHeight with a constant. Android
  //      overshoots by a pixel or two, so any "height > threshold" fires one line early at every threshold (a
  //      2-line draft measures ~60 against its 58 box); the quantized value only ever takes the exact grid values,
  //      which the slop cannot move.
  //   2. Compare with the MEASURED button box, floored at ICON_BUTTON_MIN_BOX, then the strict `>` decides.
  // With the measured box landing at 44dp (threshold 81.84) the crossover per font-scale preset is
  // (L = fs(21), base = L + 16, quantized heights from visualLineCount):
  //   0.9  (L 19): 3 lines 73 (no), 4 lines 92 (yes)         -> 4th line
  //   1.0  (L 21): 3 lines 79 (no), 4 lines 100 (yes)        -> 4th line
  //   1.1  (L 23): 3 lines 85 (yes)                          -> 3rd line
  //   1.25 (L 26): 3 lines 94 (yes)                          -> 3rd line (taller text, same affordance)
  // The non-empty gate is the third part: after a programmatic clear the reset above drops the pinned height,
  // Android re-lays the field out and fires one more single-line measurement - that stale number must never
  // resurrect the icon while the draft is empty (the value effect cannot refire).
  const contentLines = visualLineCount(contentHeight, inputLineHeight, INPUT_VPADDING)
  const snappedHeight = contentLines > 0 ? Math.min(INPUT_MAX_HEIGHT, inputMinHeight + (contentLines - 1) * inputLineHeight) : 0
  const expandThreshold = Math.max(sendBoxHeight, ICON_BUTTON_MIN_BOX) * EXPAND_HEIGHT_FACTOR
  const showExpand = value !== "" && snappedHeight > expandThreshold

  return (
    <View style={styles.row}>
      <View style={styles.side}>
        <IconButton icon={moreVisible ? "close" : "plus"} size={22} style={styles.icon} onPress={onToggleMore} />
        {/*
         * The sized circle MUST be the child (the inner Pressable shrink-wraps children; AppPressable's outer
         * View is styling only and never hit-tests - style-on-outer alone would leave a glyph-sized touch area).
         */}
        <AppPressable accessibilityRole="button" onPress={onPickMode} pressedStyle={styles.badgePressed} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
          <View style={[styles.badge, { borderColor: theme.colors.primary }]}>
            <Text numberOfLines={1} style={[styles.badgeText, { fontSize: fs(theme, 13), lineHeight: fs(theme, 16), color: theme.colors.primary }]}>
              {modeInitial}
            </Text>
          </View>
        </AppPressable>
      </View>
      <View style={[styles.field, { backgroundColor: theme.colors.surfaceVariant }]}>
        <TextInput
          multiline
          value={value}
          onChangeText={onChangeText}
          placeholder="Type a message…"
          placeholderTextColor={theme.colors.onSurfaceVariant}
          style={[styles.input, { fontSize: inputFontSize, lineHeight: inputLineHeight, color: theme.colors.onSurface }, contentHeight > 0 ? { height: Math.min(INPUT_MAX_HEIGHT, Math.max(inputMinHeight, contentHeight)) } : undefined]}
          onContentSizeChange={(e) => setContentHeight(e.nativeEvent.contentSize.height)}
          selectionColor={theme.colors.primary}
          cursorColor={theme.colors.primary}
          underlineColorAndroid="transparent"
          maxFontSizeMultiplier={1.5}
        />
      </View>
      <View style={[styles.side, showExpand && styles.sideVertical]}>
        {showExpand ? <IconButton icon="fullscreen" size={22} style={styles.icon} onPress={onExpand} /> : null}
        {/* Measured here (always mounted, one button): its height is the unit the flipped column is built from */}
        <View style={styles.iconSlot} onLayout={onSendSlotLayout}>
          <IconButton
            icon={canAppend ? "playlist-plus" : showStop ? "stop" : "send"}
            size={22}
            style={styles.icon}
            focusable={false}
            accessibilityLabel={canAppend ? "Append follow-up" : undefined}
            onPress={canAppend ? () => onAppend(value) : showStop ? onStop : () => onSend(value)}
          />
        </View>
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  row: {
    flexDirection: "row",
    alignItems: "flex-end",
    paddingHorizontal: 8,
    paddingTop: 6,
    paddingBottom: 6,
    gap: 6,
  },
  side: { flexDirection: "row", alignItems: "center", justifyContent: "center" },
  sideVertical: { flexDirection: "column" },
  // Shrink-wraps its single IconButton so onLayout reports exactly that button's box (the column unit)
  iconSlot: { alignItems: "center", justifyContent: "center" },
  icon: { margin: 0 },
  // Agent Mode roundel: first character of the bound mode centered in an outlined circle
  badge: {
    width: 28,
    height: 28,
    borderRadius: 14,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
  },
  badgePressed: { opacity: 0.6 },
  badgeText: {
    fontFamily: "monospace",
    fontWeight: "600",
    includeFontPadding: false,
    textAlign: "center",
  },
  field: {
    flex: 1,
    borderRadius: 4,
    overflow: "hidden",
  },
  input: {
    fontSize: 15,
    lineHeight: INPUT_LINE_HEIGHT,
    paddingHorizontal: 10,
    paddingTop: INPUT_VPADDING,
    paddingBottom: INPUT_VPADDING,
    textAlignVertical: "top",
    includeFontPadding: false,
    backgroundColor: "transparent",
    overflow: "scroll",
  },
})
