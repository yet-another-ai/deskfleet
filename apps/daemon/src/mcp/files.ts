import { FileTransferManager } from "@deskfleet/client/file-transfers"
import type { FileTarget, FileTransfer } from "@deskfleet/client/files"
import { z } from "zod"
import type { RemoteMcpOperation } from "@deskfleet/protocol/generated/central-control"
import type { FileCallOptions, FileEndpoint, FileMethod, FileMethods, FileReply } from "@deskfleet/protocol/files"
import { fileError } from "../files/paths.ts"
import { FilesService } from "../files/service.ts"

export type RemoteFileAccess = "read" | "write"
export type RemoteFileEndpoints = (machineId: string, access: RemoteFileAccess) => FileEndpoint | Promise<FileEndpoint>

const READ_METHODS = new Set<FileMethod>(["list", "stat", "openRead", "read", "closeRead"])
const WRITE_METHODS = new Set<FileMethod>(["begin", "mkdir", "write", "finish", "commit", "abort"])
const nonEmpty = z.string().refine(v => v.trim().length > 0)

export type RemoteMcpCaller = (operation: RemoteMcpOperation, args: Record<string, unknown>) => Promise<unknown>

/** Serializes file protocol steps over authenticated remote MCP calls so write offsets stay ordered. */
export class RemoteMcpFileEndpoint implements FileEndpoint {
  readonly #remote: RemoteMcpCaller
  #running: Promise<unknown> = Promise.resolve()
  #closed = false

  constructor(remote: RemoteMcpCaller) { this.#remote = remote }

  call<M extends FileMethod>(method: M, params: FileMethods[M]["params"], data?: Uint8Array, options?: FileCallOptions): Promise<FileReply<FileMethods[M]["result"]>> {
    if (this.#closed) return Promise.reject(fileError("File connection is closed", "closed"))
    const next = this.#running.then(async () => {
      if (this.#closed) throw fileError("File connection is closed", "closed")
      options?.signal?.throwIfAborted()
      const operation: RemoteMcpOperation = READ_METHODS.has(method) ? "filesRead"
        : WRITE_METHODS.has(method) ? "filesWrite"
          : (() => { throw fileError("Unsupported remote file method", "invalid") })()
      const response = await this.#remote(operation, {
        method, params, ...(data ? { data: Buffer.from(data).toString("base64") } : {}),
      }) as { value: FileMethods[M]["result"]; data?: string }
      return {
        value: response.value,
        ...(typeof response.data === "string" ? { data: new Uint8Array(Buffer.from(response.data, "base64")) } : {}),
      }
    })
    this.#running = next.catch(() => {})
    return next as Promise<FileReply<FileMethods[M]["result"]>>
  }

  async close(): Promise<void> { this.#closed = true; await this.#running }
}

export async function dispatchRemoteFiles(params: Record<string, unknown>, remote: RemoteMcpCaller): Promise<unknown> {
  const { operation, path } = z.strictObject({
    operation: z.enum(["list", "stat"]).default("list"),
    path: nonEmpty.optional(),
  }).parse(params)
  if (operation === "stat" && !path) throw new Error("File path is required")
  const endpoint = new RemoteMcpFileEndpoint(remote)
  try {
    return (await (operation === "stat" ? endpoint.call("stat", { path: path! }) : endpoint.call("list", path ? { path } : {}))).value
  } finally {
    await endpoint.close()
  }
}

const transfer = z.strictObject({
  sourcePath: nonEmpty,
  destinationDirectory: nonEmpty,
  conflict: z.enum(["ask", "replace", "rename", "skip"]).default("ask"),
})
const singleRemote = transfer.extend({ machineId: nonEmpty })
const twoRemotes = transfer.extend({ sourceMachineId: nonEmpty, destinationMachineId: nonEmpty })

// The manager's endpoint cache is private to one call. Both endpoints use the
// same authenticated registration, which fixes the Team on every relay request.
const machine = (machineId: string): FileTarget => ({ kind: "machine", teamId: "mcp", machineId })

export async function dispatchRemoteFileTransfer(
  operation: "fileUpload" | "fileDownload" | "fileCopy", params: Record<string, unknown>,
  forMachine: RemoteFileEndpoints, signal?: AbortSignal,
) {
  signal?.throwIfAborted()
  const input = operation === "fileCopy" ? twoRemotes.parse(params) : singleRemote.parse(params)
  const { sourcePath, destinationDirectory, conflict } = input
  let source: FileTarget, destination: FileTarget
  if ("machineId" in input) {
    source = operation === "fileUpload" ? { kind: "local" } : machine(input.machineId)
    destination = operation === "fileDownload" ? { kind: "local" } : machine(input.machineId)
  } else {
    if (input.sourceMachineId === input.destinationMachineId) throw new Error("Choose two different remote machines")
    source = machine(input.sourceMachineId)
    destination = machine(input.destinationMachineId)
  }
  const manager = new FileTransferManager({
    endpoint: async target => {
      if (target.kind === "local") return new FilesService()
      const access: RemoteFileAccess = destination.kind === "machine" && destination.machineId === target.machineId ? "write" : "read"
      return forMachine(target.machineId, access)
    },
    chooseLocalDirectory: async () => null,
  })
  try {
    const settled = new Promise<FileTransfer>(resolve => {
      const off = manager.onChanged(([job]) => {
        if (job && !["queued", "preparing", "transferring"].includes(job.state)) { off(); resolve(job) }
      })
    })
    const id = await manager.enqueue({
      source: { target: source, path: sourcePath },
      destination: { target: destination, path: destinationDirectory },
      conflict,
    })
    let cancelling: Promise<boolean> | undefined
    const cancel = () => { cancelling = manager.cancelBeforeCommit(id) }
    if (signal?.aborted) cancel()
    else signal?.addEventListener("abort", cancel, { once: true })
    const job = await settled
    signal?.removeEventListener("abort", cancel)
    // Wait for cancellation cleanup. Once commit starts the receiver's actual
    // result wins, even if the lease ends while its reply is in flight.
    if (await cancelling) signal?.throwIfAborted()
    if (job.state !== "completed" && job.state !== "cancelled") throw new Error(job.error ?? "File transfer failed")
    return {
      name: job.name,
      kind: job.kind,
      ...("sourceMachineId" in input && { sourceMachineId: input.sourceMachineId, destinationMachineId: input.destinationMachineId }),
      sourcePath: job.source.path,
      destinationDirectory: job.destination.path,
      ...(job.destinationPath !== undefined && { destinationPath: job.destinationPath }),
      transferredBytes: job.transferredBytes,
      totalBytes: job.totalBytes ?? job.transferredBytes,
      skipped: job.state === "cancelled",
    }
  } finally {
    await manager.close()
  }
}
