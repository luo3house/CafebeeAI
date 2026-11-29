/**
 * Generic full-screen text editor contract (pure types, importable from navigator/screens/callers without cycles).
 * Route params carry the callbacks: the editor never interprets the text itself.
 */
export type TextEditorValidation = { ok: true; value?: unknown } | { ok: false; message?: string }

export interface TextEditorParams {
  /** PageHeader title */
  label: string
  initialText?: string
  /**
   * LOCKED read-only view: the page opens in read mode and the Read/Edit toggle is disabled (it stays visible,
   * permanently reading "Read"), the save button never appears and onSave is never called - omit it. Used by
   * the built-in Ask / Code prompt rows (rule 35) and the YAML export preview (rule 38).
   * Omit it for a normal edit session: the page then opens in edit mode and the user can flip between
   * read (selectable, no save button) and edit (the monospace input) at any time.
   */
  readOnly?: boolean
  /**
   * Async pre-check triggered by the header save button. Defaults to "fully pass" (value = raw text)
   * when omitted. Not ok -> the message surfaces as a problem-notice confirm dialog and the editor stays open.
   */
  validate?: (text: string) => Promise<TextEditorValidation>
  /**
   * Called only after validate() returned ok, with the validate result value (raw text when no validate
   * given). Await it; throwing shows a problem-notice confirm dialog and keeps the editor open; resolving closes it (goBack).
   */
  onSave?: (value: unknown, text: string) => Promise<void>
}
