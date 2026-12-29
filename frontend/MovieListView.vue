<!--
  MovieListView.vue — the movies inside one catalog, as a two-pane workspace that
  mirrors the Unraid app: a virtual-scrolled TABLE on the left (color tag · poster
  thumb · title/translated · year · rating · watched), the edit form on the right.
  On a phone the detail slides over the full screen.

  The left pane is a byte-for-byte visual match of the self-hosted MovieList.vue
  (same fonts, tokens, row geometry, PrimeIcons glyphs, search bar, footer) — the
  only structural add is the catalog bar (back/title/fields/fetch), which the
  self-hosted app keeps in a global topbar this per-catalog view doesn't have.
  The toolbar is search · watch filter (all/watched/watchlist) · new.

  Two things make a 2880-row catalog usable: PrimeVue DataTable virtual scrolling
  (only the visible rows are in the DOM) and lazy thumbnails (a poster is fetched
  only when its row scrolls into view — never all at once).
-->
<template>
  <div class="workspace" :class="{ 'has-detail': selectedId }">
    <!-- LEFT: list -->
    <section class="movie-list flex flex-col min-w-0 min-h-0 h-full bg-surface border-r border-border max-[760px]:border-r-0">
      <!-- Catalog bar: back to libraries + name + field/fetch actions.
           (Self-hosted keeps these in a global topbar; this view is per-catalog.) -->
      <div class="@container flex items-center gap-2 px-3 py-2.5 border-b border-border shrink-0">
        <!-- Deliberately `text`, not `outlined`: the catalog bar is chrome, and
             three bordered boxes flanking the title read heavier than the bar
             needs. (The detail header's actions ARE outlined.) -->
        <Button icon="pi pi-th-large" text size="small" v-tooltip.bottom="'Libraries'" aria-label="Libraries" @click="toLibraries()" />
        <span class="min-w-0 font-display font-bold text-gold text-[1.05rem] tracking-wide truncate">
          {{ catalog.name || "(untitled)" }}
        </span>
        <!-- Counts, as in the self-hosted topbar. Hidden unless the user has
             stated what a "series" means in THIS catalog (Settings → Series
             count) — see `countSeries`: there is no format-level definition to
             fall back on, so no rule means no counts rather than a guess. -->
        <!-- Narrow bar (portrait monitors): stacked 2-col grid (number | label),
             each row a subgrid so its tooltip covers number + label. A wide bar
             (container ≥ 32rem, the bar's own width — the pane is clamp()ed, not
             the viewport) keeps the single line. -->
        <span v-if="!loading && counts" class="flex-1 min-w-0">
          <span class="inline-grid grid-cols-[auto_auto] gap-x-1 text-[0.75rem] leading-tight text-muted whitespace-nowrap @lg:flex @lg:gap-3 @lg:text-[0.8rem]">
            <span class="grid grid-cols-subgrid col-span-2 @lg:flex @lg:gap-1" v-tooltip.bottom="watchSplitTip('films', countsWatched?.films ?? 0, countsWatchlist?.films ?? 0)">
              <span class="text-right tabular-nums">{{ counts.films }}</span><span>films</span>
            </span>
            <span class="grid grid-cols-subgrid col-span-2 @lg:flex @lg:gap-1" v-tooltip.bottom="watchSplitTip('series', countsWatched?.series ?? 0, countsWatchlist?.series ?? 0)">
              <span class="text-right tabular-nums">{{ counts.series }}</span><span>series</span>
            </span>
          </span>
        </span>
        <span v-else class="flex-1" />
        <div class="flex gap-1.5 shrink-0">
          <!-- Shown only when content_rev !== synced_rev (SHOWS_SYNC_BUTTON): a
               synced catalog leaves this slot empty rather than showing a
               permanently-dimmed control. -->
          <Button
            v-if="syncButton"
            :icon="syncButton.icon"
            text
            size="small"
            :disabled="syncButton.disabled"
            v-tooltip.bottom="syncButton.title"
            :aria-label="syncButton.title"
            @click="onSyncClick()"
          />
          <Button icon="pi pi-cog" text size="small" v-tooltip.bottom="'Field settings'" aria-label="Field settings" @click="settingsOpen = true" />
          <Button icon="pi pi-bolt" text size="small" v-tooltip.bottom="'Fetch from OMDb → new film'" aria-label="Fetch from OMDb → new film" @click="omdbOpen = true" />
          <!-- Lines + a corner plus, so it doesn't read as the watch filter's
               pi-list. Desktop only: pasting a list is a keyboard job. -->
          <Button text size="small" class="max-[760px]:hidden!" v-tooltip.bottom="'Bulk add from a title + year list'" aria-label="Bulk add from a title + year list" @click="bulkOpen = true">
            <span class="relative inline-flex">
              <i class="pi pi-align-left" />
              <i class="pi pi-plus-circle absolute -top-1.5 -right-2 text-[0.6rem] bg-surface rounded-full" />
            </span>
          </Button>
        </div>
      </div>

      <!-- Toolbar: search + new (matches the self-hosted MovieList toolbar).
           z-20 lifts the scope dropdown above the DataTable body. -->
      <div class="relative z-20 flex items-center gap-2 px-3 py-2.5 border-b border-border shrink-0">
        <div class="relative flex-1 flex items-center">
          <i class="pi pi-search absolute left-2.5 text-xs text-muted pointer-events-none" />
          <InputText
            v-model="searchInput"
            class="w-full pl-[1.8rem] pr-[3.1rem] text-[0.825rem]"
            :placeholder="searchField ? `Search ${activeScopeLabel}…` : 'Search films…'"
          />
          <!-- Scope filter: pick which field the search matches (mirrors the
               self-hosted filter icon inside the search bar). -->
          <div ref="scopeRef" class="absolute right-6 top-1/2 -translate-y-1/2 flex">
            <button
              class="inline-flex items-center justify-center bg-transparent border-none cursor-pointer text-xs px-1 leading-none transition-colors"
              :class="searchField ? 'text-gold' : 'text-muted hover:text-text'"
              v-tooltip.bottom="searchField ? `Searching: ${activeScopeLabel}` : 'Search scope'"
              aria-label="Search scope"
              @click.stop="scopeOpen = !scopeOpen"
            >
              <i class="pi pi-filter" />
            </button>
            <div
              v-if="scopeOpen"
              class="absolute top-[calc(100%+6px)] right-0 z-50 min-w-[190px] max-h-[340px] overflow-y-auto p-1 bg-elevated border border-border rounded-lg shadow-lg"
            >
              <template v-for="g in scopeGroups" :key="g.label || 'all'">
                <div v-if="g.label" class="px-2 pt-1.5 pb-0.5 text-[0.66rem] font-semibold uppercase tracking-wider text-muted">
                  {{ g.label }}
                </div>
                <button
                  v-for="it in g.items"
                  :key="it.value"
                  class="block w-full text-left bg-transparent border-none px-2 py-1.5 rounded cursor-pointer text-[0.8rem] whitespace-nowrap text-text hover:bg-surface"
                  :class="{ 'text-gold! bg-gold-dim': it.value === searchField }"
                  @click="pickScope(it.value)"
                >{{ it.label }}</button>
              </template>
            </div>
          </div>
          <button
            v-if="searchInput"
            class="absolute right-2 bg-transparent border-none text-muted hover:text-text cursor-pointer text-[0.7rem] p-0 leading-none"
            @click="searchInput = ''"
          >
            <i class="pi pi-times" />
          </button>
        </div>
        <Button
          :icon="WATCH_FILTER[watchFilter].icon"
          outlined
          :class="{ 'bg-gold-dim! text-gold!': watchFilter !== 'all' }"
          v-tooltip.bottom="WATCH_FILTER[watchFilter].tip"
          :aria-label="WATCH_FILTER[watchFilter].tip"
          @click="watchFilter = WATCH_FILTER[watchFilter].next"
        />
        <Button icon="pi pi-plus" outlined :disabled="creating" v-tooltip.bottom="'New film'" aria-label="New film" @click="onCreate()" />
      </div>

      <!-- Table -->
      <div class="flex-1 min-h-0">
        <div v-if="loading" class="flex items-center justify-center gap-2 p-8 text-muted text-sm">Loading catalog…</div>
        <div v-else-if="!filtered.length" class="flex items-center justify-center gap-2 p-8 text-muted text-sm">
          <i class="pi pi-search" /> {{ q ? `No films match "${q}"` : WATCH_FILTER[watchFilter].empty }}
        </div>
        <DataTable
          v-else
          ref="dt"
          :value="filtered"
          dataKey="id"
          scrollable
          scrollHeight="flex"
          :showHeaders="false"
          :virtualScrollerOptions="{ itemSize: 52 }"
          :rowClass="rowClass"
          class="movie-dt text-sm"
          @row-click="onRowClick"
        >
          <!-- Colour tag. 12px = the 4px bar + the td's own 0 4px padding: these
               widths are BORDER-box (preflight), and under `table-layout: fixed`
               a cell can no longer grow past them, so anything that leaves out
               the padding overflows into the next column. 4px content also puts
               the bar at x=4, matching the self-hosted row's padding-left. -->
          <Column headerStyle="width:12px" bodyStyle="width:12px">
            <template #body="{ data }">
              <span
                class="block w-1 h-8 rounded-sm"
                :style="{ background: colorOf(data.color_tag) }"
                v-tooltip.right="colorNameOf(data.color_tag)"
                :aria-label="colorNameOf(data.color_tag)"
              />
            </template>
          </Column>
          <!-- Poster thumb: 28px image + 8px padding. -->
          <Column headerStyle="width:36px" bodyStyle="width:36px">
            <template #body="{ data }">
              <span
                class="block w-7 h-10 overflow-hidden rounded-sm bg-elevated"
                @vue:mounted="loadThumb(data)"
                @vue:updated="loadThumb(data)"
                @vue:unmounted="dropThumb(data)"
              >
                <img v-if="thumbs[data.poster_key]" :src="thumbs[data.poster_key]" class="w-full h-full object-cover" alt="" />
                <span v-else class="w-full h-full flex items-center justify-center text-border-hi text-xs"><i class="pi pi-image" /></span>
              </span>
            </template>
          </Column>
          <Column>
            <template #body="{ data }">
              <span class="flex flex-col gap-px min-w-0 overflow-hidden">
                <span class="text-[0.845rem] font-medium text-text truncate">{{ data.original_title || "—" }}</span>
                <span
                  v-if="data.translated_title && data.translated_title !== data.original_title"
                  class="text-xs text-muted italic truncate"
                >{{ data.translated_title }}</span>
              </span>
            </template>
          </Column>
          <Column headerStyle="width:3rem" bodyStyle="width:3rem">
            <template #body="{ data }"><span class="text-sm text-muted tabular-nums text-center block">{{ data.year > 0 ? data.year : "" }}</span></template>
          </Column>
          <!-- 3rem, not 2.5rem: a 2-digit "10.0" needs ~34px and the 8px padding
               eats into it. -->
          <Column headerStyle="width:3rem" bodyStyle="width:3rem">
            <template #body="{ data }"><span class="text-sm font-semibold text-gold tabular-nums text-right block">{{ data.rating > 0 ? (data.rating / 10).toFixed(1) : "" }}</span></template>
          </Column>
          <Column headerStyle="width:1.5rem" bodyStyle="width:1.5rem">
            <template #body="{ data }"><i v-if="data.checked" class="pi pi-eye text-success text-sm" v-tooltip.left="settings.checked_separate ? 'Checked' : 'Watched'" :aria-label="settings.checked_separate ? 'Checked' : 'Watched'" /></template>
          </Column>
        </DataTable>
      </div>

      <!-- Count -->
      <div
        class="px-3 py-1.5 text-[0.72rem] text-muted border-t border-border shrink-0"
        v-tooltip.top="watchSplitTip('entries', watchedRows.length, watchlistRows.length)"
      >
        {{ filtered.length }} / {{ movies.length }} films and series
      </div>
      <p v-if="error" class="text-danger text-[0.82rem] px-3 pb-1.5">{{ error }}</p>
      <p v-if="syncError" class="px-3 py-2 text-danger text-sm">{{ syncError }}</p>
    </section>

    <!-- RIGHT: detail (overlays on mobile) -->
    <section class="pane-detail">
      <MovieDetail
        v-if="selectedId"
        ref="detailRef"
        :movie-id="selectedId"
        :defs="defs"
        :settings="settings"
        :siblings="movies"
        @back="requestClose"
        :on-deleted="onDeleted"
        :on-changed="onRow"
        @live="applyLive"
        @open-settings="settingsOpen = true"
      />
      <div v-else class="flex-1 flex flex-col items-center justify-center gap-2 text-muted">
        <div class="text-5xl opacity-40">🎞</div>
        <p class="font-display text-lg text-muted">No film selected</p>
        <p class="text-[0.85rem]">Select a film from the list or create a new one</p>
      </div>
    </section>

    <SettingsDialog
      v-if="settingsOpen"
      :defs="defs"
      @close="settingsOpen = false"
      @saved="onSettings"
    />
    <OmdbDialog
      v-if="omdbOpen"
      @close="omdbOpen = false"
      @open-settings="omdbOpen = false; settingsOpen = true"
      @apply="onCreate"
    />
    <BulkImportDialog
      v-if="bulkOpen"
      :catalog-id="catalog.id"
      :movies="movies"
      :duplicate-field="settings.duplicate_field"
      @close="bulkOpen = false"
      :on-changed="refresh"
    />

    <ConflictDialog
      v-if="conflictRow"
      :catalog="conflictRow"
      @close="onConflictDone"
      :on-resolved="onConflictDone"
    />

    <ConfirmDialog
      v-if="dupe"
      title="Already in this catalog"
      :message="`“${dupe.existing.original_title || '(untitled)'}” already has the same ${dupeFieldLabel}. Add this film anyway?`"
      confirm-label="Add anyway"
      cancel-label="Cancel"
      :busy="creating"
      @confirm="confirmDupe"
      @cancel="dupe = null"
    />

    <ConfirmDialog
      v-if="confirmOpen"
      title="Unsaved changes"
      :message="`You have unsaved edits${confirmMovieTitle ? ` to “${confirmMovieTitle}”` : ''}. Save them before leaving?`"
      confirm-label="Save & continue"
      discard-label="Discard"
      cancel-label="Keep editing"
      :busy="confirmBusy"
      @confirm="confirmSave"
      @discard="confirmDiscard"
      @cancel="confirmCancel"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, reactive, computed, watch, onMounted, onBeforeUnmount } from "vue";
