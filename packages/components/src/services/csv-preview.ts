const MAX_ROWS = 200
const MAX_COLUMNS = 50

export const CSV_MANUAL_ENCODINGS = ["utf-8", "gb18030", "shift_jis", "windows-1252"] as const
export type CsvManualEncoding = (typeof CSV_MANUAL_ENCODINGS)[number]
export type CsvDetectedEncoding = CsvManualEncoding | "utf-16le" | "utf-16be"

export const CSV_ENCODING_OPTIONS: readonly { value: CsvManualEncoding; label: string }[] = [
  { value: "utf-8", label: "UTF-8" },
  { value: "gb18030", label: "GB18030" },
  { value: "shift_jis", label: "Shift_JIS" },
  { value: "windows-1252", label: "Windows-1252" },
]

const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true })
const utf16LeFatalDecoder = new TextDecoder("utf-16le", { fatal: true })
const utf16BeFatalDecoder = new TextDecoder("utf-16be", { fatal: true })
const gb18030FatalDecoder = new TextDecoder("gb18030", { fatal: true })
const shiftJisFatalDecoder = new TextDecoder("shift_jis", { fatal: true })
const windows1252Decoder = new TextDecoder("windows-1252")

const manualDecoders: Record<CsvManualEncoding, TextDecoder> = {
  "utf-8": new TextDecoder("utf-8"),
  "gb18030": new TextDecoder("gb18030"),
  "shift_jis": new TextDecoder("shift_jis"),
  "windows-1252": windows1252Decoder,
}

export interface DecodedCsvBytes {
  text: string
  encoding: CsvDetectedEncoding
  isStrictUtf8: boolean
  isUtf16Bom: boolean
}

function tryDecode(decoder: TextDecoder, bytes: Uint8Array): string | undefined {
  try {
    const text = decoder.decode(bytes)
    return text.includes("\0") ? undefined : text
  } catch {
    return undefined
  }
}

export function decodeCsvBytes(
  data: Uint8Array,
  options?: { encoding?: CsvManualEncoding; locale?: string },
): DecodedCsvBytes | undefined {
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xfe) {
    const text = tryDecode(utf16LeFatalDecoder, data.subarray(2))
    return text !== undefined ? { text, encoding: "utf-16le", isStrictUtf8: false, isUtf16Bom: true } : undefined
  }
  if (data.length >= 2 && data[0] === 0xfe && data[1] === 0xff) {
    const text = tryDecode(utf16BeFatalDecoder, data.subarray(2))
    return text !== undefined ? { text, encoding: "utf-16be", isStrictUtf8: false, isUtf16Bom: true } : undefined
  }
  if (data.includes(0)) return undefined

  const hasUtf8Bom = data.length >= 3 && data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf
  const body = hasUtf8Bom ? data.subarray(3) : data
  const strictUtf8 = tryDecode(utf8FatalDecoder, body)

  if (options?.encoding) {
    const slice = options.encoding === "utf-8" && hasUtf8Bom ? body : data
    const text = manualDecoders[options.encoding].decode(slice)
    return text.includes("\0")
      ? undefined
      : { text, encoding: options.encoding, isStrictUtf8: strictUtf8 !== undefined, isUtf16Bom: false }
  }

  if (strictUtf8 !== undefined) {
    return { text: strictUtf8, encoding: "utf-8", isStrictUtf8: true, isUtf16Bom: false }
  }

  const lang = (options?.locale ?? globalThis.navigator?.language ?? "").trim().toLowerCase()
  if (lang.startsWith("zh")) {
    const gb = tryDecode(gb18030FatalDecoder, data)
    if (gb !== undefined) return { text: gb, encoding: "gb18030", isStrictUtf8: false, isUtf16Bom: false }
  } else if (lang.startsWith("ja")) {
    const sjis = tryDecode(shiftJisFatalDecoder, data)
    if (sjis !== undefined) return { text: sjis, encoding: "shift_jis", isStrictUtf8: false, isUtf16Bom: false }
  }
  const win = tryDecode(windows1252Decoder, data)
  return win !== undefined ? { text: win, encoding: "windows-1252", isStrictUtf8: false, isUtf16Bom: false } : undefined
}

export function decodeCsvText(
  data: Uint8Array,
  options?: { encoding?: CsvManualEncoding; locale?: string },
): string | undefined {
  return decodeCsvBytes(data, options)?.text
}

export function parseCsvPreview(text: string): { rows: string[][]; columnCount: number; truncated: boolean } {
  const rows: string[][] = []
  let columnCount = 0
  let truncated = false
  let cursor = text.startsWith("\uFEFF") ? 1 : 0
  while (cursor < text.length && rows.length < MAX_ROWS) {
    const row: string[] = []
    for (;;) {
      const keep = row.length < MAX_COLUMNS
      if (text[cursor] === '"') {
        const start = ++cursor
        let close = text.indexOf('"', start)
        while (close !== -1 && text[close + 1] === '"') close = text.indexOf('"', close + 2)
        if (close === -1) throw new Error("CSV contains an unterminated quoted field")
        if (keep) row.push(text.slice(start, close).replaceAll('""', '"'))
        cursor = close + 1
      } else {
        const start = cursor
        while (cursor < text.length && !'",\r\n'.includes(text[cursor]!)) cursor++
        if (keep) row.push(text.slice(start, cursor))
      }
      if (!keep) truncated = true

      const separator = text[cursor]
      if (separator === ",") {
        cursor++
        continue
      }
      if (separator === "\r") cursor += text[cursor + 1] === "\n" ? 2 : 1
      else if (separator === "\n") cursor++
      else if (separator !== undefined) throw new Error("CSV contains unexpected characters after a field")
      break
    }
    rows.push(row)
    columnCount = Math.max(columnCount, row.length)
  }
  return { rows, columnCount, truncated: truncated || cursor < text.length }
}
