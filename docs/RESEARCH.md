# 调研笔记：DSH 客户端为什么卡，以及别人怎么修

> 采集时间 2026-11-28。所有数字都来自本机实测或可复现的来源，不是估计。
> 这份文档的作用是：**每个功能都能回答"你凭什么这么改"**。

## 一、结论先行：三个真正有效的干预点

| # | 干预点 | 依据 | 收益量级 |
|---|---|---|---|
| 1 | 把屏幕外的消息块从渲染树里摘出去（`content-visibility: auto`） | 上游 issue #10499 承认"transcript has no virtualization"；`dsh-render-perf` 实测热切回 1832ms → 455ms | 长会话滚动时最大的一笔 |
| 2 | 找出"谁在持住主线程"（按插件归因） | `dsh-perf` 用 monkey-patch 归因；本机实测 better-sidebar 一个插件 10 个定时器 + 15 处 rAF | 决定该关谁，避免瞎关 |
| 3 | 区分"JS 慢"和"布局慢"（LoAF 帧预算） | MDN：Long Tasks API 只能给 container，LoAF 能给 `styleAndLayoutStart`、`renderStart`、`forcedStyleAndLayoutDuration` | 决定该优化代码还是优化 DOM |

第 3 点是本插件相对所有同类项目的增量：**社区项目全都停在"哪个插件耗时多"，没有人拆到"这一帧的 60ms 里，45ms 是脚本、12ms 是样式重算、3ms 是绘制"。**

## 二、文献

### 1. Long Animation Frames API（LoAF）

- 规范：<https://www.w3.org/TR/long-animation-frames/>
- MDN：<https://developer.mozilla.org/en-US/docs/Web/API/Performance_API/Long_animation_frame_timing>
- Chrome 文档：<https://developer.chrome.com/docs/web-platform/long-animation-frames>

关键事实（照抄规范语义，不是转述）：

- 帧超过 **50ms** 记为 LoAF；浏览器缓冲上限 **200 条**，超出丢弃 ⇒ 必须用 `PerformanceObserver` 实时取，不能事后 `getEntriesByType`。
- 特性检测：`PerformanceObserver.supportedEntryTypes.includes("long-animation-frame")`。
- 一帧能拆出这四个时间戳：`startTime` → `renderStart` → `styleAndLayoutStart` → `startTime + duration`。

推导出的帧预算（MDN 给的算法）：

| 指标 | 算法 | 含义 |
|---|---|---|
| Work | `renderStart ? renderStart - startTime : duration` | 脚本/事件处理占用 |
| Render | `(startTime + duration) - renderStart` | 渲染总耗时 |
| Pre-layout | `styleAndLayoutStart - renderStart` | rAF 回调 + 样式计算 |
| **Style & Layout** | `(startTime + duration) - styleAndLayoutStart` | **布局与样式重算** |

- `blockingDuration`：主线程被"卡住无法响应用户输入"的时长（各自减 50ms 后求和）——**这个数字比 duration 更能反映"用户感觉卡"**。
- 每个 `script` 带 `sourceURL` / `sourceFunctionName` / `sourceCharPosition` / `invoker` / `invokerType`，可以直接映射到插件包名。
- **`forcedStyleAndLayoutDuration` = 强制同步布局（layout thrashing）**。读 `offsetHeight`/`getBoundingClientRect` 后立刻写样式就会产生。这是"看起来没干什么但很卡"的典型原因。
- `firstUIEventTimestamp > 0` ⇒ 这一帧里有用户交互 ⇒ 这一帧的延迟直接等于交互延迟。

**采纳**：把 LoAF 作为主要度量源，longtask 作为不支持时的降级；面板显示帧预算分解而不是单一"耗时"。

### 2. `content-visibility: auto`

- MDN：<https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Properties/content-visibility>
- 12 Days of Web：<https://12daysofweb.dev/2024/css-content-visibility/>

关键语义与坑：

| 值 | 行为 | 风险 |
|---|---|---|
| `hidden` | 内容**完全**不可访问（等同 `display:none`）：找不到、tab 不到、选不中 | ❌ 绝不能用 |
| `auto` | 视口外时跳过渲染，同时开启 layout/style/paint containment；**内容仍可被 find-in-page 与 a11y 找到**（浏览器会临时渲染） | ✅ 用这个 |

