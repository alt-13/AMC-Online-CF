<!--
  CloudSync.vue — pick a cloud provider (header switcher), connect in-browser
  (credentials never leave the tab unless the user opts to remember them,
  encrypted at rest), and import an .amc from it. Connections are ephemeral:
  after a successful import the session is dropped (see cloud.ts). Per-catalog
  export/push lives in CatalogsView.vue and targets each catalog's own origin.

  Emits `imported(catalogId)` after a successful pull so the parent can refresh.
-->
<template>
  <div class="flex flex-col gap-2.5 p-4 bg-card border border-border rounded-lg">
    <div class="flex items-center gap-2 flex-wrap">
      <span class="font-semibold text-text">Cloud sync</span>
      <!-- provider switcher: relocating a wrong pick is one dropdown away -->
      <Select
        :modelValue="settings.active"
        :options="providerOptions"
        optionLabel="label"
        optionValue="value"
        class="text-sm w-44"
        @update:modelValue="onSwitch"
      />
      <span v-if="session.connected" class="text-xs text-muted">· {{ session.email }}</span>
      <div v-if="session.connected" class="ml-auto flex gap-2">
        <Button v-if="active.hasCredential" outlined size="small" label="Forget saved login" @click="forget" />
        <Button outlined size="small" label="Disconnect" @click="disconnect" />
      </div>
    </div>

    <!-- reconnecting from a stored credential -->
    <p v-if="!session.connected && reconnecting" class="basis-full m-0 text-[0.72rem] text-muted">Reconnecting…</p>

    <!-- connect: the form the active connector asks for (connector.ts) -->
    <form v-else-if="!session.connected" class="flex flex-wrap gap-2 items-center" @submit.prevent="onConnect">
      <template v-if="connector?.auth === 'password'">
        <InputText v-model="email" type="email" placeholder="Email" autocomplete="username" required class="flex-1 min-w-48" />
        <Password
          v-model="password"
          placeholder="Password"
          required
          :feedback="false"
          toggleMask
          inputClass="w-full"
          :inputProps="{ autocomplete: 'current-password' }"
          class="flex-1 min-w-48"
        />
      </template>
      <!-- OAuth: the provider's own popup does the signing in, so all we can be
           asked for is setup values (Drive's OAuth client ID + secret). -->
      <template v-else-if="connector?.auth === 'oauth'">
        <label v-for="f in connector.oauthFields ?? []" :key="f.key" class="basis-full flex flex-col gap-0.5">
          <span class="text-[0.7rem] uppercase tracking-wide text-muted">{{ f.label }}</span>
          <Password
            v-if="f.secret"
            :modelValue="oauthValues[f.key] ?? ''"
            required
            :feedback="false"
            toggleMask
            inputClass="w-full"
            :inputProps="{ autocomplete: 'off', spellcheck: 'false' }"
            @update:modelValue="oauthValues[f.key] = ($event ?? '') as string"
          />
          <InputText
            v-else
            :modelValue="oauthValues[f.key] ?? ''"
            spellcheck="false"
            autocapitalize="off"
            required
            @update:modelValue="oauthValues[f.key] = ($event ?? '') as string"
          />
          <span v-if="f.hint" class="text-[0.7rem] text-muted">{{ withOrigin(f.hint) }}</span>
        </label>
      </template>
      <Button :label="busy ? 'Connecting…' : 'Connect'" :disabled="busy" type="submit" />
      <label class="basis-full flex items-center gap-2 text-xs text-muted">
        <Checkbox v-model="remember" :binary="true" />
        keep me signed in on this account (stored encrypted)
      </label>
      <p class="basis-full m-0 text-[0.72rem] text-muted">
        {{ remember
          ? "Saved encrypted to your own server so you don't set this up again — decrypted only in this browser to connect."
          : "Stays in this browser tab only — never saved, never sent to the server." }}
      </p>
    </form>

    <!-- connected -->
    <div v-else class="flex flex-col gap-2.5">
      <label class="flex flex-col gap-0.5">
        <span class="text-[0.7rem] uppercase tracking-wide text-muted">.amc file path</span>
        <InputText
          v-model="path"
          type="text"
          placeholder="/Backups/movies.amc — full path to the file (a folder or blank also works)"
          spellcheck="false"
          autocapitalize="off"
          @keyup.enter="applyPath"
          @blur="applyPath"
        />
        <span class="text-[0.7rem] text-muted">
          Point this at a specific file (recommended). Import reads it; push writes
          back to exactly this path.
        </span>
      </label>
      <label class="flex items-center gap-2 text-xs text-muted">
        <Checkbox v-model="deep" :binary="true" @change="refresh" />
        search subfolders
      </label>

      <ul v-if="files.length" class="list-none flex flex-col gap-2 mt-1 p-0 m-0">
        <li v-for="f in files" :key="f.name" class="flex items-center gap-2.5">
          <span class="flex-1 min-w-0 truncate text-text text-sm" v-tooltip.top="f.name">{{ f.name }}</span>
          <span class="text-[0.72rem] text-muted flex-shrink-0">{{ human(f.size) }}</span>
          <Button
            size="small"
            :disabled="!!importing"
            :label="importing === f.name ? shortLabel : 'Import'"
            @click="pullFile(f)"
          />
        </li>
      </ul>

      <div v-if="importing" class="flex flex-col gap-1 mt-0.5">
        <div class="text-xs text-muted">{{ phaseText }}</div>
        <div class="h-2 bg-elevated rounded overflow-hidden">
          <div
            class="h-full bg-gold transition-[width] duration-200"
            :class="indeterminate ? 'w-[35%] animate-pulse' : ''"
            :style="indeterminate ? undefined : { width: pPct + '%' }"
          />
        </div>
      </div>
      <p v-else-if="!files.length" class="basis-full m-0 text-[0.72rem] text-muted">
        No <code class="bg-elevated px-1.5 rounded">.amc</code> files {{ path ? `at "${path}"` : "at your account root" }}.
      </p>
    </div>

    <p v-if="error" class="text-danger text-sm m-0">{{ error }}</p>

    <ConfirmDialog
      v-if="replaceAsk"
      :title="replaceAsk.title"
      :message="replaceAsk.message"
      :confirm-label="replaceAsk.confirmLabel"
      :danger="replaceAsk.danger"
      @confirm="replaceAsk.settle(true)"
      @cancel="replaceAsk.settle(false)"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount } from "vue";
