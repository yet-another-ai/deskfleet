import type {
  DockviewApi,
  DockviewGroupPanel,
  IDockviewPanel,
} from "dockview-vue"
import type { WindowItem } from "./window-manager-types.ts"

const MIN_PANEL_WIDTH = 220

export function effectiveGroup(item: WindowItem): "main" | "secondary" {
  return item.group ?? (item.kind === "companion" ? "secondary" : "main")
}

export function primaryWindow(windows: readonly WindowItem[]): WindowItem | undefined {
  return windows.find(item => effectiveGroup(item) === "main") ?? windows[0]
}

export function primaryPanel(current: DockviewApi, windows: readonly WindowItem[]): IDockviewPanel | undefined {
  const spec = primaryWindow(windows)
  return (spec ? current.getPanel(spec.id) : undefined) ?? current.panels[0]
}

export function findVisibleSecondaryGroup(current: DockviewApi, windows: readonly WindowItem[]): DockviewGroupPanel | undefined {
  const mainGroup = primaryPanel(current, windows)?.api.group
  return current.groups.find(group => group !== mainGroup && group.api.isVisible)
}

export function findCompanionGroup(current: DockviewApi, windows: readonly WindowItem[]): DockviewGroupPanel | undefined {
  const mainGroup = primaryPanel(current, windows)?.api.group
  const companions = windows
    .filter(item => item.kind === "companion")
    .map(item => current.getPanel(item.id))
    .filter((panel): panel is IDockviewPanel => Boolean(panel && panel.api.group !== mainGroup))
  return companions.find(panel => panel.api.group.api.isVisible)?.api.group ?? companions[0]?.api.group
}

export function computeOpenCompanionIds(current: DockviewApi | undefined, windows: readonly WindowItem[]): Set<string> {
  const open = new Set<string>()
  if (!current) return open
  for (const item of windows) {
    if (item.kind !== "companion") continue
    const panel = current.getPanel(item.id)
    if (panel?.api.group.api.isVisible) open.add(item.id)
  }
  return open
}

export function countVisiblePanels(current: DockviewApi | undefined): number {
  if (!current) return 0
  let count = 0
  for (const panel of current.panels) {
    if (panel.api.group.api.isVisible) count++
  }
  return count
}

export function resolveTitlebarGroupIds(current: DockviewApi | undefined): { topLeft?: string; topRight?: string } {
  const gridGroups = current?.groups.filter(group => group.api.location.type === "grid" && group.api.isVisible) ?? []
  const groups = gridGroups.flatMap(group => {
    const box = group.api.boundingBox
    return box && box.width > 0 && box.height > 0 ? [{ group, box }] : []
  })
  groups.sort((first, second) => first.box.top - second.box.top || first.box.left - second.box.left)
  const topLeft = groups[0]?.group.id ?? gridGroups[0]?.id
  groups.sort((first, second) => first.box.top - second.box.top || (second.box.left + second.box.width) - (first.box.left + first.box.width))
  const topRight = groups[0]?.group.id ?? gridGroups.at(-1)?.id
  return { topLeft, topRight }
}

function activatePanel(panel: IDockviewPanel): void {
  const group = panel.api.group
  // Dockview clamps the cached split width when showing a group. A restored
  // panel can lack the minimum that normally expands a zero-width split.
  if (!group.api.isVisible && group.minimumWidth < MIN_PANEL_WIDTH) {
    group.api.setConstraints({ minimumWidth: MIN_PANEL_WIDTH })
  }
  group.api.setVisible(true)
  panel.api.setActive()
}

export function activatePanelById(current: DockviewApi, panelId: string | undefined): boolean {
  if (!panelId) return false
  const panel = current.getPanel(panelId)
  if (!panel) return false
  activatePanel(panel)
  return true
}

export function syncPanelMetadata(panel: IDockviewPanel, item: WindowItem): boolean {
  let changed = false
  if (panel.api.title !== item.title) {
    panel.api.setTitle(item.title)
    changed = true
  }
  if (item.renderer && panel.api.renderer !== item.renderer) panel.api.setRenderer(item.renderer)
  if (item.params && JSON.stringify(panel.params ?? {}) !== JSON.stringify(item.params)) {
    panel.api.updateParameters(item.params)
    changed = true
  }
  return changed
}

export function addWindowPanel(
  current: DockviewApi,
  windows: readonly WindowItem[],
  item: WindowItem,
  options: {
    group?: DockviewGroupPanel
    direction?: "within" | "below"
    activate?: boolean
    hideIfAlone?: boolean
  } = {},
): IDockviewPanel | undefined {
  const existing = current.getPanel(item.id)
  if (existing) return existing

  const activate = options.activate ?? false
  const direction = options.direction ?? "within"
  const mainPanel = primaryPanel(current, windows)

  if (effectiveGroup(item) === "secondary" && direction === "within") {
    const explicitGroup = options.group && options.group !== mainPanel?.api.group ? options.group : undefined
    const targetGroup = explicitGroup
      ?? (item.kind === "companion" ? findCompanionGroup(current, windows) : findVisibleSecondaryGroup(current, windows))
    const panel = current.addPanel({
      id: item.id,
      component: item.slot ?? item.id,
      title: item.title,
      ...(item.params ? { params: item.params } : {}),
      ...(item.renderer ? { renderer: item.renderer } : {}),
      position: targetGroup
        ? { referenceGroup: targetGroup, direction: "within" }
        : mainPanel
          ? { referencePanel: mainPanel.id, direction: "right" }
          : undefined,
      inactive: !activate,
      initialWidth: targetGroup ? undefined : (item.initialWidth ?? 336),
      minimumWidth: MIN_PANEL_WIDTH,
      minimumHeight: 120,
    })
    if (options.hideIfAlone && !targetGroup) panel.api.group.api.setVisible(false)
    return panel
  }

  const targetGroup = options.group
    ?? mainPanel?.api.group
    ?? current.groups.find(candidate => candidate.api.isVisible)
    ?? current.groups[0]
  return current.addPanel({
    id: item.id,
    component: item.slot ?? item.id,
    title: item.title,
    ...(item.params ? { params: item.params } : {}),
    ...(item.renderer ? { renderer: item.renderer } : {}),
    ...(targetGroup ? { position: { referenceGroup: targetGroup, direction }, inactive: !activate } : { inactive: !activate }),
    minimumWidth: MIN_PANEL_WIDTH,
    minimumHeight: 120,
  })
}

