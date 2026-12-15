// HarmonyOS NEXT (OHOS) app icons derived from the shared static SVG artwork.
// Produces:
// - Full-bleed 1024x1024 `background.png` (unrounded dark navy backdrop)
// - Transparent 1024x1024 `foreground.png` (Arctic fox scaled to HarmonyOS's
//   centered 768x768 visible mask inside a 1024x1024 layered-icon canvas)
// - `layered_image.json` referencing `$media:background` + `$media:foreground`
// - Full-bleed 1024x1024 single-layer `app_icon.png` / `icon.png` fallback
// - Transparent 256x256 `startIcon.png` for the `#060C25` startup splash window
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import sharp from "sharp"

export const OHOS_LAYERED_ICON_CANVAS = 1024
export const OHOS_LAYERED_ICON_SAFE_BODY = 768
export const OHOS_START_ICON_SIZE = 256

export interface OhosAppIcons {
  background: Buffer
  foreground: Buffer
  singleLayer: Buffer
  startIcon: Buffer
  layeredImageJson: string
}

export async function composeOhosAppIcons(artworkPath: string): Promise<OhosAppIcons> {
  const svg = await readFile(artworkPath, "utf8")
  const unroundedSvg = svg.replace(/(<rect\s+id="backdrop"[^>]*?)\s+rx="[^"]*"/, "$1")
  const backgroundOnlySvg = unroundedSvg.replace(/<g\s+id="fox">[\s\S]*<\/g>/, "")
  const foregroundOnlySvg = svg.replace(/<rect\s+id="backdrop"[^>]*\/>/, "")

  const [background, singleLayer, foxBody, startIcon] = await Promise.all([
    sharp(Buffer.from(backgroundOnlySvg))
      .resize(OHOS_LAYERED_ICON_CANVAS, OHOS_LAYERED_ICON_CANVAS)
      .png()
      .toBuffer(),
    sharp(Buffer.from(unroundedSvg))
      .resize(OHOS_LAYERED_ICON_CANVAS, OHOS_LAYERED_ICON_CANVAS)
      .png()
      .toBuffer(),
    sharp(Buffer.from(foregroundOnlySvg))
      .resize(OHOS_LAYERED_ICON_SAFE_BODY, OHOS_LAYERED_ICON_SAFE_BODY)
      .ensureAlpha()
      .png()
      .toBuffer(),
    sharp(Buffer.from(foregroundOnlySvg))
      .resize(OHOS_START_ICON_SIZE, OHOS_START_ICON_SIZE)
      .ensureAlpha()
      .png()
      .toBuffer(),
  ])

  const foreground = await sharp({
    create: {
      width: OHOS_LAYERED_ICON_CANVAS,
      height: OHOS_LAYERED_ICON_CANVAS,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite([{ input: foxBody, gravity: "centre" }])
    .png()
    .toBuffer()

  const layeredImageJson = `${JSON.stringify(
    {
      "layered-image": {
        background: "$media:background",
        foreground: "$media:foreground",
      },
    },
    null,
    2,
  )}\n`

  return {
    background,
    foreground,
    singleLayer,
    startIcon,
    layeredImageJson,
  }
}

export async function writeOhosProjectIcons(artworkPath: string, ohosRoot: string): Promise<void> {
  const icons = await composeOhosAppIcons(artworkPath)
  const appScopeMedia = resolve(ohosRoot, "AppScope/resources/base/media")
  const entryMedia = resolve(ohosRoot, "entry/src/main/resources/base/media")
  await Promise.all([
    mkdir(appScopeMedia, { recursive: true }),
    mkdir(entryMedia, { recursive: true }),
  ])
  await Promise.all([
    writeFile(resolve(appScopeMedia, "background.png"), icons.background),
    writeFile(resolve(appScopeMedia, "foreground.png"), icons.foreground),
    writeFile(resolve(appScopeMedia, "app_icon.png"), icons.singleLayer),
    writeFile(resolve(appScopeMedia, "layered_image.json"), icons.layeredImageJson),
    writeFile(resolve(entryMedia, "background.png"), icons.background),
    writeFile(resolve(entryMedia, "foreground.png"), icons.foreground),
    writeFile(resolve(entryMedia, "icon.png"), icons.singleLayer),
    writeFile(resolve(entryMedia, "startIcon.png"), icons.startIcon),
    writeFile(resolve(entryMedia, "layered_image.json"), icons.layeredImageJson),
  ])
}
