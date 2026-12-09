import type { HostSettingDefinition, HostSettingKey } from "@deskfleet/protocol/host-settings"

type Presentation = {
  labelKey: string
  descriptionKey?: string
  optionKeys?: Record<string, { labelKey: string; descriptionKey?: string }>
  unitKey?: string
  chooseLabelKey?: string
  resetLabelKey?: string
  rowId?: string
  labelId: string
  descriptionId: string
  pathId?: string
}

const OVERRIDES: Partial<Record<HostSettingKey, Presentation>> = {
  "worktrees.branchNaming": {
    labelKey: "worktreeSettings.branchNaming",
    descriptionKey: "worktreeSettings.branchDescription",
    resetLabelKey: "worktreeSettings.resetNaming",
    labelId: "worktree-branch-label",
    descriptionId: "worktree-branch-description",
    optionKeys: {
      semantic: { labelKey: "worktreeSettings.semantic", descriptionKey: "worktreeSettings.semanticDescription" },
      session: { labelKey: "worktreeSettings.sessionBranch", descriptionKey: "worktreeSettings.sessionDescription" },
    },
  },
  "worktrees.cleanup.keepLocalChanges": {
    labelKey: "worktreeSettings.keepLocalChanges",
    rowId: "worktree-protection-row",
    labelId: "worktree-protection-label",
    descriptionId: "worktree-protection-description",
    optionKeys: {
      uncommitted: { labelKey: "worktreeSettings.uncommitted", descriptionKey: "worktreeSettings.protectionDescription.uncommitted" },
      all: { labelKey: "worktreeSettings.allFiles", descriptionKey: "worktreeSettings.protectionDescription.all" },
      none: { labelKey: "worktreeSettings.noProtection", descriptionKey: "worktreeSettings.protectionDescription.none" },
    },
  },
  "worktrees.root": {
    labelKey: "settings.worktreeRoot",
    descriptionKey: "settings.worktreeRootDescription",
    chooseLabelKey: "settings.chooseWorktreeRoot",
    resetLabelKey: "settings.useDefaultWorktreeRoot",
    labelId: "worktree-root-label",
    descriptionId: "worktree-root-description",
    pathId: "worktree-root-path",
  },
  "terminal.defaultShell": {
    labelKey: "settings.terminal.defaultShell",
    descriptionKey: "settings.terminal.defaultShellDescription",
    resetLabelKey: "settings.terminal.useSystemDefault",
    labelId: "terminal-default-shell-label",
    descriptionId: "terminal-default-shell-description",
  },
}

/** Resolve UI i18n keys and accessible IDs for any daemon host setting by convention, with overrides for legacy keys. */
export function hostSettingPresentation(def: HostSettingDefinition): Presentation {
  const override = OVERRIDES[def.key]
  if (override) return override

  if (def.key.startsWith("remoteAgents.")) {
    const name = def.key.slice("remoteAgents.".length)
    return {
      labelKey: `settings.remoteAgents.${name}`,
      descriptionKey: `settings.remoteAgents.${name}Description`,
      labelId: `remote-agents-${name}-label`,
      descriptionId: `remote-agents-${name}-description`,
    }
  }

  if (def.key.startsWith("worktrees.cleanup.")) {
    const name = def.key.slice("worktrees.cleanup.".length)
    const baseName = def.attachedTo ? def.attachedTo.slice("worktrees.cleanup.".length) : name
    return {
      labelKey: `worktreeSettings.${baseName}`,
      descriptionKey: `worktreeSettings.${baseName}Description`,
      ...(def.kind === "integer" ? { unitKey: "worktreeSettings.days" } : {}),
      rowId: `worktree-${baseName}-row`,
      labelId: `worktree-${baseName}-label`,
      descriptionId: `worktree-${baseName}-description`,
    }
  }

  const safe = def.key.replaceAll(".", "-")
  return {
    labelKey: `settings.${def.key}`,
    descriptionKey: `settings.${def.key}Description`,
    rowId: `host-setting-${safe}-row`,
    labelId: `host-setting-${safe}-label`,
    descriptionId: `host-setting-${safe}-description`,
  }
}
