// Removed: this module duplicated the runner file plumbing and was never referenced.
// - packing a Project subtree for upload lives in `core/runner-client.ts` (`packProjectPath`)
// - staging + expanding a download lives in `core/runner-extract.ts` (`planDownload` / `commitDownload`)
// - staging cleanup is `dropRunnerStaging` in `core/runner-client.ts` (the old `dropDownloadStaging`
//   duplicate in runner-extract was merged into it)
// Tombstone so nothing tries to write here again.
export {}
