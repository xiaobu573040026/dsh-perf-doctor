# 变更记录

版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)。0.x 阶段 minor 版本可能包含行为变更，升级前请看一眼这里。

## [0.4.0] — 2026-11-28

### 新增

- **媒体懒加载**（`lazyMedia`，默认开）：给新出现的 `img` 补 `loading="lazy"` + `decoding="async"`，给 `video` 补 `preload="metadata"`。不用 IntersectionObserver——原生懒加载效果更好、零常驻开销；每 4 秒只扫未打标的节点，作者手写的 `loading="eager"` / `preload="auto"` 会被保留。
- **面板「导出报告」**：把 Markdown 报告下载成 `dsh-perf-report-<日期>.md`，可直接喂给 AI 或贴进 issue；环境不支持 Blob 下载时退化为新标签页打开。
- 面板遥测区新增一行「媒体懒加载：图片 N · 视频 N」，作为这条链路真的跑起来的证据。
- 新增配置键 `lazyMedia`（`cordis.patch.yml`、`CONFIG_KEYS`、面板开关同步）。
- **批量启停**：`POST /toggle` 支持 `{all: true, enabled}`，一次性暂停/恢复所有非受保护插件（跳过本插件、插件市场与 `@deepseek-ai/*`），面板加「暂停全部第三方」「全部恢复」两个按钮。

### 说明

- 本版不改任何宿主行为，仍然只在浏览器运行时做 CSS 打标与属性补全。
- 测试 53/53。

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
