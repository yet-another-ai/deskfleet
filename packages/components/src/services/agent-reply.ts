import { AGENT_MESSAGE_BYTES } from "@deskfleet/protocol/agent"
import { mainThreadBudgetMs, yieldToMain } from "./yield-to-main.ts"

function compressedBytes(data: string): Uint8Array<ArrayBuffer> {
  const bytes = Uint8Array as Uint8ArrayConstructor & { fromBase64?(text: string): Uint8Array<ArrayBuffer> }
  if (bytes.fromBase64) return bytes.fromBase64(data)
  const binary = atob(data)
  const result = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) result[i] = binary.charCodeAt(i)
  return result
}

/** Decode UTF-8 as each inflated chunk arrives. Never retain a second copy of
 * the entire inflated byte stream while building the JSON text. */
export async function decodeAgentReply(data: string, current: () => boolean): Promise<unknown> {
  const stream = new Blob([compressedBytes(data)]).stream().pipeThrough(new DecompressionStream("gzip"))
  const reader = stream.getReader()
  const decoder = new TextDecoder("utf-8", { fatal: true })
  const parts: string[] = []
  let size = 0
  let deadline = performance.now() + mainThreadBudgetMs
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (!current()) throw new Error("Agent connection closed")
      if (done) break
      size += value.byteLength
      if (size > AGENT_MESSAGE_BYTES) throw new Error("Agent message exceeds the 32 MiB limit")
      parts.push(decoder.decode(value, { stream: true }))
      if (performance.now() >= deadline) {
        await yieldToMain()
        deadline = performance.now() + mainThreadBudgetMs
      }
    }
    parts.push(decoder.decode())
    return JSON.parse(parts.join(""))
  } catch (error) {
    void reader.cancel().catch(() => {})
    throw error
  }
}
