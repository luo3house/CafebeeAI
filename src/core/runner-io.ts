// Removed: this module duplicated the runner file plumbing and was never referenced.
// - packing a Project subtree for upload lives in `core/runner-client.ts` (`packProjectPath`)
// - staging + expanding a download lives in `core/runner-extract.ts` (`planDownload` / `commitDownload`)
// Tombstoned so `tsc` stays green until this file is deleted with `git rm src/core/runner-io.ts`.
export {}