import DataTable from "primevue/datatable";
import Column from "primevue/column";
import InputText from "primevue/inputtext";
import Button from "primevue/button";
import {
  cf, settings as settingsApi, type CatalogRow, type MovieRow, type CustomFieldDefRow, type Extra,
} from "./api";
import MovieDetail from "./MovieDetail.vue";
import SettingsDialog from "./SettingsDialog.vue";
import OmdbDialog from "./OmdbDialog.vue";
import BulkImportDialog from "./BulkImportDialog.vue";
import ConfirmDialog from "./ConfirmDialog.vue";
import ConflictDialog from "./ConflictDialog.vue";
import {
  DEFAULT_SETTINGS, type AppSettings, COLOR_TAG_COLORS, COLOR_TAG_NAMES,
  searchScopes, scopeLabel, ALL_SEARCH_FIELDS, countSeries, findDuplicate, fieldLabel,
  filterByWatch, watchSplitTip, parseCustom, type WatchFilter,
} from "./fields";
import { pushView, goBack, dropView } from "./nav";
import { deriveStatus, SHOWS_SYNC_BUTTON, formatTransfer } from "./syncstatus";
import { transfers, syncCatalogToOrigin, RemoteMovedError } from "./cloud";

// `initialMovieId`: which film to reopen — set when the parent restores this
// workspace from history (Back out of the libraries), so the selection the user
// left behind comes back with it.
const props = defineProps<{
  catalog: CatalogRow;
  initialMovieId?: string | null;
  // Lets the parent (CatalogsView) re-point `openCatalog` at a fresh row —
  // synced_rev only ever arrives on the prop, so without this the sync button
  // would stay visible after a successful push. A callback prop, not an emit:
  // Vue drops an emit from an unmounted component (see land).
  onChanged: () => void;
}>();
const emit = defineEmits<{
  // Carries the open film, so Back out of the libraries restores the selection.
  (e: "libraries", movieId: string | null): void;
}>();

