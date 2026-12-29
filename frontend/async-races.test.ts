// Late responses must not land on the wrong film, list or settings.
//
// These run the REAL setup() of MovieDetail / MovieListView / ConflictDialog / …:
// the SFC script is compiled here, its ./api and ./cloud imports are replaced by
// mocks, and it is mounted with a no-op renderer (no DOM library is installed),
// so templates are not covered, except ConflictDialog's and CatalogsView's,
// rendered to a string, and MovieListView's poster cell.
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
import { cf as realCf, UnfinishedReimportError } from "./api";
import * as realCloud from "./cloud";
import * as connectors from "./connector";
import * as bulk from "./bulk";

const importAmcFile = vi.hoisted(() => vi.fn());
vi.mock("./api", async (original) => ({ ...(await original<object>()), importAmcFile }));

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
  const c0 = vnode.component as any;
  return { s: c0.setupState as any, exposed: () => c0.exposed, unmount: () => app.unmount() };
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
      updateMovie: vi.fn(async (id: string, p: object): Promise<unknown> =>
        ({ ...((await cf.getMovie(id)) as object), ...p, content_rev: 9 })),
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
    // Typing that ends on the loaded value is no change, so it is not sent.
    const loaded = start ? Number(start) * (key === "rating" ? 10 : 1) : key === "number" ? 0 : -1;
    expect(cf.updateMovie.mock.calls[0][1]).toEqual(stored === loaded ? {} : { [key]: stored });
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
    expect(props.onChanged).toHaveBeenCalledWith({ ...film("A", { poster_key: "keyA" }), content_rev: 5 });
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
    expect(props.onChanged).toHaveBeenCalledWith(expect.objectContaining({ id: "A", content_rev: 5 }));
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

  it("exposes a failed save's error until a save succeeds", async () => {
    const { s, cf, exposed } = await setup();
    s.form.original_title = "x";
    await settle();
    cf.updateMovie.mockRejectedValueOnce(new Error("500"));
    expect(await s.save()).toBe(false);
    expect(exposed().error.value).toBe("500");
    expect(await s.save()).toBe(true);
    expect(exposed().error.value).toBe("");
  });

  it("a plain save ends clean and leaves untouched custom values as stored", async () => {
    const { s, cf } = await setup({ getMovie: vi.fn(async (id: string) => film(id, { custom_values: '{"SEEN":"1"}' })) });
    s.form.original_title = "x";
    await settle();
    expect(s.dirty).toBe(true);
    expect(await s.save()).toBe(true);
    expect(cf.updateMovie.mock.calls[0][1]).toEqual({ original_title: "x" });
    await settle();
    expect(s.dirty).toBe(false);
  });

  /** A server row that another device can edit too. */
  function server(over: Record<string, unknown> = {}) {
    const row = film("A", { year: 1999, custom_values: '{"A":"1","B":"1"}', extras: [{ id: "e", title: "t" }], ...over });
    return {
      row,
      getMovie: vi.fn(async () => structuredClone(row)),
      updateMovie: vi.fn(async (_id: string, p: object): Promise<unknown> =>
        ({ ...structuredClone(Object.assign(row, structuredClone(p))), content_rev: 2 })),
    };
  }

  it("sends only what was edited, and shows the other device's edits after the save", async () => {
    const { row, ...api } = server();
    const { s, cf } = await setup(api);
    Object.assign(row, { year: 2001, custom_values: '{"A":"1","B":"other"}', extras: [{ id: "e", title: "other" }] });
    s.form.original_title = "x";
    s.custom.A = "2";
    expect(await s.save()).toBe(true);
    expect(cf.updateMovie.mock.calls[0][1]).toEqual({ original_title: "x", custom_values: '{"A":"2","B":"other"}' });
    expect(s.form.year).toBe(2001);
    expect(s.custom).toEqual({ A: "2", B: "other" });
    expect(s.extras).toEqual([{ id: "e", title: "other" }]);

    // The next save starts from what the server returned.
    s.extras[0].title = "mine";
    expect(await s.save()).toBe(true);
    expect(cf.updateMovie.mock.calls[1][1]).toEqual({ extras: [{ id: "e", title: "mine" }] });
    await settle();
    expect(s.dirty).toBe(false);
  });

  it("sends what was typed during a save with the next one, and nothing else", async () => {
    const { row, ...api } = server();
    const { s, cf } = await setup(api);
    s.form.original_title = "first";
    const saved = s.save();
    s.form.year = 2005;
    s.custom.B = "2";
    s.extras[0].title = "typed";
    expect(await saved).toBe(false);
    await settle();
    expect(s.dirty).toBe(true);
    expect(cf.updateMovie.mock.calls[0][1]).toEqual({ original_title: "first" });
    expect(await s.save()).toBe(true);
    expect(cf.updateMovie.mock.calls[1][1]).toEqual({
      year: 2005, custom_values: '{"A":"1","B":"2"}', extras: [{ id: "e", title: "typed" }],
    });
    expect(row.original_title).toBe("first");
  });

  it("undoes an edit whose save was stored but reported as failed", async () => {
    const { row, ...api } = server();
    const { s, cf } = await setup(api);
    const loaded = structuredClone(row);
    cf.updateMovie.mockImplementationOnce(async (_id: string, p: object) => {
      Object.assign(row, structuredClone(p));
      throw new Error("Failed to fetch");
    });
    s.form.original_title = "wrong";
    s.custom.A = "wrong";
    s.extras[0].title = "wrong";
    expect(await s.save()).toBe(false);
    s.form.original_title = loaded.original_title;
    s.custom.A = "1";
    s.extras[0].title = "t";
    expect(await s.save()).toBe(true);
    expect(row).toEqual(loaded);
    // Confirmed now, so the next save is back to edits only.
    s.form.year = 2005;
    await s.save();
    expect(cf.updateMovie.mock.calls[2][1]).toEqual({ year: 2005 });
  });

  it("sends the watched flag along with an edited watch date", async () => {
    const { row, ...api } = server({ checked: 1, date_watched: 100 });
    const { s } = await setup(api);
    Object.assign(row, { checked: 0, date_watched: 0 }); // unwatched on another device
    s.dateWatched = new Date(2020, 0, 1);
    await s.save();
    expect(row.checked).toBe(1);
  });

  it("still asks before an edit makes a duplicate, by title or custom field", async () => {
    const { row: _row, ...api } = server();
    const { s, cf, props } = await setup(api);
    Object.assign(props, { siblings: [film("B", { custom_values: '{"A":"dup"}' })] });
    await settle();
    s.form.original_title = "film B";
    void s.save();
    expect(s.dupe.id).toBe("B");
    s.answerDupe(false);
    props.settings = { ...fields.DEFAULT_SETTINGS, duplicate_field: "custom_A" };
    await settle();
    s.custom.A = "dup";
    void s.save();
    expect(s.dupe.id).toBe("B");
    s.answerDupe(false);
    await settle();
    expect(cf.updateMovie).not.toHaveBeenCalled();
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
    expect(props.onChanged).toHaveBeenCalledWith({ ...film("A"), content_rev: 2 });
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
  const props = reactive({ catalog, onChanged });
  const { s, unmount } = mount(comp, props);
  await settle();
  return { s, cf, api, goBack, onChanged, unmount, props };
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

describe("one film's change updates the list without reloading it", () => {
  const ids = (s: { sorted: { id: string }[] }) => s.sorted.map((m) => m.id);
  const saved = (id: string, rev: number, over: object = {}) => ({ ...film(id, { extras: [{}] }), ...over, content_rev: rev });
  const rows = (...ids: string[]) => ids.map((id) => { const { extras: _e, ...row } = film(id); return row; });

  async function setup(over: object = {}) {
    const m = await mountList({ listMovies: vi.fn(async () => rows("A", "B")), ...over });
    m.cf.listMovies.mockClear();
    return m;
  }

  it("a save, a create and a delete never call listMovies", async () => {
    const { s, cf } = await setup({
      createMovie: vi.fn(async () => ({ ...film("N", { number: 2 }), content_rev: 5 })),
      setPictureFromUrl: vi.fn(async () => saved("N", 6, { number: 2, poster_key: "k" })),
    });
    s.onRow(saved("A", 4, { original_title: "new" }));
    expect(s.movies.find((m: { id: string }) => m.id === "A").original_title).toBe("new");
    await s.doCreate({}, "http://x/p.jpg");
    expect(ids(s)).toEqual(["N", "B", "A"]);
    expect(s.movies[0].poster_key).toBe("k");
    for (const m of s.movies) {
      expect(m).not.toHaveProperty("extras");
      expect(m).not.toHaveProperty("content_rev");
    }
    s.onDeleted("B", 7);
    expect(ids(s)).toEqual(["N", "A"]);
    expect(s.contentRev).toBe(7);
    expect(cf.listMovies).not.toHaveBeenCalled();
  });

  it("sorts a changed film like the server: number, shown title, id", async () => {
    const { s } = await setup();
    s.onRow(saved("A", 4, { translated_title: "Zed" }));
    expect(ids(s)).toEqual(["B", "A"]);
    s.onRow(saved("A", 5, { translated_title: "FILM B" }));
    expect(ids(s)).toEqual(["A", "B"]);
    s.onRow(saved("B", 6, { number: 9 }));
    expect(ids(s)).toEqual(["B", "A"]);
  });

  it("an older response arriving last changes neither the row nor the revision", async () => {
    const { s } = await setup();
    s.onRow(saved("A", 5, { original_title: "a new", poster_key: "new" }));
    s.onRow(saved("A", 4, { original_title: "a new", poster_key: "old" }));
    expect(s.movies[0]).toMatchObject({ original_title: "a new", poster_key: "new" });
    expect(s.contentRev).toBe(5);
  });

  it("ignores a film that is no longer in the list", async () => {
    const { s } = await setup();
    s.onDeleted("A", 5);
    s.onRow(saved("A", 4));
    s.onRow(saved("X", 6));
    expect(ids(s)).toEqual(["B"]);
  });

  it("unsaved edits survive a poster change, and Discard goes back to the stored row", async () => {
    const { s, cf } = await setup();
    s.openDetail("A");
    s.detailRef = { dirty: true, discard() { this.dirty = false; } };
    s.applyLive({ id: "A", original_title: "typed" });
    s.onRow(saved("A", 4, { poster_key: "k" }));
    s.applyLive({ id: "A", original_title: "typed more" });
    s.onRow(saved("B", 5));
    expect(s.movies[0]).toMatchObject({ original_title: "typed more", poster_key: "k" });
    s.confirmDiscard();
    expect(s.movies[0]).toMatchObject({ original_title: "film A", poster_key: "k" });
    expect(cf.listMovies).not.toHaveBeenCalled();
  });

  it("Discard after a failed save reloads: the save may have been stored", async () => {
    const { s, cf } = await setup();
    s.openDetail("A");
    s.detailRef = { dirty: true, error: "update movie -> 500", discard() { this.dirty = false; } };
    s.applyLive({ id: "A", original_title: "typed" });
    cf.listMovies.mockResolvedValue([film("A", { original_title: "stored" })]);
    s.confirmDiscard();
    await settle();
    expect(s.movies[0].original_title).toBe("stored");
    expect(cf.listMovies).toHaveBeenCalledOnce();
  });

  it("a libraries list read before a save does not lower the revision", async () => {
    const { s, props } = await setup();
    s.onRow(saved("A", 5));
    props.catalog = { ...catalog, content_rev: 4 };
    await settle();
    expect(s.contentRev).toBe(5);
    props.catalog = { ...catalog, content_rev: 6 };
    await settle();
    expect(s.contentRev).toBe(6);
  });

  it("Discard after a reload goes back to the reloaded row", async () => {
    const { s, cf } = await setup();
    s.openDetail("A");
    s.detailRef = { dirty: true, discard() { this.dirty = false; } };
    s.applyLive({ id: "A", original_title: "typed" });
    cf.listMovies.mockResolvedValue([film("A", { original_title: "elsewhere" })]);
    await s.refresh();
    expect(s.movies[0].original_title).toBe("typed");
    s.confirmDiscard();
    expect(s.movies[0].original_title).toBe("elsewhere");
  });

  it("a full list requested before the change is loaded again, not shown", async () => {
    const { s, cf } = await setup();
    const old = deferred<unknown>();
    cf.listMovies.mockReturnValueOnce(old.promise);
    void s.refresh();
    cf.listMovies.mockResolvedValue([film("A", { original_title: "new" }), film("B")]);
    s.onRow(saved("A", 4, { original_title: "new" }));
    await settle();
    old.resolve(rows("A", "B"));
    await settle();
    expect(s.movies[0].original_title).toBe("new");
    expect(cf.listMovies).toHaveBeenCalledTimes(2);
  });

  it("a create that a full list overtook reloads instead of adding its row", async () => {
    const d = deferred<unknown>();
    const { s, cf } = await setup({ createMovie: vi.fn(() => d.promise) });
    const creating = s.doCreate({}, "");
    await s.refresh();
    cf.listMovies.mockResolvedValue(rows("R"));
    d.resolve({ ...film("N"), content_rev: 4 });
    await creating;
    expect(ids(s)).toEqual(["R"]);
  });

  it("a save that finishes after the workspace closed still reaches the libraries list", async () => {
    const { s, onChanged, unmount } = await setup();
    unmount();
    s.onRow(saved("A", 4));
    expect(onChanged).toHaveBeenCalledOnce();
  });
});

describe("listMovies while films change between its pages", () => {
  /** Serves `films` in pages; `between(n)` runs after request n. */
  function serve(films: { id: string }[], between: (n: number) => void) {
    let n = 0;
    const fetch = vi.fn(async (path: string) => {
      const q = new URL(path, "http://x").searchParams;
      const [limit, offset] = [Number(q.get("limit")), Number(q.get("offset"))];
      const res = Response.json({ movies: films.slice(offset, offset + limit), total: films.length });
      between(++n);
      return res;
    });
    vi.stubGlobal("fetch", fetch);
    return fetch;
  }
  const many = () => Array.from({ length: 1100 }, (_, i) => ({ id: `f${i}` }));
  const load = async () => (await realCf.listMovies("c")).map((m) => m.id);

  it("reads an unchanged library once", async () => {
    const films = many();
    const fetch = serve(films, () => {});
    expect(await load()).toEqual(films.map((m) => m.id));
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["a delete", (f: { id: string }[]) => { f.splice(3, 1); }],
    ["a film moving to a later page", (f: { id: string }[]) => { f.splice(900, 0, ...f.splice(3, 1)); }],
    ["a film moving to an earlier page", (f: { id: string }[]) => { f.splice(3, 0, ...f.splice(900, 1)); }],
  ])("starts over after %s", async (_name, change) => {
    const films = many();
    serve(films, (n) => { if (n === 1) change(films); });
    expect(await load()).toEqual(films.map((m) => m.id));
  });

  it("gives up restarting when the library never stops changing", async () => {
    const films = many();
    const fetch = serve(films, () => { films.shift(); });
    expect((await load()).length).toBeGreaterThan(1000);
    expect(fetch.mock.calls.length).toBeLessThan(10);
  });
});

describe("MovieListView thumbnails", () => {
  // Compiles the real template: the bug sat between the poster cell's vnode
  // hooks and the cache. DataTable is a stub that mounts the rows in `visible`.
  // The stubs need a root element: the renderer cannot remove a fragment.
  async function setup(rows: ReturnType<typeof film>[]) {
    const fetches: { key: string; ok: (url: string) => void; fail: (e: Error) => void }[] = [];
    const cf = {
      catalogInfo: async () => ({ ...catalog, custom_field_defs: [] }),
      listMovies: vi.fn(async (): Promise<unknown> => rows),
      posterObjectUrl: vi.fn((key: string) => {
        const d = deferred<string>();
        fetches.push({ key, ok: d.resolve, fail: d.reject });
        return d.promise;
      }),
    };
    const visible = reactive(new Set(rows.map((r) => r.id)));
    const shown: Record<string, string | undefined> = {};
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let detail: any;
    let rev = 1;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const srcOf = (v: any): string | undefined => v?.type === "img" ? v.props.src
      : Array.isArray(v?.children) ? v.children.map(srcOf).find(Boolean) : undefined;
    const Row = {
      props: ["data", "columns"],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      render(this: any) {
        const cells = this.columns.flatMap((c: Vue.VNode) => (c.children as Vue.Slots).body?.({ data: this.data }) ?? []); // ?. — template comments
        shown[this.data.id] = cells.map(srcOf).find(Boolean);
        return h("tr", cells);
      },
    };
    const DataTable = {
      inheritAttrs: false,
      props: ["value"],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      render(this: any) {
        return h("table", this.value.filter((m: { id: string }) => visible.has(m.id))
          .map((m: { id: string }) => h(Row, { key: m.id, data: m, columns: this.$slots.default() })));
      },
    };
    const stub = { default: () => null };
    const comp = await loadSfc("./MovieListView.vue", {
      vue: Vue, "./fields": fields, "./syncstatus": syncstatus,
      "./api": { cf, settings: { get: async () => structuredClone(fields.DEFAULT_SETTINGS) } },
      "./nav": { goBack() {}, pushView() {}, dropView() {} }, "./cloud": { transfers: {} },
      "primevue/datatable": { default: DataTable }, "primevue/column": stub,
      "primevue/button": stub, "primevue/inputtext": stub,
      "./MovieDetail.vue": { default: { inheritAttrs: false, render(this: Vue.ComponentPublicInstance) { detail = this.$attrs; return null; } } },
    }, true);
    const app = renderer.createApp(comp, { catalog, initialMovieId: rows[0].id, onChanged() {} });
    app.directive("tooltip", {});
    app.mount({});
    await settle();
    const change = {
      "in place": async (id: string, poster_key: string | null) => { detail.onLive({ id, poster_key }); await settle(); },
      "by a save": async (id: string, poster_key: string | null) => {
        rows = rows.map((r) => (r.id === id ? { ...r, poster_key } as typeof r : { ...r }));
        await detail["on-changed"]({ ...rows.find((r) => r.id === id), content_rev: ++rev });
        await settle();
      },
    };
    return { fetches, keys: () => fetches.map((f) => f.key), visible, shown, change, unmount: () => app.unmount() };
  }

  it.each(["in place", "by a save"] as const)("follow a poster_key changed %s", async (how) => {
    const { fetches, keys, shown, change } = await setup([film("A", { poster_key: "old" }), film("B")]);
    await change[how]("A", "new");
    expect(keys()).toEqual(["old", "new"]);
    fetches[1].ok("blob:new");
    await settle();
    fetches[0].ok("blob:old"); // the late response
    await settle();
    expect(shown.A).toBe("blob:new");
    await change[how]("A", null);
    expect(shown.A).toBeUndefined();
    await change[how]("B", "first");
    fetches[2].ok("blob:first");
    await settle();
    expect(shown.B).toBe("blob:first");
  });

  it("share one fetch between films with the same key, also when one leaves", async () => {
    const { fetches, keys, visible, shown, change } = await setup(["A", "B"].map((id) => film(id, { poster_key: "k" })));
    visible.delete("A");
    await settle();
    fetches[0].ok("blob:k");
    await settle();
    expect(shown.B).toBe("blob:k");
    await change["in place"]("A", "other"); // off screen: nothing to load
    expect(shown.B).toBe("blob:k");
    expect(keys()).toEqual(["k"]);
  });

  it("keep the cap, skip rows scrolled away, and use the key current when a slot frees", async () => {
    const { fetches, keys, visible, change } = await setup([..."ABCDEFG"].map((id) => film(id, { poster_key: `k${id}` })));
    expect(keys()).toEqual(["kA", "kB", "kC", "kD"]);
    visible.delete("E");
    await change["in place"]("F", "kF2");
    fetches[0].ok("blob:A");
    await settle();
    expect(keys().slice(4)).toEqual(["kF2"]);
  });

  it("retry a failed fetch when the row scrolls back, not on every update", async () => {
    const { fetches, keys, visible, change } = await setup([film("A", { poster_key: "k" })]);
    fetches[0].fail(new Error("offline"));
    await settle();
    await change["by a save"]("A", "k");
    expect(keys()).toEqual(["k"]);
    visible.delete("A");
    await settle();
    visible.add("A");
    await settle();
    expect(keys()).toEqual(["k", "k"]);
  });

  it("revoke every object URL on unmount, also one that arrives later", async () => {
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const { fetches, unmount } = await setup([film("A", { poster_key: "a" }), film("B", { poster_key: "b" })]);
    fetches[0].ok("blob:a");
    await settle();
    unmount();
    fetches[1].ok("blob:b");
    await settle();
    expect(revoke.mock.calls.flat()).toEqual(["blob:a", "blob:b"]);
    revoke.mockRestore();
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
      vue: Vue, "./api": { cf: { catalogInfo: async () => fresh } }, "./cloud": {}, "./syncstatus": syncstatus,
      "primevue/button": { default: Button },
      "primevue/dialog": { default: (_p: object, { slots }: Vue.SetupContext) => [slots.default?.(), slots.footer?.()] },
    }, true);
    const html = await renderToString(Vue.createSSRApp(comp, { catalog, onResolved() {} }));
    const button = (label: string) => html.match(/<button[^>]*>/gi)!.find((b) => b.includes(`aria-label="${label}`))!;
    expect(button("Cancel")).not.toMatch(/ disabled/);
    expect(button("Compare")).not.toMatch(/ disabled/);
    expect(button("Take remote")).toMatch(/ disabled/); // the row is not known yet
  });

  it("warns against closing the tab while Take remote runs, not while Push mine does", async () => {
    const notice = "keep this tab open";
    const never = () => new Promise(() => {});
    for (const [choice, shown] of [["Take remote", true], ["Push mine", false]] as const) {
      let dialog!: Vue.Slots;
      const comp = await loadSfc("./ConflictDialog.vue", {
        vue: Vue, "./api": { cf: { catalogInfo: async () => fresh } }, "./syncstatus": syncstatus,
        "./cloud": { transfers: { c: { notice } }, reimportFromOrigin: never, syncCatalogToOrigin: never },
        "primevue/button": { default: () => null },
        "primevue/dialog": { default: (_p: object, { slots }: Vue.SetupContext) => { dialog = slots; return null; } },
      }, true);
      mount(comp, { catalog, onResolved() {} });
      await settle();
      const html = () => renderToString(Vue.createSSRApp({ render: () => dialog.default!() }));
      expect(await html()).not.toContain(notice);
      dialog.footer!().find((b) => b.props?.label?.startsWith(choice))!.props!.onClick();
      expect((await html()).includes(notice)).toBe(shown);
    }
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

  it("in the libraries list, a refused export shows its reason and the row as it is now", async () => {
    const listCatalogs = vi.fn(async (): Promise<unknown[]> => [{ ...catalog, synced_rev: 3 }]);
    const downloadAmcFile = vi.fn(async () => { throw new Error("not finished"); });
    const comp = await loadSfc("./CatalogsView.vue", {
      vue: Vue, "./api": { cf: { listCatalogs }, downloadAmcFile, UnfinishedReimportError, session: () => ({}) },
      "./syncstatus": syncstatus, "./nav": {},
      "./cloud": { transfers: {}, cloudSession: {}, cloudSettings: {}, checkRemoteStates: async () => {}, anyTransferActive: () => false },
    });
    const { s } = mount(comp, {});
    await settle();
    expect(s.chipKind(s.catalogs[0])).toBe("synced");
    listCatalogs.mockResolvedValue([halfDone]);
    await s.onExport(s.catalogs[0]);
    expect(s.chipKind(s.catalogs[0])).toBe("conflict"); // what offers "Resolve…"
    expect(s.error).toBe("not finished");
    expect(s.dialog).toBe(null); // no override for any other refusal
    expect(s.busyId).toBe(null);
  });

  it("asks before a download changes characters, and stops quietly when declined", async () => {
    const listCatalogs = vi.fn(async () => [catalog]);
    let titles = ["Ida"];
    const saved = vi.fn();
    const downloadAmcFile = async (_id: string, _n: string, o: { confirmInexact(t: string[]): Promise<boolean> }) => {
      if (!(await o.confirmInexact(titles))) throw new DOMException("cancelled", "AbortError");
      saved();
    };
    const comp = await loadSfc("./CatalogsView.vue", {
      vue: Vue, "./api": { cf: { listCatalogs }, downloadAmcFile, session: () => ({}) },
      "./syncstatus": syncstatus, "./nav": {},
      "./cloud": { transfers: {}, cloudSession: {}, cloudSettings: {}, checkRemoteStates: async () => {}, anyTransferActive: () => false },
    });
    const { s } = mount(comp, {});
    await settle();

    const declined = s.downloadLocal(catalog);
    await settle();
    expect(s.dialog.message).toContain(`1 film contains characters that the .amc file of "${catalog.name}"`);
    expect(s.dialog.items).toEqual(["Ida"]);
    s.settleDialog("cancel");
    await declined;
    expect(saved).not.toHaveBeenCalled();
    expect(s.error).toBe("");
    expect(s.busyId).toBe(null);

    titles = Array.from({ length: 40 }, (_, i) => `film ${i}`);
    const accepted = s.downloadLocal(catalog);
    await settle();
    expect(s.dialog.message).toContain("40 films contain");
    expect(s.dialog.items).toEqual(titles);
    s.settleDialog("confirm");
    await accepted;
    expect(saved).toHaveBeenCalledOnce();
  });

  it("can ask while a library is open: the prompt is outside the list's v-else", () => {
    const source = readFileSync(new URL("./CatalogsView.vue", import.meta.url), "utf8");
    const roots = parse(source).descriptor.template!.ast!.children.map((n) => (n as { tag?: string }).tag);
    expect(roots).toContain("ConfirmDialog");
  });

  it.each([["utf-8", false], ["windows-1252", true]])("taking the cloud file of a %s library warns of replaced letters: %s", async (text_encoding, warns) => {
    const row = { ...catalog, text_encoding };
    const dialog = await loadSfc("./ConflictDialog.vue", {
      vue: Vue, "./api": { cf: { catalogInfo: async () => fresh } }, "./cloud": {}, "./syncstatus": syncstatus,
      "primevue/button": { default: Button },
      "primevue/dialog": { default: (_p: object, { slots }: Vue.SetupContext) => slots.default?.() },
    }, true);
    const html = await renderToString(Vue.createSSRApp(dialog, { catalog: row, onResolved() {} }));
    expect(html.includes("as their replacement")).toBe(warns);

    const list = await loadSfc("./CatalogsView.vue", {
      vue: Vue, "./api": { cf: { listCatalogs: async () => [row], catalogInfo: async () => fresh } },
      "./syncstatus": syncstatus, "./nav": {},
      "./cloud": { transfers: {}, cloudSession: {}, cloudSettings: {}, checkRemoteStates: async () => {}, anyTransferActive: () => false },
    });
    const { s } = mount(list, {});
    await settle();
    const asking = s.onReimport(row);
    await settle();
    expect(s.dialog.message.includes("as their replacement")).toBe(warns);
    s.settleDialog("cancel");
    await asking;
  });

  it("the confirm dialog lists every item", async () => {
    const comp = await loadSfc("./ConfirmDialog.vue", {
      vue: Vue, "primevue/button": { default: () => null },
      "primevue/dialog": { default: (_p: object, { slots }: Vue.SetupContext) => slots.default?.() },
    }, true);
    const html = await renderToString(Vue.createSSRApp(comp, { title: "t", items: ["Ida", "Paweł"] }).directive("tooltip", {}));
    expect(html.match(/<li/g)).toHaveLength(2);
    expect(html).toContain("Paweł");
  });

  describe("in the libraries list, exporting an unfinished re-import", () => {
    type Options = { allowIncomplete?: boolean; onMissingPosters?: (n: number) => void };
    async function setup(download: (id: string, name: string, o: Options) => Promise<void>) {
      const downloadAmcFile = vi.fn(download);
      const comp = await loadSfc("./CatalogsView.vue", {
        vue: Vue, "./api": { cf: { listCatalogs: async () => [halfDone] }, downloadAmcFile, UnfinishedReimportError, session: () => ({}) },
        "./syncstatus": syncstatus, "./nav": {},
        "./cloud": { transfers: {}, cloudSession: {}, cloudSettings: {}, checkRemoteStates: async () => {}, anyTransferActive: () => false },
      });
      const { s } = mount(comp, {});
      await settle();
      const exporting = s.onExport({ ...s.catalogs[0], name: "Films.amc" });
      await settle();
      return { s, downloadAmcFile, exporting };
    }
    const refuse = async (_id: string, _name: string, o: Options) => {
      if (!o.allowIncomplete) throw new UnfinishedReimportError(2);
    };

    it("offers the incomplete copy, and cancelling exports nothing", async () => {
      const { s, downloadAmcFile, exporting } = await setup(refuse);
      expect(s.dialog).toMatchObject({ confirmLabel: "Export incomplete copy", danger: true });
      expect(s.dialog.message).toMatch(/has not finished.*the 2 films still here/);
      s.settleDialog("cancel");
      await exporting;
      expect(downloadAmcFile).toHaveBeenCalledOnce();
      expect(s.busyId).toBe(null);
    });

    it("confirming downloads it under a name that says so", async () => {
      const { s, downloadAmcFile, exporting } = await setup(refuse);
      s.settleDialog("confirm");
      await exporting;
      expect(downloadAmcFile).toHaveBeenCalledTimes(2);
      expect(downloadAmcFile.mock.calls[1]).toMatchObject(["c", "INCOMPLETE - Films.amc", { allowIncomplete: true }]);
      expect(s.error).toBe("");
      expect(s.busyId).toBe(null);
    });

    it.each([[1, "1 poster "], [2, "2 posters "]])("tells how many posters the copy lacks: %i", async (n, text) => {
      const { s, exporting } = await setup(async (id, name, o) => {
        await refuse(id, name, o);
        o.onMissingPosters?.(n);
      });
      s.settleDialog("confirm");
      await exporting;
      expect(s.error).toContain(`without ${text}`);
    });

    it("offers nothing when no films are left, and says so", async () => {
      const { s, downloadAmcFile, exporting } = await setup(async () => { throw new UnfinishedReimportError(0); });
      expect(s.dialog).toBe(null);
      await exporting;
      expect(downloadAmcFile).toHaveBeenCalledOnce();
      expect(s.error).toContain("no films to export");
    });

    it("does not ask for a healthy library", async () => {
      const { s, downloadAmcFile, exporting } = await setup(async () => {});
      await exporting;
      expect(s.dialog).toBe(null);
      expect(downloadAmcFile.mock.calls).toMatchObject([["c", "Films.amc", { allowIncomplete: false }]]);
    });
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

describe("closing the tab", () => {
  const withWakeLock = (fn: () => unknown) => fn();
  const api = { cf: { listCatalogs: async () => [] }, importAmcFile, session: () => ({}) };
  const viewModules = { vue: Vue, "./api": api, "./syncstatus": syncstatus, "./nav": {}, "./cloud": { ...realCloud, checkRemoteStates: async () => {} } };

  /** The real libraries view; `blocked` closes the tab and tells whether the browser would ask. */
  async function openTab() {
    const listeners: Record<string, (e: unknown) => void> = {};
    vi.stubGlobal("window", { addEventListener: (type: string, f: () => void) => { listeners[type] = f; }, removeEventListener() {} });
    const { unmount } = mount(await loadSfc("./CatalogsView.vue", viewModules), {});
    await settle();
    const blocked = () => {
      const preventDefault = vi.fn();
      listeners.beforeunload({ preventDefault });
      return preventDefault.mock.calls.length > 0;
    };
    return { blocked, unmount };
  }

  async function startFileImport() {
    const { s, unmount } = mount(await loadSfc("./CatalogImport.vue", {
      vue: Vue, "./api": api, "./cloud": realCloud, "./wakelock": { withWakeLock },
    }), {});
    s.onPick({ target: { files: [{ name: "a.amc" }] } });
    return { s, unmount };
  }

  async function startCloudImport() {
    const mega = connectors.connectorFor("mega");
    const file = { name: "a.amc", size: 1, fingerprint: "f", node: {} };
    vi.spyOn(mega, "login").mockResolvedValue({ session: {}, email: "" });
    vi.spyOn(mega, "refresh").mockImplementation(async (x) => x);
    vi.spyOn(mega, "listAmc").mockResolvedValue([]);
    vi.spyOn(mega, "sourceRefOf").mockReturnValue(null);
    vi.spyOn(mega, "download").mockResolvedValue(new Uint8Array(1));
    vi.spyOn(realCf, "listCatalogs").mockResolvedValue([]);
    await realCloud.connect("mega", {});
    const { s, unmount } = mount(await loadSfc("./CloudSync.vue", {
      vue: Vue, "./cloud": { ...realCloud, loadCloudConfig: async () => {} }, "./connector": connectors, "./wakelock": { withWakeLock }, "./syncstatus": syncstatus,
    }), {});
    void s.pullFile(file);
    return { s, unmount };
  }

  it.each([["file", startFileImport], ["cloud", startCloudImport]])(
    "asks first during a %s import, also once its panel is gone, but not before or after", async (_kind, start) => {
      const tab = await openTab();
      for (const fails of [false, true]) {
        const importing = deferred<string>(); // settles after the rollback
        importAmcFile.mockReset().mockReturnValue(importing.promise);
        expect(tab.blocked()).toBe(false);
        const { s, unmount } = await start();
        await vi.waitFor(() => expect(importAmcFile).toHaveBeenCalledOnce());
        expect(tab.blocked()).toBe(true);
        unmount(); // a library was opened
        expect(tab.blocked()).toBe(true);
        expect(realCloud.importNotices()).toEqual([expect.stringContaining("delete it and import the file again")]);
        if (fails) importing.reject(new Error("offline"));
        else importing.resolve("new");
        await settle();
        expect(s.error).toBe(fails ? "offline" : "");
        expect(tab.blocked()).toBe(false);
        expect(realCloud.importNotices()).toEqual([]);
      }
      tab.unmount();
      realCloud.disconnect();
      vi.restoreAllMocks();
    });

  it("asks first during a bulk add, also once its dialog is gone, but not before or after", async () => {
    const tab = await openTab();
    const search = deferred<unknown[]>();
    const { s, unmount } = mount(await loadSfc("./BulkImportDialog.vue", {
      vue: Vue, "./cloud": realCloud, "./fields": fields, "./bulk": bulk,
      "./api": { omdb: { keyState: async () => ({ hasKey: true }), search: () => search.promise } },
    }), { catalogId: "c", movies: [], duplicateField: "", onChanged() {} });
    s.text = "Heat (1995)";
    expect(tab.blocked()).toBe(false);
    const running = s.start();
    await settle();
    expect(tab.blocked()).toBe(true);
    expect(realCloud.transfers).not.toHaveProperty("c"); // the library stays usable
    unmount();
    expect(tab.blocked()).toBe(true);
    expect(realCloud.importNotices()).toEqual([expect.stringContaining("remaining films")]);
    search.resolve([]);
    await running;
    expect(tab.blocked()).toBe(false);
    tab.unmount();
  });

  it("the bulk add dialog shows its warning during a run", async () => {
    const comp = await loadSfc("./BulkImportDialog.vue", {
      vue: Vue, "./cloud": realCloud, "./fields": fields, "./bulk": bulk, "./api": {},
      "primevue/button": { default: () => null }, "primevue/textarea": { default: () => null },
      "primevue/dialog": { default: (_p: object, { slots }: Vue.SetupContext) => slots.default?.() },
    }, true);
    const html = () => renderToString(Vue.createSSRApp(comp, { catalogId: "c", movies: [], duplicateField: "", onChanged() {} }));
    expect(await html()).not.toContain("Keep this tab open");
    const tx = realCloud.beginBulkAdd();
    expect(await html()).toContain("remaining films");
    tx.end();
  });

  it.each([
    ["utf-8", 0, null],
    ["windows-1252", 0, { title: "Replace library", confirmLabel: "Import", danger: false, letters: true }],
    ["utf-8", 2, { title: "Unsynced changes will be lost", confirmLabel: "Import and discard them", danger: true, letters: false }],
    ["windows-1252", 2, { title: "Unsynced changes will be lost", confirmLabel: "Import and discard them", danger: true, letters: true }],
  ])("a cloud import over a %s library with %i unsynced changes asks: %j", async (text_encoding, pending, asks) => {
    const row = { ...catalog, text_encoding, content_rev: 3, synced_rev: 3 - pending };
    const clean = { ...catalog, name: "other", text_encoding: "utf-8", content_rev: 3, synced_rev: 3 };
    const pull = vi.fn(async () => "new");
    const { s, unmount } = mount(await loadSfc("./CloudSync.vue", {
      vue: Vue, "./connector": connectors, "./wakelock": { withWakeLock }, "./syncstatus": syncstatus,
      "./cloud": { ...realCloud, loadCloudConfig: async () => {}, linkedLibraries: async () => [row, clean], pull },
    }), {});
    for (const ok of [false, true]) {
      pull.mockClear();
      const importing = s.pullFile({ name: "a.amc" });
      await settle();
      if (asks) {
        const { letters, ...dialog } = asks;
        expect(s.replaceAsk).toMatchObject(dialog);
        expect(s.replaceAsk.message).toContain('replaces "lib", "other".');
        expect(s.replaceAsk.message.includes("as their replacement")).toBe(letters);
        expect(s.replaceAsk.message.includes("2 changes were never synced")).toBe(asks.danger);
        s.replaceAsk.settle(ok);
      }
      await importing;
      expect(pull).toHaveBeenCalledTimes(ok || !asks ? 1 : 0);
    }
    unmount();
  });

  it("shows what it would do for as long as an import runs, not for a push", async () => {
    const none = { default: () => null };
    const comp = await loadSfc("./CatalogsView.vue", {
      ...viewModules, "primevue/button": none, "primevue/progressbar": none, "./CatalogImport.vue": none,
      "./CloudSync.vue": none, "./ConfirmDialog.vue": none, "./ConflictDialog.vue": none,
    }, true);
    const html = () => renderToString(Vue.createSSRApp(comp).directive("tooltip", {}));
    const push = realCloud.beginTransfer("c", "building");
    expect(await html()).not.toContain("Keep this tab open");
    const tx = realCloud.beginImport("reading");
    expect(await html()).toContain("Keep this tab open");
    tx.end();
    push.end();
    expect(await html()).not.toContain("Keep this tab open");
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

  it("pickScope keeps what another device changed, and saves nothing when it can't read that", async () => {
    const get = vi.fn(async () => structuredClone(fields.DEFAULT_SETTINGS));
    const { s, api } = await mountList({}, { get });
    get.mockRejectedValueOnce(new Error("offline"));
    await s.pickScope("year");
    expect(api.save).not.toHaveBeenCalled();
    expect(s.searchField).toBe("year");
    get.mockResolvedValue(stored as fields.AppSettings);
    await s.pickScope("country");
    expect(api.save).toHaveBeenCalledWith({ ...stored, search_field: "country" });
    expect(s.settings.rating_source).toBe("rt");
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
