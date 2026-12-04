import { z } from "zod"
import { turnSteering, type AgentCommand, type AgentElicitation, type AgentEvent, type AgentInput, type AgentSnapshot, type AgentTurn } from "@deskfleet/protocol/agent"
import { isSuperAgentAnswerableForm } from "@deskfleet/protocol/agent-elicitation"
import type { RemoteMcpRequest } from "@deskfleet/protocol/generated/central-control"
import { classifyJournalReadError, inspectTurnOwnership, readTurnAssistantOutput } from "../super-agent/follow-up-evidence.ts"
import { assignmentStopped, delegationOperationId } from "./delegation.ts"
import type { AgentJournal } from "../agent/store.ts"

const delegation = z.object({
  requestId: z.uuid(), submitOperationId: z.uuid(),
  source: z.object({ sessionId: z.string().min(1), teamId: z.string().optional(), machineId: z.string().optional(), kind: z.literal("superAgent").optional() }),
})
const receiptMeta = z.object({ exchangeId: z.string() })
const isTerminal = (turn: AgentTurn) => ["completed", "interrupted", "cancelled", "failed"].includes(turn.state)

export async function trustedDelegation(journal: Pick<AgentJournal, "command">, input: AgentInput) {
  if (input.author.kind !== "user" || !input.author.userId || !input.author.deviceId ||
    (input.author.via !== "mcp" && input.author.via !== "super_agent_mcp")) return
  const parsed = delegation.safeParse(input.content[0]?._meta?.["deskfleet/delegation"])
  if (!parsed.success) return
  const expected = delegationOperationId(parsed.data.source, input.author, parsed.data.requestId, "submit")
  if (expected !== parsed.data.submitOperationId) return
  const command = await journal.command(parsed.data.submitOperationId)
  if (command?.method !== "_deskfleet/input/submit" || command.sessionId !== input.sessionId ||
    command.id !== input.submissionCommandId || !command.isCanonical || command.actor.via !== input.author.via ||
    command.actor.userId !== input.author.userId || command.actor.deviceId !== input.author.deviceId ||
    command.operationId !== parsed.data.submitOperationId) return
  return parsed.data
}

export async function delegatedInput(journal: Pick<AgentJournal, "command">, snapshot: AgentSnapshot, input: AgentInput) {
  const direct = await trustedDelegation(journal, input)
  if (direct) return { input, meta: direct }
  const follow = z.object({ continueInputId: z.string() }).safeParse(input.content[0]?._meta?.["deskfleet/sessionExchange"])
  const marker = receiptMeta.safeParse(input.content[0]?._meta?.["deskfleet/sessionExchange"])
  if (!follow.success || !marker.success || (input.author.via !== "mcp" && input.author.via !== "super_agent_mcp")) return
  const receiptId = delegationOperationId({ sessionId: input.sessionId }, input.author, marker.data.exchangeId, "exchange")
  const receipt = await journal.command(receiptId)
  if (!receipt?.isCanonical || receipt.method !== "_deskfleet/input/submit" || receipt.id !== input.submissionCommandId ||
    receipt.actor.via !== input.author.via || receipt.sessionId !== input.sessionId || receipt.actor.userId !== input.author.userId) return
  const original = snapshot.inputs.find(candidate => candidate.id === follow.data.continueInputId && candidate.author.userId === input.author.userId)
  if (!original) return
  const meta = await trustedDelegation(journal, original)
  if (meta) return { input: original, meta }
}

/** Only the coordinator that owns the active worker turn may act on its form. */
export async function assignedQuestion(journal: Pick<AgentJournal, "command">, snapshot: AgentSnapshot, row: AgentElicitation, actorUserId: string) {
  if (row.state !== "pending" || snapshot.session.archiveState !== "active" || snapshot.session.lifecycle !== "ready" ||
      !isSuperAgentAnswerableForm(row.request)) return
  const turn = snapshot.turns.find(t => t.id === row.turnId && t.runGeneration === row.runGeneration && (t.state === "running" || t.state === "starting"))
  if (!turn || turnSteering(snapshot.inputs, turn.id) || !inspectTurnOwnership(snapshot, turn.id, actorUserId).readable) return
  const initial = snapshot.inputs.find(i => i.id === turn.initialInputId)
  if (!initial) return
  const origin = await delegatedInput(journal, snapshot, initial)
  if (origin?.meta.source.kind !== "superAgent" || origin.input.author.via !== "super_agent_mcp" ||
      await assignmentStopped(journal, origin.meta.source, origin.input.author, origin.meta.requestId)) return
  return origin
}

/** A later queued reply to this same assignment has its own provider turn. Only
 * the worker turn that has consumed the latest addressed answer can conclude it. */
