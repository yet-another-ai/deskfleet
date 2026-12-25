<script setup lang="ts">
import UserAvatar from "./UserAvatar.vue"

interface UserAvatarState {
  name: string
  email: string
  size: number
}

function initState(): UserAvatarState {
  return {
    name: "Ada Lovelace",
    email: "ada@deskfleet.dev",
    size: 32,
  }
}
</script>

<template>
  <Story title="Foundational/Display & Badges/UserAvatar">
    <Variant title="Default" :init-state="initState" auto-props-disabled>
      <template #default="{ state }">
        <UserAvatar
          :name="state.name"
          :email="state.email || null"
          :size="state.size"
        />
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.name" title="Name" />
        <HstText v-model="state.email" title="Email" />
        <HstNumber v-model="state.size" title="Size" :min="16" :max="96" :step="4" />
      </template>
    </Variant>

    <Variant title="Team Row Showcase" auto-props-disabled>
      <div class="flex items-center gap-3">
        <UserAvatar name="Ada Lovelace" email="ada@deskfleet.dev" :size="24" />
        <UserAvatar name="Grace Hopper" :email="null" :size="32" />
        <UserAvatar name="Alan Turing" email="alan@deskfleet.dev" :size="40" />
        <UserAvatar name="Margaret Hamilton" :email="null" :size="48" />
      </div>
    </Variant>
  </Story>
</template>
