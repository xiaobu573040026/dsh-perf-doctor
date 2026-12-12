/**
 * dsh-perf-doctor — browser half.
 *
 * Two jobs, both reversible at runtime:
 *   1. render relief — teach the transcript to skip off-screen turns
 *   2. attribution     — on demand, find out which plugin is eating the frame
 *
 * Nothing here runs on a timer while idle. The only always-on work is one
 * MutationObserver-free style element and a visibility listener.
 */
window.__ModuleLoader__.load({
  id: "dsh-perf-doctor",
  factory: function (require) {
    var module = { exports: {} };
    var exports = module.exports;
    var React = require("react");

    var NAME = "dsh-perf-doctor";
    // Bumped by scripts/release.mjs at pack time. The panel compares this with
    // the version the host half reports: a mismatch means the browser has the
    // new bundle but the host instance is still the old one (hmr does not watch
    // files inside a linked package), so the user is told to restart instead of
    // wondering why a new button does nothing.
    var CLIENT_VERSION = "0.9.1";
    var API = "/perf-doctor/api";
    var STYLE_ID = "dsh-perf-doctor:styles";

    var DEFAULTS = {
      lazyTurns: true,
      pauseHidden: true,
      calmScroll: true,
      autoDegrade: true,
      degradeBelow: 45,
      intrinsicMin: 160,
      intrinsicMax: 900,
      lazyMedia: true,
      autoSample: true,
    };

    var store = (window.__dsh_perf_doctor__ = window.__dsh_perf_doctor__ || {
      cfg: { ...DEFAULTS },
      mounted: false,
      styleEl: null,
      autoCv: null,
      hidden: false,
      sampler: null,
      scan: null,
      fps: 0,
      longTasks: 0,
      longMs: 0,
      report: null,
      error: null,
      media: { images: 0, videos: 0 },
      mediaTimer: null,
    });

    /* ------------------------------------------------------------------ */
    /* stylesheet                                                          */
    /* ------------------------------------------------------------------ */

    function buildCss(cfg) {
      var css = [
        "/* dsh-perf-doctor: transcript relief */",
        cfg.lazyTurns
          ? [
              "[data-chat-turn]:not([data-streaming='true']),",
              "[data-chat-flow-key]:not([data-streaming='true']) {",
              "  content-visibility: auto;",
              "  contain-intrinsic-size: auto var(--dpd-cv, 240px);",
              "}",
              "/* keep the turn you are reading fully laid out */",
              "[data-chat-turn][data-dpd-active='1'] { content-visibility: visible; }",
            ].join("\n")
          : "",
        cfg.calmScroll
          ? [
              "/* cheaper sticky/fixed work while scrolling */",
              "[data-conversation-scroll], [data-chat-flow] { overscroll-behavior: contain; }",
            ].join("\n")
          : "",
        cfg.pauseHidden
          ? [
              "html[data-dpd-hidden='1'] *, html[data-dpd-hidden='1'] *::before, html[data-dpd-hidden='1'] *::after {",
              "  animation-play-state: paused !important;",
              "  transition-duration: 0s !important;",
              "}",
            ].join("\n")
          : "",
        /* degradation ladder — only ever gets cheaper, never touches host JS */
        store.degrade && store.degrade.level >= 1
          ? [
              "/* relief 1: drop the remembered size, pin one placeholder */",
              "[data-chat-turn], [data-chat-flow-key] {",
              "  contain-intrinsic-size: var(--dpd-cv, 240px) !important;",
              "}",
            ].join("\n")
          : "",
        store.degrade && store.degrade.level >= 2
          ? [
              "/* relief 2: full containment on off-screen turns */",
              "[data-chat-turn]:not([data-dpd-active='1']),",
              "[data-chat-flow-key]:not([data-dpd-active='1']) {",
              "  contain: layout style paint;",
              "}",
            ].join("\n")
          : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      return css;
    }

    function ensureStyle() {
      if (store.styleEl && store.styleEl.isConnected) return store.styleEl;
      var el = document.getElementById(STYLE_ID);
      if (!el) {
        el = document.createElement("style");
        el.id = STYLE_ID;
        (document.head || document.documentElement).appendChild(el);
      }
      store.styleEl = el;
      return el;
    }

    function applyCss() {
      try {
        ensureStyle().textContent = buildCss(store.cfg);
      } catch (e) {
        store.error = String(e && e.message ? e.message : e);
      }
    }

    /* ------------------------------------------------------------------ */
    /* adaptive placeholder height                                         */
    /* ------------------------------------------------------------------ */

    /* Candidates in order of preference. The first two come from
       dsh-render-perf (verified on a real session upstream); the slot form is
       what dsh-mnemon's own CSS reveals about this host's markup, so it is the
       fallback when the first two miss. */
    var TURN_SELECTORS = [
      "[data-chat-turn]",
      "[data-chat-flow-key]",
      '[data-slot="conversation.session"]',
    ];

    /* Reported once per load: whichever of these hits tells us which markup
       this host build really renders — the only way to learn it, because the
       host bundles live inside app.asar and no Node process can read them. */
    var PROBE_SELECTORS = [
      "[data-chat-turn]",
      "[data-chat-flow-key]",
      "[data-chat-flow]",
      "[data-conversation-scroll]",
      '[data-slot="conversation.session"]',
      '[data-slot="conversation.view"]',
      "[data-streaming]",
      "[data-composer-seat]",
      "[data-slot]",
      ".dsh_frame",
    ];

    function turnNodes() {
      for (var i = 0; i < TURN_SELECTORS.length; i++) {
        var nodes = null;
        try {
          nodes = document.querySelectorAll(TURN_SELECTORS[i]);
        } catch (e) {
          nodes = null;
        }
        if (nodes && nodes.length >= 3) {
          store.turnSelector = TURN_SELECTORS[i];
          return nodes;
        }
      }
      return null;
    }

    function probeSelectors() {
      var hits = [];
      for (var i = 0; i < PROBE_SELECTORS.length; i++) {
        var sel = PROBE_SELECTORS[i];
        var count = -1;
        try {
          count = document.querySelectorAll(sel).length;
        } catch (e) {
          count = -1;
        }
        hits.push({ sel: sel, count: count });
      }
      store.probe = hits;
      return hits;
    }

    function measureIntrinsic() {
      var nodes = turnNodes();
      if (!nodes) return null;
      var heights = [];
      var limit = Math.min(nodes.length, 40);
      for (var i = 0; i < limit; i++) {
        var h = nodes[i].getBoundingClientRect().height;
        if (h > 24) heights.push(h);
      }
      if (heights.length < 3) return null;
      heights.sort(function (a, b) {
        return a - b;
      });
      var mid = heights[Math.floor(heights.length / 2)];
      var lo = store.cfg.intrinsicMin;
      var hi = store.cfg.intrinsicMax;
      return Math.max(lo, Math.min(hi, Math.round(mid)));
    }

    function refreshIntrinsic() {
      var px = measureIntrinsic();
      if (!px || px === store.autoCv) return;
      store.autoCv = px;
      try {
        document.documentElement.style.setProperty("--dpd-cv", px + "px");
      } catch (e) {
        /* ignore */
      }
    }

    /* ------------------------------------------------------------------ */
    /* media: let the browser defer off-screen decoding                    */
    /* ------------------------------------------------------------------ */

    var MEDIA_PER_PASS = 80;

    /**
     * Tag未处理的 img/video，让浏览器自己决定什么时候解码。
     *
     * 原生 `loading="lazy"` 已经是"视口外不加载"，不需要 IntersectionObserver
     * —— 观察器本身在所有消息上挂一遍，开销比收益大。这里只做一次性打标，
     * 已打标的元素下一轮直接跳过，所以常驻成本随未处理数量下降而趋零。
     */
    function lazyMedia() {
      var list = document.querySelectorAll("img:not([data-dpd-media]), video:not([data-dpd-media])");
      if (!list || !list.length) return { images: 0, videos: 0 };
      var images = 0;
      var videos = 0;
      var seen = 0;
      for (var i = 0; i < list.length && seen < MEDIA_PER_PASS; i++) {
        var el = list[i];
        if (!el || typeof el.setAttribute !== "function") continue;
        // Belt and braces: the selector already excludes tagged nodes, but a
        // stale node list must never be counted twice.
        if (typeof el.getAttribute === "function" && el.getAttribute("data-dpd-media")) continue;
        var tag = String(el.tagName || "").toUpperCase();
        if (tag === "IMG") {
          if (!el.getAttribute("loading")) el.setAttribute("loading", "lazy");
          if (!el.getAttribute("decoding")) el.setAttribute("decoding", "async");
          images += 1;
        } else if (tag === "VIDEO") {
          if (!el.getAttribute("preload")) el.setAttribute("preload", "metadata");
          videos += 1;
        } else {
          continue;
        }
        el.setAttribute("data-dpd-media", "1");
        seen += 1;
      }
      store.media.images += images;
      store.media.videos += videos;
      return { images: images, videos: videos };
    }

    function startMediaLazy() {
      if (store.mediaTimer) return;
      var tick = function () {
        if (store.cfg.lazyMedia === false) return;
        if (store.hidden) return;
        try {
          lazyMedia();
        } catch (e) {
          /* a broken node must not stop the timer */
        }
      };
      setTimeout(tick, 1500);
      store.mediaTimer = setInterval(tick, 4000);
    }

    /* ------------------------------------------------------------------ */
    /* hidden / visible                                                    */
    /* ------------------------------------------------------------------ */

    function onVisibility() {
      store.hidden = Boolean(document.hidden);
      try {
        document.documentElement.setAttribute("data-dpd-hidden", store.hidden ? "1" : "0");
      } catch (e) {
        /* ignore */
      }
      if (!store.hidden) refreshIntrinsic();
    }

    /* ------------------------------------------------------------------ */
    /* frame meter — always cheap: one rAF chain, no DOM reads             */
    /* ------------------------------------------------------------------ */

    function startMeter() {
      var raf =
        typeof requestAnimationFrame === "function"
          ? requestAnimationFrame
          : function (cb) {
              return setTimeout(function () {
                cb(Date.now());
              }, 16);
            };
      var frames = 0;
      var windowStart = 0;
      var last = 0;
      function tick(ts) {
        if (!last) last = ts;
        var now = typeof ts === "number" ? ts : Date.now();
        if (!windowStart) windowStart = now;
        frames += 1;
        var span = now - windowStart;
        if (span >= 1000) {
          store.fps = Math.round((frames * 1000) / span);
          frames = 0;
          windowStart = now;
          if (store.sampler && store.sampler.onTick) store.sampler.onTick(store.fps);
          reportMetrics(false);
        }
        last = now;
        raf(tick);
      }
      raf(tick);
      if (typeof PerformanceObserver === "function") {
        try {
          var po = new PerformanceObserver(function (list) {
            var entries = list.getEntries();
            for (var i = 0; i < entries.length; i++) {
              store.longTasks += 1;
              store.longMs += entries[i].duration || 0;
              if (store.sampler && store.sampler.onLongTask) store.sampler.onLongTask(entries[i]);
            }
          });
          po.observe({ entryTypes: ["longtask"] });
        } catch (e) {
          /* unsupported: ignore */
        }
      }
    }

    /* ------------------------------------------------------------------ */
    /* attribution sampler                                                 */
    /* ------------------------------------------------------------------ */

    var STACK_SAMPLE_EVERY = 400;
    var SLOW_CALL_MS = 3;
    var STACK_THROTTLE_MS = 200;
    var lastStackAt = 0;

    /* Attribution walks the stack outwards and skips this plugin's own frames.
       The wrapper that does the timing lives in this file, so the first match is
       always `dsh-perf-doctor` — reporting that would blame the instrument for
       every measurement (seen 2026-12-05: 1824ms attributed to self). */
    function pluginOfStack(stack) {
      if (!stack) return "unknown";
      var lines = String(stack).split("\n");
      var sawSelf = false;
      for (var i = 0; i < lines.length; i++) {
        var line = lines[i];
        var m = /node_modules[\\/](@[^\\/]+[\\/][^\\/]+|[^\\/]+)[\\/]/.exec(line);
        if (m) {
          var n = m[1].replace(/\\/g, "/");
          if (n === NAME) {
            sawSelf = true;
            continue;
          }
          return n;
        }
        var p = /\/plugins\/([^/?#]+)\//.exec(line);
        if (p) {
          var q = decodeURIComponent(p[1]);
          if (q === NAME) {
            sawSelf = true;
            continue;
          }
          return q;
        }
        if (line.indexOf("dsh-perf-doctor") !== -1) sawSelf = true;
      }
      return sawSelf ? "self-overhead" : "host-or-inline";
    }

    function now() {
      return typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
    }

    function startSampler(ms) {
      if (store.sampler) return store.sampler;
      var duration = Math.max(3000, ms || 20000);
      var costs = Object.create(null);
      var counts = Object.create(null);
      var originals = {};
      var startedAt = now();
      var framesSeen = 0;
      var fpsSamples = [];

      function bump(name, elapsed) {
        counts[name] = (counts[name] || 0) + 1;
        costs[name] = (costs[name] || 0) + elapsed;
      }

      function wrap(kind, holder) {
        var orig = holder[kind];
        if (typeof orig !== "function") return null;
        originals[kind] = orig;
        holder[kind] = function () {
          var cb = arguments[0];
          if (typeof cb !== "function") return orig.apply(this, arguments);
          var fn = cb;
          var calls = 0;
          var wrapped = function () {
            var t0 = now();
            var out = fn.apply(this, arguments);
            var dt = now() - t0;
            calls += 1;
            /* `new Error().stack` costs milliseconds itself. Take it only when
               the call is genuinely expensive AND at most every 200ms, so a
               page full of long callbacks cannot drown in attribution overhead. */
            var wants = calls % STACK_SAMPLE_EVERY === 0 || dt >= SLOW_CALL_MS;
            var allowed = now() - lastStackAt >= STACK_THROTTLE_MS;
            if (wants && allowed) {
              lastStackAt = now();
              var st = "";
              try {
                st = new Error().stack || "";
              } catch (e) {
                st = "";
              }
              bump(pluginOfStack(st) + "#" + kind, dt);
            } else {
              bump("slow-unattributed#" + kind, dt);
            }
            return out;
          };
          var args = Array.prototype.slice.call(arguments);
          args[0] = wrapped;
          return orig.apply(this, args);
        };
        return kind;
      }

      var patched = [];
      ["setInterval", "setTimeout", "requestAnimationFrame"].forEach(function (kind) {
        var r = wrap(kind, window);
        if (r) patched.push(kind);
      });

      store.sampler = {
        startedAt: startedAt,
        duration: duration,
        patched: patched,
        onLongTask: function (entry) {
          bump("longtask", entry.duration || 0);
        },
        onTick: function (fps) {
          fpsSamples.push(fps);
          framesSeen += 1;
        },
        stop: function () {
          patched.forEach(function (kind) {
            try {
              window[kind] = originals[kind];
            } catch (e) {
              /* ignore */
            }
          });
          var total = 0;
          Object.keys(costs).forEach(function (k) {
            total += costs[k];
          });
          var rows = Object.keys(costs)
            .map(function (k) {
              return { name: k.split("#")[0], kind: k.split("#")[1] || "longtask", ms: Math.round(costs[k] * 10) / 10, calls: counts[k] };
            })
            .sort(function (a, b) {
              return b.ms - a.ms;
            })
            .slice(0, 20);
          var result = {
            ms: Math.round(now() - startedAt),
            patched: patched,
            totalMs: Math.round(total * 10) / 10,
            calls: Object.keys(counts).length,
            rows: rows,
            fps: fpsSamples.length ? Math.round(fpsSamples.reduce(function (a, b) { return a + b; }, 0) / fpsSamples.length) : 0,
            longTasks: store.longTasks,
          };
          store.report = result;
          store.sampler = null;
          return result;
        },
      };

      setTimeout(function () {
        if (store.sampler) store.sampler.stop();
      }, duration);

      return store.sampler;
    }

    /* ------------------------------------------------------------------ */
    /* frame budget (LoAF) + DOM size trend                                */
    /* ------------------------------------------------------------------ */

    var LOAF_KEEP = 40;

    /* LoAF script entries carry sourceURL; map it back to a plugin package so
       the budget can be attributed without the sampler's monkey patching. */
    function pluginOfUrl(url) {
      if (!url) return "inline";
      var p = /\/plugins\/([^/?#]+)\//.exec(url);
      if (p) return decodeURIComponent(p[1]);
      var m = /node_modules[\\/](@[^\\/]+[\\/][^\\/]+|[^\\/]+)[\\/]/.exec(url);
      if (m) return m[1].replace(/\\/g, "/");
      if (/dsh-perf-doctor/.test(url)) return NAME;
      if (/^https?:/i.test(url)) return url.replace(/^https?:\/\//i, "").split("/")[0] || "remote";
      return "app-or-inline";
    }

    function startTelemetry() {
      if (store.telemetry) return store.telemetry;
      var t = (store.telemetry = {
        loaf: false,
        frames: [],
        sum: { frames: 0, work: 0, render: 0, pre: 0, style: 0, blocking: 0, forced: 0 },
        bySource: {},
        dom: 0,
        domPeak: 0,
        domSeries: [],
        startedAt: Date.now(),
      });

      var supported = false;
      try {
        supported =
          typeof PerformanceObserver === "function" &&
          PerformanceObserver.supportedEntryTypes &&
          PerformanceObserver.supportedEntryTypes.indexOf("long-animation-frame") !== -1;
      } catch (e) {
        supported = false;
      }
      t.loaf = supported;
      if (supported) {
        try {
          var po = new PerformanceObserver(function (list) {
            var entries = list.getEntries();
            for (var i = 0; i < entries.length; i += 1) addLoaf(t, entries[i]);
          });
          po.observe({ type: "long-animation-frame", buffered: true });
          t.observer = po;
        } catch (e) {
          t.loaf = false;
        }
      }

      var sampleDom = function () {
        try {
          var n = document.getElementsByTagName("*").length;
          t.dom = n;
          if (n > t.domPeak) t.domPeak = n;
          t.domSeries.push({ at: Date.now(), n: n });
          if (t.domSeries.length > 240) t.domSeries.shift();
          if (t.domSeries.length > 1) {
            var first = t.domSeries[0];
            t.domGrowth = n - first.n;
          }
        } catch (e) {
          /* ignore */
        }
      };
      sampleDom();
      t.domTimer = setInterval(sampleDom, 10000);
      return t;
    }

    function addLoaf(t, e) {
      var renderStart = e.renderStart || 0;
      var layoutStart = e.styleAndLayoutStart || 0;
      var end = e.startTime + e.duration;
      var work = renderStart ? renderStart - e.startTime : e.duration;
      var render = renderStart ? end - renderStart : 0;
      var pre = renderStart && layoutStart ? layoutStart - renderStart : 0;
      var style = layoutStart ? end - layoutStart : 0;
      var frame = {
        at: Math.round(e.startTime),
        dur: Math.round(e.duration),
        work: Math.round(work),
        render: Math.round(render),
        pre: Math.round(pre),
        style: Math.round(style),
        blocking: Math.round(e.blockingDuration || 0),
        forced: 0,
        src: "",
      };
      var scripts = e.scripts || [];
      var slowest = -1;
      for (var i = 0; i < scripts.length; i += 1) {
        var s = scripts[i];
        var name = pluginOfUrl(s.sourceURL);
        var row = t.bySource[name] || (t.bySource[name] = { ms: 0, forced: 0, n: 0 });
        row.ms += s.duration || 0;
        row.forced += s.forcedStyleAndLayoutDuration || 0;
        row.n += 1;
        frame.forced += s.forcedStyleAndLayoutDuration || 0;
        if ((s.duration || 0) > slowest) {
          slowest = s.duration || 0;
          frame.src = name;
        }
      }
      t.sum.frames += 1;
      t.sum.work += work;
      t.sum.render += render;
      t.sum.pre += pre;
      t.sum.style += style;
      t.sum.blocking += e.blockingDuration || 0;
      t.sum.forced += frame.forced;
      t.frames.push(frame);
      if (t.frames.length > LOAF_KEEP) t.frames.shift();
      if (t.sum.frames % 10 === 0) reportMetrics(false);
    }

    /* Average the recent frames into the three slices a developer can act on:
       script work, style/layout recalculation, and forced synchronous layout. */
    function budgetOf(t) {
      if (!t || !t.frames.length) return null;
      var n = t.frames.length;
      var sum = { dur: 0, work: 0, render: 0, pre: 0, style: 0, forced: 0, blocking: 0 };
      for (var i = 0; i < n; i += 1) {
        var f = t.frames[i];
        sum.dur += f.dur;
        sum.work += f.work;
        sum.render += f.render;
        sum.pre += f.pre;
        sum.style += f.style;
        sum.forced += f.forced;
        sum.blocking += f.blocking;
      }
      var out = { frames: n };
      for (var k in sum) out[k] = Math.round(sum[k] / n);
      var content = sum.work + sum.render || 1;
      out.pct = {
        script: Math.round((100 * sum.work) / content),
        style: Math.round((100 * sum.style) / content),
        forced: Math.round((100 * sum.forced) / content),
      };
      return out;
    }

    /* Average fps over a fixed window — the only honest way to answer "did that
       switch help?". Sampling store.fps (already updated once a second) keeps the
       measurement itself nearly free. */
    function measureWindow(seconds) {
      return new Promise(function (resolve) {
        var samples = [];
        var started = Date.now();
        var timer = setInterval(function () {
          samples.push(typeof store.fps === "number" ? store.fps : 0);
          if (Date.now() - started < seconds * 1000) return;
          clearInterval(timer);
          var sum = 0;
          var lo = 999;
          for (var i = 0; i < samples.length; i += 1) {
            sum += samples[i];
            if (samples[i] < lo) lo = samples[i];
          }
          var bud = store.telemetry ? budgetOf(store.telemetry) : null;
          var dom = 0;
          try {
            dom = document.getElementsByTagName("*").length;
          } catch (e) {
            dom = 0;
          }
          resolve({
            at: new Date().toISOString(),
            seconds: seconds,
            fps: samples.length ? Math.round(sum / samples.length) : 0,
            minFps: samples.length ? lo : 0,
            stallFrames: bud ? bud.frames : 0,
            scriptPct: bud ? bud.pct.script : 0,
            stylePct: bud ? bud.pct.style : 0,
            dom: dom,
          });
        }, 1000);
      });
    }

    function snapshotMetrics() {
      var t = store.telemetry;
      if (!t) return null;
      var sources = [];
      for (var name in t.bySource) {
        var row = t.bySource[name];
        sources.push({ name: name, ms: Math.round(row.ms), forced: Math.round(row.forced), n: row.n });
      }
      sources.sort(function (a, b) {
        return b.ms - a.ms;
      });
      var patches = store.scan && store.scan.patches;
      return {
        at: new Date().toISOString(),
        fps: store.fps,
        loaf: t.loaf,
        sum: {
          frames: t.sum.frames,
          work: Math.round(t.sum.work),
          render: Math.round(t.sum.render),
          style: Math.round(t.sum.style),
          forced: Math.round(t.sum.forced),
          blocking: Math.round(t.sum.blocking),
        },
        budget: budgetOf(t),
        sources: sources.slice(0, 8),
        dom: { now: t.dom, peak: t.domPeak, growth: t.domGrowth || 0, series: t.domSeries.slice(-40) },
        scan: store.scan
          ? {
              kb: store.scan.totals.kb,
              withClient: store.scan.totals.withClient,
              conflicts: patches ? patches.conflicts.length : 0,
              patchers: patches ? patches.patchers : 0,
            }
          : null,
        offenders: (store.report && store.report.rows ? store.report.rows.slice(0, 3) : []).map(function (r) {
          return { name: r.name, kind: r.kind, ms: r.ms, calls: r.calls };
        }),
        autoSampleAt: store.autoSampleAt ? new Date(store.autoSampleAt).toISOString() : null,
        degrade: store.degrade || null,
        media: { images: store.media.images, videos: store.media.videos },
      };
    }

    var lastMetricsAt = 0;

    function reportMetrics(force) {
      var stamp = Date.now();
      if (!force && stamp - lastMetricsAt < 15000) return;
      var body = snapshotMetrics();
      if (!body) return;
      lastMetricsAt = stamp;
      fetchJson("/metrics", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }).catch(function () {});
    }

    /* ------------------------------------------------------------------ */
    /* adaptive relief: raise the CSS strength while frames stay slow      */
    /* ------------------------------------------------------------------ */

    function setDegrade(level, fps) {
      var lv = Math.max(0, Math.min(2, level));
      if (store.degrade && store.degrade.level === lv) return;
      store.degrade = { level: lv, at: Date.now(), fps: fps || 0 };
      applyCss();
      if (lv > 0) reportMetrics(true);
    }

    /* When the frame rate collapses on its own the user is not going to click
       "sample for 20 seconds" — they are busy being annoyed. Grab 8 seconds of
       attribution automatically, at most once every 5 minutes, and ride the next
       metrics snapshot so the panel and the report both have a culprit. */
    var AUTO_SAMPLE_GAP = 5 * 60 * 1000;
    var AUTO_SAMPLE_MS = 8000;

    function maybeAutoSample(fps, ceiling) {
      if (store.cfg.autoSample === false) return false;
      if (store.sampler) return false;
      if (!fps || fps >= ceiling - 8) return false;
      var t = now();
      if (Date.now() - (store.autoSampleAt || 0) < AUTO_SAMPLE_GAP) return false;
      store.autoSampleAt = Date.now();
      var s = startSampler(AUTO_SAMPLE_MS);
      if (!s) return false;
      setTimeout(function () {
        if (store.report) reportMetrics(true);
      }, AUTO_SAMPLE_MS + 300);
      return true;
    }

    /* The host half cannot call into the page, so it leaves a token in
       .state/sample.json and this poll (10s, one tiny GET) picks it up. That
       makes "sample right now" scriptable from a terminal mid-investigation,
       which is how the 2026-12-05 stall hunt was driven. */
    var CONTROL_POLL_MS = 10000;

    function startControlPoll() {
      if (store.controlTimer) return;
      store.controlTimer = setInterval(function () {
        if (store.hidden) return;
        fetchJson("/ping")
          .then(function (p) {
            if (!p || !p.sample || !p.sample.at) return;
            if (p.sample.at === store.lastSampleAt) return;
            store.lastSampleAt = p.sample.at;
            if (store.sampler) return;
            var ms = Number(p.sample.ms) || 8000;
            if (!startSampler(ms)) return;
            setTimeout(function () {
              if (store.report) reportMetrics(true);
            }, ms + 300);
          })
          .catch(function () {
            /* host half may be restarting; the next tick retries */
          });
      }, CONTROL_POLL_MS);
    }

    function watchFrameBudget() {
      if (store.degradeTimer) return;
      var slow = 0;
      var fast = 0;
      store.degradeTimer = setInterval(function () {
        if (store.hidden) return;
        var watching = store.fps;
        if (watching) maybeAutoSample(watching, Number(store.cfg.degradeBelow) || 45);
        if (!store.cfg.autoDegrade) return;
        var fps = store.fps;
        if (!fps) return;
        var ceiling = Number(store.cfg.degradeBelow) || 45;
        if (fps < ceiling - 8) {
          slow += 1;
          fast = 0;
        } else if (fps > ceiling) {
          fast += 1;
          slow = 0;
        }
        var level = store.degrade ? store.degrade.level : 0;
        if (slow >= 3 && level < 2) {
          setDegrade(level + 1, fps);
          slow = 0;
        } else if (fast >= 6 && level > 0) {
          setDegrade(level - 1, fps);
          fast = 0;
        }
      }, 1000);
    }

    /* ------------------------------------------------------------------ */
    /* host api                                                            */
    /* ------------------------------------------------------------------ */

    function fetchJson(path, init) {
      return fetch(API + path, init).then(function (r) {
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.json();
      });
    }

    /* One-shot: tell the host half which DOM this build actually renders, so the
       CSS can be corrected from evidence instead of a guess. */
    function reportProbe() {
      var hits = probeSelectors();
      var useful = hits.filter(function (h) {
        return h.count > 0;
      });
      if (!useful.length) return Promise.resolve(null);
      return fetchJson("/probe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "dom",
          hits: hits,
          note:
            "turnSelector=" +
            (store.turnSelector || "none") +
            " cv=" +
            (store.autoCv || 0) +
            " turns=" +
            (useful.length ? useful[0].count : 0),
        }),
      }).catch(function (e) {
        store.error = String(e && e.message ? e.message : e);
      });
    }

    /* Hand the Markdown report to the user as a file. Blob + URL are optional
       in some embedded webviews, so fall back to opening the route directly. */
    function downloadReport() {
      var stamp = new Date().toISOString().slice(0, 10);
      return fetch(API + "/report")
        .then(function (r) {
          if (!r.ok) throw new Error("HTTP " + r.status);
          return r.text();
        })
        .then(function (text) {
          if (typeof Blob !== "function" || typeof URL === "undefined" || !URL.createObjectURL) {
            window.open(API + "/report", "_blank");
            return "opened";
          }
          var url = URL.createObjectURL(new Blob([text], { type: "text/markdown;charset=utf-8" }));
          var a = document.createElement("a");
          a.href = url;
          a.download = "dsh-perf-report-" + stamp + ".md";
          a.style.display = "none";
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          setTimeout(function () {
            URL.revokeObjectURL(url);
          }, 2000);
          return "downloaded";
        })
        .catch(function (e) {
          store.error = String(e && e.message ? e.message : e);
          return "failed";
        });
    }

    function loadConfig() {      return fetchJson("/config")
        .then(function (data) {
          if (data && data.config) store.cfg = { ...store.cfg, ...data.config };
          applyCss();
          onVisibility();
          return store.cfg;
        })
        .catch(function (e) {
          store.error = String(e && e.message ? e.message : e);
        });
    }

    /* Stop the timers a switched-off feature no longer needs, and start them
       again when it comes back. "全部关掉" must really mean zero timers. */
    function syncTimers() {
      if (store.cfg.lazyMedia === false) {
        if (store.mediaTimer) {
          clearInterval(store.mediaTimer);
          store.mediaTimer = null;
        }
      } else if (!store.mediaTimer) {
        startMediaLazy();
      }
      if (store.cfg.autoDegrade === false) {
        if (store.degradeTimer) {
          clearInterval(store.degradeTimer);
          store.degradeTimer = null;
        }
      } else if (!store.degradeTimer) {
        watchFrameBudget();
      }
    }

    function saveConfig(patch) {
      store.cfg = { ...store.cfg, ...patch };
      applyCss();
      syncTimers();
      return fetchJson("/config", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(patch),
      }).catch(function (e) {
        store.error = String(e && e.message ? e.message : e);
      });
    }

    function loadScan() {
      return fetchJson("/scan")
        .then(function (data) {
          store.scan = data && data.scan ? data.scan : null;
          return store.scan;
        })
        .catch(function (e) {
          store.error = String(e && e.message ? e.message : e);
        });
    }

    function loadHost() {
      return fetchJson("/host")
        .then(function (data) {
          store.host = data && data.host ? data.host : null;
          return store.host;
        })
        .catch(function () {
          // A host without the probe answers 200 with host:null; a genuinely
          // missing route must not look like a failure of the whole panel.
          return null;
        });
    }

    function loadHistory(limit) {
      return fetchJson("/history?limit=" + (limit || 60))
        .then(function (data) {
          store.history = data && data.rows ? data.rows : [];
          return store.history;
        })
        .catch(function (e) {
          store.error = String(e && e.message ? e.message : e);
        });
    }

    function loadPlugins() {
      return fetchJson("/plugins")
        .then(function (data) {
          store.plugins = data && data.rows ? data : null;
          return store.plugins;
        })
        .catch(function (e) {
          store.error = String(e && e.message ? e.message : e);
        });
    }

    /* Live pause: the host flips the plugin's loader entry, so its timers and
       listeners stop immediately and its UI leaves the page on the next refresh.
       No file is touched — a refresh reads the same profile again. */
    /* Pause (or resume) every non-protected plugin in one round-trip. */
    function toggleAll(enabled) {
      store.togglePending = "*";
      return fetchJson("/toggle", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ all: true, enabled: enabled }),
      })
        .then(function (result) {
          store.togglePending = "";
          store.lastToggle = result;
          return loadPlugins().then(function () {
            return result;
          });
        })
        .catch(function (e) {
          store.togglePending = "";
          store.error = String(e && e.message ? e.message : e);
          return { ok: false, error: store.error };
        });
    }

    function togglePlugin(name, enabled) {
      store.togglePending = name;
      return fetchJson("/toggle", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: name, enabled: enabled }),
      })
        .then(function (result) {
          store.togglePending = "";
          store.lastToggle = result;
          return loadPlugins().then(function () {
            return result;
          });
        })
        .catch(function (e) {
          store.togglePending = "";
          store.error = String(e && e.message ? e.message : e);
          return { ok: false, error: store.error };
        });
    }

    /* ------------------------------------------------------------------ */
    /* panel                                                               */
    /* ------------------------------------------------------------------ */

    var PRESET_BOOST = { lazyTurns: true, pauseHidden: true, calmScroll: true, autoDegrade: true, degradeBelow: 55 };
    var PRESET_OFF = { lazyTurns: false, pauseHidden: false, calmScroll: false, autoDegrade: false };

    /* A 34px polyline is enough to see "is it trending worse?" without pulling a
       charting library into a plugin whose job is to reduce bundle weight. */
    function Sparkline(props) {
      var points = props.points || [];
      if (points.length < 2) {
        return React.createElement("div", { style: { fontSize: 11, opacity: 0.5 } }, "还没有历史数据");
      }
      var w = 236;
      var h = 34;
      var min = points[0];
      var max = points[0];
      for (var i = 1; i < points.length; i += 1) {
        if (points[i] < min) min = points[i];
        if (points[i] > max) max = points[i];
      }
      var span = max - min || 1;
      var d = "";
      for (var j = 0; j < points.length; j += 1) {
        var x = (j / (points.length - 1)) * w;
        var y = h - 3 - ((points[j] - min) / span) * (h - 6);
        d += (j ? "L" : "M") + x.toFixed(1) + " " + y.toFixed(1) + " ";
      }
      return React.createElement(
        "svg",
        { width: w, height: h, viewBox: "0 0 " + w + " " + h, style: { display: "block" } },
        React.createElement("path", { d: d.trim(), fill: "none", stroke: props.color || "#3aa675", strokeWidth: 1.5 }),
      );
    }

    /* The browser bundle and the host instance are versioned together, but they
       are loaded at different moments: hmr never re-reads a linked package, so a
       freshly built bundle can sit in front of a months-old host half. Say it out
       loud instead of letting the user click a button that 404s. */
    function versionMismatch(scan) {
      if (!scan || !scan.version) return false;
      if (CLIENT_VERSION.indexOf("-dev") >= 0) return false;
      return scan.version !== CLIENT_VERSION;
    }

    function presetButtonStyle(primary) {
      return {
        background: primary ? "rgba(58,166,117,.16)" : "transparent",
        border: "1px solid " + (primary ? "rgba(58,166,117,.5)" : "rgba(127,127,127,.4)"),
        borderRadius: 8,
        color: primary ? "#2f8f63" : "inherit",
        cursor: "pointer",
        fontSize: 12,
        padding: "5px 10px",
      };
    }

    function Row(props) {
      return React.createElement(
        "div",
        { style: { display: "flex", alignItems: "center", gap: 10, padding: "6px 0" } },
        React.createElement("div", { style: { flex: 1, minWidth: 0 } }, props.children),
        props.right || null,
      );
    }

    function Toggle(props) {
      return React.createElement(
        "button",
        {
          onClick: function () {
            props.onChange(!props.value);
          },
          style: {
            minWidth: 76,
            padding: "4px 10px",
            borderRadius: 999,
            cursor: "pointer",
            fontSize: 12,
            border: "1px solid " + (props.value ? "#3aa675" : "rgba(127,127,127,.45)"),
            background: props.value ? "rgba(58,166,117,.16)" : "transparent",
            color: "inherit",
          },
        },
        props.value ? "已开启" : "已关闭",
      );
    }

    var LEVEL_COLOR = { high: "#c0504d", mid: "#c9a227", low: "#3aa675" };

    function ScanTable(props) {
      var scan = props.scan;
      if (!scan) {
        return React.createElement(
          "div",
          { style: { opacity: 0.7, fontSize: 12 } },
          "正在扫描已安装插件…（若一直停在这里，说明宿主半没有加载）",
        );
      }
      var rows = (scan.ranked || []).slice(0, 6);
      var info = {};
      if (props.plugins && props.plugins.rows) {
        props.plugins.rows.forEach(function (r) {
          info[r.name] = r;
        });
      }
      var cols = "1fr 54px 48px 74px";
      var head = React.createElement(
        "div",
        {
          style: {
            display: "grid",
            gridTemplateColumns: cols,
            gap: 8,
            fontSize: 11,
            opacity: 0.6,
            padding: "0 0 6px",
          },
        },
        React.createElement("div", null, "插件"),
        React.createElement("div", { style: { textAlign: "right" } }, "常驻 JS"),
        React.createElement("div", { style: { textAlign: "right" } }, "嫌疑分"),
        React.createElement("div", { style: { textAlign: "right" } }, "运行中"),
      );
      var body = rows.map(function (b) {
        var live = info[b.name] || null;
        var busy = store.togglePending === b.name;
        var label = "";
        var tint = "inherit";
        if (!props.plugins) label = "";
        else if (!live) label = "未加载";
        else if (live.reason === "protected") {
          label = "宿主";
          tint = "rgba(127,127,127,.75)";
        } else if (!live.toggleable) {
          label = live.disabled ? "已停" : "—";
        } else if (live.disabled) {
          label = busy ? "…" : "恢复";
          tint = "#3aa675";
        } else {
          label = busy ? "…" : "暂停";
          tint = "#c0504d";
        }
        var control = React.createElement(
          "button",
          {
            type: "button",
            disabled: !(live && live.toggleable) || busy,
            onClick: function () {
              if (!live || !live.toggleable || busy) return;
              if (typeof props.onToggle === "function") props.onToggle(b.name, !live.disabled);
            },
            style: {
              background: "transparent",
              border: "1px solid rgba(127,127,127,.4)",
              borderRadius: 7,
              color: tint,
              cursor: live && live.toggleable ? "pointer" : "default",
              fontSize: 11,
              padding: "2px 6px",
              whiteSpace: "nowrap",
            },
          },
          label,
        );
        return React.createElement(
          "div",
          {
            key: b.name,
            style: {
              display: "grid",
              gridTemplateColumns: cols,
              gap: 8,
              fontSize: 12,
              padding: "3px 0",
              alignItems: "baseline",
            },
          },
          React.createElement(
            "div",
            { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
            b.name,
            React.createElement(
              "span",
              { style: { opacity: 0.45, marginLeft: 6 } },
              b.counts.setInterval ? "⏱" + b.counts.setInterval : "",
              b.counts.requestAnimationFrame ? " ◔" + b.counts.requestAnimationFrame : "",
              b.counts.MutationObserver ? " 👁" + b.counts.MutationObserver : "",
            ),
          ),
          React.createElement("div", { style: { textAlign: "right", opacity: 0.75 } }, Math.round(b.clientBytes / 1024) + " KB"),
          React.createElement(
            "div",
            { style: { textAlign: "right", color: LEVEL_COLOR[b.level] || "inherit" } },
            String(b.score),
          ),
          React.createElement("div", { style: { textAlign: "right" } }, control),
        );
      });
      var foot = React.createElement(
        "div",
        { style: { fontSize: 11, opacity: 0.55, paddingTop: 6 } },
        "共 " +
          (scan.totals ? scan.totals.withClient : 0) +
          " 个带浏览器端的插件，" +
          Math.round(((scan.totals && scan.totals.clientBytes) || 0) / 1024) +
          " KB 常驻 JS，前两名占 " +
          (scan.concentration || 0) +
          "%。嫌疑分是静态启发式，不是实测。",
      );
      return React.createElement("div", null, head, body, foot);
    }

    function ReportTable(props) {
      var report = props.report;
      if (!report) {
        return React.createElement(
          "div",
          { style: { fontSize: 12, opacity: 0.7 } },
          "还没有采样结果。点上面的按钮跑 20 秒，能看出是哪个插件在耗帧。",
        );
      }
      var rows = (report.rows || []).slice(0, 8);
      if (!rows.length) {
        return React.createElement("div", { style: { fontSize: 12, opacity: 0.7 } }, "这次采样很干净：没有抓到慢回调。");
      }
      return React.createElement(
        "div",
        null,
        rows.map(function (r, i) {
          return React.createElement(
            "div",
            { key: i, style: { display: "grid", gridTemplateColumns: "1fr 56px 56px", gap: 8, fontSize: 12, padding: "3px 0" } },
            React.createElement("div", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, r.name),
            React.createElement("div", { style: { textAlign: "right", opacity: 0.75 } }, r.ms + " ms"),
            React.createElement("div", { style: { textAlign: "right", opacity: 0.5, fontSize: 11 } }, r.kind),
          );
        }),
        React.createElement(
          "div",
          { style: { fontSize: 11, opacity: 0.55, paddingTop: 6 } },
          "采样 " + report.ms + " ms，" + report.rows.length + " 类回调，" + (report.longTasks || 0) + " 次长任务；平均 " + (report.fps || 0) + " fps。",
        ),
      );
    }

    function Panel() {
      var pair = React.useState(0);
      var bumpRender = pair[1];
      var cfgPair = React.useState(store.cfg);
      var cfg = cfgPair[0];
      var setCfg = cfgPair[1];
      var scanPair = React.useState(store.scan);
      var scan = scanPair[0];
      var setScan = scanPair[1];
      var reportPair = React.useState(store.report);
      var report = reportPair[0];
      var setReport = reportPair[1];
      var livePair = React.useState({ fps: store.fps, longTasks: store.longTasks });
      var live = livePair[0];
      var setLive = livePair[1];
      var pluginsPair = React.useState(store.plugins);
      var plugins = pluginsPair[0];
      var setPlugins = pluginsPair[1];
      var noticePair = React.useState("");
      var notice = noticePair[0];
      var setNotice = noticePair[1];
      var histPair = React.useState(store.history || []);
      var hist = histPair[0];
      var setHist = histPair[1];
      var abPair = React.useState({ base: null, after: null, busy: "" });
      var ab = abPair[0];
      var setAb = abPair[1];
      var reloadingPair = React.useState(false);
      var reloading = reloadingPair[0];
      var setReloading = reloadingPair[1];
      // Host-side numbers (list payload, event volume, RSS). Absent on a host
      // that never installed the probe, and the panel says so rather than
      // pretending the numbers are zero.
      var hostPair = React.useState(null);
      var host = hostPair[0];
      var setHost = hostPair[1];

      function runHalf(which) {
        setAb(function (prev) {
          return { ...prev, busy: which };
        });
        measureWindow(20).then(function (sample) {
          setAb(function (prev) {
            var next = { ...prev, busy: "" };
            next[which] = sample;
            return next;
          });
          fetchJson("/compare", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ kind: which, sample: sample }),
          }).catch(function () {});
        });
      }

      /* One click, four phases: measure → switch to boost → settle → measure.
         Doing the switch ourselves is the whole point: the manual buttons drift
         because humans reload or click around between the two windows. */
      /* Reload asks the host to remount this plugin and re-run apply(). It does
         NOT re-evaluate lib/*.js (Node's ESM cache is keyed by URL), so code
         changes still need a host restart — this button is for config and route
         remounts, not for shipping new code into a running host. */
      function reloadPlugin() {
        setReloading(true);
        fetch(API + "/reload", { method: "POST" })
          .then(function (r) {
            return r.json().catch(function () {
              return {};
            });
          })
          .then(function (j) {
            setReloading(false);
            setNotice(
              j && j.ok
                ? "已请求重载：服务端重新读磁盘上的代码，刷新页面后界面才更新。"
                : "重载失败：" + ((j && (j.error || j.reason)) || "未知原因"),
            );
          })
          .catch(function (e) {
            setReloading(false);
            setNotice("重载失败：" + e);
          });
      }

      function runAuto() {        var saved = {
          lazyTurns: store.cfg.lazyTurns,
          pauseHidden: store.cfg.pauseHidden,
          calmScroll: store.cfg.calmScroll,
          lazyMedia: store.cfg.lazyMedia,
          autoDegrade: store.cfg.autoDegrade,
          degradeBelow: store.cfg.degradeBelow,
        };
        setAb({ base: null, after: null, busy: "auto", note: "自动 A/B：测基线 15 秒…" });
        measureWindow(15)
          .then(function (base) {
            setAb(function (p) {
              return { ...p, base: base, note: "已切到极速模式，稳定 3 秒…" };
            });
            return fetchJson("/compare", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ kind: "base", sample: base }),
            }).catch(function () {});
          })
          .then(function () {
            return saveConfig(PRESET_BOOST);
          })
          .then(function () {
            setCfg(function (p) {
              return { ...p, ...PRESET_BOOST };
            });
            refreshIntrinsic();
            return new Promise(function (r) {
              setTimeout(r, 3000);
            });
          })
          .then(function () {
            setAb(function (p) {
              return { ...p, note: "测对比 15 秒…" };
            });
            return measureWindow(15);
          })
          .then(function (after) {
            setAb(function (p) {
              return { ...p, after: after, busy: "", note: "" };
            });
            store.autoSaved = saved;
            setNotice("自动 A/B 完成：现在跑的是极速模式。点「恢复原设置」回到测之前那一档。");
            return fetchJson("/compare", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ kind: "after", sample: after }),
            }).catch(function () {});
          })
          .catch(function (e) {
            setAb(function (p) {
              return { ...p, busy: "", note: `自动 A/B 失败：${String(e && e.message ? e.message : e)}` };
            });
          });
      }

      function restoreFromAuto() {
        var s = store.autoSaved;
        if (!s) return;
        store.autoSaved = null;
        setCfg(function (p) {
          return { ...p, ...s };
        });
        saveConfig(s);
        setNotice("已恢复到自动 A/B 之前的开关状态。");
      }

      React.useEffect(function () {
        var alive = true;
        loadConfig().then(function (c) {
          if (alive && c) setCfg({ ...c });
        });
        loadScan().then(function (s) {
          if (alive && s) setScan(s);
        });
        loadPlugins().then(function (p) {
          if (alive && p) setPlugins(p);
        });
        loadHistory(60).then(function (h) {
          if (alive && h) setHist(h);
        });
        var t = setInterval(function () {
          if (!alive) return;
          setLive({ fps: store.fps, longTasks: store.longTasks });
        }, 2000);
        loadHost().then(function (h) {
          if (alive && h) setHost(h);
        });
        var th = setInterval(function () {
          if (!alive) return;
          loadHost().then(function (h) {
            if (alive && h) setHost(h);
          });
        }, 5000);
        return function () {
          alive = false;
          clearInterval(t);
          clearInterval(th);
        };
      }, []);

      function update(patch) {
        setCfg(function (prev) {
          return { ...prev, ...patch };
        });
        saveConfig(patch);
        refreshIntrinsic();
      }

      function runSample() {
        setReport(null);
        var s = startSampler(20000);
        // Poll only while the sampler runs, then stop: a panel left open for
        // hours must not keep a 500ms timer alive forever.
        var poll = setInterval(function () {
          if (!store.sampler) {
            clearInterval(poll);
            setReport(store.report);
            bumpRender(function (n) {
              return n + 1;
            });
          }
        }, 500);
        void s;
      }

      var tel = store.telemetry;
      var bud = tel ? budgetOf(tel) : null;
      var degradeLevel = store.degrade ? store.degrade.level : 0;
      var topSource = "";
      if (tel) {
        var names = Object.keys(tel.bySource);
        names.sort(function (a, b) {
          return tel.bySource[b].ms - tel.bySource[a].ms;
        });
        topSource = names
          .slice(0, 3)
          .map(function (n) {
            return n + " " + Math.round(tel.bySource[n].ms) + "ms";
          })
          .join(" · ");
      }
      var fpsSeries = [];
      var scriptSeries = [];
      for (var hi = 0; hi < (hist || []).length; hi += 1) {
        var row = hist[hi];
        fpsSeries.push(typeof row.fps === "number" ? row.fps : 0);
        scriptSeries.push(row.budget && row.budget.pct ? row.budget.pct.script : 0);
      }
      function fmtMb(bytes) {
        if (!bytes || typeof bytes !== "number") return "—";
        return (bytes / 1048576).toFixed(1) + " MB";
      }
      function hostLine(label, value) {
        return React.createElement(
          "div",
          { key: label, style: { display: "flex", gap: 8, lineHeight: "20px" } },
          React.createElement("span", { style: { opacity: 0.6, minWidth: 66 } }, label),
          React.createElement("span", { style: { fontVariantNumeric: "tabular-nums" } }, value),
        );
      }
      var hostInstalled = host && host.installed ? host.installed : null;
      var hostLists = (host && host.lists) || {};
      var hostMem = (host && host.mem) || {};
      var hostEvents = (host && host.events) || {};
      var hostGrowth = host && host.memGrowth ? host.memGrowth : null;
      var hostBox = React.createElement(
        "div",
        {
          style: {
            fontSize: 12,
            marginBottom: 14,
            padding: "10px 12px",
            borderRadius: 10,
            border: "1px solid rgba(127,127,127,.25)",
          },
        },
        React.createElement("div", { style: { fontWeight: 600, marginBottom: 6 } }, "宿主侧（浏览器看不到的部分）"),
        !host
          ? React.createElement("div", { style: { opacity: 0.6 } }, "宿主探针还没返回数据：插件刚装载，或宿主不支持该接口。")
          : React.createElement(
              "div",
              { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: "2px 18px" } },
              hostLine(
                "会话列表",
                hostLists.calls
                  ? hostLists.lastRows + " 行 · " + hostLists.lastKeys + " 投影 · 估算 " + fmtMb(hostLists.estBytes)
                  : hostInstalled && hostInstalled.list === false
                    ? "未安装：" + (hostInstalled.reason || "宿主未提供 sessionController")
                    : "还没有列表请求",
              ),
              hostLine(
                "列表耗时",
                hostLists.calls ? hostLists.calls + " 次 · 平均 " + hostLists.avgMs + "ms · 峰值 " + hostLists.maxMs + "ms" : "—",
              ),
              hostLine("内存", hostMem.rss ? "RSS " + fmtMb(hostMem.rss) + " · heap " + fmtMb(hostMem.heapUsed) : "—"),
              hostLine(
                "内存增长",
                hostGrowth ? "+" + fmtMb(hostGrowth.rss) + " / " + Math.round(hostGrowth.spanMs / 60000) + " 分钟" : "采样不足",
              ),
              hostLine("事件", hostEvents.total ? hostEvents.total + " 次 · 60s 内 " + hostEvents.perMinute : "—"),
              hostLine(
                "会话体积",
                scan && scan.sessions && scan.sessions.count
                  ? scan.sessions.count +
                      " 个 · 共 " +
                      Math.round(scan.sessions.bytes / 1048576) +
                      " MB（zstd），最大 " +
                      scan.sessions.top[0].mb +
                      " MB"
                  : "—",
              ),
              hostLine("探针", hostInstalled && hostInstalled.list ? "list 已接管（只测不改）" : "list 未接管"),
            ),
      );
      var trendBox = React.createElement(
        "div",
        {
          style: {
            fontSize: 12,
            marginBottom: 14,
            padding: "10px 12px",
            borderRadius: 10,
            border: "1px solid rgba(127,127,127,.25)",
          },
        },
        React.createElement(
          "div",
          { style: { fontWeight: 600, marginBottom: 6 } },
          "趋势（最近 " + fpsSeries.length + " 次快照，每 15 秒一次）",
        ),
        React.createElement(
          "div",
          { style: { display: "flex", gap: 20, alignItems: "flex-end", flexWrap: "wrap" } },
          React.createElement(
            "div",
            null,
            React.createElement("div", { style: { fontSize: 11, opacity: 0.6, marginBottom: 2 } }, "帧率"),
            React.createElement(Sparkline, { points: fpsSeries, color: "#3aa675" }),
          ),
          React.createElement(
            "div",
            null,
            React.createElement("div", { style: { fontSize: 11, opacity: 0.6, marginBottom: 2 } }, "脚本占帧预算 %"),
            React.createElement(Sparkline, { points: scriptSeries, color: "#c9a227" }),
          ),
        ),
      );

      var abDelta =
        ab.base && ab.after
          ? {
              fps: ab.after.fps - ab.base.fps,
              minFps: ab.after.minFps - ab.base.minFps,
              stall: ab.after.stallFrames - ab.base.stallFrames,
            }
          : null;
      var compareBox = React.createElement(
        "div",
        {
          style: {
            fontSize: 12,
            marginBottom: 14,
            padding: "10px 12px",
            borderRadius: 10,
            border: "1px solid rgba(127,127,127,.25)",
            lineHeight: 1.7,
          },
        },
        React.createElement("div", { style: { fontWeight: 600, marginBottom: 4 } }, "A/B 对比（哪个开关真的有用）"),
        React.createElement(
          "div",
          { style: { opacity: 0.6 } },
          "先测基线，改开关，再测对比；两次都在同一会话里测，数字才有可比性。每段 20 秒。",
        ),
        React.createElement(
          "div",
          { style: { display: "flex", gap: 8, margin: "8px 0" } },
          React.createElement(
            "button",
            {
              type: "button",
              disabled: Boolean(ab.busy),
              onClick: function () {
                runHalf("base");
              },
              style: presetButtonStyle(false),
            },
            ab.busy === "base" ? "测基线中…" : "测基线 20 秒",
          ),
          React.createElement(
            "button",
            {
              type: "button",
              disabled: Boolean(ab.busy),
              onClick: function () {
                runHalf("after");
              },
              style: presetButtonStyle(true),
            },
            ab.busy === "after" ? "测对比中…" : "测对比 20 秒",
          ),
          React.createElement(
            "button",
            {
              type: "button",
              disabled: Boolean(ab.busy),
              onClick: function () {
                runAuto();
              },
              style: presetButtonStyle(false),
            },
            ab.busy === "auto" ? "自动 A/B 进行中…" : "自动 A/B（一键，约 35 秒）",
          ),
          React.createElement(
            "button",
            {
              type: "button",
              disabled: Boolean(ab.busy) || !store.autoSaved,
              onClick: function () {
                restoreFromAuto();
              },
              style: presetButtonStyle(false),
            },
            "恢复原设置",
          ),
          React.createElement(
            "button",
            {
              type: "button",
              disabled: reloading,
              onClick: function () {
                reloadPlugin();
              },
              style: presetButtonStyle(false),
            },
            reloading ? "重载中…" : "重载插件（改完代码用）",
          ),
        ),
        ab.note ? React.createElement("div", { style: { opacity: 0.7, marginTop: 4 } }, ab.note) : null,
        ab.base
          ? React.createElement(
              "div",
              null,
              "基线：",
              React.createElement("b", null, ab.base.fps + " fps"),
              " · 最低 " + ab.base.minFps + " · 卡顿帧 " + ab.base.stallFrames + " · DOM " + ab.base.dom,
            )
          : null,
        ab.after
          ? React.createElement(
              "div",
              null,
              "对比：",
              React.createElement("b", null, ab.after.fps + " fps"),
              " · 最低 " + ab.after.minFps + " · 卡顿帧 " + ab.after.stallFrames + " · DOM " + ab.after.dom,
            )
          : null,
        abDelta
          ? React.createElement(
              "div",
              { style: { marginTop: 4, color: abDelta.fps >= 0 ? "#3aa675" : "#c0504d" } },
              "结论：平均帧率 " +
                (abDelta.fps >= 0 ? "+" : "") +
                abDelta.fps +
                " fps · 最低帧 " +
                (abDelta.minFps >= 0 ? "+" : "") +
                abDelta.minFps +
                " · 卡顿帧 " +
                (abDelta.stall >= 0 ? "+" : "") +
                abDelta.stall,
            )
          : null,
      );

      var budgetBox = React.createElement(
        "div",
        {
          style: {
            fontSize: 12,
            marginBottom: 14,
            padding: "10px 12px",
            borderRadius: 10,
            border: "1px solid rgba(127,127,127,.25)",
            lineHeight: 1.7,
          },
        },
        React.createElement(
          "div",
          { style: { fontWeight: 600, marginBottom: 4 } },
          bud ? "帧预算（最近 " + bud.frames + " 个卡顿帧）" : "帧预算",
        ),
        bud
          ? React.createElement(
              "div",
              null,
              "脚本 " + bud.pct.script + "% · 样式与布局 " + bud.pct.style + "% · 强制同步布局 " + bud.pct.forced + "%",
            )
          : React.createElement(
              "div",
              { style: { opacity: 0.6 } },
              tel && tel.loaf === false
                ? "当前 Chromium 不支持 long-animation-frame，只能用长任务计数"
                : "暂时没有超过 50ms 的帧，说明现在很流畅",
            ),
        bud
          ? React.createElement(
              "div",
              { style: { opacity: 0.65 } },
              "平均每帧 " + bud.dur + "ms：脚本 " + bud.work + "ms / 样式 " + bud.style + "ms / 布局前 " + bud.pre + "ms / 阻塞 " + bud.blocking + "ms",
            )
          : null,
        topSource ? React.createElement("div", { style: { opacity: 0.65 } }, "最耗时来源：" + topSource) : null,
        React.createElement(
          "div",
          { style: { opacity: 0.65 } },
          "DOM " + (tel ? tel.dom : "—") + " 个节点（峰值 " + (tel ? tel.domPeak : "—") + "，增长 " + (tel && tel.domGrowth > 0 ? "+" : "") + (tel ? tel.domGrowth || 0 : 0) + "） · 自动降级 " + (degradeLevel ? "L" + degradeLevel : "关"),
        ),
        React.createElement(
          "div",
          { style: { opacity: 0.65 } },
          "媒体懒加载：图片 " + store.media.images + " · 视频 " + store.media.videos + (store.cfg.lazyMedia === false ? "（已关闭）" : ""),
        ),
      );

      var stat = React.createElement(
        "div",
        {
          style: {
            display: "flex",
            gap: 18,
            padding: "10px 12px",
            borderRadius: 10,
            background: "rgba(127,127,127,.08)",
            marginBottom: 14,
            fontSize: 12,
          },
        },
        React.createElement("div", null, "帧率 ", React.createElement("b", null, live.fps || "—")),
        React.createElement("div", null, "长任务 ", React.createElement("b", null, live.longTasks)),
        React.createElement(
          "div",
          null,
          "占位高度 ",
          React.createElement("b", null, store.autoCv ? store.autoCv + " px" : "未测"),
        ),
        store.error
          ? React.createElement("div", { style: { color: "#c0504d" } }, "错误：" + store.error)
          : null,
      );

      return React.createElement(
        "div",
        { style: { padding: "4px 2px", maxWidth: 760, fontSize: 13, lineHeight: 1.6 } },
        React.createElement(
          "div",
          { style: { marginBottom: 6, fontSize: 14, fontWeight: 600 } },
          "性能诊断与提速",
        ),
        versionMismatch(scan)
          ? React.createElement(
              "div",
              {
                style: {
                  marginBottom: 10,
                  padding: "8px 10px",
                  borderRadius: 8,
                  fontSize: 12,
                  background: "rgba(201,162,39,.14)",
                  border: "1px solid rgba(201,162,39,.45)",
                },
              },
              "界面是 v" +
                CLIENT_VERSION +
                "，宿主侧还是 v" +
                (scan && scan.version) +
                "：新按钮点了会没反应，重启 DeepSeekRuntime 后才会生效。",
            )
          : null,
        React.createElement(
          "div",
          { style: { opacity: 0.65, fontSize: 12, marginBottom: 12 } },
          "长会话卡顿主要来自两处：一屏之外的旧消息仍在参与布局，以及插件在后台继续排帧。下面每一项都可以随时关掉。",
        ),
        React.createElement(
          "div",
          { style: { display: "flex", gap: 8, marginBottom: 12, flexWrap: "wrap" } },
          React.createElement(
            "button",
            {
              type: "button",
              onClick: function () {
                update(PRESET_BOOST);
                setNotice("已切到极速模式：省渲染 + 后台暂停 + 自动降级阈值提到 55fps。");
              },
              style: presetButtonStyle(true),
            },
            "极速模式",
          ),
          React.createElement(
            "button",
            {
              type: "button",
              onClick: function () {
                update(PRESET_OFF);
                setNotice("已全部关掉，插件只剩面板本身（零常驻开销）。");
              },
              style: presetButtonStyle(false),
            },
            "全部关掉",
          ),
          React.createElement(
            "button",
            {
              type: "button",
              onClick: function () {
                var s = startSampler(20000);
                setNotice("正在采样 20 秒，看「谁在耗帧」表；期间正常使用界面即可。");
                setInterval(function () {
                  if (!store.sampler) setNotice("采样完成，见下方「谁在耗帧」。");
                }, 500);
                void s;
              },
              style: presetButtonStyle(false),
            },
            "采样 20 秒",
          ),
          React.createElement(
            "button",
            {
              type: "button",
              onClick: function () {
                downloadReport().then(function (how) {
                  setNotice(
                    how === "downloaded"
                      ? "报告已下载：dsh-perf-report-*.md，可直接丢给 AI 或贴进 issue。"
                      : how === "opened"
                        ? "已在标签页打开报告（当前环境不支持下载）。"
                        : "导出失败，看下方错误信息。",
                  );
                });
              },
              style: presetButtonStyle(false),
            },
            "导出报告",
          ),
          React.createElement(
            "button",
            {
              type: "button",
              onClick: function () {
                toggleAll(false).then(function (r) {
                  setNotice(
                    r && r.ok
                      ? "已暂停全部第三方插件（" + (r.names ? r.names.length : 0) + " 个）：刷新页面它们就消失了。点「全部恢复」或刷新前先在对应行点恢复。"
                      : "批量暂停失败，看下方错误信息。",
                  );
                });
              },
              style: presetButtonStyle(false),
            },
            "暂停全部第三方",
          ),
          React.createElement(
            "button",
            {
              type: "button",
              onClick: function () {
                toggleAll(true).then(function (r) {
                  setNotice(r && r.ok ? "已恢复全部第三方插件。" : "批量恢复失败，看下方错误信息。");
                });
              },
              style: presetButtonStyle(false),
            },
            "全部恢复",
          ),
        ),
        stat,
        trendBox,
        hostBox,
        budgetBox,
        compareBox,
        React.createElement(
          Row,
          {
            right: React.createElement(Toggle, {
              value: cfg.lazyTurns,
              onChange: function (v) {
                update({ lazyTurns: v });
              },
            }),
          },
          React.createElement("div", null, "省渲染：屏幕外的消息跳过布局与绘制"),
          React.createElement(
            "div",
            { style: { fontSize: 11, opacity: 0.55 } },
            "content-visibility:auto + 自适应占位高度，滚动条不会乱跳",
          ),
        ),
        React.createElement(
          Row,
          {
            right: React.createElement(Toggle, {
              value: cfg.pauseHidden,
              onChange: function (v) {
                update({ pauseHidden: v });
              },
            }),
          },
          React.createElement("div", null, "切到后台时暂停动画与过渡"),
          React.createElement("div", { style: { fontSize: 11, opacity: 0.55 } }, "窗口最小化、切到别的应用时不再白烧 CPU"),
        ),
        React.createElement(
          Row,
          {
            right: React.createElement(Toggle, {
              value: cfg.lazyMedia,
              onChange: function (v) {
                update({ lazyMedia: v });
              },
            }),
          },
          React.createElement("div", null, "媒体懒加载：图片与视频等滚动到再解码"),
          React.createElement(
            "div",
            { style: { fontSize: 11, opacity: 0.55 } },
            "给 img 加 loading=lazy / decoding=async，给 video 加 preload=metadata；不用观察器，零常驻开销",
          ),
        ),
        React.createElement(
          Row,
          {
            right: React.createElement(Toggle, {
              value: cfg.autoSample !== false,
              onChange: function (v) {
                update({ autoSample: v });
              },
            }),
          },
          React.createElement("div", null, "卡了自动取证：帧率掉下去时自己采 8 秒"),
          React.createElement(
            "div",
            { style: { fontSize: 11, opacity: 0.55 } },
            "最多 5 分钟一次，把最耗帧的来源写进快照与报告；不用你手点",
          ),
        ),
        React.createElement(
          Row,
          {
            right: React.createElement(Toggle, {
              value: cfg.calmScroll,
              onChange: function (v) {
                update({ calmScroll: v });
              },
            }),
          },
          React.createElement("div", null, "滚动容器稳定化"),
          React.createElement("div", { style: { fontSize: 11, opacity: 0.55 } }, "overscroll-behavior: contain，减少滚动时的重排"),
        ),
        React.createElement("div", { style: { margin: "18px 0 8px", fontWeight: 600 } }, "谁在占着你的 CPU"),
        React.createElement(
          "div",
          { style: { display: "flex", alignItems: "center", gap: 10, marginBottom: 8 } },
          React.createElement(
            "button",
            {
              onClick: runSample,
              style: {
                padding: "5px 12px",
                borderRadius: 8,
                cursor: "pointer",
                border: "1px solid rgba(127,127,127,.45)",
                background: "transparent",
                color: "inherit",
                fontSize: 12,
              },
            },
            store.sampler ? "正在采样…" : "采样 20 秒",
          ),
          React.createElement(
            "span",
            { style: { fontSize: 11, opacity: 0.55 } },
            "只在这 20 秒内接管定时器计时，结束后立刻还原",
          ),
        ),
        React.createElement(ReportTable, { report: report }),
        React.createElement("div", { style: { margin: "18px 0 8px", fontWeight: 600 } }, "插件常驻成本排行"),
        React.createElement(ScanTable, {
          scan: scan,
          plugins: plugins,
          onToggle: function (name, enabled) {
            setNotice("");
            togglePlugin(name, enabled).then(function (r) {
              setPlugins(store.plugins);
              bumpRender(function (n) {
                return n + 1;
              });
              if (r && r.ok) {
                setNotice(
                  (enabled ? "已恢复 " : "已暂停 ") +
                    name +
                    "：服务端这一刻就停了它的定时器与监听，" +
                    (enabled ? "刷新页面后它的界面会回来。" : "刷新页面后它的界面会摘除。"),
                );
              } else {
                setNotice("操作失败：" + ((r && r.error) || "宿主拒绝"));
              }
            });
          },
        }),
        notice
          ? React.createElement(
              "div",
              {
                style: {
                  marginTop: 8,
                  padding: "8px 10px",
                  borderRadius: 8,
                  fontSize: 11,
                  background: "rgba(58,166,117,.12)",
                  border: "1px solid rgba(58,166,117,.35)",
                },
              },
              notice,
            )
          : null,
        React.createElement(
          "div",
          { style: { fontSize: 11, opacity: 0.5, paddingTop: 16 } },
          "dsh-perf-doctor · 静态体检不占浏览器开销 · 报告可用 node bin/doctor.mjs 在终端重跑",
        ),
      );
    }

    /* ------------------------------------------------------------------ */
    /* lifecycle                                                           */
    /* ------------------------------------------------------------------ */

    function mount(ctx) {
      if (store.mounted) return;
      store.mounted = true;
      applyCss();
      onVisibility();
      document.addEventListener("visibilitychange", onVisibility);
      startMeter();
      startTelemetry();
      watchFrameBudget();
      startMediaLazy();
      startControlPoll();
      refreshIntrinsic();
      var boot = setInterval(function () {
        var px = measureIntrinsic();
        if (px) {
          clearInterval(boot);
          refreshIntrinsic();
        }
      }, 1200);
      setTimeout(function () {
        clearInterval(boot);
      }, 20000);
      loadConfig();
      loadScan();
      setTimeout(function () {
        reportProbe();
      }, 3000);

      var slots = ctx && typeof ctx.get === "function" ? ctx.get("slots") : null;
      if (slots && typeof slots.inject === "function") {
        try {
          slots.inject("settings.section", function () {
            return slots.register(
              { name: "settings.section", id: NAME, order: 915, label: function () { return "性能"; } },
              function () {
                return React.createElement(Panel, null);
              },
            );
          });
        } catch (e) {
          store.error = String(e && e.message ? e.message : e);
        }
      }
    }

    exports.NAME = NAME;
    exports.inject = ["slots"];
    exports.apply = function (ctx) {
      try {
        mount(ctx);
      } catch (e) {
        try {
          console.warn("[dsh-perf-doctor] mount failed", e);
        } catch (err) {
          void err;
        }
      }
    };
    /* exported for tests */
    exports.__internals = {
      buildCss: buildCss,
      versionMismatch: versionMismatch,
      CLIENT_VERSION: CLIENT_VERSION,
      store: store,
      pluginOfStack: pluginOfStack,
      pluginOfUrl: pluginOfUrl,
      budgetOf: budgetOf,
      snapshotMetrics: snapshotMetrics,
      setDegrade: setDegrade,
      startSampler: startSampler,
      measureIntrinsic: measureIntrinsic,
      lazyMedia: lazyMedia,
      probeSelectors: probeSelectors,
      startMediaLazy: startMediaLazy,
      watchFrameBudget: watchFrameBudget,
      syncTimers: syncTimers,
      maybeAutoSample: maybeAutoSample,
      DEFAULTS: DEFAULTS,
    };

    return module.exports;
  },
});
