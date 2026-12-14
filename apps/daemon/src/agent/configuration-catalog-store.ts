import { createHash, randomUUID } from "node:crypto"
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { agentConfiguration, type AgentConfigurationMatrix } from "@deskfleet/protocol/agent-configuration"
import { z } from "zod"

const maxContexts = 128
const maxModels = 64
const maxBytes = 512 * 1024

// Disk is a narrow projection of the ACP wire format. Strip extension fields
// (including _meta at every level) and never serialize the incoming matrix.
const id = z.string().min(1).max(256).refine(value => !value.includes("\0"))
const label = z.object({ name: z.string(), description: z.string().nullish() })
const choices = z.array(label.extend({ value: id }))
const group = z.object({ group: id, name: z.string(), options: choices })
const base = label.extend({ id, category: z.string().nullish() })
const option = z.discriminatedUnion("type", [
  base.extend({ type: z.literal("boolean"), currentValue: z.boolean() }),
  base.extend({ type: z.literal("select"), currentValue: z.union([id, z.literal("")]), options: z.union([choices, z.array(group)]) }),
])
const root = z.object({
  provider: z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u), name: z.string() }),
  promptCapabilities: z.object({ image: z.boolean().optional(), embeddedContext: z.boolean().optional() }).optional(),
  configOptions: z.array(option).max(256).refine(items => new Set(items.map(item => item.id)).size === items.length),
})
// A null slot reuses the default model selector with the confirmed new value.
// Other controls (especially reasoning effort) can depend on that model.
const catalog = root.extend({
  models: z.array(z.object({ model: id, options: z.array(option.nullable()).max(256) })).max(maxModels),
})

function encode(matrix: AgentConfigurationMatrix): string | undefined {
  const initial = root.parse(matrix.configurations[0])
  const models = agentConfiguration(initial.configOptions).models
  if (!models?.options.length) return undefined
  const selector = initial.configOptions.find(item => item.id === models.id)
  if (selector?.type !== "select") return undefined
  const encoded = JSON.stringify(selector)
  const entries: z.infer<typeof catalog>["models"] = []
  for (const { from, to, selection } of matrix.transitions) {
    if (entries.length === maxModels) break
    const model = selection.model
    if (from !== 0 || !model || Object.keys(selection).length !== 1 || !models.options.some(item => item.id === model)) continue
    const target = matrix.configurations[to]
    if (target?.provider.id !== initial.provider.id || target.models?.currentValue !== model || model === models.currentValue) continue
    const options = root.parse(target).configOptions.map(item =>
      item.id === models.id && JSON.stringify({ ...item, currentValue: selector.currentValue }) === encoded ? null : item)
    entries.push({ model, options })
  }
  return JSON.stringify({ ...initial, models: entries })
}

function decode(text: string): AgentConfigurationMatrix | undefined {
  const { configOptions, provider, promptCapabilities, models } = catalog.parse(JSON.parse(text))
  const initial = agentConfiguration(configOptions, provider, promptCapabilities)
  const selector = configOptions.find(item => item.id === initial.models?.id)
  if (!initial.models?.options.length || selector?.type !== "select") return undefined
  const result: AgentConfigurationMatrix = { configurations: [initial], transitions: [], complete: false }
  const seen = new Set([selector.currentValue])
  for (const { model, options } of models) {
    if (seen.has(model) || !initial.models.options.some(item => item.id === model)) return undefined
    seen.add(model)
    const restored = options.map(item => item ?? { ...selector, currentValue: model })
    const target = agentConfiguration(restored, provider, promptCapabilities)
    if (target.models?.currentValue !== model || new Set(restored.map(item => item.id)).size !== restored.length) return undefined
    result.transitions.push({ from: 0, selection: { model }, to: result.configurations.length })
    result.configurations.push(target)
  }
  return result
}

/** One writer per registration. Cache failures must never block live discovery. */
export class AgentConfigurationCatalogStore {
  readonly #directory: string
  #queue: Promise<void> = Promise.resolve()

  constructor(directory: string) {
    this.#directory = join(directory, "agent-configuration-cache")
  }

  #path(key: string): string {
    // The launch identity can contain environment values and credentials.
    return join(this.#directory, createHash("sha256").update(key).digest("hex") + ".json")
  }

  #run<T>(work: () => Promise<T>): Promise<T | undefined> {
    const operation = this.#queue.then(work).catch(() => undefined)
    this.#queue = operation.then(() => {})
    return operation
  }

  read(key: string): Promise<AgentConfigurationMatrix | undefined> {
    const path = this.#path(key)
    return this.#run(async () => {
      const file = await lstat(path)
      if (!file.isFile() || file.size > maxBytes) return undefined
      return decode(await readFile(path, "utf8"))
    })
  }

  save(key: string, matrix: AgentConfigurationMatrix): Promise<void> {
    const path = this.#path(key)
    // Capture the projection before the background traversal changes the matrix.
    let data: string | undefined
    try { data = encode(matrix) } catch { /* malformed provider response */ }
    return this.#run(async () => {
      if (!data || Buffer.byteLength(data) > maxBytes) return rm(path, { force: true })
      await mkdir(this.#directory, { recursive: true, mode: 0o700 })
      const temporary = `${path}.${randomUUID()}.tmp`
      try {
        await writeFile(temporary, data, { flag: "wx", mode: 0o600 })
        await rename(temporary, path)
      } finally { await rm(temporary, { force: true }) }

      const files = await this.#files()
      if (files.length <= maxContexts) return
      const others = await Promise.all(files.filter(file => file !== path).map(async file => ({ file, time: (await lstat(file)).mtimeMs })))
      // Evict a small batch to amortize metadata reads for large registrations.
      const oldest = others.sort((a, b) => a.time - b.time).slice(0, files.length - maxContexts + 8)
      await Promise.allSettled(oldest.map(({ file }) => rm(file, { force: true })))
    })
  }

  async #files(): Promise<string[]> {
    const names = await readdir(this.#directory)
    return names.filter(name => /^[0-9a-f]{64}\.json$/u.test(name)).map(name => join(this.#directory, name))
  }

  clear(): Promise<void> {
    return this.#run(async () => {
      await Promise.allSettled((await this.#files()).map(file => rm(file, { force: true })))
    })
  }

  close(): Promise<void> { return this.#queue }
}
