import { expect, test } from "vitest"
import type { ProviderDisplay } from "@deskfleet/client/providers"
import { resolveSuperAgentUsageTargets } from "./super-agent-usage.ts"

const configured: ProviderDisplay[] = [
  { id: "codex", name: "Codex", template: "codex", icon: "openai" },
  { id: "claude-code", name: "Claude Code", template: "claude-code", icon: "claude" },
  { id: "claude-work", name: "Claude Work", template: "claude-code", icon: "claude" },
  { id: "claude-personal", name: "Claude Personal", template: "claude-code", icon: "claude" },
  { id: "agy", name: "Antigravity", template: "antigravity" },
  { id: "omp", name: "Oh My Pi", template: "omp" },
  { id: "cursor", name: "Cursor", template: "cursor" },
  { id: "dsh", name: "DeepSeek Harness", template: "deepseek-harness" },
]

test("keeps separate coordinator and executor targets in order when both roles use the same provider", () => {
  expect(resolveSuperAgentUsageTargets({
    coordinator: { id: "codex", name: "Codex" },
    executor: { id: "codex", name: "Codex" },
    configuredProviders: configured,
  })).toEqual([
    {
      role: "coordinator",
      providerId: "codex",
      name: "Codex",
      icon: "openai",
      template: "codex",
      supportsUsage: true,
    },
    {
      role: "executor",
      providerId: "codex",
      name: "Codex",
      icon: "openai",
      template: "codex",
      supportsUsage: true,
    },
  ])
})

test("keeps distinct accounts of the same provider template separate by providerId", () => {
  expect(resolveSuperAgentUsageTargets({
    coordinator: { id: "claude-work", name: "Claude Work" },
    executor: { id: "claude-personal", name: "Claude Personal" },
    configuredProviders: configured,
  })).toEqual([
    {
      role: "coordinator",
      providerId: "claude-work",
      name: "Claude Work",
      icon: "claude",
      template: "claude-code",
      supportsUsage: true,
    },
    {
      role: "executor",
      providerId: "claude-personal",
      name: "Claude Personal",
      icon: "claude",
      template: "claude-code",
      supportsUsage: true,
    },
  ])
})

test("keeps unsupported coordinator and supported executor without including other configured providers", () => {
  expect(resolveSuperAgentUsageTargets({
    coordinator: { id: "dsh", name: "DeepSeek Harness" },
    executor: { id: "claude-code", name: "Claude Code" },
    configuredProviders: configured,
  })).toEqual([
    {
      role: "coordinator",
      providerId: "dsh",
      name: "DeepSeek Harness",
      icon: undefined,
      template: "deepseek-harness",
      supportsUsage: false,
    },
    {
      role: "executor",
      providerId: "claude-code",
      name: "Claude Code",
      icon: "claude",
      template: "claude-code",
      supportsUsage: true,
    },
  ])
})

test("preserves both role slots when either role is unselected", () => {
  expect(resolveSuperAgentUsageTargets({
    coordinator: undefined,
    executor: { id: "cursor", name: "Cursor" },
    configuredProviders: configured,
  })).toEqual([
    {
      role: "coordinator",
      providerId: undefined,
      name: undefined,
      icon: undefined,
      template: undefined,
      supportsUsage: false,
    },
    {
      role: "executor",
      providerId: "cursor",
      name: "Cursor",
      icon: undefined,
      template: "cursor",
      supportsUsage: false,
    },
  ])
})
