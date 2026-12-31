import { expect, test } from "vitest"
import { decodeCsvBytes, decodeCsvText, parseCsvPreview } from "./csv-preview.ts"

test("preserves CSV field text, quoting, empty cells and ragged rows", () => {
  const input = '\uFEFFid,note,extra\r\n01,"東京, ""quoted""\r\nline",\r\n,,\n\n  x  \rlast,'
  expect(parseCsvPreview(input)).toEqual({
    rows: [
      ["id", "note", "extra"],
      ["01", '東京, "quoted"\r\nline', ""],
      ["", "", ""],
      [""],
      ["  x  "],
      ["last", ""],
    ],
    columnCount: 3,
    truncated: false,
  })
})

test("distinguishes an empty file from an explicitly empty record", () => {
  expect(parseCsvPreview("\uFEFF")).toEqual({ rows: [], columnCount: 0, truncated: false })
  expect(parseCsvPreview('""\r\n')).toEqual({ rows: [[""]], columnCount: 1, truncated: false })
})

test("caps columns and skips embedded line breaks in omitted fields", () => {
  const cells = Array.from({ length: 50 }, (_, index) => `cell-${index}`)
  const input = `${cells.join(",")},"omitted\r\nfield",\r\nnext,`
  expect(parseCsvPreview(input)).toEqual({ rows: [cells, ["next", ""]], columnCount: 50, truncated: true })
})

test("stops parsing when the displayed record limit is reached", () => {
  const cells = Array.from({ length: 200 }, (_, index) => `record-${index}`)
  const input = `${cells.join("\r\n")}\r\n`
  const expected = { rows: cells.map(cell => [cell]), columnCount: 1 }
  expect(parseCsvPreview(input)).toEqual({ ...expected, truncated: false })
  expect(parseCsvPreview(`${input}"unterminated`)).toEqual({ ...expected, truncated: true })
})

test.each(['a,"unterminated', 'a,"b"c', 'a,b"c'])("rejects malformed quoting in %s", input => {
  expect(() => parseCsvPreview(input)).toThrow(/CSV contains/)
})

test("decodes UTF-8, UTF-16 BOM, locale-hinted legacy encodings, and manual overrides without byte-pair mojibake", () => {
  expect(decodeCsvBytes(new TextEncoder().encode("id,name\n1,Ada"))).toEqual({
    text: "id,name\n1,Ada",
    encoding: "utf-8",
    isStrictUtf8: true,
    isUtf16Bom: false,
  })
  expect(decodeCsvText(new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("id,name")]))).toBe("id,name")

  const utf16le = new Uint8Array([0xff, 0xfe, 0x61, 0x00, 0x2c, 0x00, 0x71, 0x67, 0xac, 0x4e])
  expect(decodeCsvBytes(utf16le)).toEqual({
    text: "a,東京",
    encoding: "utf-16le",
    isStrictUtf8: false,
    isUtf16Bom: true,
  })
  const utf16be = new Uint8Array([0xfe, 0xff, 0x00, 0x61, 0x00, 0x2c, 0x00, 0x62])
  expect(decodeCsvText(utf16be)).toBe("a,b")

  // Counterexample 1: French Windows-1252 "id,état\n1,créé" (0xE9 0xE9 must not misdecode as GB18030)
  const frenchWin1252 = new Uint8Array([
    0x69, 0x64, 0x2c, 0xe9, 0x74, 0x61, 0x74, 0x0a,
    0x31, 0x2c, 0x63, 0x72, 0xe9, 0xe9,
  ])
  expect(decodeCsvBytes(frenchWin1252, { locale: "fr-FR" })).toMatchObject({
    text: "id,état\n1,créé",
    encoding: "windows-1252",
    isStrictUtf8: false,
  })
  expect(decodeCsvText(frenchWin1252, { locale: "en-US" })).toBe("id,état\n1,créé")
  expect(decodeCsvText(frenchWin1252, { locale: "zh-CN", encoding: "windows-1252" })).toBe("id,état\n1,créé")

  // Counterexample 2: Shift_JIS "漾,A" (0xE0 0x40 0x2C 0x41 must not misdecode as Windows-1252 "à@,A")
  const shiftJisCounterexample = new Uint8Array([0xe0, 0x40, 0x2c, 0x41])
  expect(decodeCsvBytes(shiftJisCounterexample, { locale: "ja-JP" })).toMatchObject({
    text: "漾,A",
    encoding: "shift_jis",
    isStrictUtf8: false,
  })
  expect(decodeCsvText(shiftJisCounterexample, { locale: "en-US", encoding: "shift_jis" })).toBe("漾,A")

  // Counterexample 3: GB18030 "张吕,垺" (0xD5 0xC5 0xC2 0xC0 0x2C 0x88 0xA1 must not misdecode as Shift_JIS "ﾕﾅﾂﾀ,娃")
  const gb18030Counterexample = new Uint8Array([0xd5, 0xc5, 0xc2, 0xc0, 0x2c, 0x88, 0xa1])
  expect(decodeCsvBytes(gb18030Counterexample, { locale: "zh-cmn-Hans-CN" })).toMatchObject({
    text: "张吕,垺",
    encoding: "gb18030",
    isStrictUtf8: false,
  })
  expect(decodeCsvText(gb18030Counterexample, { locale: "en-US", encoding: "gb18030" })).toBe("张吕,垺")

  // Incomplete trailing multibyte lead byte (0xE9 in "Café") falls back cleanly to Windows-1252 under zh/ja locales
  const trailingSingleByte = new Uint8Array([0x43, 0x61, 0x66, 0xe9])
  expect(decodeCsvBytes(trailingSingleByte, { locale: "zh-CN" })).toMatchObject({
    text: "Café",
    encoding: "windows-1252",
  })
  expect(decodeCsvBytes(trailingSingleByte, { locale: "ja-JP" })).toMatchObject({
    text: "Café",
    encoding: "windows-1252",
  })

  // Binary PNG header with NUL bytes is rejected in both automatic and manual modes
  const pngBytes = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00)
  expect(decodeCsvBytes(pngBytes)).toBeUndefined()
  expect(decodeCsvBytes(pngBytes, { encoding: "windows-1252" })).toBeUndefined()
})
