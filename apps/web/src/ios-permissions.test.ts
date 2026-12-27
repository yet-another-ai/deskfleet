import { readFileSync } from "node:fs"
import { expect, test } from "vitest"

test("the iOS host declares add-only Photos access for WebKit's Save Image action", () => {
  const plist = readFileSync(new URL("../ios/App/App/Info.plist", import.meta.url), "utf8")
  const purpose = plist.match(/<key>NSPhotoLibraryAddUsageDescription<\/key>\s*<string>([^<]*)<\/string>/)?.[1]
  expect(purpose?.trim()).toBeTruthy()
})
