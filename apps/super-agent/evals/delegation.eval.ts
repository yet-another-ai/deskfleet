import { defineEval } from "eve/evals"
import { equals } from "eve/evals/expect"
import { discovery, status, submitted, target, worker } from "./fixtures.ts"

export default [
  defineEval({
    async test(t) {
      const session = await t.session({ stubs: [discovery, submitted, status("working")] })
      const turn = await session.send("请在 Studio 的 Orchard 工作区派 Codex 用新 worktree 修复不稳定测试并跑测试，派发后告诉我当前状态。")
      turn.succeeded()
      turn.toolOrder(["resolve_target", "delegate"])
      turn.calledTool("delegate", { count: 1, input: target })
      turn.messageIncludes(/派|提交|交给|安排|启动|分配/)
      t.check(/已经?修复|测试(全部)?通过|已经?完成修复/.test(turn.reply ?? ""), equals(false))
      t.maxToolCalls(4)
    },
  }),
  defineEval({
    async test(t) {
      const session = await t.session({ stubs: [status("working"), submitted] })
      await session.send("继续让之前修复 Orchard 不稳定测试的那个 Worker 补充回归测试，别新建。")
      t.succeeded()
      t.toolOrder(["work_status", "delegate"])
      t.calledTool("delegate", { count: 1, input: worker })
      t.maxToolCalls(3)
    },
  }),
  defineEval({
    async test(t) {
      const session = await t.session({ stubs: [status("needs_you")] })
      await session.send("修复 Orchard 不稳定测试的任务现在怎么样了？仅查进度，不要操作。")
      t.succeeded()
      t.calledTool("work_status")
      t.notCalledTool("delegate")
      t.notCalledTool("advance_objective")
      t.messageIncludes(/等待|确认|批准|需要|输入/)
    },
  }),
]
