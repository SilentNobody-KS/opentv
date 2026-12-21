# OpenTV 桌面端正式发版

**发布说明合入 main 后，推送正式 tag，等自动检查通过，在 `release` 作业批准一次。**

从 0.1.4 起，推送受保护的 `vX.Y.Z` 发布正式版，推送 `vX.Y.Z-test.N` 发布测试版。两者都会创建公开的 GitHub Release 并同步到对应渠道。核验命令中的历史版本号请换成目标版本。命令从仓库根目录执行，使用已登录且有仓库权限的 GitHub CLI。安装包由 GitHub Actions 构建、整理和上传。

需要按 PR 打包、交接 Plane 或下载每日测试包，请看[桌面端预览包](desktop-previews.md)。

## 发版前自检

确认目标版本、main 提交 SHA、发布说明、发布批准和各平台验收人。涉及生产写入、凭据轮换或回滚时，逐项取得负责人和必要的公司审批。只核对变量和 Secret 的名称、作用域与可用状态，避免在日志、截图或工单里暴露值。

| 环节 | 权限、Secrets 与变量 | 核对方法 |
| --- | --- | --- |
| GitHub | 发版人需有仓库 Write 权限，可调度 Actions、查看产物并管理 Release。工作流自带 `GITHUB_TOKEN`，调度候选和升级演练需要 `actions: write`，等待结果需要 `checks: read`，候选验证和发布读取 Actions，发布与同步需要 `contents: write`，正式候选证明作业还需要 `id-token: write`、`attestations: write` | 确认当前仓库、分支、tag 规则和候选 SHA。修改 `.github/` 请仓库管理员审核 |
| macOS | 可供仓库使用的 Secrets `APPLE_SIGNING_CERTIFICATE_BASE64`、`APPLE_SIGNING_CERTIFICATE_PASSWORD`、`APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID` | 前两项用于 Developer ID 签名，后三项用于公证。`APPLE_TEAM_ID` 还用于验签和测试渠道安装脚本。核对签名证书有效期及文末 G2 检查 |
| Windows | `windows-signing` Environment 只允许 main 和受保护的 `v*` 标签。环境 Secrets 为 `CERTUM_EMAIL`、`CERTUM_OTP`。仓库变量 `WINDOWS_PUBLISHER` 匹配证书 Subject，`WINDOWS_SIGNER=ssign` | 核对运行来源和 SHA。确认签名、会话清理和安装后验签均成功。配置顺序见 [Windows signing](../desktop/README.md#windows-signing) |
| 测试包 | 仓库 Secret `OPENTV_TEST_ENDPOINTS` | 仅用于测试环境包，地址会打入包内，不能含凭据 |
| 候选缓存 | `CLOUDFLARE_R2_CI_CACHE_` 前缀的 Secrets 包括 `BUCKET`、`URL`、`READ_AK`、`READ_SK`、可选 `PUBLIC_ORIGIN`。写缓存使用 `WRITE_AK`、`WRITE_SK` 和受保护的 `ci-cache-write` 环境 | 核对媒体缓存命中或本机构建工具可用。不要把缓存凭据与发布桶凭据混用 |
| 发布桶 | 仓库 Secrets `CLOUDFLARE_R2_RELEASES_AK`、`CLOUDFLARE_R2_RELEASES_SK` 需有目标对象读写权限。仓库变量 `CLOUDFLARE_R2_RELEASES_BUCKET`、`CLOUDFLARE_R2_RELEASES_URL`（S3 端点），可选 `CLOUDFLARE_R2_RELEASES_PUBLIC_ORIGIN`（默认 `https://releases.open-design.ai`） | 确认公网域名、桶和渠道对应。托管 runner 只需访问公网，镜像由内网机器单独核对 |
| 附件与通知 | 正式版同步并回读成功后，GitHub 保留两个 DMG 和 Windows 安装包，R2 保存全套文件。飞书需要变量 `FEISHU_DESKTOP_NOTIFY_ENABLED=true` 和 Secret `FEISHU_DESKTOP_NOTIFY_WEBHOOK`，启用签名时另需 `FEISHU_DESKTOP_NOTIFY_SECRET`，镜像链接可选配 `OPENTV_MIRROR_URL` | 确认此前有无发送成功。正式版首发按开关自动发卡，之后的扩量和全量同步需选通知，回滚自动通知 |

### 审批环境

**正式版推送 tag 后只确认一次。** 管理员在启用此流程前清空两个签名环境的 Required reviewers，保留环境、凭据及部署策略（只允许 main 和受保护的 `v*` 标签）。保留 `desktop-production-release` 的审批人和部署策略。

| 环境 | 使用场景 | 审批 |
| --- | --- | --- |
| `macos-signing` | 正式候选的 Apple 芯片和 Intel Mac 签名、公证 | 自动运行 |
| `windows-signing` | `WINDOWS_SIGNER=ssign` 时正式候选的 Windows 签名 | 自动运行 |
| `desktop-production-release` | `desktop-release.yml` 的 `release` 作业 | 公开 Release 前审批一次，成功后自动同步 |
| `desktop-production-release` | 单独运行 `release-sync.yml` 补同步、调整灰度、全量、最低版本或回滚，以及手动公开草稿触发的同步 | 每次实际执行都要审批，`dry_run=true` 无需审批 |
| `runtime-config-stable` | `desktop-signed-config.yml` 选 `channel=stable`，包括 `publish=false` 的预签 | 沿用原审批，测试渠道无需审批 |

- 管理员需核对覆盖 `refs/tags/v*` 的活动标签规则集。建议分两组，创建限制只允许授权发版人绕过，更新和删除限制不设绕过名单。工作流文件来自被标记的提交，发版人要先核对该提交包含本流程，且属于 main 历史。
- 工作流通过只读 Rulesets API 核验当前标签是否同时受 `creation`、`update`、`deletion` 保护，计入继承的规则集。支持 `~ALL` 和 `refs/tags/` 下单层的简单通配符（`*`、`?`）。接口不可读、规则不全或无法确认当前标签受保护时会停止。只读接口无法保证返回绕过名单，该名单仍需管理员核对。
- 一个作业只能声明一个环境。签名的 Mac 和 Windows 正式作业不进 `ci-cache-write`，只读 R2 候选缓存、不写回：
  - `cache-maintenance.yml` 在 `media.sh`、`MEDIA.txt` 或该工作流变更时，为 `ubuntu-24.04`、`windows-2025`、`macos-15`、`macos-26`、`macos-15-intel` 预热媒体工具，签名作业照常命中，不用现场编译 FFmpeg。
  - Electron 缓存没有预热，只由 main 上未签名正式构建写入，签名作业基本会未命中，改由 electron-builder 直接下载 Electron（每个平台约 120–145 MB）。
  - 按近期正式候选实测，Electron 缓存命中与未命中时 Mac 签名步骤只差约 5–7 秒；以前未命中时回写缓存本身还要 11–29 秒。所以不写回不会让签名正式版变慢，暂不预热 Electron。

#### 自动同步的凭据

`desktop-release.yml` 仅在 `release` 成功后调用 `release-sync.yml`。这次同步不进入环境，按名称转交仓库可见的 `APPLE_TEAM_ID`、R2 发布桶密钥、飞书 Webhook 和签名密钥、可选镜像地址。只在环境级配置的同名 Secret 对自动同步不可见。

环境审批只约束声明该环境的作业。每日测试包、测试渠道运行时配置和未配置专用凭据的技能目录发布也能读取仓库级 R2 发布桶密钥。PR 预览和签名测试包仍需读取 Apple 签名凭据。

用以下只读命令查找当前审批人和可见的配置名称。无权查看时请管理员核对组织授权及环境保护规则。

```sh
repo=nexu-io/opentv
gh api "repos/$repo/environments/windows-signing" --jq '.protection_rules[].reviewers[]?.reviewer | .login // .slug'
gh secret list -R "$repo"
gh secret list -R "$repo" --env windows-signing
for env in macos-signing desktop-production-release runtime-config-stable; do
  gh api "repos/$repo/environments/$env" --jq '.protection_rules[].reviewers[]?.reviewer | .login // .slug'
done
gh api "repos/$repo/actions/variables" --jq '.variables[].name'
```

## 只下载单平台测试包

在可信分支上运行以下命令。将 `test_platform` 设为 `windows`（默认）、`mac-arm64` 或 `linux`，只构建所选平台。同一个非 main 分支再次触发会取消旧候选构建，包括其他平台。main 的每次构建独立运行。

```sh
gh workflow run desktop-candidate.yml -R github.com/nexu-io/opentv --ref "$(git branch --show-current)" \
  -f profile=test -f test_platform=windows -f api_env=test
```

在 Actions 运行页下载以 `test-` 开头的产物。Windows 测试包不签名、无需审批。Mac 测试包要求 `sign=true`，使用 Developer ID 签名，跳过公证。测试档忽略 `include_mac_x64`、`include_linux` 和 `notarize`。首次启动可能出现系统拦截提示，请参阅运行摘要。

`profile` 控制打包流程，`api_env` 独立控制应用连接的环境，默认仍为 `prod`。单平台测试包不能用于发布。以下步骤使用默认的 `profile=release`。

### 测试配置与安装校验

构建测试环境包前，管理员需按 [测试端点说明](../desktop/README.md#api-environment) 配置 Actions secret `OPENTV_TEST_ENDPOINTS`。地址会打进测试包，不能含凭据。正式版不注入测试地址。

macOS 验签和测试渠道同步都需要已有的 `APPLE_TEAM_ID`。构建时按 `desktop/scripts/channel.cjs` 校验 Info.plist 和签名中的 Bundle ID。使用测试 API 或测试更新渠道时必须为 `io.opentv.desktop.candidate`，正式版必须为 `io.opentv.desktop`。

同步时将 Team ID 写入 `install.sh`。测试渠道安装脚本接受候选 ID，也兼容使用 `io.opentv.desktop` 的旧测试包。只有 SHA-256、Apple Developer ID、固定的 Team ID 和签名中的 Bundle ID 均与预期一致后，脚本才会移除隔离属性。手动测试可传 `--install-dir "$HOME/Applications" --no-launch`。使用 `--mirror` 时，需由测试人员设置 `OPENTV_TEST_MIRROR_URL` 为包含测试渠道的 HTTPS 根地址，否则使用清单中的下载地址。

飞书通知可选配 Actions secret `OPENTV_MIRROR_URL`，值为不含渠道的 HTTPS 根地址。通知按渠道追加 `stable` 或 `prerelease`、版本号和文件名。未配置时省略镜像链接。公开预览始终省略镜像链接。

## 1. 选定提交并准备发布说明

无需冻结 main，也无需升版 PR。选定已通过 main 推送 CI（包括 `OpenTV checks`）的完整提交 SHA。合入发布说明后，以包含该文件的最终提交为准。推送 tag 前核对最终 SHA 与上个同渠道版本之间的全部改动。

正式版必须有 `docs/release-notes/vX.Y.Z.md`，必须包含有效的 `feishu-summary` 和可见正文。测试版可直接使用自动生成的 PR 列表。先用下列命令起草正式版说明，替换示例 SHA，再编辑中英文内容，删除草稿标记 `<!-- release-notes-draft -->` 和起草提示，通过普通 PR 合入。

```sh
tag=v0.1.4
sha=REVIEWED_COMMIT_SHA
node scripts/release/draft-notes.ts "$tag" --to "$sha" --out "docs/release-notes/$tag.md"
```

正式发布时重新生成 PR 列表，附在人工说明之后。基线为同渠道版本号更低且最高的已发布 tag，跳过草稿与没有发布的失败构建。终点是本次 tag 的提交 SHA。测试版不跨到正式版基线。列表识别 squash 标题和 GitHub 合并提交，直接提交需另行人工核对。

### 准备飞书更新摘要

发布前，在该 tag 对应的发布说明中加入下面的区块。用 3–6 条中文短句告诉使用者这次能做什么、修复了什么。每条写在一行，最多 60 个字符，不写 PR 号、提交号、运行号或内部问题编号。保留中间单独的 `<!--` 和 `-->`，这样 GitHub 页面也会隐藏列表内容。

```markdown
<!-- feishu-summary -->
<!--
- 创作时可以在后台下载更新，退出应用时自动安装。
- 画布支持一次生成 1、2 或 4 张图片或视频。
- 修复了多个节点同时完成时部分结果丢失的问题。
-->
<!-- /feishu-summary -->
```

正式版开始打包时，摘要区块缺失、没有列表项或清理后为空都会阻止打包。发布完成后的卡片允许回退，提取「新功能与改进」「问题修复」中每个列表项开头的加粗文字。没有中文条目时，取 “What's new” 和 “Fixes” 中的加粗开头。纯修复版本也请填写摘要，或给每条修复加上简短的加粗开头（如 `- **修复了导出时的画幅错误。** 详情……`）。普通列表项不会自动提取。

含工程链接、Linear 域名或以 `.net`、`.space`、`.invalid` 结尾的域名（含根域名和子域名）的摘要条目会被整条跳过，其他 Markdown 链接只保留文字。超出条数或长度时，卡片会截短摘要并附上「查看完整说明」。没有可用条目时，直接链接到发布说明。

卡片在摘要下方列出推送范围（全量、统一灰度比例或 macOS 与 Windows 各自的比例）、审批人和北京时间。审批人是触发本次发布或同步的 GitHub 账号（`github.triggering_actor`），即推送标签、发布草稿或调度工作流的人，并非环境审批记录。时间是本次运行完成 R2 同步或渠道指针更新的时间，预览卡片和实际通知一致。重试或补同步显示本次操作人和本次时间，不沿用原始发布时间；预演不显示时间。只有渠道指针确实改动时才显示推送范围（预演按计划显示），回滚卡片和未改动指针的补同步不显示。

仓库 Actions 变量 `FEISHU_DESKTOP_NOTIFY_ENABLED` 设为 `true` 且已配置 Secret `FEISHU_DESKTOP_NOTIFY_WEBHOOK` 时，发布通知才会发送。机器人启用签名校验时还需 Secret `FEISHU_DESKTOP_NOTIFY_SECRET`。发布和回滚时自动通知，未改动指针的补同步不通知，手动扩量、全量及其他手动同步需另选 `notify=true`。

要预览卡片，请按第 4 节用已发布的 tag 预演 `release-sync.yml`。在运行摘要或 `desktop-release-preview` 产物的 `card.json` 中核对卡片。预演不会发送通知，下载按钮指向 GitHub，实际同步成功后指向 R2。下方 `desktop-release.yml` 的发布预演不会生成卡片。普通补同步预演按公网更新源估算推送比例。实际写入前还会向 R2 核实灰度状态。新正式版默认全量（100%）。

### 可选的手动预演

需要提前验证时可手动运行 [Rehearse desktop release](../.github/workflows/desktop-rehearsal.yml)。在 Actions 选择 **Run workflow**，分支选 **main**，输入不带 v 的三段式版本和完整的 40 位小写提交 SHA。也可以运行以下命令。

```sh
version=0.1.5
sha=FINAL_APPROVED_COMMIT_SHA
gh workflow run desktop-rehearsal.yml -R nexu-io/opentv --ref main \
  -f version="$version" -f sha="$sha"
```

1. 在运行页核对标题中的版本和 SHA。`target` 要求该提交在 main 历史中，最近一次对应的 main 推送 `ci.yml` 和其中的 `OpenTV checks` 均成功，并在签名前检查该提交是否包含 Confirm 所需脚本、正式发布说明和有效的飞书摘要。main 可以继续前进，打包和升级始终检出输入的 SHA。
2. 检查 `candidate` 的 Apple 芯片、Intel 和 Windows 签名、两台 Mac 公证、三平台安装后的界面冒烟。打包使用目标版本、生产 API 和 stable 更新渠道。
3. 确认 `upgrade` 的三个 Verify 作业从同一 GitHub Latest 安装包升级到本次候选，最后的 **Confirm** 复核签名、冒烟和升级结果并在临时目录组装校验。

预演只保留 Actions 产物，不创建 tag 或 Release，不写 R2、更新源或 Sentry，不发飞书，不签发构建来源或 SBOM 证明，不进入生产发布审批。打 tag 无需预演记录。正式发布使用 tag 本次运行的签名包和升级结果。

## 2. 推送正式 tag 或测试 tag，等待自动检查

以下命令会触发真实签名和发布流程。取得逐项批准后，将 `sha` 替换为已审核的最终提交。每次只推送一个新标签。先确认没有同名分支、同版本草稿、历史发布或不带 v 的别名。

```sh
git fetch origin main --tags
tag=v0.1.5
sha=FINAL_APPROVED_COMMIT_SHA
git merge-base --is-ancestor "$sha" origin/main &&
  git tag -a "$tag" "$sha" -m "OpenTV $tag" &&
  git push origin "refs/tags/$tag"
```

1. [Publish desktop release](../.github/workflows/desktop-release.yml) 校验标签格式、保护状态和 main 祖先关系。正式版在签名前确认该 SHA 的 main 推送 CI 和 `OpenTV checks` 均成功，再按该 tag 调度 [Desktop candidates](../.github/workflows/desktop-candidate.yml)。候选在签名前再次检查标签和 main 祖先关系。只接受无前导零的数字，测试序号可从 0 开始。
2. 正式版在打包作业前读取该提交的说明。通知开关开启时，用现有发布机器人向 OpenTV 推进群发送浅蓝色开包卡片，含摘要和该 tag 下的完整说明链接。内容校验失败会停止，发送失败只告警。测试版和手动触发的非完整正式构建（如跳过公证、缺 Intel 包或使用自托管 Mac）不发开包卡片。重新构建完整正式包会再次通知，复用候选不会。
3. 两个渠道都使用 `profile=release`、`api_env=prod`、签名、公证和 Intel Mac。更新源分别为 stable 和 test。Apple 芯片的 `mac_arm64_runner` 默认使用 `macos-15`。仅正式版在 GitHub 托管运行器签发构建来源和 SBOM 证明。常驻的 `opentv-macos-arm64` Mac mini 拒绝签名、不签发证明，也不写入 R2 release 缓存。手动 main 候选不能用于 tag 发布。
4. 构建将正式 tag 或预演目标标签传给 `RELEASE_TAG`，执行 `node scripts/release/sync-versions.ts "$RELEASE_TAG"` 去掉 v 并注入版本，只修改 runner 工作区。根目录和 desktop 各两份 npm 文件、packages/opentv 三份清单、三个插件清单和 Claude marketplace 同步更新。依赖和协议版本保持不变。组装时再次核对更新清单、文件名、渠道和 SBOM。
5. 两个渠道都核对该 SHA 的 main 推送 CI、Windows 验签、两台 Mac 公证和对应的界面冒烟。正式版自动在同一 tag 运行 [Desktop install check](../.github/workflows/desktop-install-check.yml)，从同一 GitHub Latest 基线升级。核对候选 ID、基线安装包 ID 和摘要。若 Latest 改变，可用 `gh workflow run desktop-install-check.yml --ref "$tag" -f candidate_run="$RUN_ID"` 重新验证原候选。

## 3. 发布、重试与撤销

正式版的签名、公证、三平台冒烟和从 GitHub Latest 升级的演练都通过后，`release` 作业等待 `desktop-production-release` 审批。核对 tag、SHA、渠道、候选 run ID 和推送比例，在 Actions 运行页点一次 **Review deployments** 并批准。拒绝时不会公开 Release 或同步 R2。

批准后，工作流再次核对候选和 tag，创建公开的 GitHub Release，先保留旧 Latest。随后 `sync` 自动同步 R2。正式版默认全量（100%），更新渠道指针和下载入口后自动切换并回读 GitHub Latest。公网核验通过后更新正文校验值，清理至三个安装包，按开关发送飞书卡片。无需另跑全量同步。测试版仍以 prerelease 发布到 test 渠道，不移动 Latest。

- **未公开且候选已成功**，用同一 tag 和候选 run ID 预演。核对无误并获批后改用 `dry_run=false`。正式版会重新演练升级。预演仅验证候选和组装，不会触发签名、升级、发布、同步或通知。
- **未公开且候选失败**，先停止仍在排队或运行的独立候选和升级作业。相同提交可用下面第二条命令重新打包。上传中断留下草稿时先核对，单独获批清理未发布草稿后再试，保留原 tag。
- **选错提交或缺说明**，取消相关运行并拒绝剩余审批。修复合入后使用下一个未使用的版本，如 `v0.1.4-test.1` 或 `v0.1.5`。禁止移动、覆盖或删除原 tag。
- **已公开**，保留标签和附件。同步失败单独按第 4 节重试，发现版本问题按第 8 节撤回推送。任何字节变化都要发更高版本。

```sh
gh workflow run desktop-release.yml --ref "$tag" -f tag="$tag" -f candidate_run_id="$RUN_ID" -f dry_run=true
# Only for a fresh rebuild of an unpublished version, after approval
gh workflow run desktop-release.yml --ref "$tag" -f tag="$tag" -f dry_run=false
```

发布时先将全套文件上传到 [Releases](https://github.com/nexu-io/opentv/releases)。在同步作业的摘要里核对文件清单。以 0.1.4 的 14 个文件为例。

```text
OpenTV-0.1.4-mac-arm64.cdx.json
OpenTV-0.1.4-mac-x64.cdx.json
OpenTV-0.1.4-win-x64.cdx.json
OpenTV-0.1.4-mac-arm64.dmg
OpenTV-0.1.4-mac-arm64.zip
OpenTV-0.1.4-mac-arm64.zip.blockmap
OpenTV-0.1.4-mac-x64.dmg
OpenTV-0.1.4-mac-x64.zip
OpenTV-0.1.4-mac-x64.zip.blockmap
OpenTV-0.1.4-win-x64-setup.exe
OpenTV-0.1.4-win-x64-setup.exe.blockmap
latest-mac.yml
latest.yml
SHA256SUMS.txt
```

**原版 0.1.0 客户端从 GitHub 检查更新，无法自动升级到只保留安装包的版本。请从 [Releases](https://github.com/nexu-io/opentv/releases/latest) 手动下载安装新版。** 从 0.1.1 起，客户端只从 R2 检查更新。

## 4. 确认发布和 R2 同步

查看同一次运行的 `sync` 作业。手动公开已有草稿会单独触发需审批的 [Sync desktop release](https://github.com/nexu-io/opentv/actions/workflows/release-sync.yml)。

从 0.1.4 起，请保留 Release 正文中的 `<!-- opentv-upgrade … -->` 注释。它记录候选 run ID、构建次数、基线 release ID、提交和校验清单摘要。工作流会在发布前把这条记录的摘要和校验清单存入 GitHub Actions。请在工作流产物保留期内完成放量，记录过期或被删除会阻止推进。首次同步和后续灰度放量会在写入渠道指针前复核候选、标签、清单和当前 GitHub Latest 的升级结果。如果 Latest 在发布后切换或基线安装包被重新上传，用同一候选 run ID 从新基线重新演练，再重试该 tag 的同步。若只更新了 R2 的 latest.json，重试时仍会复核升级结果，直到 GitHub Latest 同步完成。无需重建候选或修改注释。首次补传非最新正式版时也要验证构建记录，但不要求从较新版本降级演练。已有不可覆盖的版本校验清单时，补齐缺失文件可按该清单核对。

确认对应 tag 的运行成功，并在摘要中核对 R2 已更新。正式版文件位于 `stable/0.1.4/`。全量同步还会更新 `stable/latest.json`、两个更新源 `stable/latest-mac.yml` 和 `stable/latest.yml`，以及 `stable/latest/` 下三个平台各自的新旧下载地址。

正式版和测试版分别在 R2 的 `opentv/desktop/stable/<版本号>/` 和 `opentv/desktop/test/<版本号>/` 保留全套文件，包括更新清单、Mac ZIP、所有 blockmap 和 `SHA256SUMS.txt`。工作流逐个核对版本文件的公网响应和大小，完成本次 R2 写入并通过第 5 节的回读门禁后，将安装包的 SHA-256 写入 GitHub Release 正文末尾（已有校验段落会更新）。从 0.1.4 起，正式版在灰度、全量或补同步时会从 R2 回读版本文件并逐个核对 SHA-256。公网检查和正文更新都成功后，工作流按已核验的附件 ID 清理 GitHub，仅保留 Apple 芯片 DMG、Intel DMG 和 Windows 安装包。测试版、0.1.3 及更早版本和回滚不清理附件。

从 0.1.4 起，正式版扩量、全量和回滚都要求三个安装包齐全，GitHub 上每个附件的名称、大小和摘要必须匹配清单。工作流从 R2 版本目录取回 `SHA256SUMS.txt`，按正文标记的 `sums=` 核对清单摘要。`feeds_only` 也会下载整个版本和兼容副本，核对内容后才切换指针。回滚按目标版本的校验清单重建发布清单，无需重新上传 GitHub 附件或演练降级。

### 验证安装包来源和 SBOM

从 0.1.4 起，所有正式版证明都由 GitHub 托管运行器签发。以下命令同时限定签发工作流、来源标签并拒绝自建运行器签发的证明。0.1.3 及之前的 Apple 芯片包证明可能来自 Blacksmith，验证历史版本时改用 `--source-ref refs/heads/main` 并去掉 `--deny-self-hosted-runners`。从 GitHub 下载安装包，从 R2 对应版本目录下载同平台的 `.cdx.json`，在下载目录执行以下命令。将示例文件名换成实际版本，核对输出中的提交 SHA 与候选一致。Mac 更新 ZIP 也可按相同方法验证。仓库改名前签发的证明（0.1.3 之前的版本）记录的是旧名 `nexu-io/opendesign-tv`，验证这些版本时把 `repo` 换成旧名。

```sh
repo=nexu-io/opentv
tag=v0.1.4
installer=OpenTV-0.1.4-mac-arm64.dmg
sbom=OpenTV-0.1.4-mac-arm64.cdx.json
gh attestation verify "$installer" -R "$repo" --signer-workflow "$repo/.github/workflows/desktop-candidate.yml" --source-ref "refs/tags/$tag" --deny-self-hosted-runners
gh attestation verify "$sbom" -R "$repo" --signer-workflow "$repo/.github/workflows/desktop-candidate.yml" --source-ref "refs/tags/$tag" --deny-self-hosted-runners
gh attestation verify "$installer" -R "$repo" --signer-workflow "$repo/.github/workflows/desktop-candidate.yml" --source-ref "refs/tags/$tag" --deny-self-hosted-runners --predicate-type https://cyclonedx.org/bom
```

CycloneDX 1.6 清单记录构建输入，包含根目录和 desktop 锁文件中的开发、运行时和跨平台可选依赖，以及 `.media/SOURCES.txt` 中 FFmpeg、OpenH264 和 zlib 的源码版本与摘要。Mac 清单另含 `desktop/scripts/build-h3.mjs` 固定的 `antirez/h3.c` 源码版本与摘要。每个组件带许可证和 `scope`（随包为 `required`，仅构建用或不属于目标系统和架构的原生包为 `excluded`），`dependencies` 记录锁文件解析出的依赖关系，包括已安装的 peer 依赖。`serialNumber` 是由清单内容生成的 UUIDv5，同样的输入得到同样的编号。它没有枚举操作系统和编译器的全部组件。

自动同步缺少 R2 配置或未确认写入成功时会报错，不清理附件、不发通知。此时 GitHub Release 已发布，修复配置后单独重试同步。手动补写缺配置时仍可跳过 R2，此时只能预览卡片，不更新正文、不发卡。同步不再提供删除附件的开关。

### 预演、重跑与补写

先用以下命令预演，在运行摘要核对从 R2 补取的文件和两份更新清单。普通补同步留空比例时，沿用可确认的线上比例。实际写入前，工作流会核对 R2 的 `rollout.json` 和两份源站更新清单。若已有该版本的灰度记录，但公网清单缺失、过期或与源站比例不一致，工作流会在改动渠道指针前停止。核对原计划后，显式传 `staging_percentage` 或同时传 `mac_percentage` 和 `windows_percentage` 再试。预演不会写入 R2、修改 Release 或发送通知。确认后将 `dry_run` 改为 `false` 重跑并批准本次同步。

```sh
gh workflow run release-sync.yml -R github.com/nexu-io/opentv --ref main \
  -f tag=v0.1.4 -f dry_run=true -f notify=false
```

清理后仍可重跑。工作流从 GitHub 读取仍在的附件，从 R2 对应版本目录补取缺少的校验清单和更新文件，并按 `SHA256SUMS.txt` 校验全套文件。若版本目录缺少所需文件或校验失败，先查明原因并从原候选构建恢复缺失文件。补写历史版本不会把较新的渠道指针退回。

## 5. 从公网验证更新源和下载地址

完整同步写入 R2 后，`Verify public feeds, downloads and ZIP ranges` 自动执行以下检查。每次请求限时 15 秒，只对失败的地址按 5、15、45、90、150 秒退避重试。清单还要与本次写入的文件逐字节一致，固定地址的大小必须与发布清单一致。失败会阻断 GitHub Release 正文校验值更新、附件清理和实际发卡，仍可查看未签名预览。此时已发布的 Release 和已写入的 R2 文件仍然存在。

补写历史版本且未移动渠道指针时，不检查渠道入口，仍验证该版本的 ZIP 分块响应。早期只有安装包的测试版无需清单和 ZIP，例如 `0.1.0-test.2` 固定地址应返回清单中的原始文件名 `OpenTV-0.1.0-mac-arm64.dmg` 和对应大小。预演不运行此门禁。灰度首发和调整比例期间只回读两份更新清单和对应的 ZIP，固定地址仍指向上一全量版。全量放开和回滚时均核验清单、ZIP 和固定地址。

手动排查时在同一终端中依次执行。两份清单都应返回 HTTP 200 和 `Cache-Control: no-cache`。核对 `version` 为 `0.1.4`，为兼容旧客户端，R2 两份清单中的每个 `url` 和顶层 `path` 都以 `0.1.4/OpenDesign-TV-0.1.4-` 开头。Mac 清单应先列 x64 ZIP，再列 arm64 ZIP。

```sh
base=https://releases.open-design.ai/opentv/desktop/stable
version=0.1.4
for feed in latest-mac.yml latest.yml; do
  curl --suppress-connect-headers -fsSi "$base/$feed" | grep -Ei '^(HTTP/|cache-control:|version:|path:| *- url:)'
done
```

全量发布后，三个平台的新旧固定地址都应返回 HTTP 200。核对 `Content-Disposition` 中的文件名包含目标版本，例如 `OpenTV-0.1.4-mac-arm64.dmg`。

```sh
for suffix in mac-arm64.dmg mac-x64.dmg win-x64-setup.exe; do
  for prefix in OpenTV OpenDesign-TV; do
    curl --suppress-connect-headers -fsSI "$base/latest/$prefix-$suffix" | grep -Ei '^(HTTP/|content-disposition:)'
  done
done
```

版本目录里的 Mac 更新 ZIP、Windows 安装包和对应的 `.blockmap` 各有一份 `OpenTV-` 主文件和一份 `OpenDesign-TV-` 兼容副本。核对每对文件都可访问且大小相同。

```sh
for suffix in mac-arm64.zip mac-x64.zip win-x64-setup.exe; do
  for ext in '' .blockmap; do
    for prefix in OpenTV OpenDesign-TV; do
      file="$prefix-$version-$suffix$ext"
      echo "$file"
      curl --suppress-connect-headers -fsSI "$base/$version/$file" | grep -Ei '^(HTTP/|content-length:)'
    done
  done
done
```

分别请求更新清单中两个 ZIP 的第一个字节。应返回 HTTP 206 和 `Content-Range: bytes 0-0/文件总字节数`。如果返回 200，说明服务器没有按范围响应。

```sh
for arch in arm64 x64; do
  curl --suppress-connect-headers -fsS --range 0-0 --max-filesize 1024 -D - -o /dev/null \
    "$base/$version/OpenDesign-TV-$version-mac-$arch.zip" | grep -Ei '^(HTTP/|content-range:)'
done
```

### 在内网单独核对镜像

外部服务异步同步镜像，文件可能晚于公网出现。GitHub 托管 runner 不访问内网，镜像状态不影响 GitHub 正文更新和飞书通知。请镜像维护人确认同步来源和周期，在能解析内网域名的可信机器上复核。

从目标 tag 的 `desktop-release-preview` 产物取得 `latest.json`，核对 tag、渠道和版本。通过本机受保护配置提供 `OPENTV_MIRROR_URL`（不含渠道的 HTTPS 根地址），不要在公开日志中输出地址。执行以下只读命令。

```sh
node scripts/release/verify-mirror.ts /path/to/latest.json
```

脚本按渠道追加 `stable` 或 `prerelease`、版本和清单中的安装包文件名。每个地址只发一次 HEAD，检查 HTTP 200、`Content-Length` 和可用的 `X-Mirror-SHA256`。未配置地址会提示跳过，网络失败、404 或内容不符会逐项告警。等待镜像同步完成后单独复查，无需重跑发布。

## 6. 在 Mac 上验证自动升级

将已签名、版本号低于目标版本且使用 R2 的正式包放到「应用程序」目录。按 ⌘Q 完全退出后，联网重新打开。原版 0.1.0 需先手动升级，无法用于这项验证。

客户端从 R2 后台下载。打开项目并编辑画布，记下改动。看到更新就绪的静音通知后忽略它，按 ⌘Q 完全退出（仅关闭窗口不会退出）。等安装完成后重新打开，在「关于」中核对版本，再回到原画布确认改动已保存。

未授权通知时，后台更新就绪后，打开应用菜单，确认「重启以安装」和目标版本只出现一次。也可用「检查更新」确认已就绪，选择「稍后」再退出。若没有发现更新，核对当前版本、正式包标识、对应更新源和 ZIP 是否可访问。

## 7. 签名测试渠道和更新兼容性

### 首次测试渠道演练

1. 先取得设置、签名、公开预发布、R2 写入和通知审批。记录 `test/latest.json` 的当前版本、两个 test 更新源和 GitHub Latest。确认旧测试版仍有可验证的版本文件，便于回滚。
2. 按第 2 节把 `tag` 设为 `v0.1.4-test.0`，选已通过主干 CI 的提交，推送后检查 Windows 和 Mac 自动签名结果。确认没有开包卡片、公开证明和正式版升级作业。核对 PR 列表终点为这次提交。
3. 在 `release` 作业批准预发布，等待自动同步。核对 14 个资产、`test/0.1.4-test.0/`、两份 test 更新清单和固定下载入口。确认 stable 更新源及 GitHub Latest 未变。按第 5 节将地址换成 test 核验，在隔离设备验证旧测试版升级、重启和项目打开。测试包使用独立的 Electron 用户目录和更新缓存，应用安装位置和项目仍可能共用。
4. 撤回时把 `previous` 设为记录的上一全量测试版版本号（无 v）。先预演，经单独批准后改为 `dry_run=false`，核对测试指针已恢复、问题版本已撤销、正式渠道未变。已升级设备用更高测试序号向前修复。

```sh
gh workflow run release-sync.yml --ref main -f pointer_channel=test \
  -f from_version=0.1.4-test.0 -f rollback_to="$previous" -f dry_run=true
```

迁移域名、目录、签名或文件格式时，旧源至少双写两个正式版本，仍有用户依赖时继续保留。发布组装和同步均检查 0.1.1 的清单契约。更改契约前用上一正式版的签名包验证两种 Mac 架构和 Windows NSIS。记录升级前后版本、安装包大小、实际传输字节和项目重新打开结果。首次改用 store-asar 可能增加下载量，连续验证两个采用新格式的版本。

## 8. 分批推送、最低版本与回滚

1. 正式版默认全量（100%）。如需灰度首发，在批准前取消自动发布，保留 tag 和成功候选，再按第 3 节用同一 tag 手动调度 `desktop-release.yml`，带上 `candidate_run_id`、`dry_run=false` 和 `staging_percentage=10`，或将比例换成 `mac_percentage=10`、`windows_percentage=0`。核对新运行的比例再批准。自动同步失败后手动补同步时，若公网还没上线该版本，也要显式传入原定灰度比例。

   在 GitHub 手动发布草稿时，取消勾选 “Set as the latest release”，由同步作业在校验后切换。若误勾且要灰度，在同步写入前停止运行，确认上一正式版仍是正确基线，获批后恢复 Latest 并显式指定比例：

   ```sh
   gh release edit v0.1.2 -R github.com/nexu-io/opentv --latest
   gh workflow run release-sync.yml -R github.com/nexu-io/opentv --ref main \
     -f tag=v0.1.3 -f staging_percentage=10 -f dry_run=false -f notify=true
   ```

   灰度期间只更新两个根清单和 `rollout.json`。GitHub Latest、`latest.json` 和固定下载地址保留上一正式版。每个系统只有一份更新清单，设为 0% 时该系统的旧客户端也暂时无法自动升到上一正式版，请缩短灰度窗口。
2. 在 `release-sync.yml` 使用 `feeds_only=true`、`tag=v0.1.3`。**`feeds_only` 留空比例即全量，保留灰度请明确传入比例。**先按默认 `dry_run=true` 预览，再经批准执行。可以分别传 `mac_percentage=50`、`windows_percentage=0`，或用统一的 `staging_percentage=50`。观察下载失败、安装确认和崩溃情况，按下文红线逐档扩量。扩量和全量都通过这一步完成：例如传 `staging_percentage=25`、`50`，最后传 `staging_percentage=100`（或两个平台都传 100），需要通知时加 `notify=true`。全量才切换下载入口，正式渠道会移动并回读 GitHub Latest。重复第 5 节公网核验。
3. 仅全量时可以传 `min_version=0.1.3`，不得高于目标版本。灰度和最低版本互斥。紧急强升见下方[紧急强升](#紧急强升)，普通同步新正式版或继续灰度时，传 `min_version` 需明确指定全量。`feeds_only=true` 时即使传了 `min_version`，比例留空仍会全量。以当前全量 tag 再跑一次即可单独调整，留空继承，`clear` 清除。低于门槛且支持此策略的客户端提供手动下载和重试。安排长时间生成任务并编辑画布，确认生成和 Agent 轮次运行时仍能查看或取消任务，空闲后提示保存并重启。模拟服务失联，确认可以退出，Esc 不会触发下载。在点击重启前断网或撤回更新，确认窗口仍可用、服务仍运行，恢复后可以重试。早期客户端无法追溯支持新策略。
4. 回滚时不传 tag 或百分比。传 `from_version=0.1.3`（必须精确匹配当前 latest.json）和 `rollback_to=0.1.2`。撤回尚未全量的灰度时两者都填当前全量版本。回滚会验证历史文件、撤销问题版本、恢复根清单和下载入口，并在已配置通知时发送红色卡片。测试渠道加 `pointer_channel=test`，不会移动 GitHub Latest。已升级用户需要更高版本的修复包。
5. R2 与 GitHub 无跨服务事务。若中途失败，核对当前 latest.json，按实际值重新填写 from_version 并重试，检查两份清单、GitHub Latest 和固定下载地址。每季度及发版前在测试渠道演练下载后撤回、过期通知点击和退出安装，再用新版本向前恢复。在发版记录中附工作流链接、版本和平台验证结果。

### 紧急强升

`desktop-release.yml` 和被它调用的同步都没有 `min_version` 输入，强升统一用 `release-sync.yml` 的 `feeds_only` 一步完成全量并设置最低版本。以 `v0.1.4` 强制旧于 `0.1.3` 的客户端升级为例：

1. 新版本还没发布时，先按第 3 节正常发布（默认全量）。版本已经在灰度中或已全量时跳过这一步。
2. 先预演，核对摘要中的两份更新清单带有 `minVersion` 且没有 `stagingPercentage`：

   ```sh
   gh workflow run release-sync.yml -R github.com/nexu-io/opentv --ref main \
     -f feeds_only=true -f pointer_channel=stable -f tag=v0.1.4 \
     -f staging_percentage=100 -f min_version=0.1.3 -f dry_run=true
   ```

3. 经批准后把 `dry_run=true` 改为 `dry_run=false`、加 `-f notify=true` 再执行一次，并重复第 5 节公网核验。

### 灰度观察和回滚红线

这是人工验收门槛。发布前确认首次同步的清单确实带有预期比例。选择灰度时显式传比例，默认全量的清单不含 `stagingPercentage`。事后调低比例不能保证已下载的包全部失效，撤回需执行回滚。比例仅约束自动更新，官网直装另计。

按 [Tracert 事件口径](TRACKING.md#47-桌面启动与会话健康) 筛选生产环境、`surface=desktop`，按 `release_channel × platform × arch` 分组，同组对比上一稳定版相同观察时长。正式放量只看 `stable`。下载和安装按 `target_version` 归属，启动和会话按 `current_version` 归属，排除 `unknown` 并单列缺失量。设备数按匿名 `identity.device_id` 去重。每档记录时间、版本、比例、分母、失败设备数和结论。

| 指标 | 分子与分母 | 暂停扩量并评估回滚的红线 |
| --- | --- | --- |
| 启动成功率 | `desktop_launch_finished` 成功数 / 全部终态，另看成功样本 `duration_ms` P95 和失败阶段 | 失败率 > 1% |
| 无崩溃会话率 | 1 − `crashed` 会话数 / 全部 `desktop_session_ended` 会话数。另算 1 − 崩溃设备数 / 有会话终态的设备数 | 无崩溃会话率 < 99.0% 或较上版下降 ≥ 0.5 个百分点 |
| 下载成功率 | `desktop_update_download_finished` 成功数 / 全部下载终态，按差分和全量拆看 | 失败率 > 5% |
| 安装确认成功率 | `desktop_update_install_finished` 成功数 / 全部确认终态，失败含 `not_applied`，按 `install_mode` 拆看 | 失败率 > 3% |

1. 选择灰度时，建议按 **10% → 25% → 50% → 100%** 推进。每档至少观察 24 小时，每个适用分组每项至少 100 个终态且覆盖 20 台设备，全部低于风险阈值、无新增 P0/P1 崩溃指纹后才推进。全量后再观察 24 小时。只提供手动下载的平台不计算自动更新指标。
2. **任一组触线且该项受影响设备 ≥ 5 台**，立即停止扩量，核对上一可信版本，按上节预演并在获批后用 `rollback_to` 恢复指针，复核第 5 步。P0 数据丢失、安全或鉴权事故不受样本限制。已升级设备需更高版本修复。
3. 样本不足、触线但不足 5 台、异常退出激增、采集断流或发现新 P1 时维持当前档，补真机复现并交发布负责人决定。按目标版本并列查看 `install_started`、确认终态数和差额。尚未重启、撤回授权、旧客户端漏报均可能造成差额，不能把差额视为成功或直接记为失败。会话同样依赖再次启动，`abnormal` 需单列。崩溃上报接通前不可把缺失转储当作稳定性达标。
4. 首个含此修复的版本无法补齐旧版发起下载时缺失的数据，尤其是安装失败后仍运行旧代码的设备。首次灰度需并行核对签名包升级样本和用户反馈，待来源版本也包含修复后再用完整漏斗作比较。

## 发版后复盘

发生回滚、停止扩量、触发灰度红线、热修复或对外出错时，按 [发版复盘](postmortems/README.md) 的要求，用[复盘模板](postmortems/TEMPLATE.md)在恢复后 3 个工作日内写复盘，并把防复发措施落到测试、CI 或发版脚本的门禁上。

## 常见故障处理手册

保留失败步骤名、run ID、候选 SHA、tag、渠道和失败文件名。先确认失败发生在发布前还是发布后，避免重复发布、覆盖 tag 或重复通知。

### Windows 签名排队、超时或二次验证失效

1. 检查同组签名队列。若签名作业停在等待部署审批，请管理员核对 `windows-signing` 是否仍配置了审批人，保留 main 和 `v*` 的部署限制。重跑前确认目标 SHA。
2. 若已进入 `Sign Windows app, uninstaller and NSIS installer`，单次 `ssign` 超时为 180 秒。检查 Certum 服务和时间戳服务状态、账户权限、证书状态和时钟。让凭据管理员核对 `CERTUM_EMAIL` 和 `CERTUM_OTP`。后者是 TOTP 种子或带算法、位数、周期的完整 URI，不要填一次性验证码。二次验证已重绑时，由管理员按审批流程更新环境 Secret。不要在失败后连续尝试登录。
3. 检查 `Remove Certum session cache`，清理失败按凭据事件处理。不要导出会话文件或登录响应。重新运行后要求安装包和安装目录的 EXE、DLL 全部通过验签，勿关闭签名绕过故障。

### macOS 公证被拒

在失败架构的 `Diagnose rejected macOS submission` 步骤查同一提交 ID 的 `notarytool log` 摘要，按 `statusSummary` 和 `issues` 中的路径、严重度、消息定位出错组件。若没有摘要，请获授权的 Mac 操作员用该任务的 submission ID 和已有钥匙串配置查询，不要按文件名猜另一架构的记录。

```sh
xcrun notarytool log "$SUBMISSION_ID" --keychain-profile "$PROFILE" |
  jq '{status, statusSummary, issues: [.issues[]? | {path, message, severity}]}'
```

针对出错二进制检查 Developer ID 信任链、时间戳、强化运行时和 entitlements。修复后重新构建、公证，确认 `xcrun stapler validate` 成功且 Gatekeeper 返回 `Notarized Developer ID`。若仅装订失败，先核对 Apple 已接受同一提交，再排查票据传播和网络。

### R2 同步、回读或镜像失败

- 上传失败时查桶、S3 端点、凭据作用域和失败对象。出现 ETag 冲突或拒绝覆盖时，先比对当前 `latest.json`、GitHub 资产摘要和目标版本，排除并发修改或同版本内容变化。同一版本只允许补回原始字节，内容有变更时须升版。
- 公网回读失败时用第 5 节排查 CDN 旧缓存、错误的响应头和 Range 失效。若仅内网检查告警，由维护人核实内网 DNS、镜像来源和同步记录，必要时按镜像服务流程补同步。仅镜像异常时跳过下面的发布重试。
- 普通发布用第 4 节的原 tag 和相同分批比例预演，确认后单独重跑同步，先保持 `notify=false`。调整比例、全量放开或回滚中断时按第 8 节核对指针并重试原操作。已有相同文件会复用，缺失文件按对象补写。核对门禁及 GitHub 附件，确认未发卡且需要通知时再显式启用通知。

### GitHub 正文更新或附件清理中断

若 GitHub 锁定了附件或无法确认是否允许删除，工作流会告警并保留附件，正文列出实际保留的所有安装包的 SHA-256。若删除中断，先查 Release 正文的安装包 SHA-256 和剩余附件。按第 4 节预演，确认历史缺件均可从 R2 取回且校验通过。若 Release 已变更、不可修改或缺件校验失败，先核对原候选产物和权限。修复后以同一 tag 和原分批比例重跑同步，保持 `notify=false`，检查正文没有重复校验段落，勿手动删除附件。

若已影响用户，暂停推广，按第 8 节预演并申请批准。对外说明受影响版本、平台、已核实的症状、可用的安装途径和下一次状态更新时间。已升级用户需等待更高版本修复，避免承诺自动降级。

## 只读检查 Developer ID 中间证书

[Apple 证书列表](https://www.apple.com/certificateauthority/)列出的 Developer ID G1 将于 **2027-02-01 22:12:15 UTC** 到期。请证书保管人在可信 Mac 上，使用与 `APPLE_SIGNING_CERTIFICATE_BASE64` 对应的原始签名证书包。GitHub 只能列出 Secret 元数据，无法从 Secret 名称或更新时间判断颁发者。

将 `P12` 指向保管人已有的本地文件，按提示交互输入密码。以下管道只读取公开叶证书信息，不导入钥匙串、不输出私钥、不签名、不修改 CI。若有多个身份，需逐个核对实际签名身份，不能只看首张证书。

```sh
openssl pkcs12 -in "$P12" -clcerts -nokeys |
  openssl x509 -noout -nameopt RFC2253 -subject -issuer -dates -fingerprint -sha256
```

若 OpenSSL 3 提示旧加密算法不受支持，可在上述命令的 `openssl pkcs12` 后加 `-legacy` 读取旧版钥匙串导出的文件，保留 `-nokeys`。

确认叶证书的 Subject 是目标团队的 `Developer ID Application`，并与当前 CI 签名身份的指纹核对。看 **issuer** 中的 `CN=Developer ID Certification Authority` 与 `OU=G2`。旧链的 issuer 为 `OU=Apple Certification Authority`。叶证书自身的 OU 是团队标识。若来源无法对应、证书过期、读取报错或未确认 G2，交由证书管理员复核并在旧中间证书到期前安排轮换和两个架构的签名、公证、安装验证。巡检只记录结论和到期时间。