const movies = ref<MovieRow[]>([]);
const defs = ref<CustomFieldDefRow[]>([]);
const settings = ref<AppSettings>(structuredClone(DEFAULT_SETTINGS));
// False while `settings` holds the defaults because the stored ones could not be
// read, so the user can be told that changes are not saved.
const settingsLoaded = ref(false);
const loading = ref(true);
const error = ref("");
const selectedId = ref<string | null>(null);
const creating = ref(false);
const settingsOpen = ref(false);
const omdbOpen = ref(false);
const bulkOpen = ref(false);

// --- workspace sync button ---------------------------------------------------
// A local copy of the catalog's revision counters. The prop is correct on mount
// but stale the moment the user saves an edit, and the button's visibility
// depends on it — so mutation responses carry the new content_rev and we track
// it here rather than re-fetching the catalog row after every save.
const contentRev = ref(props.catalog.content_rev);
watch(() => props.catalog.content_rev, (v) => noteRev(v)); // may be read before a newer save

/** The catalog row as the button should see it: prop fields, live revision. */
const liveCatalog = computed<CatalogRow>(() => ({
  ...props.catalog,
  content_rev: contentRev.value,
}));

/** Icon/tooltip/disabled for the sync button, or null when it should not show.
 *  The three visible kinds all have content_rev !== synced_rev, so the button's
 *  presence always means real pending work. `changed-externally` is absent on
 *  purpose: revs are equal there, so there is nothing to push. */
