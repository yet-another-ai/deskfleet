import * as acp from "@agentclientprotocol/sdk/unstable"
import { isSecretElicitationField, validateElicitationResponse } from "@deskfleet/protocol/agent-elicitation"
import type { CrossWorkerMatch } from "./follow-up-evidence.ts"

const decision = /approv|consent|authoriz|permission|password|secret|credential|api key|passphrase|do you|should|would|prefer|choose|shall|trade.?off|\b(?:you|your|my|our|desired|proposed|recommended|best|better|optimal|favorite|design|policy|decision|allow|agree|confirm|enable|select|token value)\b|同意|授权|审批|密码|密钥|偏好|建议|最好|最优|如何选择|是否允许|还是按/iu
const uncertain = /\b(?:may|might|could|possibly|probably|suspect(?:ed)?|unconfirmed|unknown|unclear|not|unverified)\b|可能|疑似|未确认|不确定/iu

/** Return only a single recorded observation answering this field. Ambiguous
 * wording or evidence leaves the provider's original question with its owner. */
function factualValue(question: string, summary: string): string | undefined {
  const words = question.trim().replace(/[?？]$/u, "").replace(/\s+(?:on|in)\s+[\w.-]+\/[\w.-]+#\d+$/iu, "")
  const cause = /^(?:what caused (?:the )?(.+)|什么导致(?:了)?(.+)|(.+)的根因是什么)$/iu.exec(words)
  if (cause) {
    const subject = (cause[1] ?? cause[2] ?? cause[3])!.toLowerCase()
    const sentences = summary.split(/(?<=[.!?。！？])\s+|\n+/u).map(line => line.trim())
    const hits = sentences.filter(line => line.toLowerCase().includes(subject) && !uncertain.test(line) &&
      /\b(?:caused by|root cause|due to|happens in|fails in|originates in)\b|(?:根因|原因)(?:是|为)|由.+导致/u.test(line.toLowerCase()))
    return hits.length === 1 ? hits[0] : undefined
  }
  const typed = /^(?:what (?:is|was) the (?:recorded |verified |tested |observed )?([\w ./-]+? (?:path|revision|commit|version|digest|checksum))|(?:已记录的|已验证的)?([\p{L}\p{N}_./ -]+(?:路径|修订号|版本|校验和))是什么)$/iu.exec(words)
  if (!typed) return
  const label = (typed[1] ?? typed[2])!.trim().toLowerCase()
  const values = new Set<string>()
  for (const line of summary.split(/\n/u)) {
    const fact = /^\s*(?:[-*]\s*)?([^:=：]+?)\s*[:=：]\s*`?([\w./@:+-]+)`?\s*$/u.exec(line)
    if (fact && fact[1]!.trim().toLowerCase() === label && !uncertain.test(fact[2]!)) values.add(fact[2]!)
  }
  return values.size === 1 ? values.values().next().value : undefined
}

export function answerFactualForm(request: acp.CreateElicitationRequest, matches: CrossWorkerMatch[]): acp.CreateElicitationResponse | undefined {
  if (!acp.CreateElicitationRequest.isForm(request) || request._meta || matches.length !== 1) return
  const fields = Object.entries(request.requestedSchema.properties ?? {})
  if (fields.length !== 1) return
  const [name, field] = fields[0]!
  if (!acp.ElicitationPropertySchema.isString(field) || field._meta || isSecretElicitationField(field) || field.format) return
  if (decision.test([request.message, name, field.title, field.description].filter(Boolean).join(" "))) return
  const match = matches[0]!
  if (!match.compatibleObjective) return
  const answer = factualValue(request.message, match.summary)
  if (!answer) return
  const choices = field.enum ?? field.oneOf?.map(option => option.const)
  if (choices && !choices.includes(answer)) return
  try {
    return validateElicitationResponse(request, { action: "accept", content: { [name]: answer } })
  } catch {
    return
  }
}
