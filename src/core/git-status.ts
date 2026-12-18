/**
 * Working-tree status classification, shared by the Files page diff badges and the `git_diff` tool.
 *
 * This module exists for ONE reason: the badge a human sees on a file row and the entry the model reads
 * must be the same judgement, so the letters / priority / untracked-directory rules live here and both
 * consumers import them. Never re-implement a variant elsewhere - `BADGE_RANK` and `isUnderUntracked`
 * are private on purpose (an exported rank invites a hand-written fifth letter).
 *
 * Letters are VS Code vocabulary: U untracked / M modified (index-staged changes included) / A added /
 * D removed+missing / C unmerged, priority C > M > A > D > U (a path landing in several JGit sets keeps
 * the worst one). Directories are never classified here except through `dirDirty` ("is anything below
 * this directory dirty").
 *
 * Type-only import: this module has no runtime dependency on the SDK facade.
 */
import type { GitStatus } from "react-native-pocket-git"

/** Diff badge letters (VS Code vocabulary); a path landing in several JGit sets keeps the worst one. */
export type DiffBadge = "C" | "M" | "A" | "D" | "U"
const BADGE_RANK: Record<DiffBadge, number> = { C: 4, M: 3, A: 2, D: 1, U: 0 }

export type DiffIndex = {
  /** Repo-relative file path -> badge */
  files: Map<string, DiffBadge>
  /** Untracked entries: JGit reports a whole untracked directory as ONE entry, descendants inherit U */
  untracked: string[]
  /** Every ancestor directory of a changed path - directories only answer "is anything in here dirty" */
  dirtyDirs: Set<string>
}

/** Repo-wide status -> lookup tables (O(1) per visible row instead of per-row set scans). */
export function buildDiffIndex(st: GitStatus): DiffIndex {
  const files = new Map<string, DiffBadge>()
  const put = (paths: string[], badge: DiffBadge) => {
    for (const p of paths) {
      const prev = files.get(p)
      if (!prev || BADGE_RANK[badge] > BADGE_RANK[prev]) files.set(p, badge)
    }
  }
  put(st.unmerged, "C")
  put(st.modified, "M")
  // `staged` is newer than the rest of the payload: tolerate an APK whose native module predates it
  put(st.staged ?? [], "M")
  put(st.added, "A")
  put([...st.removed, ...st.missing], "D")

  const dirtyDirs = new Set<string>()
  const markAncestors = (p: string) => {
    const parts = p.split("/")
    for (let i = 1; i < parts.length; i++) dirtyDirs.add(parts.slice(0, i).join("/"))
  }
  for (const p of files.keys()) markAncestors(p)
  for (const p of st.untracked) markAncestors(p)
  return { files, untracked: st.untracked, dirtyDirs }
}

const isUnderUntracked = (index: DiffIndex, rel: string): boolean =>
  index.untracked.some((u) => rel === u || rel.startsWith(`${u}/`))

/** Files answer with their worst state (U when their parent untracked directory was never staged). */
export function fileBadge(index: DiffIndex, rel: string): DiffBadge | null {
  const exact = index.files.get(rel)
  if (exact) return exact
  return isUnderUntracked(index, rel) ? "U" : null
}

/** Directories are fixed M whenever anything below them changed (untracked included; conflicts stay file-level). */
export function dirDirty(index: DiffIndex, rel: string): boolean {
  return index.dirtyDirs.has(rel) || isUnderUntracked(index, rel)
}

/** One classified path, as returned to the model (`git_diff`). */
export interface ChangedEntry {
  path: string
  status: DiffBadge
  /**
   * The index already holds a change for this path (`Status.getChanged()`). It being true does NOT mean the
   * whole change is staged - the same path may also carry unstaged edits; only false proves nothing is staged.
   */
  staged: boolean
}

/**
 * Whole-repository classification: every changed path (JGit sets + untracked entries), sorted by path.
 * Deliberately does NOT narrow by a caller path and does NOT truncate - those are tool-argument semantics
 * (the model's `path` filter and the context budget) and belong to `llm/tools.ts`, not to git semantics.
 */
export function changedEntries(st: GitStatus): ChangedEntry[] {
  const index = buildDiffIndex(st)
  const stagedSet = new Set(st.staged ?? [])
  const paths = new Set<string>([...index.files.keys(), ...index.untracked])
  const entries: ChangedEntry[] = []
  for (const path of paths) {
    const status = fileBadge(index, path)
    // Every candidate comes from `files` or `untracked`, so a missing badge cannot happen; skip defensively.
    if (!status) continue
    entries.push({ path, status, staged: stagedSet.has(path) })
  }
  return entries.sort((a, b) => a.path.localeCompare(b.path))
}