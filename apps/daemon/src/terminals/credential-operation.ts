import { credentialOperationLabel } from "@deskfleet/protocol/agent-credential"
import { basename, win32 } from "node:path"

/** The registered launch command supplies the identity independently of the prompt text. */
export function credentialProgramName(command = ""): string {
  const name = (win32.isAbsolute(command) ? win32.basename(command) : basename(command)).replace(/\.(?:exe|cmd|bat)$/iu, "")
  return name || "unknown"
}

/** Keep the program and as many complete command words as fit in the notification. */
export function credentialOperation(command: string, args: readonly string[]): string {
  return credentialOperationLabel([credentialProgramName(command), ...args].join(" "))
}