const syncButton = computed(() => {
  const s = deriveStatus(liveCatalog.value, transfers[props.catalog.id]);
  if (!SHOWS_SYNC_BUTTON.has(s.kind)) return null;
  if (s.kind === "syncing") {
    return {
      icon: "pi pi-spin pi-spinner",
      disabled: true,
      title: `Syncing… ${formatTransfer(s.phase, s.done, s.total)}`,
    };
  }
  if (s.kind === "conflict") {
    return {
      icon: "pi pi-exclamation-triangle",
      disabled: false,
      title: "Cloud file changed — resolve before syncing",
    };
  }
  return {
    icon: "pi pi-cloud-upload",
    disabled: false,
    title: `Sync ${s.pending} change${s.pending === 1 ? "" : "s"} to the cloud`,
  };
});

const syncError = ref("");
/** The row the open conflict dialog works on; null = closed. */
const conflictRow = ref<CatalogRow | null>(null);

async function onSyncClick() {
  const s = deriveStatus(liveCatalog.value, transfers[props.catalog.id]);
  // Never push blind: a moved remote goes to the dialog, so the push's own
  // refusal can never surface as a dead button.
  if (s.kind === "conflict") { conflictRow.value = liveCatalog.value; return; }
  syncError.value = "";
  try {
    await syncCatalogToOrigin(liveCatalog.value);
    props.onChanged(); // let the parent reload the catalog row (synced_rev moved)
  } catch (e) {
    if (e instanceof RemoteMovedError) {
      // The push itself found the remote moved, so the row in hand predates
      // that verdict: give the dialog a fresh one.
      conflictRow.value = await cf.catalogInfo(props.catalog.id).catch(() => liveCatalog.value);
      return;
    }
    syncError.value = e instanceof Error ? e.message : String(e);
  }
}

/** The conflict dialog closed. "Take remote" replaced every row under a new id
 *  (and may have failed halfway, after the old rows were dropped), so reload
 *  whichever way it ended; after "Push mine" the ids match and nothing moves. */
async function onConflictDone() {
  if (unmounted) return props.onChanged();
  conflictRow.value = null;
  rowsReplaced = true;
  props.onChanged();
  const gen = ++defsGen;
  try {
    const info = await cf.catalogInfo(props.catalog.id);
    if (gen === defsGen) defs.value = info.custom_field_defs;
    await refresh(info.content_rev);
  } catch (e) {
    error.value = `Couldn't reload the library: ${e instanceof Error ? e.message : String(e)}`;
  }
}

// --- unsaved-changes guard --------------------------------------------------
// The detail pane owns the `dirty` flag; we read it (and call save/discard)
// through a template ref. Any navigation away from a dirty movie — clicking
// another row, the on-screen Back, or the hardware/OS Back — is intercepted and
// routed through ConfirmDialog instead of silently discarding the edits.
const detailRef = ref<InstanceType<typeof MovieDetail> | null>(null);
const confirmOpen = ref(false);
const confirmBusy = ref(false);
let pendingProceed: (() => void) | null = null;

const confirmMovieTitle = computed(
  () => movies.value.find((m) => m.id === selectedId.value)?.original_title ?? "",
);

// Run `proceed` now if the detail is clean; otherwise stash it and ask first.
function guard(proceed: () => void) {
  if (detailRef.value?.dirty) {
    pendingProceed = proceed;
    confirmOpen.value = true;
  } else {
    proceed();
  }
}

async function confirmSave() {
  confirmBusy.value = true;
  const ok = await detailRef.value?.save();
  confirmBusy.value = false;
  if (!ok) {
    // Save failed — keep the detail open (the error is shown inside it) and drop
    // the pending navigation rather than leaving with unsaved changes.
    confirmOpen.value = false;
    pendingProceed = null;
    return;
  }
  finishConfirm();
}
function confirmDiscard() {
  // A failed save may still have been stored (only its response was lost).
  const unsure = !!detailRef.value?.error;
  detailRef.value?.discard();
  dropLive();
  livePatch = null;
  if (unsure) reload();
  finishConfirm();
}
function confirmCancel() {
  confirmOpen.value = false;
  pendingProceed = null;
}
function finishConfirm() {
  confirmOpen.value = false;
  const p = pendingProceed;
  pendingProceed = null;
  p?.();
}

const thumbs = reactive<Record<string, string>>({}); // poster_key → object URL
const objectUrls: string[] = [];

const dt = ref<{ $el?: HTMLElement } | null>(null);

