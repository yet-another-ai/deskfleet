import * as acp from "@agentclientprotocol/sdk/unstable"
import { isSecretElicitationField, validateElicitationResponse } from "@deskfleet/protocol/agent-elicitation"
import type { CrossWorkerMatch } from "./follow-up-evidence.ts"

// ACP forms also represent plan approvals and interviews. Only answer a plain,
// single factual question when one attributable report supplies a usable value.
export function answerFactualForm(request: acp.CreateElicitationRequest, matches: CrossWorkerMatch[]): acp.CreateElicitationResponse | undefined {
  if (!acp.CreateElicitationRequest.isForm(request) || request._meta || matches.length !== 1) return
  const fields = Object.entries(request.requestedSchema.properties ?? {})
  if (fields.length !== 1) return
  const [name, field] = fields[0]!
  if (!acp.ElicitationPropertySchema.isString(field) || isSecretElicitationField(field) || field.format) return
  const question = [request.message, name, field.title, field.description].filter(Boolean).join(" ")
  if (/approv|consent|authoriz|permission|password|secret|credential|api key|passphrase|do you|should|would|prefer|choose|shall|product|trade.?off|\b(?:you|your|my|our|desired|proposed|favorite|design|policy|decision|allow|agree|confirm|enable|authorize|token value)\b|同意|授权|审批|密码|密钥|偏好|如何选择|是否允许|还是按/iu.test(question)) return
  if (!/^(?:what (?:caused|was|is|were|are)\b|where (?:was|is|were|are|did)\b|which (?:file|version|revision|commit|field)\b|什么导致|哪个文件|哪个版本|根因是)/iu.test(request.message.trim())) return
  const match = matches[0]!
  if (!match.compatibleObjective) return
  const summary = match.summary.trim()
  if (!summary) return
  const subject = request.message.replace(/\S+#\d+/gu, "").toLowerCase()
  const words = subject.match(/[\p{L}\p{N}_-]{3,}/gu) ?? []
  if (!words.some(word => !["what", "which", "where", "caused", "was", "were", "are", "the", "file", "version", "revision", "commit", "field"].includes(word) && summary.toLowerCase().includes(word))) return
  let answer = summary
  const choices = field.enum ?? field.oneOf?.map(option => option.const)
  if (choices) {
    const found = choices.filter(value => value.trim() && summary.includes(value))
    if (found.length !== 1) return
    answer = found[0]!
  }
  try {
    return validateElicitationResponse(request, { action: "accept", content: { [name]: answer } })
  } catch {
    return
  }
}
