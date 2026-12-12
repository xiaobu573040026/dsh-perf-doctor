# 变更记录

版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)。0.x 阶段 minor 版本可能包含行为变更，升级前请看一眼这里。

## [Unreleased]

## [0.9.1] — 2026-12-12

- 新增「会话体积」体检：扫 `<DSH_HOME>/sessions/**/session.v4.jsonl.zstd`，给出会话数、总 zstd 体积、超阈值个数与 Top 5；报告与面板「宿主」卡片各出一行。本机实测：**106 个会话 / 191 MB（zstd）/ 5 个 ≥8 MB / 最大 33.2 MB**
- 报告新增「会话体积」小节（表格 + 归档建议）。zstd 解压按 5–10× 放大，所以排序比绝对值更有用——宿主 heap 1.48 GB 的大头在这里，不在插件
- `scanSessions` 是纯函数、可单测（3 个用例：真实文件排序、缺失/空目录不抛错、scanProfile 携带该块）
- 发布脚本修两个 Windows 硬坑：GNU tar 把 `-f C:\...` 当远程主机 → `--force-local` + 相对路径；git push 的 schannel 握手 5/5 失败 → 重试时轮换 `sslBackend=openssl`


## [0.9.0] — 2026-12-12

- 新增宿主侧探针：包一层 `sessionController.list`，只在外面记耗时/行数/键数/粗估字节（每 10 次调用才采样一次序列化，避免探针自己变成卡顿源）；订阅 `session/event`、`session/follow`、`job/list`、`agent/status` 算事件速率；每 60 秒采 `process.memoryUsage()`。新增 `GET /perf-doctor/api/host`，面板新增「宿主」卡片。实测本机宿主 **RSS 1.58 GB / heapUsed 1.48 GB**
- 修 reload 后 list 包装丢失：旧实现把标记挂在函数上，新 fiber 拒绝叠加、旧 fiber 的 `dispose` 又把包装拆掉，于是 `/host` 永远 `installed:false`。改为归属挂在 controller 的 Symbol 上：新 fiber 重绑（rebind）而非叠加，陈旧 dispose 发现归属不是自己就什么都不做。加了回归测试
- 修正 v0.8.0 的错误结论：`loader.create()` **不会**重读磁盘文件。`/scan` 的 `version` 读的是 `package.json`，v0.8.0 把「version 变了」当成「模块重新求值」是误判。宿主侧 `lib/*.js` 的改动必须重启 DSH，README 与 `scripts/reload.mjs` 的措辞一并改正
- 删掉 holder 上多余的 WeakMap 缓存层（Symbol 已是唯一真相），`hostProbe` 的计时改用 `performance.now()`

## [0.8.1] — 2026-12-05

- 修归因把账记到自己头上：`pluginOfStack` 先命中本插件的包装帧，导致 55 次 rAF 累计 1824ms 全被算成「dsh-perf-doctor 最贵」。现在跳过自身帧，只认真正的调用方，全栈都是自己时记为 self-overhead
- 栈采样节流：`new Error().stack` 本身要几毫秒，改成「慢调用 + 每 200ms 最多一次」，阈值 1.5ms → 3ms；采样期不再自己拖慢页面
- 修 `autoSampleAt` 用 `performance.now()` 时间基却按 ISO 解释，报告里显示成 1970 年
- 新增 `POST /perf-doctor/api/sample` 与 `GET /perf-doctor/api/ping`：终端可以远程要求浏览器采一段样（客户端 10 秒轮询一次，只读一个 token），不必让用户点按钮

## [0.8.0] — 2026-11-28

- 自重载：新增 POST /perf-doctor/api/reload 与 scripts/reload.mjs，改完 lib/ 后让宿主重新 import 磁盘代码，不必重启 DeepSeekRuntime；面板 A/B 区加「重载插件」按钮；失败自动回滚，只对本包生效

## [0.7.0] — 2026-11-28

- 卡了自动取证：帧率跌破阈值时自动采 8 秒并把最耗帧来源写进快照/报告（最多 5 分钟一次）；新增 autoSample 配置与面板开关；报告新增「卡顿取样归因」行

## [0.6.0] — 2026-11-28

- CLI 会比对宿主实际加载的版本与磁盘版本，宿主还是旧实例时直接 ⚠ 提示；新增 lib/lastrun.js 与 3 个测试；修 CHANGELOG 插入顺序

## [0.5.2] — 2026-11-28

- CHANGELOG 恢复“新版本在最上”：插入逻辑抽成 lib/changelog.js 并补 6 个测试；释放 push 凭据顺序（GH_TOKEN → .secrets/token.json → GCM）

## [0.5.1] — 2026-11-28

- 面板自证版本不一致：界面版本与宿主实例版本不同时直接提示重启，避免新按钮点了没反应；发布脚本自动同步 CLIENT_VERSION

## [0.5.0] — 2026-11-28

- 一键自动 A/B（测基线→切极速模式→测对比→可恢复）；实测证据报告；零定时器预设

## [0.4.0] — 2026-11-28

### 新增

