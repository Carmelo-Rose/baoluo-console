<script setup lang="ts">defineProps<{ title: string; description?: string }>();</script>
<template>
  <header class="page-head">
    <div class="page-head-copy"><h1>{{ title }}</h1><p v-if="description">{{ description }}</p></div>
    <a-space v-if="$slots.default" wrap class="page-head-actions"><slot /></a-space>
  </header>
</template>
