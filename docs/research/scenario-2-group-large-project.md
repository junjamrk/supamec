# S2 调研｜十个人各带一个 personal agent，怎样共同交付大型项目？

## 1. TL;DR

**保留 Team 和 Mission。** [inference] Team 在界面显示为「组」。十人长期维护同一仓库，每次交付由相关成员组成 Mission。组看板上能看见已定接口、任务持有人，以及每个 PR 在等谁审。分身以本人账号发言，正式签批归本人。[架构总账][base] · [Linear 分派][linear]

**已有多人各带 agent 的直接先例。** Cursor 于 2026-11-10 发布多人 Projects beta。成员各有 coordinator，共享任务板、文档与 PR，分身可跨人询问。厂商报告了值班交接案例。十人长期开发的收益与机密隔离效果仍属 [UNVERIFIED]。[Cursor 发布说明][cursor]

## 2. 「抄什么」总表

映射及优先级是本产品建议 [inference]。P0 首次交付需要，P1 随复杂度启用，P2 按需选用。

| 机制与协调问题 | 一手来源 URL | 映射到组后，agent 与人各做什么 | 优先级 |
|---|---|---|---|
| Linux 补丁路由与分层集成 | [MAINTAINERS](https://docs.kernel.org/process/maintainers.html) · [子系统树与 pull](https://docs.kernel.org/process/2.Process.html) | agent 按路径把补丁送到子系统并预跑集成，维护者接纳后逐级请求上游拉取。十人先用一个仓库的目录划分责任。 | P0 |
| Apache Way 区分日常共识与发布投票 | [lazy consensus、投票与 PMC](https://www.apache.org/foundation/voting.html) | 可逆事项预告异议窗，agent 计时，无异议可推进，有异议交人处理。ASF 发布须至少三张 PMC 有效赞成票且赞成多于反对。组自定门槛，由人显式投票。 | P1 |
| Rust 重大改动何时结束讨论 | [teams、RFC 与 FCP][rust] | agent 将 RFC 转给负责 team 并跟踪异议。成员签认拟议决定后公示十天（Final Comment Period），新异议由人重议。 | P1 |
| Python 保留提案裁决与理由 | [PEP 1](https://peps.python.org/pep-0001/) | agent 维护提案状态、讨论链接与拒绝理由。编辑把关格式，Steering Council 或授权的 PEP-Delegate 作决定。组内明确每份提案的裁决人。 | P1 |
| Kubernetes 跨子系统规划与发版 | [SIG][sig] · [KEP 模板](https://github.com/kubernetes/enhancements/blob/master/keps/NNNN-kep-template/README.md) · [release team][release] | agent 据 KEP 检查测试、升级和回滚计划。相关 SIG 审设计与冻结例外，release team 可因质量或进度风险否决例外。 | P0 |
| Kubernetes 派审与接纳 | [OWNERS、Prow 与 k8s-ci-robot][prow] | 机器人按 OWNERS 派审，Tide 批测。个人 agent 可复测、提意见。真人 reviewer 评质量（/lgtm），approver 代表目录签批（/approve）。 | P0 |
| Chromium / Google 尽早发现方向错误 | [design doc](https://www.chromium.org/developers/design-documents/) · [OWNERS](https://chromium.googlesource.com/chromium/src/+/main/docs/code_reviews.md) · [review 标准](https://google.github.io/eng-practices/review/reviewer/standard.html) | 实现前让受影响 owner 读方案。agent 核对 diff 与设计，提醒遗漏目录。人判断整体代码健康，区分阻塞意见与偏好。 | P0 |
| GitLab 异步讨论的决策归属 | [async handbook](https://handbook.gitlab.com/handbook/communication/) · [DRI](https://handbook.gitlab.com/handbook/people-group/directly-responsible-individuals/) | agent 把异议、结论、依据写回看板。每项决策一位真人 DRI，负责征询与取舍。 | P0 |
| Shape Up 与 Amazon 控范围、补决策背景 | [appetite](https://basecamp.com/shapeup/1.2-chapter-03) · [6-pager](https://www.aboutamazon.com/news/company-news/2017-letter-to-shareholders) | 前者由人定可投入时间，agent 列可删范围。重大押注用后者，agent 汇集证据，人写论证，与会者开场静读后再决定。 | P2 |
| 两个各自绿灯的 PR 合起来可能失败 | [GitHub merge queue][queue] · [Rust bors](https://github.com/rust-lang/bors/blob/main/docs/design.md) · [Mergify](https://docs.mergify.com/merge-queue/) | 人先审 PR，平台在最新基线加队列前序的候选上跑 CI，agent 回报失败。语义冲突由相关 owner 取舍。 | P0 |
| 单人多 agent 如何交接产物 | [MetaGPT](https://arxiv.org/abs/2308.00352) · [ChatDev](https://arxiv.org/abs/2307.07924) · [Magentic-One](https://www.microsoft.com/en-us/research/publication/magentic-one-a-generalist-multi-agent-system-for-solving-complex-tasks/) · [OpenHands](https://docs.openhands.dev/sdk/guides/task-tool-set) | 依次借鉴角色 SOP、设计到测试的分段对话、受阻时重排计划、父任务回收子任务结果。这些机制可用于本人的 Task。跨人交接须对方接受。 | P1 |
| 工作流中断、恢复与记忆范围 | [AutoGen / Microsoft Agent Framework](https://learn.microsoft.com/en-us/agent-framework/migration-guide/from-autogen/) · [CrewAI](https://docs.crewai.com/en/concepts/crews) · [LangGraph](https://docs.langchain.com/oss/python/langgraph/persistence) | 分别借鉴 workflow 检查点、顺序或分层分工、按 thread 恢复。各人可在本机自动调度，上板产物由人授权。 | P1 |
| 分工过密、handoff 夹带历史 | [Anthropic 工程报告](https://www.anthropic.com/research/multi-agent-research-system) · [OpenAI Agents SDK](https://openai.github.io/openai-agents-python/handoffs/) | 研究系统将独立问题分派给子 agent，作者指出紧耦合编码较难并行。SDK 默认可传会话历史。跨人交接只给目标、交付格式及本人授权字段。 | P0 |
| A2A 跨团队借用查询能力 | [A2A 规范](https://a2a-protocol.org/latest/specification/) · [Azure SRE Agent 预览][azure] | Azure 让接收团队批准调用者、选响应 agent，以自己的权限调查并返回证据。本组先复用这种问答契约，互操作协议按需接入。 | P2 |
| 多个人如何知道谁在做、如何接手 | [Cursor 多人 Projects][cursor] · [Linear 真人与 delegate][linear] | 同屏列真人负责人、执行 agent、依赖与 PR。agent 提醒路径重叠，真人接受改派，有权限者可沿 PR 查证。 | P0 |
| coding agent 如何进入现有仓库流程 | [Copilot coding agent][copilot] · [Agent HQ](https://github.blog/news-insights/company-news/welcome-home-agents/) | Agent HQ 汇总委派，Copilot 限任务分支且不能批准或合并 PR。组内 agent 准备改动，作者批准 push，另一位成员签批。 | P0 |
| 哪些过程可在团队内复用 | [Devin Skills](https://docs.devin.ai/product-guides/skills) · [Factory 多人会话](https://docs.factory.com/factory-app/multiplayer-sessions) | Devin 将测试规程入库，人审后各机复用。Factory 多人共控一个 Agent Profile。本组可共享进度，但每个许可仍由凭据主人批准。 | P1 |

## 3. 对现有 Team / Mission 设计的批判与修订建议

**保留两种生命周期。** 总账已定临时组可转常驻，Mission 有跨通道 ID、可移交的协调人和人工改派日志。旧稿的群聊定序、独立 bot 和纯关系流已废弃。单 Mission 至多五人及四态仍待拍板。[总账 §2、§5][base] · [Mission 草案][mission] · [Agent Plane](agent-plane.md) · [Stream Protocol](stream-protocol.md)

**补上跨 Mission 的连续性。** [inference] 只在 Mission 记接口与 owner，下一版就得重找人。Team 沿用同一 ID，增成员任期、仓库、组件负责人及决策索引。组板汇总各 Mission 的里程碑和依赖，协调人只定序本 Mission。个人内核仍只经 `Mission.Task ↔ Obligation` 相连。[SIG 分工][sig] · [架构总账][base]

## 4. 推荐的 Group 领域模型草图

[inference] 首期建议限定同租户可达成员。下列消息名是产品事件，聊天只显示人可读摘要。[架构总账][base]

| 实体 | 状态、关系与权责 |
|---|---|
| Group（Team）／Membership | 发起人创建临时或常驻组并任管理员。首次邀请须本人批准，对方也须运行本产品并接受。成员可退出，管理员可移除。在途任务交回协调人改派。管理员离组先交棒或解散。解散时冻结派工，移交、关闭或放弃在途 Mission 后归档。 |
| ChannelBinding | 组和 Mission 均可绑多个飞书话题、1:1 或未来 Slack channel。进群不产生组籍。投递前检查**通道全体受众**。有人无权就裁剪、换受限位置或扣留。 |
| Mission／Task | Mission 记录目标、验收条件、参与人和依赖。发起人分身任协调人。`Active → Verifying → Closed`，核验失败回 Active，取消进 Abandoned。Task 记录唯一真人 DRI、执行者、路径、基线 SHA 和证据，支持待领、在办、阻塞、完成与撤销。 |
| 角色与权威 | 组管理员管成员。组件 maintainer 管设计，reviewer 审实现，approver 按路径签批，release lead 决定发布。角色可兼任。正式 review 要求另一位有权成员。Git/CI/CD 记录代码、审批与部署事实。[Kubernetes 审查流程][prow] |

**认领与定序。** `group.create/invite/accept/leave/remove/archive` 由当任管理员定序，带版本的名册是组籍权威。退组先停本机，名册确认后撤销组授权。Mission 事件带 `group_id, mission_id, event_id, actor, epoch, seq`。两人同时 `task.claim`，协调人在同一事务校验版本并写唯一 `task.assign`，另一方看到已由谁持有。获确认者取得 Task 租约，路径重叠只预警。超时由人改派并换代，产品拒绝旧代写入。跨人转派由新持有人确认。协调人移交用 `handoff → accept`，停旧写者、交快照，管理员在名册登记新 epoch。无法核对名册或任期时暂停续租、外发和接管。重连按 ID 去重，据 seq 缺口补授权快照。[Mission 草案][mission] · [租约先例][lease]

**组知识。** 共享获准的 RFC、ADR、OWNERS、任务和 PR/CI 引用。agent 起草 ADR，维护人经 PR 确认决策、理由、后果及替代版本。wiki 索引原件，读取时复核源 ACL。私聊、个人账本、凭据和原始运行日志留本机。L4 及未知密级禁止外发，私聊、摘要和外部模型输入同样受限。其余按来源密级、成员授权和通道实际受众裁剪。[ADR](https://adr.github.io/) · [总账准出规则][base]

**跨成员查询。** 甲问乙「构建 42 通过了吗？」`request` 限对象、用途、字段、受众和有效期。乙可拒绝，也可授权分身用乙的只读权限查 CI。披露时另核甲可获知的字段，`response` 仅向甲返回获准状态、证据引用和查证时间。转群须重新授权，用完即失效，两端留审计摘要。[Azure 跨团队查询][azure] · [按对象授权](https://www.rfc-editor.org/rfc/rfc9396)

## 5. 一个 10 人大型项目的端到端演练

[inference] 模拟十人从零开发事件存储平台，首版须兼容旧采集客户端，验收「重试不重复入库」。甲任项目 DRI，乙管协议、丙管 SDK、丁管写入、戊管索引、己管查询、庚管迁移、辛管测试、壬管发布、癸管观测。

1. **建组与规划。** 甲建组，九人接受。Git 管理员建仓并设分支保护。乙的分身起草 RFC，比较服务端生成 ID 与客户端幂等键。丙确认旧客户端重试会复用批次号，三人约定用租户、批次号和条内序号去重。甲将 ADR 和验收样例链接到组板。[Rust RFC][rust]
2. **拆解与认领。** 三个 Mission 分别为协议与 SDK（甲乙丙辛）、存储与查询（丁戊己辛丙）、迁移与发布（庚辛壬癸甲）。看板列契约依赖与路径，OWNERS 指定丙可签写入目录。丁与戊同时认领写入变更，仅丁获确认，戊转做索引。各分身据认领建个人 Obligation。[Linear 分派][linear]
3. **跨机并行。** 丙在自己电脑改 SDK，丁在另一台写服务端，辛编旧客户端用例。各机仅在本人的授权下启动 Codex，用独立分支和 worktree。遇共享 schema 改动，先等契约 PR 合入再重放。各人看 diff 后批准 push、开 PR。[Git worktree](https://git-scm.com/docs/git-worktree) · [准出基线][base]
4. **交叉 review 与集成。** 丙的 agent 对丁的 PR 重放超时重试，丙复核结果。丙作为有路径权限的非作者核对 SHA，在代码平台批准后入 merge queue。两项改动各自绿灯，组合重试却重复写入，于是退队修复、新 SHA 重审，候选 CI 通过才合并。GitHub Actions 须监听 `merge_group`。[GitHub 队列][queue]
5. **发布与结账。** 辛确认重试仅写一条，庚演练回滚，癸核对指标，壬本人决定灰度或回退。CI/CD 记录 tag、制品与部署 SHA。产品读回同一版本和灰度结果，协调人据此关闭 Mission，各人依自己的证据关账。组保留 ADR 与发布索引供下版使用。[release team][release] · [架构总账][base]

**产品与平台的分工。** 我们维护组籍、任务归属、各机授权和证据看板。GitHub 或内部代码平台维护仓库权限、PR、独立审批与合并队列，CI/CD 提供测试、部署及回滚记录。[队列语义][queue]

## 6. 风险

- **断网与重复执行。** [inference] 协调机失联即暂停新指派。已领任务可离线开发，对外提交前须复查任期与认领版本。试点让两台机争领同一任务并断线重连，验收看有效持有人是否始终唯一。[租约][lease]
- **审批与泄密。** [inference] 本人账号的署名无法区分手动与代发。执行工具应无 approve 权限，独立审查人到代码平台批准具体 SHA。试点检验加旁观者、私聊转群、退组后复用授权三种情形。退组只撤销组授权，仓库权限须另撤，已交付副本仍在。[Copilot 权限][copilot] · [准出基线][base]
- **吞吐与平台差异。** [UNVERIFIED] 内部平台的队列语义、十人交付收益均未实测。[inference] 缺队列时由集成人串行验证最新组合再合入。试点用相同验收样例，对比现行流程的周期、返工、人工审查时长及漏出缺陷。[队列语义][queue] · [Cursor 实践][cursor]

## 7. 给 owner 的待拍板问题

每题答「是」即采纳推荐。

1. 是否沿用 Team ID，把组做成跨版本的成员与知识空间，首期同租户、每个 Mission 至多五人，用多个 Mission 支持十人项目？
2. 是否让组管理员管组籍、协调人管分派、真人 DRI 管验收，成员的机器和凭据始终由本人控制？
3. 是否只共享获准的任务与证据，分别授权查询和披露，由维护人审定组知识？
4. 是否让代码平台强制独立人审、组合 CI 与发布保护，并用十人试点检验交付周期和缺陷率？

[cursor]: https://cursor.com/blog/projects-multiplayer
[azure]: https://sre.azure.com/docs/capabilities/agent-to-agent
[queue]: https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue
[base]: consolidated-architecture.md
[linear]: https://linear.app/docs/assigning-issues
[rust]: https://rust-lang.github.io/rfcs/
[sig]: https://www.kubernetes.dev/community/community-groups/
[release]: https://github.com/kubernetes/sig-release/blob/master/releases/release_phases.md
[prow]: https://www.kubernetes.dev/docs/guide/pull-requests/
[copilot]: https://docs.github.com/en/copilot/concepts/security-governance-and-network-settings/risks-and-mitigations
[mission]: ../rfc/mission-protocol-draft.md
[lease]: https://kubernetes.io/docs/concepts/architecture/leases/
