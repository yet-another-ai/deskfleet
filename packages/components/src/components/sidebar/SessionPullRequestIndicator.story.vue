<script setup lang="ts">
import type { GithubPullRequest } from "@deskfleet/client/central"
import SessionPullRequestIndicator from "./SessionPullRequestIndicator.vue"

const basePullRequest: GithubPullRequest = {
  number: 128,
  title: "Show pull request status",
  url: "https://github.com/deskfleet/app/pull/128",
  state: "open",
}

const draftPullRequest: GithubPullRequest = { ...basePullRequest, state: "draft" }
const mergedPullRequest: GithubPullRequest = { ...basePullRequest, state: "merged" }
const closedPullRequest: GithubPullRequest = { ...basePullRequest, state: "closed" }
</script>

<template>
  <Story title="Foundational/Display & Badges/SessionPullRequestIndicator" auto-props-disabled>
    <Variant title="Open">
      <SessionPullRequestIndicator :pull-request="basePullRequest" />
    </Variant>

    <Variant title="Draft">
      <SessionPullRequestIndicator :pull-request="draftPullRequest" />
    </Variant>

    <Variant title="Merged">
      <SessionPullRequestIndicator :pull-request="mergedPullRequest" />
    </Variant>

    <Variant title="Closed">
      <SessionPullRequestIndicator :pull-request="closedPullRequest" />
    </Variant>
  </Story>
</template>