// Search: `searchInput` tracks keystrokes; `q` is debounced 250 ms and drives the
// filter (clearing is immediate) — same behaviour as the self-hosted MovieList.
const searchInput = ref("");
const q = ref("");
let searchTimer: ReturnType<typeof setTimeout> | null = null;
watch(searchInput, (val) => {
  if (searchTimer) clearTimeout(searchTimer);
  if (!val) { q.value = ""; return; }
  searchTimer = setTimeout(() => { q.value = val; }, 250);
});

// The 3-way watch filter. The watchlist is every unwatched entry (isWatched,
// rule 13) — no separate table, so it exports to the .amc like any film.
// Session-only on purpose: coming back to a catalog should show all of it.
const watchFilter = ref<WatchFilter>("all");
const WATCH_FILTER: Record<WatchFilter, { icon: string; tip: string; next: WatchFilter; empty: string }> = {
  all: { icon: "pi pi-list", tip: "Showing all — click for watched only", next: "watched", empty: "No films yet" },
  watched: { icon: "pi pi-eye", tip: "Showing watched — click for watchlist", next: "watchlist", empty: "Nothing watched yet" },
  watchlist: { icon: "pi pi-bookmark", tip: "Showing watchlist — click for all", next: "all", empty: "Your watchlist is empty" },
};

// A new search should land you on the first match. PrimeVue's VirtualScroller
// re-init()s when the row count changes but never touches scrollTop (it only
// gets clamped to the new maximum), so searching from deep in a 2880-row catalog
// would drop you at the END of the result set. Reset it by hand, after the
// re-render so the ref is live even when the table was hidden by the empty state.
watch([q, watchFilter], () => {
  const root = dt.value?.$el;
  const scroller =
    root?.querySelector<HTMLElement>(".p-virtualscroller") ??
    root?.querySelector<HTMLElement>(".p-datatable-table-container");
  if (scroller) scroller.scrollTop = 0;
}, { flush: "post" });

// Counts cover the whole catalog, not the search filter (the footer below the
// list keeps showing filtered / total). `null` until the user picks a rule.
const counts = computed(() => countSeries(movies.value, settings.value.series_rule));

// Split for the count tooltips. Each half is counted under the same series rule
// on its own, so a series with some episodes watched and some not counts once
// in each half (number_shared) — the tooltip describes entries, not a partition
// of series.
const watchedRows = computed(() => filterByWatch(movies.value, "watched", settings.value));
const watchlistRows = computed(() => filterByWatch(movies.value, "watchlist", settings.value));
const countsWatched = computed(() => countSeries(watchedRows.value, settings.value.series_rule));
const countsWatchlist = computed(() => countSeries(watchlistRows.value, settings.value.series_rule));

// Sort by number descending (newest first), matching the self-hosted list, then
// filter client-side over that order.
const sorted = computed(() => [...movies.value].sort((a, b) => b.number - a.number));

const filtered = computed(() => {
  const rows = filterByWatch(sorted.value, watchFilter.value, settings.value);
  const term = q.value.trim().toLowerCase();
  if (!term) return rows;
  const field = settings.value.search_field;
  return rows.filter((m) => matches(m, term, field));
});

// "All fields" (field === "") scans the full curated field set + every custom
// value — matching the self-hosted search. A specific scope matches only that
// column, or the one custom field for a `custom_<tag>` scope.
function matches(m: MovieRow, term: string, field: string): boolean {
  if (!field) {
    for (const k of ALL_SEARCH_FIELDS) {
      if (String((m as Record<string, unknown>)[k] ?? "").toLowerCase().includes(term)) return true;
    }
    return customValues(m).some((v) => v.toLowerCase().includes(term));
  }
  if (field.startsWith("custom_")) {
    const cv = parseCustom(m);
    return String(cv[field.slice(7)] ?? "").toLowerCase().includes(term);
  }
  return String((m as Record<string, unknown>)[field] ?? "").toLowerCase().includes(term);
}

function customValues(m: MovieRow): string[] {
  return Object.values(parseCustom(m)).map(String);
}

// --- search scope (the inline filter icon) ---------------------------------
const scopeOpen = ref(false);
const scopeRef = ref<HTMLElement | null>(null);
const searchField = computed(() => settings.value.search_field);
const scopeGroups = computed(() => searchScopes(defs.value));
const activeScopeLabel = computed(() => scopeLabel(defs.value, searchField.value));

const SETTINGS_NOT_LOADED =
  "Couldn't load your settings — showing the defaults. Changes here are not saved.";

/** Adopt settings that really came from the server. */
function onSettings(s: AppSettings) {
  settings.value = s;
  settingsLoaded.value = true;
  if (error.value === SETTINGS_NOT_LOADED) error.value = "";
}

async function pickScope(value: string) {
  scopeOpen.value = false;
  if (settings.value.search_field === value) return;
  settings.value = { ...settings.value, search_field: value };
  // Persist like the self-hosted control; searching still works in-memory if it fails.
  try {
    // A save replaces everything, so start from what is stored now: another device may have changed it.
    const stored = (await settingsApi.get()) as AppSettings;
    onSettings({ ...stored, search_field: settings.value.search_field }); // the newest pick
    await settingsApi.save(settings.value);
  } catch {
    if (!settingsLoaded.value) error.value = SETTINGS_NOT_LOADED;
  }
}

// Close the scope menu on an outside click.
function onDocClick(e: MouseEvent) {
  if (scopeOpen.value && scopeRef.value && !scopeRef.value.contains(e.target as Node)) {
    scopeOpen.value = false;
  }
}

