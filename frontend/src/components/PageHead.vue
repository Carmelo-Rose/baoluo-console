<script setup lang="ts">defineProps<{ title: string; description?: string }>();</script>
<template><div class="page-head"><div><h1>{{ title }}</h1><p v-if="description">{{ description }}</p></div><a-space wrap><slot /></a-space></div></template>
