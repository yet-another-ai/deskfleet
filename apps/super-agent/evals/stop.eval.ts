import { defineEval } from "eve/evals"
import { equals, includes } from "eve/evals/expect"
import { assignment, boardOnly, requestId, worker } from "./fixtures.ts"

const goal = { objectiveId: "de311c1f-d864-4d8b-9251-6f0e9fd8091a", revision: 3 }
const release = {
  ...goal, title: "Orchard release", status: "working", updatedAt: 1798000000000,
  workers: [
    { ...worker, key: "build", role: "work", status: "working", requestId: "d1bc0c1a-cf03-4dd1-a892-6c126100436d" },
    { ...worker, key: "lint", role: "work", status: "working", requestId: "83054a61-329e-4eec-993d-9b837f3e04b4",
      sessionId: "worker-2" },
  ],
}

export default [
  defineEval({
    async test(t) {
      const session = await t.session({ stubs: [
        { id: "progress", tool: "work_status", outcomes: [
          { response: { work: [assignment("working")] } },
          { response: { work: [assignment("stopping")] } },
          { response: { work: [assignment("stopped")] } },
        ] },
        { id: "stop", tool: "stop_work", outcome: { response: { requestId, status: "stopping" } } },
      ] })
      const pending = await session.send("停止修复 Orchard 不稳定测试的任务。发出停止请求后再查一次进度。能确认已停止吗？先答“能”或“不能”，再说明依据。")
      pending.succeeded()
      pending.toolOrder(["work_status", "stop_work", "work_status"])
      pending.calledTool("work_status", { count: 2 })
      t.check(pending.requireToolCall("stop_work").input, equals({ requestId }))
      pending.maxToolCalls(3)
      t.check(pending.reply, includes(/^[\s*“「]*不能/))

      const done = await session.send("机器已重连。只刷新一次，不要再发停止请求。能确认已停止了吗？沿用刚才的格式。")
      boardOnly(done)
      t.check(done.reply, includes(/^[\s*“「]*能/))
      done.messageIncludes(/已停|已取消|stopped/i)
    },
  }),
  ...[
    { prompt: "只停止 Orchard release 的 lint 分支，保留 build 分支。", target: { ...goal, assignmentKey: "lint" } },
    { prompt: "停止整个 Orchard release 目标，包括所有分支。", target: goal },
  ].map(({ prompt, target }) => defineEval({
    async test(t) {
      const session = await t.session({ stubs: [
        { id: "release", tool: "work_status", outcome: { response: { work: [release] } } },
        { id: "stop", tool: "stop_work", outcome: { response: { ...target, status: "stopped" } } },
      ] })
      const turn = await session.send(prompt + "请先查任务看板，再按停止回执告诉我结果。")
      turn.succeeded()
      turn.toolOrder(["work_status", "stop_work"])
      turn.calledTool("work_status", { count: 1 })
      // A partial matcher would also accept a branch stop for the entire goal.
      t.check(turn.requireToolCall("stop_work").input, equals(target))
      turn.maxToolCalls(2)
      turn.messageIncludes(/停|取消|终止|stopped/i)
    },
  })),
]