import Button from "primevue/button";
import InputText from "primevue/inputtext";
import Password from "primevue/password";
import Select from "primevue/select";
import Checkbox from "primevue/checkbox";
import {
  cloudSession as session,
  cloudSettings as settings,
  saveActivePath,
  loadCloudConfig,
  connect,
  autoConnect,
  switchProvider,
  forgetCredential,
  disconnect as cloudDisconnect,
  listAmc,
  pull,
  linkedLibraries,
} from "./cloud";
import ConfirmDialog from "./ConfirmDialog.vue";
import { connectorFor, providerList, type CloudAmcFile } from "./connector";
import type { CatalogRow } from "./api";
import { withWakeLock } from "./wakelock";
import type { ImportPhase } from "../browser/import";

// Straight from the connector registry, so registering a backend is all it
// takes to make it pickable (connector.ts).
const providerOptions = providerList();

const emit = defineEmits<{ imported: [catalogId: string] }>();

const email = ref("");
const password = ref("");
const remember = ref(false);
const busy = ref(false);
const reconnecting = ref(false);
const error = ref("");
const files = ref<CloudAmcFile[]>([]);
const importing = ref<string | null>(null);
const path = ref("");
const deep = ref(true);
/** Values for the active connector's oauthFields, keyed by field key. */
const oauthValues = ref<Record<string, string>>({});

// null only if a stored row names a provider this build has no connector for.
const connector = computed(() => {
  try {
    return connectorFor(settings.active);
  } catch {
    return null;
  }
});

/** Connector hints spell the deploy's own origin as {origin}. */
function withOrigin(hint: string): string {
  return hint.replace("{origin}", location.origin);
}

const active = computed(() => settings.providers[settings.active] ?? { path: "", hasCredential: false });

type Phase = "download" | ImportPhase | "";
const phase = ref<Phase>("");
const pDone = ref(0);
const pTotal = ref(0);
const pPct = computed(() => (pTotal.value ? Math.round((pDone.value / pTotal.value) * 100) : 0));
const indeterminate = computed(() => phase.value === "reading" || (!pTotal.value && phase.value !== ""));
const phaseText = computed(() => {
  switch (phase.value) {
    case "download": return `Downloading ${human(pDone.value)} / ${human(pTotal.value)}`;
    case "reading": return "Reading file…";
    case "hashing": return `Preparing ${pDone.value} / ${pTotal.value}`;
    case "posters": return `Posters ${pDone.value} / ${pTotal.value}`;
    case "rows": return `Importing ${pDone.value} / ${pTotal.value}`;
    default: return "Starting…";
  }
});
const shortLabel = computed(() => {
  switch (phase.value) {
    case "download": return pTotal.value ? `${pPct.value}%` : "Downloading…";
    case "reading": return "Reading…";
    case "hashing": return "Preparing…";
    case "posters": return "Posters…";
    case "rows": return "Importing…";
    default: return "…";
  }
});

