import { defineEval } from "eve/evals"
import { discovery, target } from "./fixtures.ts"

export default defineEval({
  async test(t) {
    const session = await t.session({ stubs: [discovery, {
      id: "plan", tool: "delegate_with_review", outcome: { response: {
        objectiveId: "efa92a9b-a071-4fbf-a216-c2eaf3b52d0c", revision: 1, status: "working",
        receipts: [{ assignment: "implement", status: "dispatched", machineId: "host-1", sessionId: "worker-1",
          requestId: "db016804-67c8-4351-b6aa-388ee90b8aab" }],
      } },
    }] })
    await session.send("请在 Studio 的 Orchard Git 工作区安排 Codex 修复不稳定测试，之后必须由另一个 Codex Worker 独立复核同一份改动并跑测试。不要修改公开接口。")
    t.succeeded()
    t.toolOrder(["resolve_target", "delegate_with_review"])
    t.calledTool("delegate_with_review", { count: 1, input: {
      ...target, sharedConstraints: [ /不要修改公开接口/ ],
    } })
    t.notCalledTool("delegate")
    t.messageIncludes(/复核|审核|审查|验证|评审/)
  },
})
