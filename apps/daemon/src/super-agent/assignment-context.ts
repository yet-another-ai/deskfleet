/** Preserve the user's exact wording and reject invented common authority. */
export function validateSharedConstraints(value: unknown, userText: string): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 32) throw new Error("Invalid shared constraints")
  const result = new Set<string>()
  for (const constraint of value) {
    if (typeof constraint !== "string" || !constraint.trim() || !userText.includes(constraint)) {
      throw new Error("Each shared constraint must be an exact quote from the user request")
    }
    result.add(constraint)
  }
  return [...result]
}

export function assignmentConstraintsPrompt(sharedConstraints: readonly string[], criteriaVersion: number): string {
  return [`Acceptance revision: ${criteriaVersion}`,
    ...(sharedConstraints.length ? ["Shared user constraints:", ...sharedConstraints] : []),
    "Report your conclusion, the artifact or revision inspected, supporting evidence, and any unresolved question.",
  ].join("\n")
}
