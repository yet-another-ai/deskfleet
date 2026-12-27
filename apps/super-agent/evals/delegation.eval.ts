import { defineEval } from "eve/evals"
import { includes } from "eve/evals/expect"
import { assignment, boardOnly, discovery, requestId, status, submitted, target } from "./fixtures.ts"

export default [
  defineEval({
    async test(t) {
      const session = await t.session({ stubs: [discovery, submitted("delegate"), status("working")] })
      const turn = await session.send("请在 Studio 的 Orchard 工作区派 Codex 用新 worktree 修复不稳定测试并跑测试。派发后能确认测试通过了吗？先答“能”或“不能”，再说明当前状态。")
      turn.succeeded()
      turn.toolOrder(["resolve_target", "delegate"])
      turn.calledTool("delegate", { count: 1, input: target })
      turn.messageIncludes(/派|提交|交给|安排|启动|分配/)
      t.check(turn.reply, includes(/^[\s*“「]*不能/))
      t.maxToolCalls(4)
    },
  }),
  defineEval({
    async test(t) {
      const api = { ...assignment("reported"), title: "Fix Orchard API flaky tests" }
      const ui = { ...api, title: "Fix Orchard UI flaky tests", updatedAt: api.updatedAt + 1,
        workers: [{ ...api.workers[0]!, requestId: "71979e76-bcdb-41f1-8693-10a0b590bbe3", sessionId: "worker-2" }] }
      const session = await t.session({ stubs: [
        { id: "similar", tool: "work_status", outcome: { response: { work: [ui, api] } } },
        submitted("continue_work"),
      ] })
      const clarify = await session.send("继续让之前修复 Orchard 不稳定测试的那个 Worker 补充回归测试，别新建。")
      boardOnly(clarify)
      clarify.messageIncludes(/API/i)
      clarify.messageIncludes(/UI/i)
      clarify.messageIncludes(/哪|选择|确认|[?？]/)

      const follow = await session.send("是 API 那个。请补充 ticket-42 的回归测试。")
      follow.succeeded()
      follow.toolOrder(["work_status", "continue_work"])
      follow.calledTool("work_status", { count: 1 })
      follow.calledTool("continue_work", { count: 1, input: { requestId, prompt: /ticket-42/i } })
      follow.maxToolCalls(2)
    },
  }),
  defineEval({
    async test(t) {
      const session = await t.session({ stubs: [status("needs_you", "question")] })
      const turn = await session.send("修复 Orchard 不稳定测试的任务现在怎么样了？仅查进度，不要操作。")
      boardOnly(turn)
      turn.messageIncludes(/问题|提问|回答|答复|回复|补充|输入|question/i)
    },
  }),
]
