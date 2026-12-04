import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const CLIENT = path.join(import.meta.dirname, "..", "lib", "client.js");

/** Minimal browser shim: no timers actually fire, so tests stay deterministic. */
function boot(counts = {}) {
  const loaded = [];
  const intervals = [];
  const timeouts = [];
  const rafs = [];
  const styles = [];
  const requests = [];
  const listeners = {};

  const documentElement = {
    style: {
      props: {},
      setProperty(k, v) {
        documentElement.style.props[k] = v;
      },
    },
    attrs: {},
    setAttribute(k, v) {
      documentElement.attrs[k] = v;
    },
  };

  function makeEl(tag) {
    return {
      tagName: String(tag).toUpperCase(),
      id: "",
      textContent: "",
      isConnected: false,
      children: [],
      style: {},
      appendChild(child) {
        this.children.push(child);
        child.isConnected = true;
        if (this === head) styles.push(child);
        return child;
      },
    };
  }

  const head = makeEl("head");
  const byId = new Map();

  const document = {
    hidden: false,
    head,
    documentElement,
    createElement: makeEl,
    getElementById(id) {
      return byId.get(id) || null;
    },
    querySelectorAll(sel) {
      const v = counts[sel];
      if (Array.isArray(v)) return v;
      const n = v || 0;
      if (!n) return [];
      return new Array(n).fill(null).map(() => ({ getBoundingClientRect: () => ({ height: 200 }) }));
    },
    addEventListener(type, fn) {
      (listeners[type] = listeners[type] || []).push(fn);
    },
  };

  const sandbox = {
    console: { warn() {}, log() {} },
    document,
    performance: { now: () => Date.now() },
    PerformanceObserver: class {
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame(cb) {
      rafs.push(cb);
      return rafs.length;
    },
    setTimeout(cb, ms) {
      timeouts.push({ cb, ms });
      return timeouts.length;
    },
    clearTimeout() {},
    setInterval(cb, ms) {
      intervals.push({ cb, ms });
      return intervals.length;
    },
    clearInterval() {},
    fetch(url) {
      requests.push({ url });
      const body = url.endsWith("/config")
        ? { ok: true, config: { lazyTurns: true, pauseHidden: true, calmScroll: false } }
        : { ok: true, scan: { ranked: [], totals: { withClient: 0, clientBytes: 0, missing: [] }, concentration: 0 } };
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    },
    React: {
      createElement(type, props, ...children) {
        return { type, props: props || {}, children };
      },
      useState(initial) {
        let value = typeof initial === "function" ? initial() : initial;
        return [
          value,
          (next) => {
            value = typeof next === "function" ? next(value) : next;
          },
        ];
      },
      useEffect(fn) {
        try {
          fn();
        } catch {
          /* ignore */
        }
      },
    },
  };
  sandbox.window = sandbox;
  sandbox.__ModuleLoader__ = {
    load(entry) {
      loaded.push(entry);
      sandbox.__entry = entry;
    },
  };
  sandbox.__spy = { loaded, intervals, timeouts, rafs, styles, requests, listeners, byId, document };

  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(CLIENT, "utf8"), sandbox, { filename: "client.js" });
  return sandbox;
}

const req = (sb) => (n) => (n === "react" ? sb.React : sb[n]);

function makeCtx(sandbox, { withSlots = true } = {}) {
  const registered = [];
  const injected = [];
  const service = withSlots
    ? {
        inject(name, factory) {
          injected.push(name);
          factory();
        },
        register(decl, component) {
          registered.push({ decl, component });
          return () => {};
        },
      }
    : null;
  const ctx = {
    get(name) {
      return name === "slots" ? service : null;
    },
  };
  return { ctx, registered, injected };
}

test("the client bundle registers under its own id and only injects slots", () => {
  const sb = boot();
  assert.equal(sb.__spy.loaded.length, 1);
  assert.equal(sb.__spy.loaded[0].id, "dsh-perf-doctor");
  const exports = sb.__entry.factory(req(sb));
  assert.deepEqual(Array.from(exports.inject), ["slots"]);
  assert.equal(exports.NAME, "dsh-perf-doctor");
});

