const FAILURE_LINE = /\b(?:error|failed|failure|denied|unauthori[sz]ed|forbidden|invalid|expired|unable|cannot|could not|not found|timed out|timeout|refused|rejected)\b/iu
const MAX_DETAIL_CHARS = 400
const MAX_OUTPUT_LINES = 20
const MAX_OUTPUT_CHARS = 4_000

/** Prefer the provider's own failure line over a generic exit status. */
export function providerFailureLine(output: string): string | undefined {
  const lines = output.split(/\r?\n/u).map(line => line.trim()).filter(Boolean)
  if (lines.length === 0) return undefined
  const line = lines.findLast(value => FAILURE_LINE.test(value)) ?? lines[lines.length - 1]!
  return line.length > MAX_DETAIL_CHARS ? `${line.slice(0, MAX_DETAIL_CHARS - 1)}…` : line
}

/** Keep the tail of a setup transcript when the provider prints more than the details can show. */
export function setupOutputTail(output: string): string {
  const lines = output.split(/\r?\n/u)
  while (lines.length > 0 && lines[0]!.trim() === "") lines.shift()
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop()
  const tail = lines.slice(-MAX_OUTPUT_LINES).join("\n")
  return tail.length > MAX_OUTPUT_CHARS ? tail.slice(-MAX_OUTPUT_CHARS) : tail
}

/** Drop the line already quoted above the disclosure so the details add context instead of repeating the message. */
export function setupOutputContext(output: string, detail: string | undefined): string {
  if (!detail) return setupOutputTail(output)
  const lines = output.split(/\r?\n/u)
  const truncated = detail.endsWith("…")
  const prefix = truncated ? detail.slice(0, -1) : detail
  const remaining = lines.filter(line => {
    const value = line.trim()
    return !(value === detail || (truncated && value.startsWith(prefix)))
  })
  return setupOutputTail(remaining.join("\n"))
}