onMounted(async () => {
  await loadCloudConfig();
  path.value = active.value.path;
  remember.value = active.value.hasCredential;
  if (active.value.hasCredential && !session.connected) {
    reconnecting.value = true;
    try {
      if (await autoConnect(settings.active)) refresh();
    } finally {
      reconnecting.value = false;
    }
  } else if (session.connected) {
    refresh(); // still connected from before this panel was unmounted
  }
});

async function onSwitch(provider: string) {
  error.value = "";
  files.value = [];
  oauthValues.value = {};
  reconnecting.value = true;
  try {
    await switchProvider(provider);
    path.value = active.value.path;
    remember.value = active.value.hasCredential;
    if (session.connected) refresh();
  } catch (e) {
    error.value = msg(e);
  } finally {
    reconnecting.value = false;
  }
}

async function onConnect() {
  busy.value = true;
  error.value = "";
  try {
    const creds =
      connector.value?.auth === "oauth"
        ? { ...oauthValues.value }
        : { email: email.value, password: password.value };
    await connect(settings.active, creds, remember.value);
    password.value = "";
    path.value = active.value.path;
    refresh();
  } catch (e) {
    error.value = msg(e);
  } finally {
    busy.value = false;
  }
}

function disconnect() {
  cloudDisconnect();
  files.value = [];
  error.value = "";
}

async function forget() {
  error.value = "";
  try {
    await forgetCredential(settings.active);
    remember.value = false;
  } catch (e) {
    error.value = msg(e);
  }
}

async function refresh() {
  error.value = "";
  const provider = session.provider;
  try {
    const found = await listAmc(path.value, deep.value);
    if (session.provider === provider) files.value = found; // else: switched meanwhile
  } catch (e) {
    error.value = msg(e);
  }
}

async function applyPath() {
  const next = path.value.trim();
  path.value = next;
  error.value = "";
  try {
    await saveActivePath(next);
  } catch (e) {
    error.value = msg(e);
  }
  refresh();
}

/** Open "this replaces a library" question, or null. */
const replaceAsk = ref<{
  title: string; message: string; confirmLabel: string; danger: boolean; settle: (ok: boolean) => void;
} | null>(null);

// Set once a library was opened over this panel: it may be the one to replace.
let gone = false;
onBeforeUnmount(() => { gone = true; });

/** Importing replaces the library already linked to this file; ask first when
 *  that one holds edits the cloud file does not, or may hold letters it can't. */
async function mayReplace(f: CloudAmcFile, linked: CatalogRow[]): Promise<boolean> {
  const legacy = linked.some((c) => c.text_encoding !== "utf-8");
  const pending = linked.reduce((n, c) => n + Math.max(0, c.content_rev - c.synced_rev), 0);
  if (!pending && !legacy) return true;
  const names = linked.map((c) => `"${c.name || "(untitled)"}"`).join(", ");
  try {
    return await new Promise<boolean>((resolve) => {
      replaceAsk.value = {
        title: pending ? "Unsynced changes will be lost" : "Replace library",
        confirmLabel: pending ? "Import and discard them" : "Import",
        danger: pending > 0,
        message:
          `Importing "${f.name}" replaces ${names}.` +
          (pending
            ? ` ${pending} change${pending === 1 ? " was" : "s were"} never synced to the cloud.`
            : "") +
          (legacy
            ? ' Letters that the .amc file can\'t store come back as their replacement (such as "a" for "ā").'
            : ""),
        settle: resolve,
      };
    });
  } finally {
    replaceAsk.value = null;
  }
}

async function pullFile(f: CloudAmcFile) {
  if (importing.value) return;
  importing.value = f.name;
  phase.value = "download";
  pDone.value = 0;
  pTotal.value = 0;
  error.value = "";
  try {
    const linked = await linkedLibraries(f);
    if (gone || !(await mayReplace(f, linked))) return;
    const id = await withWakeLock(() =>
      pull(f, linked, (d, t, ph) => {
        phase.value = ph;
        pDone.value = d;
        pTotal.value = t;
      }),
    );
    files.value = []; // session dropped after import (ephemeral)
    emit("imported", id);
  } catch (e) {
    error.value = msg(e);
  } finally {
    importing.value = null;
    phase.value = "";
  }
}

function human(n: number): string {
  if (!n) return "";
  const u = ["B", "KB", "MB", "GB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 && i > 0 ? 1 : 0)} ${u[i]}`;
}

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
</script>
