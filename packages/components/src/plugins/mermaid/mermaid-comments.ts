import type { AgentInput } from "@deskfleet/protocol/agent"
import type { PreviewCommentNormalizationContext } from "../../sdk/index.ts"

export const MERMAID_COMMENT_SELECTABLES =
  "[data-mermaid-content] :is(.node, .cluster, .edgeLabel, .actor, .note)"

/**
 * Extracts normalized Mermaid graph elements (nodes, subgraphs, edges, actors, notes)
 * intersecting a canvas box selection, stripping internal Mermaid render prefixes.
 */
export function extractMermaidElements(selected: readonly Element[]): string[] {
  const seen = new Set<Element>()
  const result = new Set<string>()
  for (const raw of selected) {
    const group = raw.closest(".node, .cluster, .edgeLabel, .actor, .note") ?? raw
    if (seen.has(group)) continue
    seen.add(group)
    const kind = group.classList.contains("cluster")
      ? "subgraph"
      : group.classList.contains("edgeLabel")
        ? "edge"
        : group.classList.contains("actor")
          ? "actor"
          : group.classList.contains("note")
            ? "note"
            : "node"
    const id = (group.getAttribute("data-id") ?? group.getAttribute("data-mermaid-key") ?? "")
      .replace(/^(?:deskfleet-mermaid-[\w-]+?-)?(?:flowchart|state|classId|entity|subGraph\d*)-/u, "")
      .replace(/-\d+$/u, "")
      .trim()
    const label = (group.textContent ?? "").replace(/\s+/gu, " ").trim()
    if (id || label) {
      result.add(id && label && label !== id ? `${kind} ${id}: "${label}"` : id ? `${kind} ${id}` : `${kind}: "${label}"`)
    }
    if (result.size >= 10) break
  }
  return [...result]
}

/**
 * Normalizes a Mermaid region comment into ACP `AgentInput["content"]` blocks
 * supported by multimodal LLMs (structured graph-element text resource + cropped raster PNG image).
 */
export function normalizeMermaidCommentToLlmContent(
  context: PreviewCommentNormalizationContext,
): AgentInput["content"] {
  const resource: AgentInput["content"][number] = {
    type: "resource",
    resource: {
      uri: context.uri,
      mimeType: "text/plain",
      text: context.text,
    },
  }
  return context.previewImage
    ? [resource, { type: "image", mimeType: context.previewImage.mimeType, data: context.previewImage.data }]
    : [resource]
}
