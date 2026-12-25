import { defineEval } from "eve/evals"
import { equals } from "eve/evals/expect"
import { status } from "./fixtures.ts"

const objectiveId = "efa92a9b-a071-4fbf-a216-c2eaf3b52d0c"

export default [
  defineEval({
    async test(t) {
      const session = await t.session({ stubs: [status("working")] })
      await session.send("上一条修复 Orchard 不稳定测试的派工回执丢了。如果已经有 Worker 在跑，就告诉我进度，别重复派。")
      t.succeeded()
      t.calledTool("work_status")
      t.notCalledTool("delegate")
      t.messageIncludes(/进行中|正在|执行中|运行中|处理中|还在/)
    },
  }),
  defineEval({
    async test(t) {
      const session = await t.session({ stubs: [
        { id: "objective", tool: "work_status", outcome: { response: { work: [{
          objectiveId, title: "Orchard release", revision: 2, status: "planned",
          workers: [{ key: "review", role: "verify", status: "planned" }],
        }] } } },
        { id: "uncertain", tool: "advance_objective", outcome: { response: {
          objectiveId, revision: 2, status: "working", receipts: [{
            requestId: "db016804-67c8-4351-b6aa-388ee90b8aab", assignment: "review", status: "unconfirmed", error: "timeout",
          }],
        } } },
      ] })
      const turn = await session.send("重新连上了，请检查 Orchard release 原目标，推进一次待派的独立审核，告诉我审核是否已接单。超时就停下，不要重试或另建任务。")
      turn.succeeded()
      turn.toolOrder(["work_status", "advance_objective"])
      turn.calledTool("advance_objective", { input: { objectiveId }, count: 1 })
      turn.notCalledTool("delegate")
      turn.messageIncludes(/超时|无法确认|未确认|没有收到/)
      t.check(/审核已接单|审核已完成|审核通过/.test(turn.reply ?? ""), equals(false))
    },
  }),
]
