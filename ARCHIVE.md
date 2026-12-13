# ⚠️ 本仓库已归档（ARCHIVED）

**归档日期：2026-12-14**

## 不再维护

这个插件的宿主侧能力（静态审计 + 主进程探针）已经**并入 [dsh-memory-nexus（忆枢）](https://github.com/xiaobu573040026/dsh-memory-nexus)**，
在忆枢的「性能」页里以同样的机制运行，并且配置、证据链、UI 都跟忆枢其余部分统一。

**继续使用请装忆枢，不要再装这个。**

## 归档前的重要发现（供后来者参考）

`v0.9.1` 里有 **12 个能力已经失效**，因为新版 DSH 改掉了它们的 DOM 契约。
证据来自插件自己的探针日志（`.state/probe.jsonl`，59 条），最后一条：

```json
"note": "turnSelector=none cv=0 turns=1"
[data-chat-turn]      → 0 个
[data-chat-flow-key]  → 0 个
[data-chat-flow]      → 1 个
[data-slot]           → 73 个
```

它靠候选选择器定位「每一轮」的 DOM 节点，要求某个选择器匹配 **≥3 个节点**。
新版 DSH 里没有一个满足 → `turnNodes()` 恒返回 null → 每轮渲染测量、LoAF 帧预算、
自动降级、插件暂停、A/B 对比这一整条链路**全部读不到数据**。

**教训**：插件装得好好的、探针还在写，不等于功能还在工作。
判断「还能不能用」要读它自己的运行证据，而不是看它有没有报错。

## 保留了什么

- 源码与历史 release 全部保留（可读、可 fork）
- `lib/scan.js` 与 `lib/host.js` 是**零依赖、零硬编码**的，已被忆枢原样移植，仍然可用
- `docs/RESEARCH.md`、`docs/GAP-ANALYSIS.md` 的分析仍然有效

## 归档后的状态

只读。Issue / PR 已关闭，不再回复。