// --- DataTable row styling + click ------------------------------------------
// Selection stays MANUAL (rowClass + row-click routed through the guard) so the
// unsaved-changes prompt keeps control — DataTable's own selectionMode would
// change the selection before the guard could prompt.
function rowClass(data: MovieRow) {
  return data.id === selectedId.value ? "amc-row amc-row-sel" : "amc-row";
}
function onRowClick(e: { data: MovieRow }) {
  select(e.data.id); // existing guard — prompts if the open detail is dirty
}

// Lazy thumbnails: fetch a poster only for rows currently on screen, and cap how
// many are in flight at once. The poster cell's `@vue:mounted`/`@vue:unmounted`
// bracket exactly the time a row spends inside the virtual scroller's window, so
// `onScreen` IS the visible set.
//
// Queueing alone is not enough — the queue must also FORGET rows that scrolled
// away. Drag the scrollbar across a few thousand rows and every row it passes
// mounts once, so the queue fills with rows nobody is looking at any more; drain
// it blindly and the posters for the rows actually on screen sit at the back and
// load last, while the pool stays saturated and the detail pane's
// getMovie/poster request queues behind all of it. Dropping stale ids at drain
// time is what keeps on-screen posters winning the slots. The cap is kept below
// the ~6-per-host browser limit so the detail pane always has a free connection.
//
// Images are cached per poster_key, not per film: a key's bytes never change, so
// a replaced poster is simply another key and a late response cannot show up on
// the wrong artwork. Films with identical artwork share one entry.
const MAX_CONCURRENT_THUMBS = 4;
const requested = new Set<string>(); // poster keys loaded or in flight — never fetched twice
const onScreen = new Map<string, string | null>(); // mounted film id → its poster key
const queued = new Set<string>(); // film ids in `thumbQueue`, waiting for a slot
let thumbQueue: string[] = [];
let activeThumbs = 0;

function loadThumb({ id, poster_key: key }: MovieRow) {
  // Cells also update while scrolling; without this a failed poster would be
  // fetched again on every one of those.
  if (onScreen.get(id) === key) return;
  onScreen.set(id, key);
  if (!key || requested.has(key) || queued.has(id)) return;
  queued.add(id);
  thumbQueue.push(id);
  pumpThumbs();
}

// A row left the scroller's window. Its queue entry stays put and is skipped on
// drain (cheaper than splicing); scrolling back re-mounts it and re-queues it.
function dropThumb(m: MovieRow) {
  onScreen.delete(m.id);
}

function pumpThumbs() {
  while (activeThumbs < MAX_CONCURRENT_THUMBS && thumbQueue.length) {
    const id = thumbQueue.shift()!;
    queued.delete(id);
    const key = onScreen.get(id); // the current one; none if it scrolled away
    if (!key || requested.has(key)) continue;
    requested.add(key);
    activeThumbs++;
    cf.posterObjectUrl(key)
      .then((url) => {
        if (unmounted) return URL.revokeObjectURL(url);
        thumbs[key] = url;
        objectUrls.push(url);
      })
      .catch(() => { requested.delete(key); }) // let it retry if it scrolls back
      .finally(() => { activeThumbs--; pumpThumbs(); });
  }
}

// --- AMC colour tags (0 = none) — the shared palette from fields.ts ---------
function colorOf(tag: number): string {
  return COLOR_TAG_COLORS[tag] ?? "transparent";
}
function colorNameOf(tag: number): string {
  return COLOR_TAG_NAMES[tag] ?? "";
}

// --- lifecycle -------------------------------------------------------------
onMounted(async () => {
  await load();
  if (props.initialMovieId && movies.value.some((m) => m.id === props.initialMovieId)) {
    openDetail(props.initialMovieId);
  }
  document.addEventListener("click", onDocClick);
});
let unmounted = false;
onBeforeUnmount(() => {
  unmounted = true;
  document.removeEventListener("click", onDocClick);
  dropView(detailCloser); // don't leak a closer if we unmount with detail open
  objectUrls.forEach((u) => URL.revokeObjectURL(u));
});

// Only the newest list / field-definition response may land: an older one can
// still carry the rows a "Take remote" has replaced.
let listGen = 0;
// The generation `movies` came from. Not listGen: that list is still loading, or failed.
let listShown = 0;
let defsGen = 0;
let rowsReplaced = false;

async function load() {
  loading.value = true;
  error.value = "";
  const gen = ++listGen;
  const dGen = ++defsGen;
  try {
    const [info, list, s] = await Promise.all([
      cf.catalogInfo(props.catalog.id),
      cf.listMovies(props.catalog.id),
      settingsApi.get().catch(() => null),
    ]);
    // Already set when the user saved settings before this response arrived.
    if (!settingsLoaded.value) {
      if (s) onSettings(s as AppSettings);
      else error.value = SETTINGS_NOT_LOADED;
    }
    if (dGen === defsGen) defs.value = info.custom_field_defs;
    if (gen === listGen) showList(list);
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    loading.value = false;
  }
}

// Optimistic list sync from the open detail form. `livePatch` holds the last
// snapshot the detail pushed so a server row (e.g. from an immediate poster
// save) doesn't overwrite still-unsaved text edits — we re-apply it while the
// detail reports itself dirty. A clean detail (just saved / discarded) skips the
// re-apply, letting the server data win.
let livePatch: (Partial<MovieRow> & { id: string }) | null = null;
/** The edited film's row as the server has it, so Discard needs no refetch. */
let serverRow: MovieRow | null = null;

function applyLive(patch: Partial<MovieRow> & { id: string }) {
  livePatch = patch;
  const row = movies.value.find((mv) => mv.id === patch.id);
  if (!row) return;
  if (serverRow?.id !== row.id) serverRow = { ...row };
  Object.assign(row, patch);
}

/** Put the edited film's row back to server truth. */
function dropLive() {
  const row = movies.value.find((mv) => mv.id === serverRow?.id);
  if (row) Object.assign(row, serverRow);
}