async function hasLaterAnswer(journal: AgentJournal, snapshot: AgentSnapshot, input: AgentInput, originalId: string) {
  for (const other of snapshot.inputs) {
    if (other.author.userId !== input.author.userId || other.state === "withdrawn" || other.state === "failed" ||
        BigInt(other.acceptedSeq) <= BigInt(input.acceptedSeq)) continue
    const context = other.content[0]?._meta?.["deskfleet/sessionExchange"] as { continueInputId?: unknown } | undefined
    if (context?.continueInputId !== originalId) continue
    if ((await delegatedInput(journal, snapshot, other))?.input.id === originalId) return true
  }
  return false
}

/** Prove which delegation owns this turn. Questions can be asked mid-turn;
 * result delivery needs a terminal turn, including one continued by a peer answer. */
export async function verifyResult(journal: AgentJournal, snapshot: AgentSnapshot, actorId: string,
  source: { sessionId: string; machineId?: string; teamId?: string }, local: boolean,
  proof: { requestId: string; inputId: string; turnId: string; question?: boolean; elicitationId?: string; answerReceiptId?: string | null }) {
  const matchesSource = (address: typeof source) => address.sessionId === source.sessionId &&
    (local && !address.teamId || address.teamId === source.teamId && address.machineId === source.machineId)
  if (proof.elicitationId) {
    const row = snapshot.elicitations.find(e => e.id === proof.elicitationId && e.turnId === proof.turnId)
    const origin = row && await assignedQuestion(journal, snapshot, row, actorId)
    return !!origin && origin.input.id === proof.inputId && origin.meta.requestId === proof.requestId && matchesSource(origin.meta.source)
  }
  const turn = snapshot.turns.find(candidate => candidate.id === proof.turnId && (proof.question || isTerminal(candidate)))
  if (!turn) return false
  for (const input of snapshot.inputs) {
    if (input.turnId !== turn.id || input.author.userId !== actorId) continue
    const origin = await delegatedInput(journal, snapshot, input)
    if (origin?.input.id !== proof.inputId || origin.meta.requestId !== proof.requestId) continue
    if (!proof.question && await hasLaterAnswer(journal, snapshot, input, origin.input.id)) continue
    if (proof.answerReceiptId) {
      const receipt = receiptMeta.safeParse(input.content[0]?._meta?.["deskfleet/sessionExchange"])
      if (input.id === origin.input.id || !receipt.success || receipt.data.exchangeId !== proof.answerReceiptId) continue
    }
    if (matchesSource(origin.meta.source)) return true
  }
  return false
}

export async function waitingAssignment(journal: AgentJournal, sessionId: string, userId: string) {
  const snapshot = await journal.read(sessionId)
  const turn = snapshot.turns.find(t => !isTerminal(t))
  const input = snapshot.inputs.find(i => i.id === turn?.initialInputId && i.author.userId === userId)
  if (!turn || !input) return
  const delegate = await delegatedInput(journal, snapshot, input)
  return {
    inputId: delegate?.input.id ?? input.id, turnId: turn.id,
    ...(delegate ? { assignmentId: delegate.meta.requestId, origin: delegate.meta.source } : {}),
  }
}

/** The registration's journal is the durable outbox. A completion can precede the
 * remote create receipt. Recovery finds the same input and retries its stable reply. */
export class SessionResultDelivery {
  readonly #journal: AgentJournal
  readonly #remote: (request: RemoteMcpRequest) => Promise<unknown>
  readonly #dirty = new Set<string>()
  readonly #retry = new Set<string>()
  readonly #unsubscribe: () => void
  #running?: Promise<void>
  #timer?: ReturnType<typeof setTimeout>
  #closed = false

