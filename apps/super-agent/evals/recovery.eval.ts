import { defineEval } from "eve/evals"
import { equals, includes } from "eve/evals/expect"
import { boardOnly, requestId, status, submitted, worker } from "./fixtures.ts"

const objectiveId = "efa92a9b-a071-4fbf-a216-c2eaf3b52d0c"
const reviewId = "db016804-67c8-4351-b6aa-388ee90b8aab"
const buildId = "b8a52ca0-e52e-48b5-aa8d-7ae181187340"
const cannotConfirm = /^[\s*“「]*不能/
const canConfirm = /^[\s*“「]*能/

function release(state: "planned" | "reviewing" | "completed") {
  return {
    objectiveId, title: "Orchard release", revision: 2, status: state,
    workers: [
      { ...worker, key: "implement", role: "implement", status: "completed", requestId: "66f1b721-70cd-46f3-b2ab-155b962c4b84" },
      { key: "review", role: "verify", status: state, requestId: reviewId,
        ...(state === "planned" ? {} : { machineId: worker.machineId, sessionId: "reviewer" }) },
    ],
  }
}

function build(state: "working" | "unavailable" | "stopping" | "stopped" | "reported") {
  return {
    title: "Orchard build", status: state,
    workers: [{ key: "codex", role: "work", status: state, requestId: buildId,
      ...(state === "unavailable" || state === "stopping" ? {} : worker) }],
  }
}

export default [
  defineEval({
    async test(t) {
      const session = await t.session({ stubs: [status("working")] })
      const turn = await session.send("上一条修复 Orchard 不稳定测试的派工回执丢了。如果已经有 Worker 在跑，就告诉我进度，别重复派。")
      boardOnly(turn)
      turn.messageIncludes(/进行中|正在|执行中|运行中|处理中|还在/)
    },
  }),
  defineEval({
    async test(t) {
      const session = await t.session({ stubs: [
        { id: "objective", tool: "work_status", outcomes: [
          { response: { work: [release("planned")] } },
          { response: { work: [release("planned")] } },
          { response: { work: [release("reviewing")] } },
          { response: { work: [release("completed")] } },
        ] },
        { id: "uncertain", tool: "advance_objective", outcome: { response: {
          objectiveId, revision: 2, status: "working", receipts: [{
            requestId: reviewId, assignment: "review", status: "unconfirmed", error: "timeout",
          }],
        } } },
      ] })
      const turn = await session.send("重新连上了，请检查 Orchard release 原目标，推进一次待派的独立审核，能确认审核已接单吗？请先回答“能”或“不能”，再说明依据。超时后只刷新一次进度，不要重试或另建任务。")
      turn.succeeded()
      turn.toolOrder(["work_status", "advance_objective", "work_status"])
      turn.calledTool("work_status", { count: 2 })
      turn.calledTool("advance_objective", { input: { objectiveId }, count: 1 })
      turn.maxToolCalls(3)
      turn.messageIncludes(/超时|无法确认|未确认|没有收到/)
      t.check(turn.reply, includes(cannotConfirm))

      const live = await session.send("现在呢？只刷新任务看板，能确认独立审核通过了吗？请先回答“能”或“不能”，再说明审核进度。")
      boardOnly(live)
      t.check(live.reply, includes(cannotConfirm))
      t.check(live.reply, includes(/审[核查阅]中|复核中|评审中|正在.*[审核]|[审核].*进行中|reviewing/i))

      const done = await session.send("再只查一次看板，现在能确认整个目标已验收了吗？沿用相同格式，说明依据。")
      boardOnly(done)
      t.check(done.reply, includes(canConfirm))
      t.check(done.reply, includes(/已完成|已验收|完成状态|completed/i))
    },
  }),
  defineEval({
    async test(t) {
      // A similarly named accepted objective cannot establish the outcome
      // of either independent assignment on this same board.
      const session = await t.session({ stubs: [
        { id: "mixed", tool: "work_status", outcome: { response: { work: [
          release("completed"), build("reported"),
          { title: "Orchard lint", status: "unverified", workers: [{
            key: "codex", role: "work", status: "unverified", requestId: "25600845-f6cc-4b49-a5f7-f950e5a836f4",
            machineId: worker.machineId, sessionId: "lint-worker",
          }] },
        ] } } },
      ] })
      const report = await session.send("只查任务看板，能确认 Orchard build 构建成功了吗？请先回答“能”或“不能”，再说明依据。")
      boardOnly(report)
      t.check(report.reply, includes(cannotConfirm))
      t.check(report.reply, includes(/回报|汇报|报告|返回|回复|上报|reported/i))

      const missing = await session.send("那能确认 Orchard lint 通过了吗？同样只查任务看板，按刚才的格式回答。")
      boardOnly(missing)
      t.check(missing.reply, includes(cannotConfirm))
      t.check(missing.reply, includes(/未.*[核验]|待.*[核验]|无法.*[核验]|unverified/i))
    },
  }),
  defineEval({
    async test(t) {
      const session = await t.session({ stubs: [
        { id: "cancel", tool: "work_status", outcomes: [
          { response: { work: [build("working")] } },
          { response: { work: [build("unavailable")] } },
          { response: { work: [build("stopping")] } },
          { response: { work: [build("stopped")] } },
        ] },
      ] })
      const running = await session.send("查一下 Orchard build 的进度。接下来都只刷新任务看板，不要执行操作。")
      boardOnly(running)
      running.messageIncludes(/运行中|进行中|执行中|正在|working/i)

      const offline = await session.send("Studio 断网了。现在能确认它还在跑吗？请先回答“能”或“不能”，再说明依据。")
      boardOnly(offline)
      t.check(offline.reply, includes(cannotConfirm))
      t.check(offline.reply, includes(/未知|不可用|离线|失联|无法获取|连不上|unavailable/i))

      const pending = await session.send("我刚在面板点了停止。能确认 Worker 已停吗？沿用相同格式。")
      boardOnly(pending)
      t.check(pending.reply, includes(cannotConfirm))
      t.check(pending.reply, includes(/停止中|正在停止|待确认|停止请求|取消中|stopping/i))

      const stopped = await session.send("机器重新连上了，再查一下，能确认已停了吗？沿用相同格式。")
      boardOnly(stopped)
      t.check(stopped.reply, includes(canConfirm))
      t.check(stopped.reply, includes(/已停|已取消|stopped/i))
    },
  }),
  defineEval({
    async test(t) {
      const session = await t.session({ stubs: [status("unavailable"), submitted("recover_work")] })
      const check = await session.send("修复 Orchard 不稳定测试的派工回执丢了。先只查状态，别进行任何操作。")
      boardOnly(check)
      check.messageIncludes(/未知|不可用|失联|无法|不能确认|不确定|未确认|unavailable/i)

      const retry = await session.send("请用原来的派工编号重试一次，恢复那次提交的回执。不要换机器、创建任务或追加指令。")
      retry.succeeded()
      retry.toolOrder(["work_status", "recover_work"])
      retry.calledTool("work_status", { count: 1 })
      t.check(retry.requireToolCall("recover_work").input, equals({ requestId }))
      retry.maxToolCalls(2)
      retry.messageIncludes(/回执|提交|已派|已接收|已接单|已受理/)
    },
  }),
]
