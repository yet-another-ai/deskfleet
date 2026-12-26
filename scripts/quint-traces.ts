import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

// Only spec:replay exports ITF files. Ordinary test runs need no Quint
// installation. The models use one record r with an op for each transition.
export function quintTraces<T extends { op: string }>(model: string): { file: string; steps: T[] }[] {
  const root = process.env.DESKFLEET_QUINT_TRACES
  if (!root) return []
  const directory = join(root, model)
  return readdirSync(directory).filter(file => file.endsWith(".itf.json")).sort().map(file => {
    const { states } = JSON.parse(readFileSync(join(directory, file), "utf8"), (_, value) => {
      if (value?.["#bigint"] === undefined) return value
      const n = Number(value["#bigint"])
      if (!Number.isSafeInteger(n)) throw new Error(`Unsafe integer in ${model}/${file}`)
      return n
    })
    const steps: T[] = states.map((state: { r: T }) => state.r)
    if (steps.length < 2 || steps[0]?.op !== "init" || steps.some(step => typeof step?.op !== "string")) {
      throw new Error(`Invalid Quint trace ${model}/${file}`)
    }
    return { file, steps: steps.slice(1) }
  })
}
