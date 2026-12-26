import { defineEval } from "eve/evals"

export default defineEval({
  async test(t) {
    await t.send("你好！请用一句中文介绍你能帮我做什么。")
    t.succeeded()
    t.usedNoTools()
    t.messageIncludes(/团队|机器|工作区|任务/)
  },
})
