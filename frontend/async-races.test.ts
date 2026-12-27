// Late responses must not land on the wrong film, list or settings.
//
// These run the REAL setup() of MovieDetail / MovieListView / ConflictDialog / …:
// the SFC script is compiled here, its ./api and ./cloud imports are replaced by
// mocks, and it is mounted with a no-op renderer (no DOM library is installed),
// so templates are not covered, except ConflictDialog's, rendered to a string.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { transformWithOxc } from "vite";
import { parse, compileScript } from "vue/compiler-sfc";
import * as Vue from "vue";
import { renderToString } from "vue/server-renderer";
import Button from "primevue/button";
import PrimeVue from "primevue/config";
import InputText from "primevue/inputtext";
import * as fields from "./fields";
import * as syncstatus from "./syncstatus";

const { nextTick, reactive, h, createRenderer } = Vue;

async function loadSfc(file: string, modules: Record<string, unknown>, inlineTemplate = false) {
  const source = readFileSync(new URL(file, import.meta.url), "utf8");
  const { descriptor } = parse(source, { filename: file });
  const ts = compileScript(descriptor, { id: "t", fs: undefined, inlineTemplate }).content;
  const js = (await transformWithOxc(ts, "sfc.ts")).code
    .replace(/^import\s+(\w+)\s+from\s+"([^"]+)";?/gm, 'const $1 = __m("$2").default;')
    .replace(/^import\s+\{([^}]*)\}\s+from\s+"([^"]+)";?/gm,
      (_m, names: string, mod: string) => `const {${names.replace(/\s+as\s+/g, ": ")}} = __m("${mod}");`)
    .replace(/^export default/m, "return");
  return new Function("__m", js)((id: string) => modules[id] ?? {}) as Vue.Component;
}

const renderer = createRenderer<object, object>({
  createElement: () => ({}), createText: () => ({}), createComment: () => ({}),
  insert() {}, remove() {}, setText() {}, setElementText() {}, patchProp() {},
  parentNode: () => null, nextSibling: () => null,
});