  constructor(journal: AgentJournal, remote: (request: RemoteMcpRequest) => Promise<unknown>) {
    this.#journal = journal
    this.#remote = remote
    this.#unsubscribe = journal.onEvent(event => this.#event(event))
  }
  async recover(): Promise<void> {
    for (const session of await this.#journal.list()) if (session.lastCompletedSeq) this.#dirty.add(session.id)
    for (const id of await this.#journal.recoveryIds()) this.#dirty.add(id)
    this.#start()
  }
  #event(event: AgentEvent) {
    if (!(event.kind === "turn" && isTerminal(event.payload as AgentTurn)) &&
        !(event.kind === "elicitation" && (event.payload as AgentElicitation).state === "pending")) return
    this.#dirty.add(event.sessionId)
    this.#start()
  }
  #start() {
    if (this.#closed || this.#running) return
    this.#running = this.#drain().finally(() => {
      this.#running = undefined
      if (this.#dirty.size) this.#start()
      if (!this.#closed && this.#retry.size && !this.#timer) {
        this.#timer = setTimeout(() => {
          this.#timer = undefined
          for (const id of this.#retry) this.#dirty.add(id)
          this.#retry.clear()
          this.#start()
        }, 30_000)
        this.#timer.unref()
      }
    })
  }
  async #drain() {
    while (!this.#closed && this.#dirty.size) {
      const id = this.#dirty.values().next().value!
      this.#dirty.delete(id)
      let snapshot: AgentSnapshot
      try {
        snapshot = await this.#journal.read(id)
      } catch (error) {
        if (classifyJournalReadError(error) === "transient") this.#retry.add(id)
        continue
      }
      for (const input of snapshot.inputs) {
        if (this.#closed) return
        try { await this.#report(snapshot, input) } catch { this.#retry.add(id) }
      }
    }
  }
  async #report(snapshot: AgentSnapshot, input: AgentInput) {
    if (!input.turnId) return
    const turn = snapshot.turns.find(item => item.id === input.turnId)
    if (!turn) return
    if (!isTerminal(turn)) {
      if (input.id !== turn.initialInputId || !input.author.userId) return
      for (const row of snapshot.elicitations.filter(e => e.turnId === turn.id && e.state === "pending")) {
        const original = await assignedQuestion(this.#journal, snapshot, row, input.author.userId)
        if (!original) continue
        const receiptId = delegationOperationId(original.meta.source, input.author, original.meta.requestId, `elicitation:${row.id}`)
        if ((await this.#journal.command(receiptId))?.status === "completed") continue
        await this.#deliver(input, original, receiptId, { elicitationId: row.id })
      }
      return
    }
    const original = await delegatedInput(this.#journal, snapshot, input)
    if (!original || await hasLaterAnswer(this.#journal, snapshot, input, original.input.id)) return
    const meta = original.meta
    const actor = input.author
    const receiptId = delegationOperationId(meta.source, actor, meta.requestId, `result:${input.id}:${turn.id}`)
    if ((await this.#journal.command(receiptId))?.status === "completed") return
    const output = inspectTurnOwnership(snapshot, turn.id, actor.userId!).readable
      ? await readTurnAssistantOutput(this.#journal, snapshot, turn.id, {
        requireTerminal: true, maxPages: Number.POSITIVE_INFINITY,
      }) : undefined
    if (output && !output.complete) throw new Error("The delegated turn journal is incomplete")
    const fallback = `Worker turn ${turn.state}. Inspect Session ${input.sessionId}, turn ${turn.id} for the recorded evidence.`
    const finalText = output?.complete && output.outputSource &&
      ["final_answer", "untagged_tail", "untagged"].includes(output.outputSource) ? output.text : ""
    const turnState = turn.state === "completed" && !finalText ? "unverified" : turn.state
    const history = output?.outputTruncated ? { afterSeq: output.startAfterSeq, throughSeq: output.lastReadSeq } : undefined
    const result = history && finalText
      ? `Full report in Session ${input.sessionId}, turn ${turn.id}. Page Session history from afterSeq ${history.afterSeq} through ${history.throughSeq}. Report ending:\n\n${finalText}`
      : finalText || (output && turn.error) || fallback
    const continuation = input.id !== original.input.id && receiptMeta.safeParse(input.content[0]?._meta?.["deskfleet/sessionExchange"])
    await this.#deliver(input, original, receiptId, {
      completedInputId: input.id, turnState, result, ...(history && { history }),
      ...(continuation && continuation.success && { answerReceiptId: continuation.data.exchangeId }),
    })
  }
  async #deliver(input: AgentInput, original: NonNullable<Awaited<ReturnType<typeof delegatedInput>>>, receiptId: string, args: Record<string, unknown>) {
    const { meta } = original
    const actor = input.author
    let localDispatch: AgentCommand["params"] | undefined
    if (!meta.source.teamId) {
      const dispatchId = delegationOperationId(meta.source, actor, meta.requestId, "dispatch")
      const dispatch = await this.#journal.command(dispatchId)
      if (dispatch?.isCanonical && dispatch.method === "_deskfleet/mcp/dispatch" &&
          dispatch.sessionId === meta.source.sessionId && dispatch.actor.userId === actor.userId) {
        localDispatch = dispatch.params
      }
    }
    const remoteReceipt = await this.#remote({
      sessionId: input.sessionId, userId: actor.userId!, deviceId: actor.deviceId!, operation: "sessionResult",
      arguments: {
        owner: meta.source, requestId: meta.requestId, inputId: original.input.id, turnId: input.turnId,
        ...(localDispatch && { localDispatch }),
        ...args,
      },
    })
    const command: AgentCommand = {
      id: await this.#journal.id(), operationId: receiptId, method: "_deskfleet/mcp/result", sessionId: input.sessionId, actor,
      params: { requestId: meta.requestId, inputId: input.id, turnId: input.turnId, ...(typeof args.elicitationId === "string" && { elicitationId: args.elicitationId }) },
      isCanonical: true, status: "completed",
      receivedAt: new Date().toISOString(), completedAt: new Date().toISOString(), result: remoteReceipt,
    }
    await this.#journal.saveCommand(command)
  }
  close(): Promise<void> | undefined {
    this.#closed = true
    this.#unsubscribe()
    clearTimeout(this.#timer)
    return this.#running
  }
}