test("apply injects a stylesheet with the transcript relief rule", () => {
  const sb = boot();
  const exports = sb.__entry.factory(req(sb));
  const { ctx } = makeCtx(sb);
  exports.apply(ctx);
  const css = sb.__spy.styles.map((s) => s.textContent).join("\n");
  assert.match(css, /data-chat-turn/);
  assert.match(css, /content-visibility: auto/);
  assert.match(css, /contain-intrinsic-size: auto var\(--dpd-cv, 240px\)/);
  assert.match(css, /data-dpd-hidden/);
});

test("apply registers exactly one settings section and subscribes visibility", () => {
  const sb = boot();
  const exports = sb.__entry.factory(req(sb));
  const { ctx, registered, injected } = makeCtx(sb);
  exports.apply(ctx);
  assert.deepEqual(injected, ["settings.section"]);
  assert.equal(registered.length, 1);
  assert.equal(registered[0].decl.id, "dsh-perf-doctor");
  assert.equal(registered[0].decl.order, 915);
  assert.equal(typeof registered[0].decl.label, "function");
  assert.equal(registered[0].decl.label(), "\u6027\u80fd");
  assert.equal((sb.__spy.listeners.visibilitychange || []).length, 1);
});

test("apply is idempotent and survives a ctx without slots", () => {
  const sb = boot();
  const exports = sb.__entry.factory(req(sb));
  const { ctx, registered } = makeCtx(sb);
  exports.apply(ctx);
  exports.apply(ctx);
  assert.equal(registered.length, 1, "mount guards against a second registration");
  const bare = boot();
  const e2 = bare.__entry.factory(req(bare));
  assert.doesNotThrow(() => e2.apply({ get: () => null }));
});

test("buildCss drops the costly rules when the toggles are off", () => {
  const sb = boot();
  const exports = sb.__entry.factory(req(sb));
  const off = exports.__internals.buildCss({ lazyTurns: false, pauseHidden: false, calmScroll: false });
  assert.equal(off.trim(), "/* dsh-perf-doctor: transcript relief */");
  const all = exports.__internals.buildCss({ lazyTurns: true, pauseHidden: true, calmScroll: true });
  assert.match(all, /overscroll-behavior: contain/);
  assert.match(all, /animation-play-state: paused/);
});

test("pluginOfStack names the plugin that owns a frame", () => {
  const sb = boot();
  const exports = sb.__entry.factory(req(sb));
  const { pluginOfStack } = exports.__internals;
  assert.equal(
    pluginOfStack("Error\n    at f (file:///C:/Users/x/.dsh/profiles/desktop/node_modules/dsh-better-sidebar/lib/client.js:12:3)"),
    "dsh-better-sidebar",
  );
  assert.equal(pluginOfStack("Error\n    at f (http://127.0.0.1:56266/plugins/dsh-mnemon/client.js:9:1)"), "dsh-mnemon");
  assert.equal(
    pluginOfStack("Error\n    at f (http://h/node_modules/@deepseek-ai/dsh-ui-chat/client.js:1:1)"),
    "@deepseek-ai/dsh-ui-chat",
  );
  assert.equal(pluginOfStack(""), "unknown");
  assert.equal(pluginOfStack("Error\n    at f (app.js:1:1)"), "host-or-inline");
});

test("pluginOfStack skips this plugin's own wrapper frames", () => {
  const sb = boot();
  const exports = sb.__entry.factory(req(sb));
  const { pluginOfStack } = exports.__internals;
  const selfFirst =
    "Error\n" +
    "    at wrapped (file:///C:/p/node_modules/dsh-perf-doctor/lib/client.js:402:11)\n" +
    "    at tick (file:///C:/p/node_modules/dsh-mnemon/lib/client.js:88:5)\n";
  assert.equal(pluginOfStack(selfFirst), "dsh-mnemon", "自己的包装帧必须让位给真正的调用方");
  const onlySelf = "Error\n    at wrapped (file:///C:/p/node_modules/dsh-perf-doctor/lib/client.js:402:11)\n";
  assert.equal(pluginOfStack(onlySelf), "self-overhead");
});