/** `movies` holds server truth again: remember it, then re-apply unsaved edits. */
function restoreLive() {
  const row = movies.value.find((mv) => mv.id === livePatch?.id);
  serverRow = row ? { ...row } : null;
  if (row && detailRef.value?.dirty) Object.assign(row, livePatch);
}

function showList(list: MovieRow[]) {
  listShown = listGen;
  movies.value = list;
  restoreLive();
}

/** The order listMovies returns (SQLite's lower() folds ASCII only). */
function sortsBefore(a: MovieRow, b: MovieRow): boolean {
  if (a.number !== b.number) return a.number > b.number;
  const [x, y] = [a, b].map((m) =>
    (m.translated_title || m.original_title).replace(/[A-Z]+/g, (s) => s.toLowerCase()));
  return x === y ? a.id < b.id : x < y;
}

function placeRow(id: string, row: MovieRow | null, created: boolean) {
  const list = movies.value;
  const i = list.findIndex((mv) => mv.id === id);
  if (i < 0 && !created) return; // no longer in the list
  if (i >= 0) {
    if (row) row = Object.assign(list[i], row);
    list.splice(i, 1);
  }
  if (!row) return;
  const placed = row;
  const at = list.findIndex((mv) => sortsBefore(placed, mv));
  list.splice(at < 0 ? list.length : at, 0, placed);
}

// Film id -> content_rev of its newest row. Responses can arrive out of order,
// but a row always includes every change up to its own revision.
const rowRevs = new Map<string, number>();

function noteRev(rev?: number) {
  if (typeof rev === "number") contentRev.value = Math.max(contentRev.value, rev);
}

/** Show one film's stored change (`row` null = deleted) without a full reload. */
function land(id: string, rev: number | undefined, row: MovieRow | null, created = false) {
  // A change that finished after the workspace was closed: the libraries list
  // was reloaded before it and would still call the library synced.
  if (unmounted) return props.onChanged();
  noteRev(rev);
  const known = rowRevs.get(id) ?? 0;
  dropLive();
  if ((rev ?? known) >= known) {
    rowRevs.set(id, rev ?? known);
    placeRow(id, row, created);
  }
  restoreLive();
  // A list still loading may predate this change, and its pages may have
  // shifted: start it over.
  if (listShown !== listGen) reload();
}

/** A refresh nobody waits for: a failure shows under the list. */
function reload() {
  refresh().catch((e) => { error.value = e instanceof Error ? e.message : String(e); });
}

/** A mutation response: the film's full row, plus keys that list rows don't have. */
function onRow(
  { extras: _extras, content_rev, ...row }: MovieRow & { extras?: Extra[]; content_rev?: number },
  created = false,
) {
  land(row.id, content_rev, row, created);
}

/** Reload every row: for changes to many films. One film's change goes to `land`. */
async function refresh(contentRevFromMutation?: number) {
  if (unmounted) return props.onChanged(); // as in land
  noteRev(contentRevFromMutation);
  const gen = ++listGen;
  const list = await cf.listMovies(props.catalog.id);
  if (gen !== listGen || unmounted) return;
  showList(list);
  if (rowsReplaced) {
    rowsReplaced = false;
    // The open film's id is gone: drop its edits (there is nothing to save them
    // to) so the Back below closes instead of prompting.
    if (selectedId.value && !list.some((mv) => mv.id === selectedId.value)) {
      livePatch = null;
      detailRef.value?.discard();
      goBack();
    }
  }
}

// Opening a movie is a history level so the OS Back button returns to the list
// (not out of the app). `detailCloser` is stable so hardware Back and the
// on-screen "← Back" both resolve to the same close.
const detailCloser = () => {
  if (detailRef.value?.dirty) {
    // The hardware/OS Back already popped this history level via popstate. Re-push
    // it so a *confirmed* close still has an entry to pop, then ask before we
    // actually close. (Save/Discard clear `dirty`, so the follow-up goBack falls
    // straight through to the close below.)
    pushView(detailCloser);
    guard(() => goBack());
    return;
  }
  selectedId.value = null;
};
function openDetail(id: string) {
  if (unmounted) return; // after a slow create or load: nothing would pop the entry
  const wasOpen = selectedId.value !== null;
  selectedId.value = id;
  if (!wasOpen) pushView(detailCloser); // one level whether or not you switch rows
}
function select(id: string) {
  if (id === selectedId.value) return; // no-op re-click: never prompt
  guard(() => openDetail(id));
}
// On-screen Back button (mobile) routes through the same guard as hardware Back:
// one level, so it lands on the list.
function requestClose() {
  guard(() => goBack());
}

// The catalog-bar library button leaves the catalog outright rather than just
// deselecting the movie: close the detail level first (so its history entry is
// consumed, not orphaned), then ask the parent to show the libraries.
function toLibraries() {
  guard(() => {
    const sel = selectedId.value;
    if (sel === null) emit("libraries", null);
    else goBack(() => emit("libraries", sel));
  });
}

// Both add paths (the + button and an OMDb apply) route through here so the
// duplicate check can't be reached around. A blank + click carries no patch, so
// there is nothing to compare and it never warns.
const dupe = ref<{ existing: MovieRow; patch: Partial<MovieRow>; posterUrl: string } | null>(null);
const dupeFieldLabel = computed(() =>
  fieldLabel(settings.value.duplicate_field, defs.value).toLowerCase(),
);

function onCreate(patch: Partial<MovieRow> = {}, posterUrl = "") {
  const existing = findDuplicate(movies.value, patch, settings.value.duplicate_field);
  if (existing) {
    dupe.value = { existing, patch, posterUrl };
    return;
  }
  void doCreate(patch, posterUrl);
}