- **媒体懒加载**（`lazyMedia`，默认开）：给新出现的 `img` 补 `loading="lazy"` + `decoding="async"`，给 `video` 补 `preload="metadata"`。不用 IntersectionObserver——原生懒加载效果更好、零常驻开销；每 4 秒只扫未打标的节点，作者手写的 `loading="eager"` / `preload="auto"` 会被保留。
- **面板「导出报告」**：把 Markdown 报告下载成 `dsh-perf-report-<日期>.md`，可直接喂给 AI 或贴进 issue；环境不支持 Blob 下载时退化为新标签页打开。
- 面板遥测区新增一行「媒体懒加载：图片 N · 视频 N」，作为这条链路真的跑起来的证据。
- 新增配置键 `lazyMedia`（`cordis.patch.yml`、`CONFIG_KEYS`、面板开关同步）。
- **批量启停**：`POST /toggle` 支持 `{all: true, enabled}`，一次性暂停/恢复所有非受保护插件（跳过本插件、插件市场与 `@deepseek-ai/*`），面板加「暂停全部第三方」「全部恢复」两个按钮。
- **报告带上实测证据**：导出的 Markdown 新增「实测证据」段——最近一次采样的帧率、LoAF 帧数、帧预算三段占比、DOM 规模、最耗帧来源、媒体数量、降级档位，以及 A/B 差值与最近的启停操作。`bin/doctor.mjs --report` 也能读到同一份 `.state/*.jsonl`，离线出同样的报告。
- **`scripts/release.mjs --pack-only`**：只跑测试 + 语法检查 + 打包，并回读 zip 清单确认没混进 `.state`/`.git`/`releases`、`git status` 干净，不写 package.json、不提交。发布前彩排用。

### 变更

- **「全部关掉」现在真的零定时器**：关闭 `lazyMedia` / `autoDegrade` 会 `clearInterval` 掉对应定时器，重新打开时再挂回来（新增 `syncTimers()` 与回归测试）。
- 面板采样按钮的 500ms 轮询改为采样结束后自清理，不再常驻。

### 说明

- 本版不改任何宿主行为，仍然只在浏览器运行时做 CSS 打标与属性补全。
- 测试 58/58。

## [0.3.0] — 2026-11-28

### 新增

- **实时暂停插件**：面板排行表第四列，点「暂停」即 dispose 该插件的 fiber（定时器、rAF、监听器当场停止），刷新页面后它的界面一并摘除；点「恢复」回到原样。全程不写任何文件，刷新即完整回滚。
- **极速模式 / 全部关掉**：面板顶部两个预设按钮，一次改完所有开关，立即生效。
- **A/B 对比**：同一会话内「测基线 20 秒 → 改开关 → 测对比 20 秒」，直接给出平均帧率、最低帧、卡顿帧的差值；采样落盘到 `.state/ab.jsonl`。
- **趋势折线**：最近 60 次帧率快照与「脚本占帧预算 %」两条 34px 折线，看的是走势而不是瞬时值。

### 新增接口

- `GET /perf-doctor/api/plugins`：带浏览器端的插件清单，含 `live` / `disabled` / `toggleable` / `reason`。
- `POST /perf-doctor/api/toggle`：`{name, enabled}` 实时暂停或恢复一个第三方插件，写 `.state/toggles.jsonl` 审计。
- `POST /perf-doctor/api/compare`：`{kind, sample}` A/B 采样落盘。

### 说明

- 宿主内置包（`@deepseek-ai/*`）、本插件自身、插件市场（`dsh-plugin`）一律显示「宿主」且不可暂停——停掉任何一个都可能让界面无法恢复。
- 新增的 HTTP 路由需要宿主重启一次才挂上（hmr 只重建插件实例，不重建路由表）。

## [0.2.0] — 2026-11-28

### 新增

- **帧预算分解**：用 LoAF（long-animation-frame）把每个卡顿帧拆成脚本、样式与布局、强制同步布局三段，并按 `sourceURL` 归因到插件。
- **自动降级**：帧率持续低于阈值时自动提高省渲染强度，只往更省的方向走，帧率恢复后退回。
- **插件互斥矩阵**：扫描 13 类全局 API 改写（`setTimeout`/`rAF`/`fetch`/`Element.prototype`/`defineProperty(global)` 等），标出被两个以上插件改写的目标。
- `POST /perf-doctor/api/metrics`、`GET /perf-doctor/api/history`：帧预算快照落盘与回读。

## [0.1.1] — 2026-11-28

### 新增

- **DOM 自证**：`POST /perf-doctor/api/probe` 让浏览器把真实命中的选择器报回来，写 `.state/probe.jsonl`；`turnSelector` 取第一个命中 ≥3 个节点的选择器。

## [0.1.0] — 2026-11-28

### 新增

- 静态体检：读 profile 的 bundle 清单，统计每个插件浏览器端的体积与高频回调，给出嫌疑分。
- 省渲染：`content-visibility: auto` + 自适应占位高度，屏幕外消息跳过布局与绘制。
- 归因采样：包装 `setTimeout`/`setInterval`/`rAF` 20 秒，按调用栈归因到插件，结束自动还原。
- 面板（设置 → 性能）与 CLI 报告（`perf-doctor` / `node bin/doctor.mjs`）。