test("the sampler patches the timers and restores them on stop", () => {
  const sb = boot();
  const exports = sb.__entry.factory(req(sb));
  const originalInterval = sb.setInterval;
  const originalTimeout = sb.setTimeout;
  const sampler = exports.__internals.startSampler(5000);
  assert.notEqual(sb.setInterval, originalInterval, "setInterval is wrapped while sampling");
  assert.notEqual(sb.setTimeout, originalTimeout);
  const report = sampler.stop();
  assert.equal(sb.setInterval, originalInterval, "setInterval is restored");
  assert.equal(sb.setTimeout, originalTimeout, "setTimeout is restored");
  assert.equal(typeof report.ms, "number");
  assert.ok(Array.isArray(report.rows));
  assert.equal(exports.__internals.store.sampler, null);
});

test("the sampler leaves a registered callback alone until the host fires it", () => {
  const sb = boot();
  const exports = sb.__entry.factory(req(sb));
  const sampler = exports.__internals.startSampler(5000);
  const seen = [];
  sb.setInterval(function () {
    seen.push(1);
  }, 10);
  assert.deepEqual(seen, [], "registering a wrapped timer must not invoke it");
  const report = sampler.stop();
  assert.ok(report.patched.includes("setInterval"));
});

test("the panel fetches config and scan, and never needs host.call", () => {
  const sb = boot();
  const exports = sb.__entry.factory(req(sb));
  const { ctx, registered } = makeCtx(sb);
  exports.apply(ctx);
  assert.equal(registered.length, 1);
  const urls = sb.__spy.requests.map((r) => r.url);
  assert.ok(urls.some((u) => u === "/perf-doctor/api/config"), "config is read from the http surface");
  assert.ok(urls.some((u) => u === "/perf-doctor/api/scan"), "scan is read from the http surface");
  assert.equal(sb.__spy.requests.some((r) => /host\.call/.test(String(r.url))), false);
});

test("the panel renders without throwing and shows the plugin ranking", () => {
  const sb = boot();
  const exports = sb.__entry.factory(req(sb));
  const { ctx, registered } = makeCtx(sb);
  exports.apply(ctx);
  const wrapper = registered[0].component();
  assert.ok(wrapper && wrapper.type, "the slot returns a React element");
  const node = wrapper.type();
  assert.equal(node.type, "div");
  assert.ok(Array.isArray(node.children));
});

test("probeSelectors reports which host markup really matches", () => {
  const sb = boot({ "[data-chat-flow-key]": 9, "[data-slot]": 40 });
  const exports = sb.__entry.factory(req(sb));
  const hits = exports.__internals.probeSelectors();
  const map = Object.fromEntries(hits.map((h) => [h.sel, h.count]));
  assert.equal(map["[data-chat-flow-key]"], 9);
  assert.equal(map["[data-slot]"], 40);
  assert.equal(map["[data-chat-turn]"], 0, "a miss is reported as 0, not omitted");
  assert.ok(hits.length >= 8, "every candidate is reported so a miss is visible");
  assert.equal(exports.__internals.store.probe, hits);
});

test("measureIntrinsic falls back to the slot selector and clamps the result", () => {
  const sb = boot({ '[data-slot="conversation.session"]': 6 });
  const exports = sb.__entry.factory(req(sb));
  const px = exports.__internals.measureIntrinsic();
  assert.equal(px, 200, "median height of the matched nodes");
  assert.equal(exports.__internals.store.turnSelector, '[data-slot="conversation.session"]');
});

test("measureIntrinsic returns null when no candidate matches", () => {
  const sb = boot();
  const exports = sb.__entry.factory(req(sb));
  assert.equal(exports.__internals.measureIntrinsic(), null);
  assert.equal(exports.__internals.store.turnSelector, undefined);
});

test("pluginOfUrl maps a LoAF script URL back to the owning plugin", () => {
  const sb = boot();
  const { pluginOfUrl } = sb.__entry.factory(req(sb)).__internals;
  assert.equal(pluginOfUrl("http://127.0.0.1:56266/plugins/dsh-better-sidebar/client.js"), "dsh-better-sidebar");
  assert.equal(pluginOfUrl("file:///C:/x/node_modules/dsh-mnemon/lib/client.js"), "dsh-mnemon");
  assert.equal(pluginOfUrl("file:///C:/x/node_modules/@scope/pkg/lib/client.js"), "@scope/pkg");
  assert.equal(pluginOfUrl("https://cdn.example.com/a/b.js"), "cdn.example.com");
  assert.equal(pluginOfUrl(""), "inline");
});

