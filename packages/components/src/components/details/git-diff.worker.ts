import { buildGitDiffBundle, type GitDiffSource } from "./git-diff-bundle.ts"

globalThis.onmessage = ({ data }: MessageEvent<GitDiffSource>) => {
  try {
    globalThis.postMessage(buildGitDiffBundle(data))
  } catch {
    // Keep a malformed patch from blocking the rest of the review.
    globalThis.postMessage(null)
  }
}