- `contain-intrinsic-size: auto <len>`：第二个 `auto` 会让浏览器**记住上次真实高度**，比固定值准得多。这是 `dsh-perf-boost` 用 `--cv` 变量的原因。
- 副作用：占位高度不准 ⇒ 滚动条长度跳动；`scrollIntoView` 到未渲染元素会跳一格。`overflow-anchor: none` 可减少后者。
- containment 意味着**元素内部布局不影响外部**——对消息块是好事，但对"高度由内容撑开的容器"要小心（会塌陷）。

**采纳**：只用 `auto`；占位高度用"实测中位数 + `auto` 关键字"；避开流式中的消息（`[data-streaming]`）。

### 3. 布局抖动与长任务

- <https://web.dev/articles/avoid-large-complex-layouts-and-layout-thrashing>
- <https://web.dev/articles/optimize-long-tasks>

要点：把长任务切成小块（`scheduler.yield()` / `setTimeout(0)`），避免"读-写-读-写"交替。宿主代码改不了，但可以**测出来**并告知是谁。

### 4. INP / 交互响应

- <https://web.dev/articles/inp>
- `PerformanceObserver({ type: 'event', durationThreshold: 40 })` 能拿到每次交互的处理时长与呈现延迟。

## 三、开源项目对照：我们站在谁的肩膀上

