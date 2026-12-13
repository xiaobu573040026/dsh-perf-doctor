> **⚠️ 本仓库已于 2026-12-14 归档，不再维护。**
> 宿主侧能力（静态审计 + 主进程探针）已并入 [dsh-memory-nexus（忆枢）](https://github.com/xiaobu573040026/dsh-memory-nexus) 的「性能」页。
> 新版 DSH 改掉了本插件 12 个能力依赖的 DOM 契约，详见 [ARCHIVE.md](./ARCHIVE.md)。

# dsh-perf-doctor

> DeepSeekRuntime 客户端性能诊断与提速。先告诉你**是谁**在拖慢窗口，再给你**三个能随手关掉的开关**。

长会话越聊越卡，是 DSH 的已知结构问题：对话记录区没有虚拟化，一屏之外的旧消息仍在参与样式计算、布局和绘制。插件越多，这个问题叠加得越明显——每个插件都在主线程上排自己的定时器、帧回调和 DOM 观察器。

这个插件做三件事：

| 能力 | 做什么 | 默认 |
|---|---|---|
| **静态体检** | 扫一遍已装插件，按"常驻成本"排序，指出谁最可能是元凶 | 开（零运行时开销） |
| **省渲染** | 屏幕外的消息跳过布局与绘制，滚动条不乱跳 | 开 |
| **归因采样** | 需要时跑 20 秒，测出是哪个插件的哪类回调在吃帧 | 关（手动触发） |

## 先看数字

同一台机器、同一个 profile（2026-11-28 实测），`node bin/doctor.mjs` 的输出：

```
profile  C:\Users\<你>\.dsh\profiles\desktop
概况     10 个带浏览器端的插件 / 常驻 4549 KB / 前两名占 71.3%

   插件                              版本      常驻JS  iv raf  mo 监听  嫌疑分
  ────────────────────────────────────────────────────────────────────────────
  dsh-better-sidebar              0.33.0     1812 KB  10  15   6   63   2135.7  high
  dsh-mnemon                      0.5.56     1430 KB   0   4   8   19   1537.1  high
  dsh-plugin                      2.4.4       529 KB   2   0   0    4    580.1  mid
  dsh-free-search                 0.9.89      274 KB   0   1   0    7    289.6  mid
  dsh-infinite-gen-5              1.3.0       218 KB   0   0   0    1    227.8  low
  dsh-windows-mcp                 0.2.13       98 KB   2   0   0    4    149.4  low
  @adwmc/helm-d                   0.7.0        88 KB   2   0   0    2    119.6  low
  billion-context                 0.1.216      33 KB   2   0   0    0     56.8  low
  @liustack/modlens               3.27.6       49 KB   0   0   0    2     55.2  low
  dsh-zh-thinking                 0.3.0        18 KB   2   0   1    1     48.4  low
```

两个插件加起来占了七成常驻 JS，其中一个还带 10 个 `setInterval`、15 处 `requestAnimationFrame`、6 个 `MutationObserver`。这就是"插件多了就卡"的具体形态。

> 嫌疑分是**静态启发式**（体积 + 高频回调数量），作用是把嫌疑排个序，不是定罪。要定罪请用面板里的 20 秒采样。

## 十四个能力，逐个说

### 1. 静态体检（不占运行时开销）

宿主的 `package.json` 里有一份 `dsh.profile.bundles` 清单。本插件顺着清单进 `node_modules`，读出每个包的浏览器端入口，统计体积和高频回调，给出排名。

关键点：这一步只在**磁盘上**发生。不开浏览器、不注入脚本、不监听任何事件，所以它不会成为新的卡顿源。

由宿主 loader 从 `app.asar` 里解析的官方 bundle 不在 `node_modules` 里，扫不到会明确列在"宿主内置"那一栏，不会假装它们是零成本。

### 2. 省渲染（默认开启）

```css
[data-chat-turn]:not([data-streaming='true']),
[data-chat-flow-key]:not([data-streaming='true']) {
  content-visibility: auto;
  contain-intrinsic-size: auto var(--dpd-cv, 240px);
}
```

`content-visibility: auto` 让浏览器跳过屏幕外元素的样式计算、布局和绘制；`contain-intrinsic-size` 给它一个占位高度，避免滚动条乱跳。

占位高度不是拍脑袋：插件会量一屏内已有消息的实际高度取中位数，写进 `--dpd-cv`（限制在 160–900 px 之间），所以短对话不会被拉长、长回答不会把滚动条撑飞。正在流式输出的那一条永远不跳过（`:not([data-streaming='true'])`）。

选择器用的是宿主输出的 `data-*` 属性而不是 class 名——宿主的 class 带构建 hash（形如 `_row_l4nv8_26`），版本一升就变，属性才稳定。

### 3. 归因采样（手动，20 秒自动还原）

点"采样 20 秒"之后，插件临时接管 `setTimeout` / `setInterval` / `requestAnimationFrame`，给每个回调计时：

- 每次回调都累计耗时（便宜，只调两次 `performance.now()`）
- 只有**耗时超过 1.5 ms** 的回调、或每 400 次调用抽一次，才去取调用栈（`new Error().stack` 很贵，不能每次都取）
- 从栈里反解插件名（`node_modules/<name>/` 或 `/plugins/<name>/`），归到具体插件头上

20 秒一到，**立刻把原始函数换回去**。采样结束的报告长这样：

```
dsh-better-sidebar   182.4 ms   setInterval
dsh-mnemon            64.1 ms   requestAnimationFrame
longtask              91.0 ms   longtask
```

### 4. 帧预算分解（LoAF，v0.2.0）

社区里的性能工具都停在"哪个插件耗时多"。可一帧卡 60 ms，到底是脚本算太久、样式重算了多少、还是强制同步布局（layout thrashing）？这三类的修法完全不同，所以插件用 `long-animation-frame` 把每个卡顿帧拆开：

| 片段 | 算法（MDN 原文） | 说明 |
|---|---|---|
| 脚本 | `renderStart - startTime` | 你的 JS 占了多少 |
| 布局前 | `styleAndLayoutStart - renderStart` | 样式计算开始前的等待 |
| 样式与布局 | `(startTime + duration) - styleAndLayoutStart` | 重算样式 + 排版 + 绘制 |
| 阻塞 | 各脚本 `duration` 减 50 ms 后求和 | 主线程卡到点不动的时间 |

面板显示「脚本 57% · 样式与布局 27% · 强制同步布局 6%」，并列出最耗时的来源插件——按 LoAF 的 `sourceURL` 反解包名（`/plugins/<name>/` 或 `node_modules/<name>/`），**不用 monkey patch**。

`PerformanceObserver.supportedEntryTypes` 里没有 `long-animation-frame` 时会明确写"不支持"并退回长任务计数，不假报数据。帧缓冲只有 200 条且会滚动丢弃，所以必须用 `PerformanceObserver` 实时取，不能用 `getEntriesByType` 事后捞。

### 5. 自动降级（v0.2.0，可关）

帧率连续 3 秒低于 `degradeBelow - 8` 就升一级；连续 6 秒高于阈值就退一级。两级都只改**我们自己注入的 CSS**：

1. `contain-intrinsic-size` 从 `auto var(--dpd-cv)` 改成固定值——去掉"记住上次真实高度"的重算成本
2. 再加 `contain: layout style paint`——把屏幕外的消息彻底隔离

绝不碰宿主的 JS，所以不存在"关掉插件后行为不一致"的坑。

### 6. 插件互斥矩阵（v0.2.0）

两个插件都改写 `window.setTimeout` 时，调用会套两层：成本翻倍，而且先改的那个开始看见另一个的行为——这才是"插件不兼容"的真实形态，而它对所有运行时分析器都是不可见的。

插件静态扫描 13 类全局目标（`setTimeout` / `setInterval` / `requestAnimationFrame` / `requestIdleCallback` / `fetch` / `queueMicrotask` / `console.*` / `performance.now` / `EventTarget.prototype` / `Element.prototype` / `Storage.prototype` / `String.prototype` / `defineProperty(window)`），同一个目标被 ≥2 个插件改写的标成「冲突」。

本机实测（诚实版）：23 个包、12 个带浏览器端、**只有 1 个 patcher**（`dsh-better-sidebar` 改写 `Element.prototype` 与 `requestAnimationFrame`），**冲突 0 处**。所以这台机器上的卡不是"插件打架"，而是 better-sidebar 自己的工作量（63 个监听器、10 个定时器）+ 135 条消息的渲染。矩阵的价值在以后：新装一个插件就能立刻看出谁和谁撞了。


### 7. 实时暂停插件（v0.3.0，两下点击就能做实验）

"停用 better-sidebar 能不能变快？"以前只能卸载、重启、再装回来。现在面板每一行右边有一个按钮：

- 点「暂停」→ 宿主立刻 dispose 这个插件的 fiber，它的定时器、rAF、监听器**当场停止**，页面刷新后它的界面也一起摘除；
- 点「恢复」→ 重新挂上，刷新后回到原样。

实现方式是改运行中 loader 的条目（`entry.update({ disabled: true })`），**不写任何文件**，所以刷新页面就是完整的回滚。

三道保护：`@deepseek-ai/*` 宿主内置包、本插件自己、以及插件市场（`dsh-plugin`，它是出问题时的自救通道）一律显示「宿主」且不可点；每次操作追加一行到 `.state/toggles.jsonl`。

一次点完也可以：面板顶部「暂停全部第三方」会跳过全部受保护条目，把它们一次性 dispose；「全部恢复」按 `toggles.jsonl` 的反向操作把它们挂回来。停完的功能性后果很直接——对应插件的界面在刷新后消失，想恢复就点「全部恢复」再刷新。

### 8. 极速模式与一键关停（v0.3.0）

「极速模式」一次打开省渲染 + 后台暂停 + 平滑滚动 + 自动降级，并把降级阈值提到 55 fps；「全部关掉」把插件降到只剩面板本身，用于对照实验。两个按钮都在面板顶部，点完立即生效。

### 9. A/B 对比（v0.3.0，回答"到底快了多少"）

同一次会话里，先「测基线 20 秒」，改开关，再「测对比 20 秒」，面板直接给平均帧率、最低帧、卡顿帧的差值。数字同时落盘到 `.state/ab.jsonl`。

为什么重要：社区里的插件都在讲"我省了多少渲染"，但没有人让用户自己证伪。这里基线也是同一台机器、同一个会话测出来的，没有跨机器比较的借口。

v0.5.0 起还有**一键自动 A/B**：点一下，它自己走完四步——测基线 15 秒 → 切到极速模式 → 稳定 3 秒 → 测对比 15 秒，然后把差值摆出来，并留一个「恢复原设置」按钮把开关拨回测之前那一档。手动测两次最大的干扰是"两次之间人会刷新、会点别的"，自动档把这段空窗压到 3 秒。

### 10. 趋势（v0.3.0）

面板顶部两条 34px 折线：最近 60 次帧率快照、脚本占帧预算的百分比。数据来自宿主侧 `.state/metrics.jsonl`，每 15 秒一条。

看趋势比看瞬时值有用：偶发一次 40fps 不用管，连续半小时缓慢下滑才是真的漏（DOM 只增不减、某个观察器越挂越多）。

### 11. 媒体懒加载与报告导出（v0.4.0）

长会话里的图片和视频是隐性开销：一张 4MB 截图解码要几十毫秒，十张就是一次明显卡顿。默认开启的媒体懒加载会给新出现的 `img` 补上 `loading="lazy"` + `decoding="async"`、给 `video` 补上 `preload="metadata"`，让浏览器把解码推迟到真的进入视口。

两个刻意的设计：

- **不用 IntersectionObserver**。观察器要在每张图上挂一遍，本身就有成本；原生 `loading="lazy"` 就是浏览器自带的懒加载，效果更好、开销为零。
- **只处理未打标的节点**。每 4 秒扫一次 `img:not([data-dpd-media])`，已处理的下一轮直接不在结果里，所以常驻开销随未处理数量下降而趋零；作者自己写了 `loading="eager"` / `preload="auto"` 的会被保留，不会被强行改掉。

面板顶部新增「导出报告」：把宿主侧的 Markdown 报告下载成 `dsh-perf-report-<日期>.md`，可以直接丢给 AI 让它按建议改配置，或者贴进 issue。当前环境不支持 Blob 下载时会退化成新标签页打开。

导出的报告不是只有静态推测，末尾会附一段「实测证据」：

```markdown
### 12. 卡了自动取证（v0.7.0）

卡的时候你不会想再去点「采样 20 秒」——你正在烦躁。所以当帧率掉到 `degradeBelow - 8` 以下、且手上没有正在跑的采样时，插件自己采 8 秒，把这段时间里最耗的定时器/动画帧按插件归因，随下一次快照一起上报。上限是**每 5 分钟一次**，采样器结束后立刻把全局函数原样换回。

取证结果会出现在三处：面板「谁在耗帧」表、`/history` 的 `offenders` 字段、导出报告的「实测证据」段。想关掉就在面板拨掉「卡了自动取证」。

### 13. 重载与重启的分界线（v0.8.0 引入，v0.9.0 修正口径）

`link:` 安装的插件，宿主 hmr 只跟 `cordis.patch.yml`，**不监听包内部文件**：改了 `lib/*.js`，运行中的实例毫无反应。「面板明明改了却看不到」「新按钮点了没反应」都是它。

```bash
node scripts/reload.mjs      # 重建插件实例、重跑 apply，并核对版本
```

它会先 `POST /perf-doctor/api/reload`（插件自己 `disable` 再 `loader.create()`，重建 fiber、重跑 `apply()`）；HTTP 不通时退化成 touch profile 的 `cordis.patch.yml`（宿主 hmr 监听的是它）。面板 A/B 区最后一颗按钮做同一件事。

**它不能替代重启。** 重建 fiber 会重新执行 `apply()`，但 `lib/*.js` 的模块体来自 Node 的 ESM 缓存，不会重读磁盘。v0.8.0 曾把「重载后 `/scan` 的 version 当场变了」当成模块重新求值的证据——那是误判：`version` 读的是磁盘上的 `package.json`，文件变了它就变，跟代码有没有重新执行无关。v0.9.0 用一条**只有新代码才会打印的日志文案**做对照，reload 之后仍是旧文案，才把这条界限钉死：

| 改了什么 | 生效方式 |
|---|---|
| `cordis.patch.yml` 里的 config | 热重载，几秒 |
| 浏览器侧 `lib/client.js` | 刷新页面（宿主重新注入 bundle） |
| 宿主侧 `lib/index.js` / `api.js` / `scan.js` / `host.js` | **重启 DeepSeekRuntime** |
| 新增 HTTP 路由 | 必须重启（路由表在进程启动时建立） |

面板顶部的版本一致性检查会在界面版本与宿主实例版本不一致时直接提示重启。


### 14. 宿主侧探针（v0.9.0）——卡的是主进程还是渲染进程

面板以前只看得到浏览器。但「整个窗口一顿一顿」有一半的锅在宿主进程：`sessionController.list()` 一次返回多少行、序列化后多大、花了多久，`process.memoryUsage()` 的 RSS/heap 涨到哪，每秒有几百个 `job/list` 事件在推——这些数以前只能靠猜。

v0.9.0 在宿主侧包了一层 `sessionController.list`：**原样调用原函数、原样返回原结果**，只在外面记耗时、行数、键数与粗估字节；每 10 次调用才做一次 `JSON.stringify` 采样，避免探针自己变成卡顿源。同时订阅 `session/event`、`session/follow`、`job/list`、`agent/status` 四类事件算速率，每 60 秒取一次 `process.memoryUsage()`。

面板的「宿主」卡片显示：会话列表最近/最慢耗时、行数、粗估体积、RSS 与 heapUsed、内存增长、事件每分钟速率、探针状态。

这层立刻兑现了一个数字：**本机宿主 RSS 1.58 GB / heapUsed 1.48 GB**。它解释了「插件一多就卡」的真身——不是 JS 算得慢，是主进程背着 1.5 GB 堆在做序列化。

包装器踩过一个真 bug：reload 时旧 fiber 的 dispose 会把新 fiber 刚装上的包装拆掉，`/host` 从此永远 `installed:false`。修法是让包装归属挂在 controller 的 Symbol 上，新 fiber 重绑（rebind）而不是叠加，陈旧 dispose 发现归属不是自己就什么都不做（这条有回归测试守着）。

配置：`hostProbe`（默认 `true`）、`hostProbeMs`（默认 `60000`，5s–600s）。

## 实测证据（来自浏览器，不是静态推测）

- 采样时间：2026-11-28T00:32:11.482Z
- 帧率：48 fps，累计 7 个超过 50ms 的帧
- 帧预算：22ms/帧（脚本 61% · 样式与布局 26% · 强制同步布局 13%）
- DOM：9,431 个节点（峰值 9,812，增长 420）
- 最耗帧来源：`dsh-better-sidebar` 14ms，`dsh-mnemon` 6ms
- 媒体懒加载已处理：图片 12、视频 1
- A/B：帧率 +9.4、最低帧 +6、卡顿帧 -4（基线 41.2 → 对比 50.6）
- 最近操作：暂停 dsh-better-sidebar
```

也就是说，把这份文件交给任何 AI，它能同时看到"静态体积排行"和"这一台机器上实测到的帧预算与改动前后差值"，不用再问你第二遍。

同一份报告中，`bin/doctor.mjs --report out.md` 也能离线生成——它读的是同一个 `<stateDir>/*.jsonl`，不依赖宿主在跑。

另一个细节：**「全部关掉」现在是真的零定时器**。关掉媒体懒加载或自动降级时，对应的 `setInterval` 会被 `clearInterval` 掉，重新打开时再挂回来（`syncTimers()`）；采样按钮的 500ms 轮询也会在采样结束后自己清掉，不会因为面板开了几小时而一直跑。

## 安装

### 方式一：从 GitHub（推荐）

```bash
dsh plugin --profile desktop add github:xiaobu573040026/dsh-perf-doctor
```

### 方式二：本地目录

```bash
dsh plugin --profile desktop add link:D:/Repos/dsh-perf-doctor
```

`link:` 会在 profile 的 `node_modules` 里建一个目录联接指向源码目录，改完**重启 DeepSeekRuntime** 才生效（见下方「改了代码为什么没生效」）。`file:` 是**拷贝**，改了源码不会同步，别用。

### 改了代码为什么没生效

宿主的热重载（cordis hmr）跟的是 profile 里的 `cordis.patch.yml`，**不监听 `link:` 包内部的源文件**。所以：

| 改了什么 | 怎么生效 |
|---|---|
| 配置项（`cordis.patch.yml` 里的 config） | 热重载，几秒 |
| 浏览器侧 `lib/client.js` | 刷新页面 |
| 宿主侧 `lib/index.js` / `api.js` / `scan.js` | **必须重启 DeepSeekRuntime** |
| 新增 HTTP 路由 | 必须重启（路由表在进程启动时建立） |

没法只重启插件：ESM 模块缓存不会因为 fiber 重建而失效。面板顶部有版本一致性检查——界面版本和宿主实例版本不一致时会直接提示你重启，不用猜为什么新按钮点了没反应。

### 方式三：手动

把本仓库放进 `<DSH_HOME>/profiles/<profile>/node_modules/dsh-perf-doctor/`，然后在 profile 的 `package.json` 里：

```json
{
  "dependencies": { "dsh-perf-doctor": "link:D:/Repos/dsh-perf-doctor" },
  "dsh": { "profile": { "bundles": ["...", "dsh-perf-doctor"] } }
}
```

装完需要重启 DSH 一次（宿主在启动时读 bundle 清单）。

## 用法

### 面板

`设置 → 性能`：

- 顶部实时显示当前帧率、长任务数、实测占位高度
- 三个开关（省渲染 / 后台暂停 / 滚动稳定化），点一下立即生效，不用重启
- "采样 20 秒"按钮 → 插件级耗时排行
- 底部是静态体检的插件常驻成本排行

### 命令行

```bash
node bin/doctor.mjs                 # 人类可读表格
node bin/doctor.mjs --json          # 机器可读，喂给别的脚本
node bin/doctor.mjs --report perf.md   # 生成 Markdown 报告
node bin/doctor.mjs --dir D:/other-profile
node bin/doctor.mjs --history --limit 30   # 最近 30 条帧预算快照（来自 .state/metrics.jsonl）
```

静态体检不需要浏览器开着，也不需要 DSH 在跑；`--history` 读的是插件跑起来之后攒下的快照。

### HTTP

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/perf-doctor/api/scan` | 静态体检结果（`?fresh=1` 跳过 60 秒缓存） |
| GET | `/perf-doctor/api/config` | 当前生效的配置 |
| POST | `/perf-doctor/api/config` | 改配置（只接受白名单键） |
| GET | `/perf-doctor/api/report` | Markdown 体检报告 |
| POST | `/perf-doctor/api/probe` | 浏览器自报 DOM 命中情况（写到 `.state/probe.jsonl`） |
| POST | `/perf-doctor/api/metrics` | 浏览器每 15 秒上报一次帧预算快照（写到 `.state/metrics.jsonl`，4 MB 轮转） |
| GET | `/perf-doctor/api/history?limit=N` | 最近 N 条帧预算快照，按时间正序（默认 120，最大 500） |
| GET | `/perf-doctor/api/host` | 宿主侧探针：会话列表耗时/行数/体积、RSS 与 heap、事件速率 |
| GET | `/perf-doctor/api/plugins` | 带浏览器端的插件清单，含 `live` / `disabled` / `toggleable` / `reason` |
| POST | `/perf-doctor/api/reload` | 让宿主重建本插件实例（重跑 `apply()`；**不**重读 `lib/*.js`），返回 202 |
| POST | `/perf-doctor/api/toggle` | `{name, enabled}`：实时暂停或恢复一个第三方插件（写 `.state/toggles.jsonl`） |
| POST | `/perf-doctor/api/compare` | `{kind:"base"|"after", sample}`：A/B 采样落盘（`.state/ab.jsonl`） |

同源校验：`Origin` 与 `Host` 不一致且不是本地回环时返回 403。

## 配置

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关，关掉后连 HTTP 路由都不注册 |
| `lazyTurns` | `true` | 省渲染：屏幕外消息跳过布局与绘制 |
| `pauseHidden` | `true` | 切到后台时暂停动画与过渡 |
| `calmScroll` | `true` | 滚动容器 `overscroll-behavior: contain` |
| `autoDegrade` | `true` | 帧率持续偏低时自动提高省渲染强度（只会更省） |
| `lazyMedia` | `true` | 媒体懒加载：给 `img` 加 `loading=lazy`/`decoding=async`，给 `video` 加 `preload=metadata` |
| `autoSample` | `true` | 卡了自动取证：帧率掉到 `degradeBelow`−8 以下时自动采 8 秒，最多 5 分钟一次 |
| `degradeBelow` | `45` | 降级阈值 fps：低于「阈值 − 8」连续 3 秒升一级，高于阈值连续 6 秒退一级 |
| `intrinsicMin` | `160` | 占位高度下限（px） |
| `intrinsicMax` | `900` | 占位高度上限（px） |
| `hostProbe` | `true` | 宿主侧探针：包一层 `sessionController.list` 记耗时/行数/体积，并采 `process.memoryUsage()` 与事件速率 |
| `hostProbeMs` | `60000` | 宿主内存采样间隔（5s–600s） |
| `top` | `8` | 报告里列出的插件条数 |
| `log` | `true` | 往 `.state/events.jsonl` 记加载与扫描结果 |
| `profileDir` | 自动 | 扫描哪个 profile，留空 = 自动探测 |
| `stateDir` | 包目录 `.state` | 配置与日志落盘位置 |

**面板保存的值优先于 `cordis.patch.yml`**。改过的开关不会因为重启被按回去。

## 怎么确认它有用

1. 找一个长会话（几十轮以上），滚动到底部再滚回顶部，感觉一下
2. 打开面板，看帧率；关掉"省渲染"再滚一次，对比
3. 采样 20 秒，看排行里谁排第一；如果你不需要那个插件，去 profile 的 bundles 里去掉它，重启

### DOM 自证：它到底改到了哪块 DOM

宿主的界面代码打包在 `app.asar` 里，Node 进程读不到，所以没法"看源码确认 class 名"。做法是让浏览器自己报：

每次页面加载 3 秒后，客户端把 10 个候选选择器的命中数量 POST 到 `/perf-doctor/api/probe`，落到 `<stateDir>/probe.jsonl`：

```json
{"at":"...","kind":"dom","hits":[{"sel":"[data-chat-turn]","count":0},{"sel":"[data-chat-flow-key]","count":12}],"note":"turnSelector=[data-chat-flow-key] cv=240"}
```

- `[data-chat-turn]` 命中 0、`[data-chat-flow-key]` 命中 N ⇒ 省渲染规则生效在这 N 条上
- 两个都 0、`[data-slot="conversation.session"]` 命中 ⇒ 走 slot 兜底选择器，占位高度也按它测
- 全都是 0 ⇒ 宿主换了结构，把这份 `probe.jsonl` 发我，换选择器

这也是为什么"占位高度"一栏有可能显示"未测"：那说明三个候选选择器一个都没命中，此时用固定 240px 兜底，功能不受影响。

第 3 步才是根治。本插件只负责**指认**，不替你卸插件。

## 和同类插件的关系

社区里已经有几个不错的工具，定位不同：

| 项目 | 定位 | 与本插件的关系 |
|---|---|---|
| `dsh-perf-boost` | 11 个开关的纯客户端提速（省渲染、降帧、懒加载媒体） | 功能重叠最多。你把省渲染交给它也行；本插件的差异是**先诊断再开药**，并给出可读报告 |
| `dsh-perf` | 测量套件，monkey-patch 归因到插件，输出四象限建议 | 它的计量比本插件细。本插件的采样是"20 秒用完即还原"的轻量版，面板即开即用 |
| `dsh-performance-guard` | 重型服务端采集 + profile 隔离对比 | 它能做"关掉插件前后对比"，本插件不做，太重 |
| `dsh-render-perf` | 拦截 `/assets/*.js` 注入 KaTeX 渲染缓存 | 那条路在桌面端（`file://`）不生效；本插件走运行时 CSS 注入，两条端都有效 |

结论：**如果你只想要一个装了就变快的插件，`dsh-perf-boost` 更成熟**。如果你想知道"到底是谁卡的"，用这个。

## 原理与边界

**原理**：宿主没有对话虚拟化（上游 issue #10499），所以旧消息一直在参与布局。`content-visibility: auto` 是浏览器原生提供的"跳过屏幕外渲染"能力，社区已验证有效（`dsh-render-perf` 实测热切回 1832 ms → 455 ms）。本插件在此基础上加了自适应占位高度和流式排除。

**边界**：

- 静态体检只能看 `node_modules` 里的插件。官方 bundle 在 `app.asar` 里，读不到，会列在"宿主内置"
- 嫌疑分是启发式，权重写在 `lib/scan.js` 的 `SIGNALS` 表里，随时可以争论、可以改
- 采样期间的计时开销约等于每次回调两次 `performance.now()`；不采样时零开销
- `content-visibility` 会让屏幕外的元素**失去可搜索性**（浏览器不渲染就找不到文字）。会话内搜索如果搜不到刚滚过去的消息，关掉"省渲染"再试
- 不替你禁用任何插件，也不改别人的文件

## 文件结构

```
lib/scan.js      静态扫描器（纯函数，可单测）
lib/host.js      宿主侧探针：list 包装、事件速率、内存采样（纯函数可单测）
lib/api.js       HTTP 路由 + Markdown 报告
lib/index.js     宿主半：配置、路由挂载、启动时扫一次
lib/client.js    浏览器半：CSS 注入、帧率表、采样器、设置面板
bin/doctor.mjs   命令行体检
test/            90 个用例（扫描 / 宿主 / 路由 / 统计 / 客户端）
```

零第三方依赖，只 import Node 内置模块和本包内的相对路径。

## 开发

```bash
node --test        # 90/90
node --check lib/client.js
node bin/doctor.mjs --dir test/.tmp/profile   # 用 fixture 跑
node scripts/release.mjs --pack-only          # 彩排：跑测试 + 打包 + 回读清单，不动任何文件
node scripts/reload.mjs                       # 改完 lib/ 后让宿主重载，不重启
```

发布脚本会在打包前把 `package.json` 的版本号同步写进 `lib/client.js` 的 `CLIENT_VERSION`——浏览器端读不到 `package.json`，靠这个字面量才能和宿主侧比对版本。

## License

MIT