export function setCompanionVisible(
  current: DockviewApi,
  windows: readonly WindowItem[],
  item: WindowItem,
  visible: boolean,
  requestedGroup?: DockviewGroupPanel,
): void {
  if (visible && !current.getPanel(item.id)) {
    addWindowPanel(current, windows, item, { group: requestedGroup, activate: true })
  }
  const panel = current.getPanel(item.id)
  if (!panel) return
  const mainPanel = primaryPanel(current, windows)
  if (visible) {
    if (requestedGroup && requestedGroup !== mainPanel?.api.group && panel.api.group !== requestedGroup) {
      panel.api.moveTo({ group: requestedGroup, index: requestedGroup.panels.length })
    }
    activatePanel(panel)
  } else {
    // Splitting with moveTo activates the new group. Hide an empty, zero-width
    // group first so closing a background tab preserves selection and pane sizes.
    const group = panel.api.group.panels.length > 1 && mainPanel
      ? current.addGroup({
        referenceGroup: mainPanel.api.group,
        direction: "right",
        skipSetActive: true,
        initialWidth: 0,
        constraints: { minimumWidth: 0 },
      })
      : panel.api.group
    group.api.setVisible(false)
    if (group !== panel.api.group) panel.api.moveTo({ group, skipSetActive: true })
  }
}

export function seedFreshPanels(
  current: DockviewApi,
  windows: readonly WindowItem[],
  targetActiveId?: string,
  deferRemoval?: (panelId: string) => boolean,
  lazyInactiveCompanions = false,
): void {
  const validIds = new Set(windows.map(item => item.id))
  for (const panel of [...current.panels]) {
    if (!validIds.has(panel.id) && !deferRemoval?.(panel.id)) current.removePanel(panel)
  }

  const focusTarget = targetActiveId ?? primaryWindow(windows)?.id
  for (const item of windows) {
    const existing = current.getPanel(item.id)
    const shouldActivate = item.kind === "companion"
      ? item.defaultActive !== false
      : item.id === focusTarget
    if (lazyInactiveCompanions && item.kind === "companion" && !shouldActivate && !existing) {
      continue
    }
    if (existing) {
      syncPanelMetadata(existing, item)
      if (item.kind === "companion" && shouldActivate) {
        setCompanionVisible(current, windows, item, true)
      } else if (effectiveGroup(item) === "secondary" && !shouldActivate) {
        const secGroup = findCompanionGroup(current, windows)
        if (secGroup && existing.api.group !== secGroup) {
          existing.api.moveTo({ group: secGroup, index: secGroup.panels.length, skipSetActive: true })
        }
      }
    } else {
      addWindowPanel(current, windows, item, {
        activate: shouldActivate,
        hideIfAlone: item.kind === "companion" && !shouldActivate,
      })
    }
  }

  for (const item of windows) {
    if (item.kind === "companion" && item.defaultActive !== false) {
      activatePanelById(current, item.id)
    }
  }
  activatePanelById(current, focusTarget)
}

export function reconcilePanels(
  current: DockviewApi,
  windows: readonly WindowItem[],
  windowMap: ReadonlyMap<string, WindowItem>,
  options: {
    restored?: boolean
    fallbackActiveId?: string
    deferRemoval?: (panelId: string) => boolean
    lazyInactiveCompanions?: boolean
  } = {},
): boolean {
  const previousActiveId = current.activePanel?.id
  let mutated = false
  let removedActive = false

  for (const panel of [...current.panels]) {
    const item = windowMap.get(panel.id)
    if (!item) {
      if (options.deferRemoval?.(panel.id)) continue
      if (panel.id === previousActiveId) removedActive = true
      current.removePanel(panel)
      mutated = true
      continue
    }
    if (syncPanelMetadata(panel, item)) mutated = true
  }

  const mainItem = primaryWindow(windows)
  if (options.restored && mainItem && !current.getPanel(mainItem.id)) {
    seedFreshPanels(current, windows, options.fallbackActiveId, options.deferRemoval, options.lazyInactiveCompanions)
    return true
  }

  for (const item of windows) {
    const existing = current.getPanel(item.id)
    if (existing) {
      if ((item.kind ?? "permanent") === "permanent" && !existing.api.group.api.isVisible) {
        existing.api.group.api.setVisible(true)
        mutated = true
      }
      continue
    }
    if (item.kind === "companion") {
      if (options.lazyInactiveCompanions && item.defaultActive === false) continue
      addWindowPanel(current, windows, item, {
        activate: !options.restored && item.defaultActive !== false,
        hideIfAlone: Boolean(options.restored),
      })
    } else {
      addWindowPanel(current, windows, item, { activate: current.panels.length === 0 })
      mutated = true
    }
  }

  if (removedActive) {
    activatePanelById(current, options.fallbackActiveId ?? mainItem?.id)
  }
  return mutated
}
