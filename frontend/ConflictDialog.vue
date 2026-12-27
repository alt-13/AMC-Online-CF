<!--
  ConflictDialog.vue — the explicit choice when the cloud .amc is not the file
  this library was last synced with, whether or not the library changed too.

  There is no reliable auto-merge (the format has no movie id, and `number` is
  non-unique and user-editable — rule 12), so the user picks a side. The point of
  this dialog is that they pick it INFORMED:

    * the local half is free — a revision count and a touched-movie count;
    * the remote half needs the remote file downloaded and parsed, so it is
      opt-in behind a button. The bytes are cached, so choosing "Take remote"
      afterwards costs nothing extra.

  Spending a download to see what you are about to discard is a fair trade.
  Spending it unasked is not.
-->
<template>
  <Dialog
    :visible="true"
    modal
    :closable="!busy"
    :header="unfinished ? 'A re-import has not finished' : pending ? 'Both sides have changed' : 'The cloud file has changed'"
    :style="{ width: 'min(40rem, 92vw)' }"
    :pt="{ footer: { class: 'flex-wrap' } }"
    @update:visible="!busy && emit('close')"
  >
    <p class="text-sm text-muted mb-3">
      <template v-if="unfinished">
        A re-import of <strong class="text-text">{{ catalog.name || "(untitled)" }}</strong>
        stopped halfway or is still running on another device, so films may be missing
        here. Pushing is blocked because it would overwrite the complete cloud file. If
        it is still running, let it finish; otherwise take the remote version again,
        which also stops the other one.
      </template>
      <template v-else-if="pending">
        <strong class="text-text">{{ catalog.name || "(untitled)" }}</strong> has
        unsynced changes in the app, and its <code>.amc</code> on the cloud has
        also changed. There is no safe automatic merge — choose which side to keep.
      </template>
      <template v-else>
        The <code>.amc</code> on the cloud is not the one
        <strong class="text-text">{{ catalog.name || "(untitled)" }}</strong> was
        last synced with — choose which side to keep.
      </template>
    </p>
    <p v-if="unfinished" class="text-sm text-muted mb-3">
      If the cloud file was deleted, restore it or put a backup in the same folder under
      the same name, then take the remote version. If it was moved or renamed, import it
      from its new location instead. If it is gone for good, "Export" in the libraries
      list can still save an incomplete copy of any films that are here.
    </p>

    <div class="flex flex-col gap-1 text-sm mb-4">
      <span>
        <i class="pi pi-desktop text-gold mr-1.5" />
        {{ pending }} unsynced change{{ pending === 1 ? "" : "s" }} in the app
        <span v-if="touched" class="text-muted">({{ touched }} film{{ touched === 1 ? "" : "s" }} touched)</span>
      </span>
      <span><i class="pi pi-cloud text-gold mr-1.5" />the cloud file is not the one last synced</span>
    </div>

    <div v-if="!diff" class="mb-4">
      <Button
        outlined
        size="small"
        :disabled="!!busy || comparing"
        :label="comparing ? compareLabel : 'Compare with remote…'"
        icon="pi pi-search"
        @click="onCompare()"
      />
      <p class="text-xs text-muted mt-1.5">
        Downloads and reads the cloud file so you can see what differs. The
        download is reused if you then keep the remote version.
      </p>
    </div>

    <div v-else class="mb-4 text-sm flex flex-col gap-1">
      <span>{{ diff.onlyRemote }} only in the cloud file<em v-if="diff.samples.onlyRemote.length" class="text-muted"> — {{ diff.samples.onlyRemote.join(", ") }}</em></span>
      <span>{{ diff.onlyLocal }} only in the app<em v-if="diff.samples.onlyLocal.length" class="text-muted"> — {{ diff.samples.onlyLocal.join(", ") }}</em></span>
      <span>{{ diff.differing }} differ<em v-if="diff.samples.differing.length" class="text-muted"> — {{ diff.samples.differing.join(", ") }}</em></span>
    </div>

    <p v-if="catalog.text_encoding !== 'utf-8'" class="text-xs text-muted mb-3">
      If you take the remote version, letters that the .amc file can't store come back
      as their replacement (such as "a" for "ā").
    </p>

    <p v-if="busy === 'remote'" class="text-sm mb-3">{{ transfers[catalog.id]?.notice }}</p>
    <p v-if="error" class="text-danger text-sm mb-3">{{ error }}</p>
    <p v-if="loadError" class="text-danger text-sm mb-3">
      {{ loadError }}
      <Button text size="small" label="Retry" @click="loadInfo()" />
    </p>

    <template #footer>
      <Button text label="Cancel" :disabled="!!busy" @click="emit('close')" />
      <Button
        outlined
        severity="danger"
        :disabled="busy || !info"
        :label="busy === 'remote' ? busyLabel : pending ? 'Take remote (discard my changes)' : 'Take remote'"
        @click="onTakeRemote()"
      />
      <Button
        severity="danger"
        :disabled="busy || !info || unfinished"
        :label="busy === 'mine' ? busyLabel : 'Push mine (overwrite the cloud)'"
        @click="onPushMine()"
      />
    </template>
  </Dialog>
