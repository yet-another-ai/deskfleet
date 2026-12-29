import { randomInt } from "node:crypto"
import { readFileSync, readdirSync } from "node:fs"
import { spawnSync } from "node:child_process"

/** Quint models in `specs/`, in a stable order. Other files in that directory are ignored. */
export function quintFiles(names: readonly string[]): string[] {
  return names.filter(name => name.endsWith(".qnt")).sort()
}

/** Names of `run` definitions. Quint's default test filter only selects names ending in `Test`. */
export function runNames(source: string): string[] {
  return [...source.matchAll(/^\s*run\s+([A-Za-z_][A-Za-z0-9_]*)\s*=/gmu)].map(match => match[1] ?? "")
}

/** State predicates checked after each sampled transition, including initialization. */
export function invariantNames(source: string): string[] {
  return [...source.matchAll(/^\s*val\s+(inv_[A-Za-z0-9_]+)\s*(?::\s*bool\s*)?=/gmu)].map(match => match[1] ?? "")
}

// Six transitions cover the short lifecycles. Longer bounds include the
// retry, replacement or rollback that completes the regression witness.
const verificationBounds: Record<string, number> = {
  "client_message_channel.qnt": 8,
  "client_session_history.qnt": 7,
  "client_viewer_replacement.qnt": 11,
  "daemon_credential_grace.qnt": 8,
  "daemon_mcp_conflict_guard.qnt": 8,
  "daemon_mcp_session_lifecycle.qnt": 8,
  "daemon_terminal_attachment.qnt": 9,
  "daemon_turn_dispatch.qnt": 8,
  "daemon_worker_reply_style.qnt": 12,
  "native_emulator_lifecycle.qnt": 8,
  "native_service_update.qnt": 9,
  "native_viewer_input.qnt": 8,
  "offer_revocation.qnt": 9,
  "peer_creation_failure.qnt": 4,
  "recovery_admission.qnt": 10,
  "revocation_cleanup.qnt": 11,
  "rpc_replacement.qnt": 10,
  "server_remote_discovery.qnt": 8,
  "server_team_objective.qnt": 10,
}

function run(args: string[]): number {
  const result = spawnSync("quint", args, { stdio: "inherit" })
  if (result.error) console.error(result.error.message)
  return result.status ?? 1
}

if (import.meta.main) {
  const files = quintFiles(readdirSync("specs"))
  if (files.length === 0) {
    console.error("specs/ contains no Quint model")
    process.exit(1)
  }
  const seed = process.env.QUINT_SEED ?? String(randomInt(2, 0x7fffffff))
  if (!/^[1-9]\d*$/.test(seed)) throw new Error("Expected a positive decimal QUINT_SEED")
  const seeds = [...new Set(["1", seed])]
  let status = 0
  for (const name of files) {
    const file = `specs/${name}`
    const source = readFileSync(file, "utf8")
    const names = runNames(source)
    const invariants = invariantNames(source)
    if (names.length === 0) {
      console.error(`${file} contains no run`)
      process.exit(1)
    }
    if (invariants.length === 0) {
      console.error(`${file} contains no inv_* state predicate`)
      process.exit(1)
    }
    if (process.argv.includes("--verify")) {
      const bound = verificationBounds[name] ?? 6
      console.log(`Verifying ${file} to ${bound} steps`)
      // Both recovery clients have identical transitions. Keep all shared
      // route changes in the symbolic projection described in the model.
      const step = name === "recovery_admission.qnt" ? ["--step", "verify_step"] : []
      status = run(["verify", file, "--max-steps", String(bound), ...step, "--invariants", ...invariants])
      if (status !== 0) process.exit(status)
      continue
    }
    status = run(["typecheck", file])
    if (status !== 0) process.exit(status)
    status = run(["test", file, "--backend", "typescript", "--max-samples", "200", "--seed", "1", "--match", `^(?:${names.join("|")})$`])
    if (status !== 0) process.exit(status)
    for (const sample of seeds) {
      console.log(`Simulating ${file} --seed ${sample}`)
      status = run(["run", file, "--backend", "typescript", "--max-samples", "200", "--max-steps", "20", "--seed", sample, "--verbosity", "1", "--invariants", ...invariants])
      if (status !== 0) {
        console.error(`Reproduce ${file} with QUINT_SEED=${sample} mise run spec:test`)
        process.exit(status)
      }
    }
  }
}
