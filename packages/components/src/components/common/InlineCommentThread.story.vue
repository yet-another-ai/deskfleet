<script setup lang="ts">
import type { CommentThread } from "../../services/inline-comments.ts"
import InlineCommentThread from "./InlineCommentThread.vue"

const now = "2026-12-22T08:00:00.000Z"
const replyTime = "2026-12-22T08:02:00.000Z"

const baseThread: CommentThread = {
  id: "thread-1",
  sessionId: "story-session",
  label: "preview-guide.md · L7",
  uri: "deskfleet://comment/blocks/preview-guide.md%20%C2%B7%20L7",
  quote: "@@ docs/guide/preview-guide.md (L7) @@\nRelative images and links resolve on the target machine via `basePath`.",
  status: "draft",
  messages: [
    { id: "m-1", author: "user", authorName: "Grace Hopper", body: "Add a short example showing how `basePath` falls back when omitted.", createdAt: now },
  ],
  createdAt: now,
  updatedAt: now,
  anchor: { kind: "blocks", targetKey: "preview:guide:markdown", startIndex: 3, endIndex: 3, startLine: 7, endLine: 7 },
}

const newDraftThread: CommentThread = {
  ...baseThread,
  messages: [],
}

const submittedThread: CommentThread = {
  ...baseThread,
  status: "submitted",
  messages: [
    ...baseThread.messages,
    { id: "m-2", author: "agent", authorName: "Claude Code", providerIcon: "claude", providerTemplate: "claude-code", body: "Added a fallback note explaining that session cwd is used when `basePath` is omitted.", createdAt: replyTime },
  ],
}

const resolvedThread: CommentThread = {
  ...baseThread,
  status: "resolved",
  messages: [
    ...baseThread.messages,
    { id: "m-2", author: "agent", authorName: "Claude Code", providerIcon: "claude", providerTemplate: "claude-code", body: "Updated docs with a concrete fallback example.", createdAt: replyTime },
  ],
}
</script>

<template>
  <Story title="Domain/Inline Comments/InlineCommentThread">
    <Variant title="Pending Draft">
      <div class="max-w-sm">
        <InlineCommentThread :thread="baseThread" :active="false" :focused="false" />
      </div>
    </Variant>

    <Variant title="New Draft Composer">
      <div class="max-w-sm">
        <InlineCommentThread :thread="newDraftThread" :active="false" focused />
      </div>
    </Variant>

    <Variant title="Submitted With Agent Reply">
      <div class="max-w-sm">
        <InlineCommentThread :thread="submittedThread" :active="false" :focused="false" />
      </div>
    </Variant>

    <Variant title="Resolved">
      <div class="max-w-sm">
        <InlineCommentThread :thread="resolvedThread" :active="false" :focused="false" />
      </div>
    </Variant>

    <Variant title="Active Highlighted">
      <div class="max-w-sm">
        <InlineCommentThread :thread="baseThread" active :focused="false" />
      </div>
    </Variant>
  </Story>
</template>
