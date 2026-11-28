# 发布流程

这份文档是给"下一个接手的人"（或 AI）看的：照着做就能发版，不需要重新推导。

## 版本号怎么选

| 改动 | 版本 |
|---|---|
| 只改文档、注释、README 示例 | `patch` |
| 修 bug、调阈值、改 CSS 细节，配置键不变 | `patch` |
| 新增配置键 / 新接口 / 新增能力 | `minor` |
| 删除或重命名配置键、接口语义改变 | `minor`（0.x 阶段） |
| 1.0.0 之后同上但破坏性改动 | `major` |

0.x 阶段：**minor = 可能不兼容**，patch = 兼容修复。

## 发布前 30 秒检查

```bash
node --test                 # 必须全绿
npm run check               # 五个入口 + 发布/重载脚本语法
node bin/doctor.mjs --json  # 冒烟：能扫出本机插件清单
```

再看三件事：

1. `package.json` 的 `version` 是否还是上一版（脚本会自己 bump，别手动改）。
2. `CHANGELOG.md` 顶部有没有留 `## [Unreleased]`（有就说明你忘了归位）。
3. 新增的配置键是否**同时**写进 `cordis.patch.yml`（带注释）与 README 的配置表——漏一个，用户就找不到。

## 改完代码怎么让它生效（开发时每天都在用）

```bash
node scripts/reload.mjs
```

宿主的 hmr 只监听 profile 的 `cordis.patch.yml`，不监听 `link:` 包内部文件，所以改 `lib/*.js` 之后运行中的实例不会变。`reload.mjs` 先 `POST /perf-doctor/api/reload`（插件自己 disable 再 `loader.create()`，重新求值入口模块），HTTP 不通时退化成 touch profile patch。跑完会打印 `versionOnDisk` / `versionLoadedAfter`，两个不一样就是没生效。

界面（client bundle）仍需刷新页面，重载只影响服务端半。

## 一键发布

```bash
node scripts/release.mjs --bump minor --notes "实时暂停插件、A/B 对比、趋势折线"
```

脚本固定顺序（不要改顺序，认证与幂等都在里面）：

1. `node --test` + `node --check` 五个入口 —— 任何一步失败立即中止，不改任何文件。
2. bump `package.json` 的 `version`。
3. 往 `CHANGELOG.md` 插入本次版本小节（已有同版本小节则跳过）。
4. 打包 `releases/<name>-v<ver>.zip`，排除 `.git` `node_modules` `vendor` `.state` `releases` `*.zip`。
5. `git add -A`，工作区干净则跳过 commit。
6. `git tag -a v<ver>`（已存在则跳过，**绝不 `-f` 覆盖已发布的 tag**）。
7. push `main` + tag：`-c http.version=HTTP/1.1 -c http.postBuffer=524288000 -c http.sslBackend=schannel`，最多 5 次重试。
8. 建 GitHub Release 并上传 zip 资产。
9. 推 `release/<ver>` 快照分支。

成功时最后一行是 JSON：`{"stage":"released", ...}`，含 `releaseUrl` 与 `assetUrl`。**判断成功看这个 JSON，不要看退出码**——Windows 上 git 把进度写到 stderr，pwsh 可能报 exit 1。

常用参数：

```bash
--dry-run          # 只算版本号与包名，不写文件
--pack-only        # 彩排：跑测试+语法+打包并回读 zip 清单、检查 git 干净，不写不提交
--no-push          # 只做本地 commit + 打包
--version 0.3.1    # 跳过 bump，指定版本
--notes "..."      # Release 说明
```

### 发布前彩排（推荐）

```bash
node scripts/release.mjs --pack-only
```

输出形如：

```json
{ "stage": "pack-only", "version": "0.4.0", "bytes": 78825, "entries": 25, "leaked": [], "treeUntouched": true }
```

`leaked` 必须为空（否则说明 `.state`/`.git`/`releases` 混进了包），`treeUntouched` 必须为 `true`（否则说明彩排动了文件，比如 CHANGELOG 被写）。这两条任一不满足，脚本以退出码 1 结束。

## 凭据

脚本复用 git 的 credential manager（GCM）取 token，只用于调 GitHub REST API，不打印、不落盘。**不要在脚本里写死 token。**

## 已知故障

| 现象 | 原因 | 处理 |
|---|---|---|
| `OpenSSL SSL_read: unexpected eof` / `schannel: server closed abruptly` | 到 github.com 的 TLS 抖动（本机常见） | 脚本自动重试 5 次；连续失败就等几分钟，别改代码 |
| `fatal: tag 'v0.x.y' already exists` | 上一轮已打过 tag | 不要 `-f`；确认远端没有该 tag 后换版本号重发 |
| Release 上传的资产 0 字节 | 打包时 zip 被占用 | 关掉编辑器里的预览，重跑 |
| 中文变成 `?` | 用 PowerShell 的 `Set-Content` 写了 UTF-8 文件 | 所有中文文件用仓库里的编辑工具改，**不要用 pwsh 重写** |
| `Committer identity unknown` | `git tag -a` 也需要身份 | 脚本已给 commit 与 tag 同时加 `-c user.name/-c user.email`；手动兜底时记得两处都加 |

## 手动兜底

脚本挂了也要能发版：

```bash
npm version patch --no-git-tag-version
node --test
tar -a -c -f releases/dsh-perf-doctor-v0.3.1.zip --exclude=.git --exclude=node_modules --exclude=.state --exclude=releases --exclude=vendor -C .. dsh-perf-doctor
git add -A && git commit -m "chore(release): v0.3.1"
git tag -a v0.3.1 -m "v0.3.1"
git push origin main --tags
```

然后去 GitHub 网页建 Release、上传 zip。

## 发布后自检

- `https://github.com/xiaobu573040026/dsh-perf-doctor/releases/latest` 指向新版本。
- Release 页的 zip 能下载、大小与 `releases/` 里一致。
- `https://raw.githubusercontent.com/xiaobu573040026/dsh-perf-doctor/main/package.json` 的 `version` 是新版本。
- 本地 `dsh plugin --profile desktop add github:xiaobu573040026/dsh-perf-doctor` 能装上（可选，验证包结构没坏）。
