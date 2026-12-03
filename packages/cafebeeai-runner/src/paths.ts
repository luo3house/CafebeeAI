/**
 * Workspace path confinement.
 *
 * IMPORTANT, and the honest framing repeated in the README and the app's tool descriptions: this is a convenience
 * check, NOT a security boundary. It only stops a malformed `runner_path` from escaping the environment's
 * workspace directory. A shell command executed by `exec` can read anything the runner process can read
 * (`~/.ssh`, `/etc`, this server's own config and token) - the runner is a bare non-root process with no chroot,
 * no container and no namespace isolation. See rule 40.
 */
import { isAbsolute, relative, resolve } from "node:path"
import { RunnerError } from "./errors.js"

/** Resolve a workspace-relative path, refusing absolute paths and any climb above `root`. */
export function safeJoin(root: string, relPath: string): string {
  const cleaned = relPath.replace(/\\/g, "/").trim()
  if (cleaned.startsWith("/") || isAbsolute(cleaned)) {
    throw new RunnerError("invalid_path", `Path must be relative to the workspace: ${relPath}`)
  }
  const abs = resolve(root, cleaned)
  const back = relative(root, abs)
  if (back !== "" && (back.startsWith("..") || isAbsolute(back))) {
    throw new RunnerError("invalid_path", `Path escapes the workspace: ${relPath}`)
  }
  return abs
}

/** Normalize a zip entry name, refusing absolute entries and `..` segments. */
export function safeZipEntry(entryName: string): string {
  const cleaned = entryName.replace(/\\/g, "/").replace(/^\.\//, "")
  if (!cleaned || cleaned.startsWith("/") || /^[A-Za-z]:/.test(cleaned)) {
    throw new RunnerError("invalid_path", `Archive entry must be relative: ${entryName}`)
  }
  const parts = cleaned.split("/")
  if (parts.some((part) => part === "..")) {
    throw new RunnerError("invalid_path", `Archive entry escapes the workspace: ${entryName}`)
  }
  return parts.filter((part) => part !== "" && part !== ".").join("/")
}