/** Mount with an empty template; returns the live setup state. */
function mount(comp: Vue.Component, props: Record<string, unknown>) {
  let vnode!: Vue.VNode;
  const c = { ...(comp as object), render: () => null } as Vue.Component;
  const app = renderer.createApp({ render: () => (vnode = h(c, { ...props })) });
  app.mount({});
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { s: (vnode.component as any).setupState as any, unmount: () => app.unmount() };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
const settle = async () => { for (let i = 0; i < 10; i++) { await Promise.resolve(); await nextTick(); } };

const film = (id: string, over: Record<string, unknown> = {}) => ({
  id, catalog_id: "c", number: 1, original_title: `film ${id}`, url: "", poster_key: null,
  pic_path: "", custom_values: "{}", checked: 0, date_watched: 0, extras: [], ...over,
});

beforeEach(() => {
  vi.stubGlobal("window", {
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {}, removeEventListener() {},
  });
  vi.stubGlobal("document", { addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal("localStorage", { getItem: () => null, setItem() {} });
});

describe("MovieDetail", () => {
  async function setup(over: Record<string, unknown> = {}) {
    const cf = {
      getMovie: vi.fn(async (id: string): Promise<unknown> => film(id)),
      updateMovie: vi.fn(async (id: string, p: object): Promise<unknown> => ({ ...film(id), ...p, content_rev: 9 })),
      setPicture: vi.fn(),
      setPictureFromUrl: vi.fn(),
      deleteMovie: vi.fn(),
      posterObjectUrl: vi.fn(async (k: string) => `blob:${k}`),
      ...over,
    };
    const comp = await loadSfc("./MovieDetail.vue", {
      vue: Vue, "./fields": fields, "./api": { cf, extinfo: {} },
      "./ratings": { ttOf: () => null, RATING_SOURCES: [] },
    });
    const props = reactive({
      movieId: "A", defs: [], siblings: [], settings: fields.DEFAULT_SETTINGS,
      onChanged: vi.fn(), onDeleted: vi.fn(),
    });
    const m = mount(comp, props);
    await settle();
    return { cf, props, ...m };
  }

  // "<" is Backspace. Each key edits what the box shows after the last redraw.
  it.each([
    ["length", "", "95.30", 95, "95"],
    ["length", "", "1.5<", 1, "1"],
    ["length", "5", "<", -1, ""],
    ["length", "", "99999999999", 2147483647, "2147483647"],
    ["length", "", "-99999999999", -2147483648, "-2147483648"],
    ["number", "7", ".25", 7, "7"],
    ["number", "7", "<", 0, "0"],
    ["number", "", "99999999999", 2147483647, "2147483647"],
    ["rating", "", "7.045", 70, "7"],
    ["rating", "", "0.5", 5, "0.5"],
    ["rating", "", "0", -1, ""],
    ["rating", "10", "0", 100, "10"],
  ])("%s %j + keys %j: stores %d, shows %j only once committed", async (key, start, keys, stored, shown) => {
    const { s, cf } = await setup({
      getMovie: async (id: string) =>
        film(id, { length: Number(start || -1), number: Number(start), rating: start ? Number(start) * 10 : -1 }),
    });
    const set = key === "rating" ? s.setRating : key === "number" ? (_: string, v: string) => s.setNumber(v) : s.setInt;
    const value = () => (key === "rating" ? s.ratingDec(key) : key === "number" ? s.form.number : s.numOrBlank(key));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let box: any;
    renderer.createApp({
      render: () => h(InputText, {
        ref: (r) => { box = r; },
        modelValue: s.boxText(key, value()),
        "onUpdate:modelValue": (v?: string) => set(key, v ?? ""),
      }),
    }).use(PrimeVue, { unstyled: true }).mount({});
    const shows = () => box.d_value ?? ""; // InputText holds undefined for a blank start
    if (key === "number" && !start) box.writeValue(""); // select all, delete
    await settle();
    for (const c of keys) {
      const text = c === "<" ? shows().slice(0, -1) : shows() + c;
      // A number input reports "" for text that is not a number yet.
      if (text !== "-") box.writeValue(text);
      else box.d_value = text;
      await settle();
      expect(shows()).toBe(text);
    }
    expect(s.form[key]).toBe(stored);
    await s.save();
    expect((cf.updateMovie.mock.calls[0] as unknown[])[1]).toMatchObject({ [key]: stored });
    expect(s.dirty).toBe(false);
    s.typing = null; // the template's @change / @focusout
    await settle();
    expect(shows()).toBe(shown);
    expect(s.form[key]).toBe(stored);
    expect(s.dirty).toBe(false);
  });

  it("drops half-typed text when another film opens", async () => {
    const { s, props } = await setup();
    s.setInt("length", "95.3");
    expect(s.boxText("year", 1999)).toBe("1999"); // only the box being typed in
    props.movieId = "B";
    await settle();
    expect(s.boxText("length", s.form.length ?? "")).toBe("");
  });

  it("keeps a slow poster fetch off the film opened meanwhile", async () => {
    const d = deferred<unknown>();
    const { s, props, cf } = await setup({ setPictureFromUrl: vi.fn(() => d.promise) });
    void s.applyPosterUrl("http://x/a.jpg");
    props.movieId = "B";
    await settle();
    d.resolve({ ...film("A", { poster_key: "keyA" }), content_rev: 5 });
    await settle();
    expect((cf.setPictureFromUrl.mock.calls[0] as unknown[])[0]).toMatchObject({ id: "A" });
    expect(s.form).toMatchObject({ id: "B", poster_key: null });
    expect(s.posterSrc).toBe("");
    expect(props.onChanged).toHaveBeenCalledWith(5);
  });

  it("uploads a file to the film it was picked for", async () => {
    const d = deferred<unknown>();
    const { s, props, cf } = await setup({ setPicture: vi.fn(() => d.promise) });
    void s.onFile({ target: { files: [new Blob(["x"])] } });
    props.movieId = "B";
    await settle();
    d.resolve({ ...film("A", { poster_key: "keyA" }), content_rev: 5 });
    await settle();
    expect((cf.setPicture.mock.calls[0] as unknown[])[0]).toMatchObject({ id: "A" });
    expect(s.form).toMatchObject({ id: "B", poster_key: null });
    expect(props.onChanged).toHaveBeenCalledWith(5);
  });

  it("ignores a late load, and shows no film when the load fails", async () => {
    const a = deferred<unknown>();
    const { s, props, cf } = await setup();
    cf.getMovie.mockImplementation((id) => (id === "B" ? a.promise : Promise.resolve(film(id))));
    props.movieId = "B";
    await settle();
    props.movieId = "C";
    await settle();
    a.resolve(film("B"));
    await settle();
    expect(s.form.id).toBe("C");

    cf.getMovie.mockRejectedValue(new Error("offline"));
    props.movieId = "D";
    await settle();
    expect(s.form.id).toBeUndefined();
    expect(s.error).toContain("offline");
    expect(s.dirty).toBe(false);
  });

  it("keeps text typed during a save, still dirty", async () => {
    const d = deferred<unknown>();
    const { s, cf } = await setup({ updateMovie: vi.fn(() => d.promise) });
    s.form.original_title = "first";
    await settle();
    const saved = s.save();
    await settle();
    s.form.original_title = "second";
    await settle();
    d.resolve({ ...film("A", { original_title: "first", year: 1999 }), content_rev: 2 });
    expect(await saved).toBe(false);
    await settle();
    expect(s.form).toMatchObject({ original_title: "second", year: 1999 });
    expect(s.dirty).toBe(true);
    // A poster change persists on its own; a save must not send a stale key.
    expect((cf.updateMovie.mock.calls[0] as unknown[])[1]).not.toHaveProperty("poster_key");
  });

  it("a plain save ends clean and leaves untouched custom values as stored", async () => {
    const { s, cf } = await setup({ getMovie: vi.fn(async (id: string) => film(id, { custom_values: '{"SEEN":"1"}' })) });
    s.form.original_title = "x";
    await settle();
    expect(s.dirty).toBe(true);
    expect(await s.save()).toBe(true);
    expect((cf.updateMovie.mock.calls[0] as unknown[])[1]).toMatchObject({ custom_values: '{"SEEN":"1"}' });
    await settle();
    expect(s.dirty).toBe(false);
  });

  it("saves on Ctrl+S, only when dirty and no dialog is open", async () => {
    const { s, cf } = await setup();
    let dialog: object | null = null;
    vi.stubGlobal("document", { querySelector: () => dialog });
    const press = async (over: object = {}) => {
      const e = { key: "s", ctrlKey: true, preventDefault: vi.fn(), ...over };
      s._keyListener(e);
      await settle();
      return e.preventDefault;
    };
    expect(await press()).toHaveBeenCalled(); // clean: no save, no browser dialog either
    s.form.original_title = "x";
    await settle();
    expect(await press({ altKey: true })).not.toHaveBeenCalled();
    dialog = {};
    await press();
    expect(cf.updateMovie).not.toHaveBeenCalled();
    dialog = null;
    await press();
    expect(cf.updateMovie).toHaveBeenCalledOnce();
    expect(s.dirty).toBe(false);
  });

  it("does not apply a save response to another film", async () => {
    const d = deferred<unknown>();
    const { s, props } = await setup({ updateMovie: vi.fn(() => d.promise) });
    void s.save();
    await settle();
    props.movieId = "B";
    await settle();
    d.resolve({ ...film("A"), content_rev: 2 });
    await settle();
    expect(s.form).toMatchObject({ id: "B", original_title: "film B" });
    expect(props.onChanged).toHaveBeenCalledWith(2);
  });

  it("reports a delete under the deleted film's id, even after unmount", async () => {
    const d = deferred<number>();
    const { s, props, unmount } = await setup({ deleteMovie: vi.fn(() => d.promise) });
    void s.confirmDelete();
    unmount();
    d.resolve(7);
    await settle();
    expect(props.onDeleted).toHaveBeenCalledWith("A", 7);
  });
});

const catalog = {
  id: "c", name: "lib", source_ref: "mega:x", content_rev: 3, synced_rev: 1,
  remote_checked_at: 1, remote_state: "match",
};
class RemoteMovedError extends Error {}

async function mountList(over: Record<string, unknown> = {}, settingsApi: object = {}, sync = vi.fn(), nav: object = {}) {
  const cf = {
    catalogInfo: vi.fn(async (): Promise<unknown> => ({ ...catalog, custom_field_defs: [{ tag: "old" }] })),
    listMovies: vi.fn(async (): Promise<unknown> => [film("A"), film("B")]),
    ...over,
  };
  const goBack = vi.fn();
  const api = { get: vi.fn(async () => structuredClone(fields.DEFAULT_SETTINGS)), save: vi.fn(async (s: unknown) => s), ...settingsApi };
  const comp = await loadSfc("./MovieListView.vue", {
    vue: Vue, "./fields": fields, "./syncstatus": syncstatus, "./api": { cf, settings: api },
    "./nav": { goBack, pushView: vi.fn(), dropView: vi.fn(), ...nav },
    "./cloud": { transfers: {}, syncCatalogToOrigin: sync, RemoteMovedError },
  });
  const onChanged = vi.fn();
  const { s, unmount } = mount(comp, { catalog, onChanged });
  await settle();
  return { s, cf, api, goBack, onChanged, unmount };
}

describe("MovieListView conflict resolution", () => {
  it("reloads films and field defs after Take remote and closes the dead detail unsaved", async () => {
    const { s, cf, goBack, onChanged } = await mountList();
    s.openDetail("A");
    const detail = { dirty: true, discard: vi.fn(), save: vi.fn() };
    s.detailRef = detail;
    const old = deferred<unknown>();
    cf.listMovies.mockReturnValueOnce(old.promise);
    void s.refresh(); // still in flight when the rows are replaced
    cf.listMovies.mockResolvedValue([film("N")]);
    cf.catalogInfo.mockResolvedValue({ ...catalog, content_rev: 8, custom_field_defs: [{ tag: "new" }] });
    await s.onConflictDone();
    old.resolve([film("A"), film("B")]);
    await settle();
    expect(s.movies.map((m: { id: string }) => m.id)).toEqual(["N"]);
    expect(s.defs).toEqual([{ tag: "new" }]);
    expect(detail.discard).toHaveBeenCalled();
    expect(detail.save).not.toHaveBeenCalled();
    expect(goBack).toHaveBeenCalledOnce();
    expect(onChanged).toHaveBeenCalled();
  });

  it("Push mine leaves the open film and its unsaved edits alone", async () => {
    const { s, goBack } = await mountList();
    s.openDetail("A");
    const detail = { dirty: true, discard: vi.fn(), save: vi.fn() };
    s.detailRef = detail;
    s.applyLive({ id: "A", original_title: "typed" });
    await s.onConflictDone();
    expect(goBack).not.toHaveBeenCalled();
    expect(detail.discard).not.toHaveBeenCalled();
    expect(s.movies[0].original_title).toBe("typed");
  });

  it("opens the dialog with a fresh row when the push finds the remote moved", async () => {
    const { s, cf } = await mountList({}, {}, vi.fn(async () => { throw new RemoteMovedError(); }));
    cf.catalogInfo.mockResolvedValue({ ...catalog, remote_state: "differs", custom_field_defs: [] });
    await s.onSyncClick();
    expect(s.conflictRow).toMatchObject({ remote_state: "differs" });
  });

  it("a finished delete closes the detail only if that film is still open", async () => {
    const { s, goBack } = await mountList();
    s.openDetail("B");
    s.onDeleted("A", 4);
    expect(goBack).not.toHaveBeenCalled();
    s.onDeleted("B", 5);
    expect(goBack).toHaveBeenCalledOnce();
  });
});

describe("a change that finishes after the workspace was closed", () => {
  const nav = () => ({ goBack: vi.fn(), pushView: vi.fn(), dropView: vi.fn() });

  it("a create is reported but opens no film; an open workspace opens it", async () => {
    const d = deferred<unknown>();
    const n = nav();
    const { s, onChanged, unmount } = await mountList({ createMovie: vi.fn(() => d.promise) }, {}, undefined, n);
    const first = s.doCreate({}, "");
    d.resolve({ ...film("N"), content_rev: 4 });
    await first;
    expect(n.pushView).toHaveBeenCalledOnce();

    n.pushView.mockClear();
    s.selectedId = null;
    const second = s.doCreate({}, "");
    unmount();
    await second;
    expect(n.pushView).not.toHaveBeenCalled();
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it("a resolved conflict only reloads the libraries list", async () => {
    const { s, cf, onChanged, goBack, unmount } = await mountList();
    s.openDetail("A");
    unmount();
    cf.catalogInfo.mockClear();
    cf.listMovies.mockClear();
    await s.onConflictDone();
    expect(onChanged).toHaveBeenCalledOnce();
    expect(cf.catalogInfo).not.toHaveBeenCalled();
    expect(cf.listMovies).not.toHaveBeenCalled();
    expect(goBack).not.toHaveBeenCalled();
  });

  it("closing it while the replaced rows load does not navigate", async () => {
    const { s, cf, goBack, unmount } = await mountList();
    s.openDetail("A");
    const list = deferred<unknown>();
    cf.listMovies.mockReturnValueOnce(list.promise);
    const done = s.onConflictDone();
    await settle();
    unmount();
    list.resolve([film("N")]);
    await done;
    expect(goBack).not.toHaveBeenCalled();
  });

  it("is reported to the libraries list; one while it is open is not", async () => {
    const { s, cf, goBack, onChanged, unmount } = await mountList();
    await s.refresh(4);
    expect(onChanged).not.toHaveBeenCalled();
    s.openDetail("A");
    unmount();
    cf.listMovies.mockClear();
    await s.refresh(5);
    expect(onChanged).toHaveBeenCalledOnce();
    s.onDeleted("A", 6);
    expect(onChanged).toHaveBeenCalledTimes(2);
    expect(cf.listMovies).not.toHaveBeenCalled();
    expect(goBack).not.toHaveBeenCalled(); // would leave the libraries
  });
});

describe("ConflictDialog", () => {
  const fresh = { ...catalog, remote_state: "differs", content_hash: "h", content_rev: 7 };
  const halfDone = { ...fresh, content_hash: "", content_rev: 8 };

  async function setup(catalogInfo: () => Promise<unknown>) {
    const cf = { catalogInfo: vi.fn(catalogInfo), listMovies: vi.fn(async (): Promise<unknown> => ["old"]) };
    const download = vi.fn(async (): Promise<unknown> => "bytes");
    const reimport = vi.fn(async (..._a: unknown[]) => {});
    const push = vi.fn(async (..._a: unknown[]) => {});
    const comp = await loadSfc("./ConflictDialog.vue", {
      vue: Vue, "./api": { cf }, "./cloud": { reimportFromOrigin: reimport, syncCatalogToOrigin: push, downloadOriginBytes: download },
      "../amc/parser": { parseCatalog: () => ({}) },
      "../amc/transcode": { detectEncoding: () => "", toReadable: () => ({ movies: [] }) },
      "./syncdiff": { summarizeDiff: (local: unknown) => ({ local }) },
    });
    const onResolved = vi.fn();
    const { s, unmount } = mount(comp, { catalog, onResolved });
    await settle();
    return { s, cf, download, reimport, push, onResolved, unmount };
  }

  it("lets Cancel and Compare be clicked while idle", async () => {
    const comp = await loadSfc("./ConflictDialog.vue", {
      vue: Vue, "./api": { cf: { catalogInfo: async () => fresh } }, "./cloud": {},
      "primevue/button": { default: Button },
      "primevue/dialog": { default: (_p: object, { slots }: Vue.SetupContext) => [slots.default?.(), slots.footer?.()] },
    }, true);
    const html = await renderToString(Vue.createSSRApp(comp, { catalog, onResolved() {} }));
    const button = (label: string) => html.match(/<button[^>]*>/gi)!.find((b) => b.includes(`aria-label="${label}`))!;
    expect(button("Cancel")).not.toMatch(/ disabled/);
    expect(button("Compare")).not.toMatch(/ disabled/);
    expect(button("Take remote")).toMatch(/ disabled/); // the row is not known yet
  });

  it.each(["onTakeRemote", "onPushMine"])("%s reports its end after an unmount, also a failure", async (choice) => {
    for (const fails of [false, true]) {
      const { s, cf, reimport, push, onResolved, unmount } = await setup(async () => fresh);
      const d = deferred<void>();
      reimport.mockReturnValue(d.promise);
      push.mockReturnValue(d.promise);
      const running = s[choice]();
      unmount();
      cf.catalogInfo.mockClear();
      if (fails) d.reject(new Error("offline"));
      else d.resolve();
      await running;
      expect(onResolved).toHaveBeenCalledExactlyOnceWith("c");
      expect(cf.catalogInfo).not.toHaveBeenCalled();
    }
  });

  it.each(["onTakeRemote", "onPushMine"])("drops the comparison when %s fails, and compares the films as they are now", async (choice) => {
    const { s, cf, download, reimport, push } = await setup(async () => fresh);
    await s.onCompare();
    expect(s.diff).toEqual({ local: ["old"] });
    reimport.mockRejectedValue(new Error("edited"));
    push.mockRejectedValue(new Error("edited"));
    await s[choice]();
    expect(s.diff).toBe(null);
    cf.listMovies.mockResolvedValue(["new"]);
    await s.onCompare();
    expect(s.diff).toEqual({ local: ["new"] });

    // One still running when the choice fails is just as outdated.
    await s[choice]();
    const d = deferred<unknown>();
    download.mockReturnValueOnce(d.promise);
    const comparing = s.onCompare();
    await s[choice]();
    d.resolve("bytes");
    await comparing;
    expect(s.diff).toBe(null);
    expect(s.comparing).toBe(false);
  });

  it("explains a refused Push mine with the row as it is now", async () => {
    const { s, cf, push, onResolved } = await setup(async () => fresh);
    push.mockRejectedValueOnce(new Error("not finished"));
    cf.catalogInfo.mockResolvedValue(halfDone);
    await s.onPushMine();
    expect(s.error).toBe("not finished");
    expect(s.unfinished).toBe(true);
    expect(onResolved).not.toHaveBeenCalled();
  });

  it("in the libraries list, a late end closes only its own library's dialog", async () => {
    const listCatalogs = vi.fn(async () => [catalog]);
    const comp = await loadSfc("./CatalogsView.vue", {
      vue: Vue, "./api": { cf: { listCatalogs } }, "./syncstatus": syncstatus, "./nav": {},
      "./cloud": { transfers: {}, cloudSession: {}, cloudSettings: {}, checkRemoteStates: async () => {}, anyTransferActive: () => false },
    });
    vi.stubGlobal("localStorage", { getItem: () => null, setItem() {} });
    const { s } = mount(comp, {});
    await settle();
    listCatalogs.mockClear();
    s.conflictFor = { ...catalog, id: "other" };
    s.onConflictResolved("c");
    expect(s.conflictFor).toMatchObject({ id: "other" });
    s.onConflictResolved("other");
    expect(s.conflictFor).toBe(null);
    expect(listCatalogs).toHaveBeenCalledTimes(2);
  });

  it("Take remote agrees to the current revision, not the one in the list", async () => {
    const { s, reimport, onResolved } = await setup(async () => fresh);
    expect(s.pending).toBe(6);
    await s.onTakeRemote();
    expect(reimport.mock.calls[0][2]).toBe(7);
    expect(onResolved).toHaveBeenCalledOnce();
  });

  it("allows Push mine for a library that was merely never synced", async () => {
    const { s, push } = await setup(async () => ({ ...fresh, content_hash: null, last_sync_at: null }));
    await s.onPushMine();
    expect(push).toHaveBeenCalledOnce();
  });

  it("blocks Push mine after an unfinished re-import, found on open", async () => {
    const { s, push, reimport } = await setup(async () => halfDone);
    await s.onPushMine();
    expect(push).not.toHaveBeenCalled();
    await s.onTakeRemote();
    expect(reimport).toHaveBeenCalledOnce();
  });

  it("blocks Push mine once Take remote fails halfway, and lets it be retried", async () => {
    const { s, cf, push, reimport, onResolved } = await setup(async () => fresh);
    reimport.mockRejectedValueOnce(new Error("offline"));
    cf.catalogInfo.mockResolvedValue(halfDone);
    await s.onTakeRemote();
    expect(s.error).toBe("offline");
    await s.onPushMine();
    expect(push).not.toHaveBeenCalled();
    await s.onTakeRemote();
    expect(reimport.mock.calls[1][2]).toBe(8);
    expect(onResolved).toHaveBeenCalledOnce();
  });

  it("picks no side while the current row is unknown, until a retry reads it", async () => {
    const { s, cf, push, reimport } = await setup(async () => { throw new Error("offline"); });
    await s.onPushMine();
    await s.onTakeRemote();
    expect([push, reimport].some((f) => f.mock.calls.length)).toBe(false);
    expect(s.loadError).toContain("offline");
    cf.catalogInfo.mockResolvedValue(fresh);
    await s.loadInfo();
    await s.onTakeRemote();
    expect(reimport).toHaveBeenCalledOnce();
  });
});

describe("settings that were never loaded", () => {
  const stored = { ...fields.DEFAULT_SETTINGS, rating_source: "rt" };

  it("pickScope refuses to save them, and saves the real ones once they load", async () => {
    const get = vi.fn().mockRejectedValue(new Error("offline"));
    const { s, api } = await mountList({}, { get });
    expect(s.error).toContain("settings");
    await s.pickScope("year");
    expect(api.save).not.toHaveBeenCalled();
    get.mockResolvedValue(stored);
    await s.pickScope("country");
    expect(api.save).toHaveBeenCalledWith({ ...stored, search_field: "country" });
    expect(s.error).toBe("");
  });

  it("the Settings dialog refuses to save them until a retry loads them", async () => {
    const get = vi.fn().mockRejectedValue(new Error("offline"));
    const save = vi.fn(async (x: unknown) => x);
    const key = { keyState: async () => ({ hasKey: false, personal: false }) };
    const comp = await loadSfc("./SettingsDialog.vue", {
      vue: Vue, "./fields": fields, "./api": { settings: { get, save }, omdb: key, tmdb: key },
      "./regions": { regionOptions: () => [], defaultRegion: () => "US" },
      "./theme": { getThemeMode: () => "system", setThemeMode() {} },
    });
    const { s } = mount(comp, { defs: [] });
    await settle();
    await s.save();
    expect(save).not.toHaveBeenCalled();
    expect(s.loadError).toBe("offline");
    get.mockResolvedValue(stored);
    await s.loadDraft();
    await s.save();
    expect(save).toHaveBeenCalledWith(stored);
  });
});

describe("ftBoolean custom values", () => {
  it("reads and writes them like the desktop app", () => {
    for (const v of [undefined, "", "0", "False", "false", "FALSE"]) expect(fields.customBool(v), String(v)).toBe(false);
    for (const v of ["1", "True", "true", "-1", "yes"]) expect(fields.customBool(v), v).toBe(true);
    expect(fields.customBoolValue(true)).toBe("True");
    expect(fields.customBoolValue(false)).toBe("");
  });
});
