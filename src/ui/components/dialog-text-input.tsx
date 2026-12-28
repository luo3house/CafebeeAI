/**
 * Text input for use inside AppDialog (Paper Portal).
 *
 * Why not a plain Paper TextInput: a controlled TextInput inside a Portal breaks Android CJK IME
 * composition when a candidate is picked (the composing span is rewritten by the Fabric text update
 * echoed back after every keystroke - react-native-paper#1668/#3097, react-native-portalize#6:
 * "inputs inside portals in general"; the same controlled input outside a Portal is fine because
 * RN's TextInput.js skips the write-back when lastNativeText === props.value).
 * Paper's `defaultValue` is NOT native-uncontrolled: it keeps `uncontrolledValue` state and still
 * passes `value` down to the native input, so this wrapper uses Paper's `render` hook to strip
 * `value` from the render props and hand RN's TextInput only a mount-frozen `defaultValue`.
 *
 * The seed is frozen at mount: callers keep their own state updated in `onChangeText` for
 * validation / live hints, but those state updates must never feed a new text back to the native
 * input. AppDialog unmounts its children after the closing fade, so reopening the dialog remounts
 * the input and re-seeds from `defaultValue`.
 */
import React, { forwardRef, useRef } from "react"
import { TextInput as NativeTextInput } from "react-native"
import { TextInput, type TextInputProps } from "react-native-paper"

type RenderProps = Parameters<NonNullable<TextInputProps["render"]>>[0]

function renderUncontrolled(props: RenderProps) {
  const { value: _value, ...rest } = props
  void _value
  return <NativeTextInput {...rest} />
}

export type DialogTextInputProps = Omit<TextInputProps, "value">

/** Paper exposes its own handles plus the native instance (useModalInputFocus expects both). */
type DialogTextInputRef = React.ComponentRef<typeof NativeTextInput> & React.ComponentRef<typeof TextInput>

export const DialogTextInput = forwardRef<DialogTextInputRef, DialogTextInputProps>(
  function DialogTextInput({ defaultValue, ...rest }, ref) {
    const seed = useRef(defaultValue)
    return <TextInput {...rest} ref={ref} defaultValue={seed.current} render={renderUncontrolled} />
  }
)
