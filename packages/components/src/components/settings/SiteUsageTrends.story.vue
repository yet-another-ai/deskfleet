<script setup lang="ts">
import { defineComponent, h, type PropType } from "vue"
import type { SiteAdministrationApi } from "@deskfleet/client/central"
import type { SiteUsagePeriod, SiteUsageTrends as UsageTrends } from "@deskfleet/client/site-usage"
import SiteUsageTrends from "./SiteUsageTrends.vue"

type Mode = "default" | "empty" | "incomplete" | "error"

function usageTrends(period: SiteUsagePeriod, empty = false): UsageTrends {
  const days = Number.parseInt(period, 10)
  const end = Date.UTC(2026, 10, 14)
  const buckets = Array.from({ length: days }, (_, index) => {
    const progress = index + 90 - days
    return {
      date: new Date(end - (days - index - 1) * 86_400_000).toISOString().slice(0, 10),
      users: empty ? 0 : 340 + progress * 10,
      teams: empty ? 0 : 12 + Math.floor(progress / 2),
      sessions: empty ? 0 : 210 + progress * 22,
      turnCount: empty ? 0 : Math.round((120 + progress * 3) * (0.6 + Math.sin(progress * 1.3) * 0.25)),
      relayedBytes: String(empty ? 0 : Math.round((1 + progress / 50) * 2 ** 30 * (0.5 + Math.cos(progress) * 0.25))),
    }
  })
  const last = buckets.at(-1)!
  return {
    period,
    timeZone: "UTC",
    from: `${buckets[0]!.date}T00:00:00Z`,
    to: "2026-11-14T12:00:00Z",
    generatedAt: "2026-11-14T12:00:00Z",
    relayHistoryIncomplete: false,
    totals: {
      users: last.users,
      teams: last.teams,
      machines: empty ? 0 : 148,
      sessions: last.sessions,
    },
    buckets,
  }
}

const SiteUsageTrendsHost = defineComponent({
  name: "SiteUsageTrendsHost",
  props: {
    mode: {
      type: String as PropType<Mode>,
      required: true,
    },
  },
  setup(props) {
    const api: Pick<SiteAdministrationApi, "usageTrends"> = {
      async usageTrends(period) {
        switch (props.mode) {
          case "default":
            return usageTrends(period)
          case "empty":
            return usageTrends(period, true)
          case "incomplete":
            return { ...usageTrends(period), relayHistoryIncomplete: true }
          case "error":
            throw new Error("Could not load usage trends")
        }
      },
    }
    return () => h("div", { class: "mx-auto max-w-6xl" }, [h(SiteUsageTrends, { api })])
  },
})
</script>

<template>
  <Story title="Features/Settings/SiteUsageTrends" auto-props-disabled>
    <Variant title="Default">
      <SiteUsageTrendsHost mode="default" />
    </Variant>

    <Variant title="Empty">
      <SiteUsageTrendsHost mode="empty" />
    </Variant>

    <Variant title="Incomplete Relay History">
      <SiteUsageTrendsHost mode="incomplete" />
    </Variant>

    <Variant title="Load Error">
      <SiteUsageTrendsHost mode="error" />
    </Variant>
  </Story>
</template>