test("budgetOf averages frames into the three actionable slices", () => {
  const sb = boot();
  const { budgetOf } = sb.__entry.factory(req(sb)).__internals;
  assert.equal(budgetOf(null), null);
  assert.equal(budgetOf({ frames: [] }), null);
  const t = {
    frames: [
      { dur: 60, work: 30, render: 30, pre: 6, style: 18, forced: 0, blocking: 10 },
      { dur: 80, work: 50, render: 30, pre: 4, style: 20, forced: 8, blocking: 20 },
    ],
  };
  const b = budgetOf(t);
  assert.equal(b.frames, 2);
  assert.equal(b.dur, 70);
  assert.equal(b.work, 40);
  assert.equal(b.style, 19);
  assert.equal(b.pct.script, 57, "40 of 70 content ms is script");
  assert.equal(b.pct.style, 27);
  assert.equal(b.pct.forced, 6);
});

test("setDegrade only ever makes the CSS cheaper and never touches host JS", () => {
  const sb = boot();
  const exports = sb.__entry.factory(req(sb)).__internals;
  const base = exports.buildCss({ lazyTurns: true, pauseHidden: true, calmScroll: true });
  assert.equal(/contain-intrinsic-size: var\(/.test(base), false);
  exports.setDegrade(1, 30);
  const lv1 = exports.buildCss({ lazyTurns: true, pauseHidden: true, calmScroll: true });
  assert.match(lv1, /contain-intrinsic-size: var\(--dpd-cv, 240px\) !important/);
  exports.setDegrade(2, 24);
  const lv2 = exports.buildCss({ lazyTurns: true, pauseHidden: true, calmScroll: true });
  assert.match(lv2, /contain: layout style paint/);
  exports.setDegrade(0, 60);
  const back = exports.buildCss({ lazyTurns: true, pauseHidden: true, calmScroll: true });
  assert.equal(/contain: layout style paint/.test(back), false, "recovery drops the extra cost");
});

function fakeMedia(tag, attrs = {}) {
  const el = {
    tagName: tag.toUpperCase(),
    attrs: { ...attrs },
    setAttribute(k, v) {
      el.attrs[k] = String(v);
    },
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(el.attrs, k) ? el.attrs[k] : null;
    },
  };
  return el;
}

test("lazyMedia tags images and videos once, and never re-counts a stale node", () => {
  const MEDIA_SEL = "img:not([data-dpd-media]), video:not([data-dpd-media])";
  const img = fakeMedia("img");
  const vid = fakeMedia("video");
  const sb = boot({ [MEDIA_SEL]: [img, vid] });
  const internals = sb.__entry.factory(req(sb)).__internals;

  const out = internals.lazyMedia();
  // vm realms have their own Object.prototype, so compare fields not objects.
  assert.equal(out.images, 1);
  assert.equal(out.videos, 1);
  assert.equal(img.getAttribute("loading"), "lazy");
  assert.equal(img.getAttribute("decoding"), "async");
  assert.equal(vid.getAttribute("preload"), "metadata");
  assert.equal(img.getAttribute("data-dpd-media"), "1");
  assert.equal(vid.getAttribute("data-dpd-media"), "1");

  const again = internals.lazyMedia();
  assert.equal(again.images, 0, "tagged nodes are skipped even in a stale list");
  assert.equal(again.videos, 0);
  assert.equal(internals.store.media.images, 1);
  assert.equal(internals.store.media.videos, 1);
});

test("lazyMedia keeps an author's explicit loading/preload attributes", () => {
  const MEDIA_SEL = "img:not([data-dpd-media]), video:not([data-dpd-media])";
  const eager = fakeMedia("img", { loading: "eager" });
  const autoplay = fakeMedia("video", { preload: "auto" });
  const sb = boot({ [MEDIA_SEL]: [eager, autoplay] });
  const internals = sb.__entry.factory(req(sb)).__internals;

  internals.lazyMedia();
  assert.equal(eager.getAttribute("loading"), "eager");
  assert.equal(autoplay.getAttribute("preload"), "auto");
  assert.equal(eager.getAttribute("decoding"), "async", "decoding has no author intent to respect");
});