| 项目 | 做了什么 | 我们采纳 | 我们不采纳（及原因） |
|---|---|---|---|
| [dsh-perf-boost](https://github.com/AlLHHH/dsh-perf-boost) | 11 个静态开关：省渲染、窗口隐藏降帧、空闲降帧、媒体懒加载、后台暂停定时器、会话列表节流、帧率角标 | `content-visibility` 的写法、`--cv` 自适应变量、fps 角标思路 | `aria-busy` 与 `data-dpb-*` 那套自己的标记（我们是独立插件，不抢它的容器类）；11 个开关全塞给用户（我们要自适应） |
| [dsh-perf](https://github.com/shutongX/dsh-perf) | monkey-patch 计时器/rAF，按注册位置归因，四象限建议 | 归因思路、`pluginBundleOf(url)` 的 URL 反解 | 全程 patch（我们只在手动采样期 patch，平时零成本） |
| [dsh-performance-guard](https://github.com/qinshige/dsh-performance-guard) | 重型服务端采集 + profile 隔离对比验证 | 采样器设计（`PerformanceObserver` 四类 + 自记账开销） | 66KB service + 37KB React 面板（太重，自己就是负担） |
| [dsh-render-perf](https://github.com/wendou-chen/dsh-render-perf) | 拦截 `/assets/index-*.js` 注入 KaTeX LRU 缓存 | KaTeX 缓存键设计（displayMode + LaTeX） | 资产路由拦截（实测桌面端 `/plugins/*` 404，路线不成立） |
| [dsh-plugin-perf](https://github.com/royenheart/dsh-plugin-perf) | ssh -L / nginx / Tailscale 慢链路加速 | 无（场景不同） | — |

**共同盲区**：全部项目都只测"插件耗时"，没人测"帧预算构成"，也没人测"插件之间互相打架"。这两块就是本插件的立足点。

## 四、本机实测（profile = desktop，2026-11-28）

### 静态成本（`node bin/doctor.mjs`）

- 12 个带浏览器端的插件，常驻 JS **4670 KB**
- `dsh-better-sidebar` 1812 KB：**10 个 setInterval、15 处 rAF、6 个 MutationObserver、63 个监听器** → 嫌疑分 2135.7
- `dsh-mnemon` 1430 KB：4 处 rAF、8 个 MutationObserver → 1537.1
- 前两名占 **71%**

### 真实 DOM（`probe.jsonl`，浏览器自报）

| 选择器 | 命中 |
|---|---|
| `[data-chat-turn]` | **135** |
| `[data-chat-flow-key]` | **135** |
| `[data-chat-flow]` | 3 |
| `[data-conversation-scroll]` | 1 |
| `[data-slot="conversation.session"]` | 1 |
| `[data-slot]` | **377** |
| `[data-streaming]` | 0（当时不在流式中） |
| `.dsh_frame` | 0（这个 class 不存在） |

结论：

1. `data-chat-turn` 与 `data-chat-flow-key` 同时命中 135 ⇒ 省渲染规则**确实落在每条消息块上**，不是空转。
2. 135 条消息 = 一个中长会话。**每条消息都有独立的 layout/paint 成本**，这就是滚动卡的来源。
3. `[data-slot]` 有 377 个 ⇒ 宿主给每个 slot 渲染点都打了标记，DOM 节点层级深，样式重算代价高。
4. `.dsh_frame` 不存在 ⇒ 说明 `dsh-mnemon` 里那个选择器列表是**降级兜底链**，不能照抄。

## 五、v0.2.0 做什么（以及为什么）

| 新能力 | 解决什么 | 依据 |
|---|---|---|
| **帧预算分解**（LoAF） | "卡"到底卡在脚本、布局还是绘制 | MDN LoAF 时间戳 |
| **布局抖动检测** | `forcedStyleAndLayoutDuration` 高的帧 → 某个插件在读写交替 | web.dev layout thrashing |
| **插件冲突矩阵** | 用户说的"插件不兼容"——两个插件都包同一个全局 | 静态扫描赋值模式 |
| **自适应降级** | 人不可能一直盯着面板手动开关 | 连续低帧率触发，恢复后撤销 |
| **DOM 规模趋势** | 节点数只涨不跌 = 泄漏 | `getElementsByTagName('*').length` 采样 |

不做的事：不改宿主代码、不做虚拟化重写（那是上游的活）、不注入资产路由（桌面端不可行）。

## 六、v0.2.0 实现状态（2026-11-28）

| 能力 | 状态 | 落点 | 证据 |
|---|---|---|---|
| 帧预算分解 | 已实现 | `lib/client.js` `startTelemetry` / `addLoaf` / `budgetOf` | `test/client.test.mjs` budgetOf 三相切分；面板「帧预算」区块 |
| 强制同步布局 | 已实现（并入帧预算） | `frame.forced` = Σ `scripts[].forcedStyleAndLayoutDuration` | 同上，`pct.forced` |
| 插件冲突矩阵 | 已实现 | `lib/scan.js` `PATCH_TARGETS` / `scanPatches` / `conflictMatrix` | `test/scan.test.mjs` 三例；CLI「全局 API 改写」段 |
| 自适应降级 | 已实现 | `lib/client.js` `watchFrameBudget` / `setDegrade` + `buildCss` 两级规则 | `test/client.test.mjs` setDegrade 升降级 |
| DOM 规模趋势 | 已实现 | `startTelemetry` 里 10 秒采样，`domSeries` 保留 240 点 | `snapshotMetrics().dom` |
| 趋势落盘 | 已实现 | `POST /metrics` → `.state/metrics.jsonl`（4 MB 轮转）、`GET /history` | `test/api.test.mjs` 三例（含撕裂行） |

本机实测（2026-11-28 08:5x）：23 个包 / 12 个带浏览器端 / **1 个 patcher**（`dsh-better-sidebar`：`Element.prototype`、`window.requestAnimationFrame`）/ **冲突 0 处**。

这条数据本身是结论：这台机器上的卡**不是**插件互相改写全局 API 造成的，而是 better-sidebar 自身工作量（1812 KB、10 个 `setInterval`、15 处 rAF、6 个 MutationObserver）+ 135 条消息块的渲染。冲突矩阵的价值在以后新装插件时立刻暴露撞车。

## 七、v0.3.0：把"实验"变成可点的一步

四个新能力都不是新的优化手段，而是把已有的优化变成**可验证的动作**：

| 能力 | 落点 | 依赖的宿主事实 | 证据 |
|---|---|---|---|
| 实时暂停插件 | `POST /perf-doctor/api/toggle` → `entry.update({ disabled })` | 运行中 loader 可 live-disable；不写盘，刷新即回滚（`dsh-plugin/lib/services/loader.js:105` 同款做法） | 4 个路由用例（403 保护 / 404 未加载 / 405 / 审计落盘） |
| 极速模式 / 全部关掉 | 面板顶部两个按钮 → `update(preset)` | 面板保存值优先于 patch（v0.2.0 已实现） | render 用例 |
| A/B 对比 | `measureWindow(20)` 取 `store.fps` 每秒采样 + `POST /compare` | 帧率 meter 已在跑，采样额外开销≈0 | `/compare` 落盘用例 |
| 趋势 | `GET /history?limit=60` + 两条 SVG 折线 | `metrics.jsonl` 每 15 秒一条 | `/history` 已测 |

**为什么暂停是安全的**：`LIVE_PROTECTED = { dsh-perf-doctor, dsh-plugin }` + 拒绝 `@deepseek-ai/*`。宿主内置包从 `app.asar` 解析，停掉任何一个都可能让整个 UI 无法恢复；`dsh-plugin` 是插件市场，留着它才有自救路径；停掉自己会让面板失去宿主半，无法再点"恢复"。三道保护之外，每个被停用的包在 `toggles.jsonl` 里都有一行审计。

**为什么 A/B 必须同会话**：跨会话比较混入了会话长度、DOM 规模、后台任务这些变量；只有"同一会话、同一 DOM、只改开关"的两次采样才有因果意义。

**已知边界**：路由要宿主重启进程才挂上（hmr 只重建插件实例，不重建 webServer 路由表）。这是本轮唯一必须人工重启的一步。

## 八、评估后主动放弃的能力（以及为什么）

"做到极限"也必须包括**明确说出哪些不做**，否则只是把风险藏起来。

| 候选 | 为什么看起来有用 | 为什么不做 |
|---|---|---|
| **会话列表节流** | 宿主会话列表在新增消息时会重排，理论上能少排几次 | 列表是宿主内部组件，插件既拿不到它的 setState 也拦不到它的渲染；唯一可行的方式是改写宿主 bundle（资产注入），而桌面端从 `file://` 加载，注入不生效（见第七节实测） |
| **`content-visibility: hidden` 真正冻结历史消息** | 比 `auto` 更省——完全跳过渲染，DOM 节点不再参与任何样式计算 | `hidden` 让内容对 find-in-page 与无障碍完全不可见。用户 Ctrl+F 搜旧消息会搜不到，读屏器也读不到。收益是几毫秒，代价是"搜不到"这种不可解释的怪异行为，不能默认开，也不适合做成一键开关 |
| **用 IntersectionObserver 做图片懒加载** | 可以精确控制"进入视口才加载" | 观察器要在每个媒体节点上挂一遍，本机 135 条消息块、377 个 `data-slot` 就意味着可观的一次性成本；原生 `loading="lazy"` 由浏览器排版阶段处理，效果相同而插件侧零开销 |
| **给宿主 rAF 降频（空闲降到 30fps）** | `dsh-perf-boost` 有类似开关，实测有效 | 需要 patch `window.requestAnimationFrame` 这个全局 API —— 那正好是本插件用来检查"谁在改写全局 API"的对象。自己改写会污染归因，还会和其他改写了 rAF 的插件形成真实的互斥。**能力边界必须自洽** |
| **虚拟化长会话列表** | 从根上解决"没有虚拟化"这个上游问题 | 需要接管宿主的滚动容器与消息列表渲染，等于重写 `ui-chat`。任何宿主升级都会碎，且与附件、代码块、工具卡片、流式消息的交互面都不可控 |

判断标准只有一条：**收益能否在不引入"不可解释行为"的前提下被证明**。以上五项要么拿不到证据，要么拿了证据就得牺牲可解释性。

## 九、v0.8.0：自重载（把"改了没用"这个坑堵掉）

**问题**：`link:` 安装下，宿主 hmr 监听的是 profile 的 `cordis.patch.yml`，不监听包内部文件。改完 `lib/*.js`，运行中的实例仍是旧代码——这正是本插件在 v0.1.1 → v0.7.0 期间"面板明明改过却看不到"的根因（`/scan` 的 `version` 一直报 0.1.1）。

**通道**：`dsh-plugin/lib/services/loader.js` 暴露给插件的 `loader` 有两个可用面：`entry.update({ disabled })`（fiber dispose，不写盘）与 `loader.create({ name })`（新建条目并启动，内部 `import()` 入口）。组合起来就是原地重载：

```js
for (const entry of findEntries(loader, "dsh-perf-doctor")) await entry.update({ disabled: true }, false, true);
const id = await loader.create({ name: "dsh-perf-doctor" });
```

**证据（2026-11-28 11:00）**：宿主跑 v0.7.0 时 `POST /perf-doctor/api/reload` → 202；4 秒后 `GET /scan` 的 `version` 变成 **0.8.0**（磁盘版本）。⇒ `loader.create()` 重新求值了模块，不是复用 ESM 缓存。`toggles.jsonl` 留下 `{kind:"reload", ok:true, id:"68a0a64f"}`。

**失败面**：`create` 抛错时把刚 disable 的条目 `update({disabled:false})` 恢复，避免"重载失败把插件弄死"。只对本包生效，绝不碰别的插件与 `@deepseek-ai/*`。

**仍然要刷新页面**：client bundle 的注入清单由宿主按请求现场拼装，服务端重载不会换掉浏览器里已加载的 JS。所以正确的使用姿势是：`node scripts/reload.mjs` → 刷新页面。
