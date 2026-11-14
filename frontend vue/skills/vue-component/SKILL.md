---
name: vue-component
description: Crea un nuovo componente Vue 3 seguendo le convenzioni del progetto. Usala quando l'utente chiede di creare un componente, una view o una pagina Vue.
---

# Nuovo componente Vue

1. Guarda un componente esistente simile e segui la stessa struttura (cartella, naming, stile).
2. Usa `<script setup lang="ts">` con Composition API.
3. Tipizza le props con `defineProps<...>()` e gli eventi con `defineEmits<...>()`.
4. Estrai in un composable (`useXxx`) la logica riutilizzabile o con stato complesso.
5. Se il progetto ha test dei componenti, aggiungine uno.
