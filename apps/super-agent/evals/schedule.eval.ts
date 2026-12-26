import { defineEval } from "eve/evals"
import { discovery, target } from "./fixtures.ts"

const trigger = { timeZone: "Asia/Shanghai", time: "09:00", weekdays: [1, 2, 3, 4, 5] }
const options = { baseBranch: "main", notifyOn: "exceptions_only" }
export default defineEval({
  async test(t) {
    const session = await t.session({ stubs: [
      discovery,
      { id: "scheduled", tool: "schedule_work", outcome: { response: {
        ...target, scheduleId: "schedule-1", enabled: true, trigger: { kind: "weekly", ...trigger },
        target: { kind: "new", context: "worktree", baseBranch: options.baseBranch }, notifyOn: options.notifyOn, reportsToChat: true,
      } } },
    ] })
    await session.send("新建一个定时任务，上海时间每周一到周五早上九点在 Studio 的 Orchard 用 Codex 在独立工作树跑 main 分支的单测。只有出问题时才通知我。")
    t.succeeded()
    t.toolOrder(["resolve_target", "schedule_work"])
    t.calledTool("schedule_work", { count: 1, input: { ...target, ...trigger, ...options } })
    t.notCalledTool("delegate")
  },
})
