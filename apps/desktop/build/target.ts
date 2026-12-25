// The build tools keep running natively on Apple Silicon when packaging Intel.
export const macIntel = process.env.DESKFLEET_BUILD_PLATFORM === "macos-x64"
export const desktopArch = macIntel ? "x64" : process.arch
