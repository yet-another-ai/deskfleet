const MAX_OUTPUT_LINES = 20
const MAX_OUTPUT_CHARS = 4_000

/** Keep the tail of a setup transcript when the provider prints more than the details can show. */
export function setupOutputTail(output: string): string {
  const lines = output.split(/\r?\n/u)
  while (lines.length > 0 && lines[0]!.trim() === "") lines.shift()
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop()
  const tail = lines.slice(-MAX_OUTPUT_LINES).join("\n")
  return tail.length > MAX_OUTPUT_CHARS ? tail.slice(-MAX_OUTPUT_CHARS) : tail
}