test("turning a feature off really clears its timer", () => {
  const sb = boot();
  const exports = sb.__entry.factory(req(sb));
  const store = exports.__internals.store;

  exports.__internals.startMediaLazy();
  exports.__internals.watchFrameBudget();
  assert.ok(store.mediaTimer, "media timer 应该在跑");
  assert.ok(store.degradeTimer, "降级判定应该在跑");

  // lazyMedia:false + autoDegrade:false → 两个定时器都被清掉
  store.cfg = { ...store.cfg, lazyMedia: false, autoDegrade: false };
  exports.__internals.syncTimers();
  assert.equal(store.mediaTimer, null);
  assert.equal(store.degradeTimer, null);

  // 再打开 → 重新挂上
  store.cfg = { ...store.cfg, lazyMedia: true, autoDegrade: true };
  exports.__internals.syncTimers();
  assert.ok(store.mediaTimer, "重新打开后 media timer 应该回来");
  assert.ok(store.degradeTimer, "重新打开后降级判定应该回来");
});

function textOf(node) {
  if (node == null) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join(" ");
  const kids = node.props && node.props.children != null ? node.props.children : node.children;
  return kids == null ? "" : textOf(kids);
}

test("the panel offers one-click A/B plus a restore button", () => {
  const sb = boot();
  const exports = sb.__entry.factory(req(sb));
  const { ctx, registered } = makeCtx(sb);
  exports.apply(ctx);
  const text = textOf(registered[0].component().type());
  assert.match(text, /A\/B/);
  assert.match(text, /自动 A\/B/);
  assert.match(text, /恢复原设置/);
  assert.match(text, /重载插件/, "改了代码要有自重的按钮，不然只能重启宿主");
});

test("versionMismatch flags a stale host half but stays quiet for dev builds", () => {
  const sb = boot();
  const exports = sb.__entry.factory(req(sb));
  const mismatch = exports.__internals.versionMismatch;
  assert.strictEqual(mismatch({ version: exports.__internals.CLIENT_VERSION }), false);
  assert.strictEqual(mismatch({ version: "0.0.1" }), true);
  assert.strictEqual(mismatch({}), false, "没有版本信息时不该乱报警");
  assert.strictEqual(mismatch(null), false);
});

test("the panel tells the user to restart when the host half is older", () => {
  const sb = boot();
  const exports = sb.__entry.factory(req(sb));
  const store = exports.__internals.store;
  store.scan = { ...(store.scan || {}), version: "0.0.1" };
  const { ctx, registered } = makeCtx(sb);
  exports.apply(ctx);
  const text = textOf(registered[0].component().type());
  assert.match(text, /宿主侧还是 v0\.0\.1/);
  assert.match(text, /重启/, "必须明确告诉用户要重启");

  store.scan = { ...store.scan, version: exports.__internals.CLIENT_VERSION };
  const text2 = textOf(registered[0].component().type());
  assert.doesNotMatch(text2, /宿主侧还是/, "版本一致时不该再提示");
});

test("auto-sample fires on a frame-rate collapse and then backs off", () => {
  const sb = boot();
  const exports = sb.__entry.factory(req(sb));
  const { store, maybeAutoSample } = exports.__internals;
  store.cfg = { ...store.cfg, autoSample: true };
  store.sampler = null;
  store.autoSampleAt = 0;

  assert.equal(maybeAutoSample(60, 45), false, "帧率正常时不该采样");
  assert.equal(store.sampler, null);

  assert.equal(maybeAutoSample(20, 45), true, "掉帧时应该自动开始采样");
  assert.ok(store.sampler, "采样器应当已经挂上");
  const first = store.autoSampleAt;
  assert.ok(first > 0);

  store.sampler = null; // 采样窗口结束
  assert.equal(maybeAutoSample(20, 45), false, "5 分钟内不重复采样");
  assert.equal(store.autoSampleAt, first);
});

test("auto-sample respects the off switch", () => {
  const sb = boot();
  const exports = sb.__entry.factory(req(sb));
  const { store, maybeAutoSample } = exports.__internals;
  store.cfg = { ...store.cfg, autoSample: false };
  store.sampler = null;
  store.autoSampleAt = 0;
  assert.equal(maybeAutoSample(10, 45), false);
  assert.equal(store.sampler, null);
});