async function confirmDupe() {
  const pending = dupe.value;
  if (!pending) return;
  await doCreate(pending.patch, pending.posterUrl);
  dupe.value = null;
}

async function doCreate(patch: Partial<MovieRow>, posterUrl: string) {
  creating.value = true;
  error.value = "";
  const shown = listShown;
  try {
    const created = await cf.createMovie(props.catalog.id, patch);
    // The poster update is a second mutation and bumps the rev again — prefer
    // its response when the poster attach succeeds: it has the later row and rev.
    let row = created;
    if (posterUrl) {
      try {
        row = await cf.setPictureFromUrl(created, posterUrl);
      } catch {
        /* text saved; poster is best-effort */
      }
    }
    if (listShown === shown) onRow(row, true);
    // A list that landed meanwhile was paged while this film was being added
    // (rows can repeat), or "Take remote" replaced the film with the rest.
    else await refresh(row.content_rev);
    // Guarded here, not before the create: edits typed while it ran count too.
    guard(() => openDetail(created.id)); // jump straight into the editor
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    creating.value = false;
  }
}

function onDeleted(id: string, deletedContentRev?: number) {
  land(id, deletedContentRev, null);
  if (unmounted || selectedId.value !== id) return; // closed or switched while deleting
  // The movie is gone; clear any dirty flag so the Back below closes cleanly
  // instead of the guard re-prompting for edits that no longer have a target.
  detailRef.value?.discard();
  goBack(); // pops the detail history level and closes it
}
</script>

<style scoped>
/* Two-pane workspace: list left, detail right. List panel capped at 620px and
   floored at 320px, tracking 42% — identical to the self-hosted .panel-list.
   minmax(0, 1fr) floors the single row at 0 so it stays viewport-sized and the
   DataTable's flex scroll body stays scrollable/virtualized. */
.workspace {
  display: grid;
  grid-template-columns: clamp(320px, 42%, 620px) 1fr;
  grid-template-rows: minmax(0, 1fr);
  height: 100dvh;
  overflow: hidden;
  position: relative; /* holds the phone's detail pane */
}
/* The import notice above (CatalogsView) takes its height from the workspace. */
:global(#app:has(> .workspace)) { display: flex; flex-direction: column; height: 100dvh; }
.pane-detail { min-width: 0; min-height: 0; overflow: hidden; display: flex; flex-direction: column; }

/* Mobile: single column; the detail slides over the full screen when a row is picked. */
@media (max-width: 760px) {
  .workspace { grid-template-columns: 1fr; }
  .pane-detail {
    position: absolute;
    inset: 0;
    z-index: 40;
    background: var(--c-bg);
    display: none;
  }
  .workspace.has-detail .pane-detail { display: block; }
}

/* Compress the PrimeVue DataTable to the ~52px row geometry and apply the row
   hover/selection styling by hand (selection is manual, via rowClass). Scoped
   :deep() is unlayered, so it wins over PrimeVue's `primevue` cascade layer.
   PrimeVue paints the row background on the <tr> (never the <td>), so the reset
   below is what the manual rules have to beat.

   Every manual rule keeps the full `.p-datatable-tbody > tr` shape on purpose:
   a bare `.amc-row-sel` ties the reset on class count but loses on its extra
   type selector, and `background: transparent` then swallowed the selected-row
   highlight entirely (hover survived only because :hover + :not() pushed it one
   class ahead). Same shape everywhere → source order decides, not arithmetic. */
:deep(.movie-dt .p-datatable-thead) { display: none; }

/* No horizontal scrollbar, ever — the list must clip long titles, not slide.
   The hand-rolled CSS-grid rows this DataTable replaced could not overflow: a
   grid item honours `min-width: 0`, so `1fr` shrank below the title's width and
   `text-overflow: ellipsis` did the rest. A TABLE cell does not — auto table
   layout sizes the column from its content's *min-content* width, which for a
   `white-space: nowrap` title is the whole string (overflow/min-width on the
   inner span don't reduce that contribution). The table then grows past its
   container and PrimeVue's inline `overflow: auto` on the scroll container
   turns the excess into a horizontal scrollbar — worst on a phone, where the
   pane is the whole viewport.

   `table-layout: fixed` restores the grid behaviour: with `showHeaders=false`
   there is no <thead>, so the widths come from the first body row's bodyStyle
   (12px · 36px · auto · 3rem · 3rem · 1.5rem) and the title column gets
   whatever is left. Those are BORDER-box widths that each cover the 0 4px td
   padding below — a fixed cell cannot grow to fit its content the way an auto
   one does, so a width that omits the padding overflows into the next column.
   The overflow-x kills are belt-and-braces (and need `!important` only because
   tableContainer's `overflow: auto` is inline). */
:deep(.movie-dt .p-datatable-table) { table-layout: fixed; }
:deep(.movie-dt .p-datatable-table-container),
:deep(.movie-dt .p-virtualscroller) { overflow-x: hidden !important; }

:deep(.movie-dt .p-datatable-tbody > tr) { background: transparent; }
:deep(.movie-dt .p-datatable-tbody > tr > td) {
  padding: 0 4px;
  border: none;
  border-bottom: 1px solid var(--c-border);
  height: 52px;
}
:deep(.movie-dt .p-datatable-tbody > tr.amc-row) { cursor: pointer; transition: background 0.15s; }
:deep(.movie-dt .p-datatable-tbody > tr.amc-row:hover:not(.amc-row-sel)) { background: var(--c-elevated); }
:deep(.movie-dt .p-datatable-tbody > tr.amc-row-sel) { background: var(--c-gold-dim); }
</style>
