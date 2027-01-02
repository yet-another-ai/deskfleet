// The build tools run natively on Linux or Apple Silicon when cross-packaging macOS.
export const buildPlatform = process.env.DESKFLEET_BUILD_PLATFORM?.trim() ?? ""
export const macArm64 = buildPlatform === "macos-arm64"
export const macIntel = buildPlatform === "macos-x64"
export const macTargetName: "macos-arm64" | "macos-x64" | undefined =
  macArm64 ? "macos-arm64" : macIntel ? "macos-x64" : undefined
export const macCross = macTargetName !== undefined && process.platform !== "darwin"
export const macTarget = macTargetName !== undefined || process.platform === "darwin"
export const desktopArch = macIntel ? "x64" : macArm64 ? "arm64" : process.arch
export const macRustTarget: "aarch64-apple-darwin" | "x86_64-apple-darwin" | undefined =
  macArm64 ? "aarch64-apple-darwin" : macIntel ? "x86_64-apple-darwin" : undefined