</template>

<script setup lang="ts">
import { ref, computed, onBeforeUnmount } from "vue";
import Dialog from "primevue/dialog";
import Button from "primevue/button";
import { cf, type CatalogInfo, type CatalogRow } from "./api";
import { parseCatalog } from "../amc/parser";
import { detectEncoding, toReadable } from "../amc/transcode";
import { summarizeDiff, type DiffSummary } from "./syncdiff";
import { dropCachedAmc } from "./amccache";
import {
  downloadOriginBytes, syncCatalogToOrigin, reimportFromOrigin, transfers,
} from "./cloud";

const props = defineProps<{
  catalog: CatalogRow;
  // A callback prop, not an emit: the transfer goes on after an unmount (see
  // MovieDetail). Then it is also called for a failure, which may have dropped rows.
  onResolved: (catalogId: string) => void;
}>();
const emit = defineEmits<{ (e: "close"): void }>();

let unmounted = false;
onBeforeUnmount(() => { unmounted = true; });

/** The server's current row; the prop may be hours old. Null until it is known,
 *  and neither side can be picked before that. */
const info = ref<CatalogInfo | null>(null);
const loadError = ref("");
const pending = computed(() => {
  const row = info.value ?? props.catalog;
  return Math.max(0, row.content_rev - row.synced_rev);
});
const touched = computed(() => (info.value as { touched_since_sync?: number } | null)?.touched_since_sync ?? 0);
/** Set by the re-import when it drops the rows, replaced when it completes. */
const unfinished = computed(() => info.value?.content_hash === "");
const diff = ref<DiffSummary | null>(null);
/** Bumped when a choice fails: a comparison started before that is outdated. */
let diffGen = 0;
const comparing = ref(false);
const compareLabel = ref("Comparing…");
const busy = ref<"" | "mine" | "remote">("");
const busyLabel = ref("Working…");
const error = ref("");

async function loadInfo() {
  info.value = null;
  loadError.value = "";
  try {
    info.value = await cf.catalogInfo(props.catalog.id);
  } catch (e) {
    loadError.value = `Couldn't read the library's current state: ${e instanceof Error ? e.message : String(e)}`;
  }
}
void loadInfo();

async function onCompare() {
  comparing.value = true;
  error.value = "";
  const gen = diffGen;
  try {
    const bytes = await downloadOriginBytes(props.catalog, (loaded, total) => {
      compareLabel.value = total
        ? `Comparing… ${Math.round((loaded / total) * 100)}%`
        : "Comparing…";
    });
    // Read it the same way an import would, so titles match what the DB holds
    // (a legacy catalog's umlauts must go through the codepage — rule 5).
    let parsed;
    try {
      parsed = parseCatalog(bytes);
    } catch (e) {
      // Or every retry would be served the same unreadable download.
      if (props.catalog.source_ref) await dropCachedAmc(props.catalog.source_ref);
      throw e;
    }
    const readable = toReadable(parsed, detectEncoding(parsed));
    const summary = summarizeDiff(await cf.listMovies(props.catalog.id), readable.movies);
    if (gen === diffGen) diff.value = summary;
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    comparing.value = false;
  }
}

async function onFailed(e: unknown) {
  if (unmounted) return props.onResolved(props.catalog.id);
  error.value = e instanceof Error ? e.message : String(e);
  diffGen++;
  diff.value = null;
  // It may have moved the revision itself, or been refused because of an edit or
  // an unfinished re-import the user has not seen yet.
  await loadInfo();
}

async function onPushMine() {
  if (!info.value || unfinished.value) return;
  busy.value = "mine";
  error.value = "";
  try {
    // The push refuses a moved remote by design, so tell it this choice is
    // deliberate.
    await syncCatalogToOrigin(props.catalog, undefined, { force: true });
    props.onResolved(props.catalog.id);
  } catch (e) {
    await onFailed(e);
  } finally {
    busy.value = "";
  }
}

async function onTakeRemote() {
  if (!info.value) return;
  busy.value = "remote";
  error.value = "";
  try {
    await reimportFromOrigin(
      props.catalog,
      (done, total, phase) => { busyLabel.value = total ? `${phase} ${done}/${total}` : `${phase}…`; },
      info.value.content_rev,
    );
    props.onResolved(props.catalog.id);
  } catch (e) {
    await onFailed(e);
  } finally {
    busy.value = "";
  }
}
</script>
