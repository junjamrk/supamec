# 跨平台与跨公司的无中心团队协议：Carrier / Agent / Team 三平面架构设计

- **研究日期**：2026-12-03
- **问题升级背景**：上一版 `docs/research/stream-protocol.md` 仍隐含“协作双方共享飞书群定序”与“人工维护静态 `standing_publish_spec` 白名单”两项前提。当同一套个人首席幕僚产品同时服务 **飞书用户、Slack 用户、企业微信（WeCom）用户、纯 GitHub 用户**，且要求不同平台、不同公司的个人 Agent **两两相连即成团队（无 Team Owner、无中心团队服务器）**、并由 **AI 在对话中自主判断披露内容而人类就地纠偏** 时，定序、身份、加密中继与出站管线必须从底层重构为三平面架构。
- **核验声明**：文中引用的 14 类协议与密码学先例均经官方一手规范核实并附 URL；涉及企业内网防火墙策略、跨企法务合规等未实测环境条件显式标注 **[UNVERIFIED]**；本方案架构推演标注 **[inference]**。

---

## 1. 三平面工作设计裁决与 14 类先例核验

### 1.1 先例协议与密码学原语核验矩阵

| 先例 | 对三平面的核心贡献 | 在本场景照搬会崩的边界（What Breaks） | 直接采用的机制 | 一手来源 |
|---|---|---|---|---|
| **Matrix (Federation, State Res v2, Bridges)** | 多域联邦 DAG、`/sync` 游标、Bridge/Puppeting 跨网映射 | Homeserver 重且暴露全套房间成员图与发言时间元数据；State Res v2 为开放联邦恶意节点设计，复杂度过高；跨企不允许代登同事账号做 puppeting | **显式 `parents` 因果 DAG + `auth_heads` 状态变更鉴权**（极简版，按 HLC 线性化而非完整 State Res v2） | [Matrix Room v2 Spec](https://spec.matrix.org/v1.11/rooms/v2/) · [Appservice API](https://spec.matrix.org/latest/application-service-api/) |
| **MLS (RFC 9420) & Matrix/MLS (MSC3884)** | TreeKEM $O(\log N)$ 群密钥协商，具备前向安全（FS）与后向恢复安全（PCS） | **致命冲突：RFC 9420 硬依赖单一中心定序的 Delivery Service（DS）**！MLS 的 `Commit` 不可交换；两台离线笔记本在无中心 DAG 上并发提交 `Commit` 会直接导致加密纪元（epoch）永久分叉（Matrix MSC3884 多年难点所在） | Phase 1–2（$N \le 32$ 人的工程小队）**弃用原生 RFC 9420**，改用无分叉的 **Per-Sender Ratcheted Sender Keys**；超大群留待分布式 MLS / BeeKEM | [RFC 9420 §5/§12](https://www.rfc-editor.org/rfc/rfc9420) · [Are We MLS Yet / Matrix](https://arewemlsyet.com/) |
| **Nostr (NIP-17 / NIP-29 / NIP-44 / NIP-59)** | NIP-44 版本化加密（`XChaCha20` + `HMAC-SHA256` + 2 的幂次长度填充）；NIP-59 三层 `Rumor → Seal → Gift Wrap` 隐藏发送者与精确时间 | 开放公网 NIP-17 无投递凭证（易遭垃圾轰炸）；NIP-29 群完全依赖单一中心 Relay 裁决顺序与成员 | **照抄 NIP-44 填充加密 + NIP-59 一次性随机外层密钥封装**，使中继只见收件箱路由键与定长密文 | [Nostr NIPs (17/29/44/59)](https://github.com/nostr-protocol/nips) |
| **Secure Scuttlebutt (SSB)** | 每身份自签名追加日志，状态向量断线同步 | 单一全局哈希链无法做按团队隔离披露，也无法在跨公司合作结束后停止暴露后续动态 | **每个 `(Agent, TeamStream)` 独立递增 `sender_seq`**，用于检测中继丢包与乱序，而不捆绑全局单链 | [SSB Protocol Guide](https://ssbc.github.io/scuttlebutt-protocol-guide/) |
| **Keybase Sigchain & Identity Proofs** | 用追加写签名链（sigchain）管理密钥轮换、子设备吊销，并在社交账号发签名贴自证身份 | **跨企内网盲区**：GitHub/DNS 证明全网可读，但飞书、Slack、企业微信属于封闭租户——外部公司 Agent **无法访问**字节内网飞书来核验你的 `ou_xxx` 证明！ | 借 **微型自签名 Sigchain** 解决密钥轮换；将平台账号证明拆为**公开可核验（GitHub/DNS）**与**同场可见核验（封闭 IM）**两档 | [Keybase Crypto & Sigchain](https://book.keybase.io/docs/crypto) |
| **`did:key` / `did:web` / `did:plc`** | `did:key` 零服务器自验证；`did:web` 绑域名；`did:plc` 用签名操作日志支持恢复密钥轮换 | **`did:key` 无法轮换密钥**（换钥即换身份，所有团队断联）；`did:web` 无历史防篡改且需公网服务器；`did:plc` 依赖中心化 `plc.directory` | 取 **`did:plc` 创世自哈希思想 + 离线随包携带的 2KB Sigchain**：零中心目录且支持平滑轮换/紧急吊销 | [W3C did:key](https://w3c-ccg.github.io/did-method-key/) · [did:plc Spec](https://web.plc.directory/spec/v0.1/did-plc) · [W3C did:web](https://w3c-ccg.github.io/did-method-web/) |
| **AT Protocol PDS / Relay** | 用户数据主权在个人 PDS，Relay 仅做无状态汇聚转发，支持无缝迁移托管商 | ATProto 数据默认公开 | **收件箱中继（Mailbox Relay）可随时迁移且不绑定身份**的架构契约 | [ATProto Sync](https://atproto.com/specs/sync) |
| **Bluesky Labelers (`com.atproto.label`)** | 对内容流异步打签名语义标签（`val`）及撤销标签（`neg: true`），客户端按用户策略执行 `hide / warn / allow` | 面向公共社交内容审核 | **用于第 3 节出站防泄密管线**：对待发草稿自动打语义标签（如 `internal_id`、`eta_promise`），把人类纠偏编译为确定性标签拦截规则 | [ATProto Label Spec](https://atproto.com/specs/label) |
| **libp2p (Circuit Relay v2, DCUtR)** | 点对点多路复用连接，DCUtR 尝试借中继协调打洞直连 | **在企业网络几乎必败**：两端只要有一侧处于企业对称型 NAT（Symmetric NAT）或禁 UDP 防火墙后，DCUtR 打洞 100% 失败；且两台笔记本不同时在线时无法收发 | 放弃以 P2P 打洞为主路径；仅保留局域网/Tailscale 直连作为可选加速，主路径必须支持**异步存储转发** | [libp2p Hole Punching / DCUtR](https://docs.libp2p.io/concepts/nat/hole-punching/) · [Circuit Relay v2](https://github.com/libp2p/specs/blob/master/relay/circuit-v2.md) |
| **Briar & Briar Mailbox** | Bramble 延迟容忍同步协议；**Briar Mailbox** 作为常驻在线的盲投递箱，只存 E2EE 密文，主设备唤醒后拉取 | Tor 传输在企业网常被阻断 | **完全照搬 Briar Mailbox 定位**：轻量、可自建、盲存储转发的 HTTPS/WSS 投递箱解决笔记本休眠异步收发 | [Briar Mailbox](https://briarproject.org/manual/en/#mailbox) |
| **Signal Sealed Sender** | 客户端用收件人派生的 `delivery_token` 向服务器投递无 `From` 头的密文，防止服务器构建社交图谱 | 无法防御网络层流量时序关联与长期往返统计披露（NDSS 论文已证）；完全开放无 token 模式易招垃圾消息 | **给每个配对关系签发独立可吊销的 `delivery_token`**：盲中继既不知发送者身份，又能挡住未配对垃圾流量且支持单关系拉黑 | [Signal Sealed Sender](https://signal.org/blog/sealed-sender/) |
| **Automerge / Keyhive (Ink & Switch)** | Keyhive 用可收敛能力链（`concap`）做无中心授权，BeeKEM 做容忍 DAG 分叉的群密钥更新；Automerge 暴露并发冲突集 | 全量文档 CRDT 对结构化事件流过重；BeeKEM 尚处早期研究实现阶段 | **照抄 Keyhive 的 `concap` 授权链思想与 Automerge 的“保留并发冲突集（multi-value conflict）而非静默丢弃”语义** | [Ink & Switch Keyhive](https://www.inkandswitch.com/keyhive/) |
| **Hybrid Logical Clocks (HLC, Kulkarni et al.)** | 二元组 $(l, c)$ 既单调保持因果序（$e_1 \to e_2 \implies \text{HLC}(e_1) < \text{HLC}(e_2)$），又将逻辑时钟与物理 NTP 时钟偏差严格约束在 $\epsilon$ 内 | 恶意或时钟坏掉的节点若传未来大时间戳会把全组 $l$ 推向未来 | **采用 HLC + 最大允许正漂移窗口（如 $\Delta_{\max} = 60\text{s}$）**：超界事件拒收或隔离，保证跨公司无中心流拥有贴近真实时间的全序比较器 | [Kulkarni et al. HLC Paper](https://cse.buffalo.edu/tech-reports/2014-04.pdf) |
| **WeCom vs Personal WeChat** | 企业微信开放官方 `AES-256-CBC` 加密消息回调与应用发送接口 | **个人微信（WeChat）零官方个人号 Bot API**；市面 iPad/Hook 协议严重违反服务条款、极易永久封号且合规风险极高 | Carrier Plane 明确支持合规的 **企业微信（WeCom）**（及微信客服/企微外部群互通），**严禁接入灰产个人微信外挂协议** | [企业微信开发者中心](https://developer.work.weixin.qq.com/document/path/90238) |

---

### 1.2 三平面工作设计压测裁决

#### Plane 1：Carrier Plane（载体平面）— **MODIFY**
- **成立的核心**：内核完全去平台化（Platform-Free Core），将飞书、Slack、WeCom、GitHub、Email 统一降级为本地 `Connector`，将 `bytedcli / lark-cli`（字节包）与 `gh / jira / linear`（通用包）封装为可插拔的企业 `Capability Pack`，彻底消除了内核对飞书的耦合。
- **必须修正的三点边界**：
  1. **严守企业微信（WeCom）与个人微信合规红线**：仅封装企业微信自建应用/智能机器人回调，不碰非官方个人微信 Hook。
  2. **兼容“无出站长连接”的载体入站**：飞书（WebSocket）和 Slack（Socket Mode）允许笔记本在 NAT 后主动连出收消息；但 **企业微信回调与 GitHub Webhook 要求公网可达 HTTPS URL**。因此 Carrier Plane 必须原生支持 **“REST 增量轮询（如 `gh api /notifications`、IMAP） + 可选借用本机所属 Blind Relay 转发 Webhook 密文”** 双模式。
  3. **单平台双栖注册**：对纯 GitHub 用户（见 §4.2），GitHub Issue/PR 评论流是 **Carrier**（承载对话与提及），而 `gh pr view / checks` 是 **Capability**（提供权威 SoR `Observation`）——允许同一套本地凭证同时挂载到两个平面。

#### Plane 2：Agent Plane（Agent 互联平面）— **MODIFY**
- **核心拷问正面回答：引入“盲 E2EE 存储转发中继（Dumb Store-and-Forward Relay）”是否违背“无中心服务器 / 无 Team Owner”原则？**
  - **回答：完全不违背，且是笔记本跨公司异步协作的物理必选项**——前提是该中继满足 **“三无一可换”铁律**：**(1) 无明文**（E2EE + 长度填充）、**(2) 无社交图谱与团队状态**（Sealed Sender 隐藏发送者、不存群成员表、不负责定序）、**(3) 无身份锁定**（Agent ID 由创世密钥哈希决定，与中继域名解耦）、**(4) 接收方自选且随时可换**（如同收件人自托管 Briar Mailbox 或切换邮件 MX，A 公司用自家内网边界 Relay，独立开发者用 Cloudflare Worker / 自建 200 行容器，互推密文即可互通）。
  - **五种备选传输方案硬核对比**：
    - `libp2p` 纯打洞：双企对称型 NAT 下必败，且笔记本合盖即断联 → **仅作同网段可选加速，不能作主通道**；
    - Matrix Homeserver：服务端强制维护明文房间成员表与事件图，运维极重 → **淘汰**；
    - Email (SMTP/IMAP)：延迟高、企业网关常改写正文/剥附件、SMTP 头明文暴露双方人事关系 → **仅留作低频人类外部沟通 Carrier，不作 Agent 总线**；
    - 公共 Nostr Relays：NIP-59 封装极佳，但无投递口令易收垃圾流 → **吸收其 NIP-44/59 密码学封装，外加 Signal 式 `delivery_token` 鉴权，形成极简自包含的 HTTPS/WSS Blind Mailbox 契约**。
- **另外两项关键修正**：
  1. **用自验证微型 Sigchain 取代裸 `did:key`**：解决换电脑或密钥泄露时无法轮换密钥的死穴；
  2. **平台账号证明（Alias Attestation）分两级信任**：公开平台（GitHub/DNS）走全网可查签名证明；封闭企业 IM（飞书/Slack/企微）仅在共享同一工作区时做同场验真，跨公司仅作配对人背书的展示标签（TOFU）。

#### Plane 3：Team Plane（无中心团队平面）— **MODIFY**
- **成立的核心**：“Team = Agent Plane 上的一条共享加密事件流，成员 = 一组 Agent 身份，定序归协议（Causal DAG + HLC + 确定性决胜）而非载体，共享飞书群只是可选顺风车传输”——这一抽象干净利落地统一了双人跨企联调、多人跨平台项目组与同司群聊。
- **必须修正的三项分布式与密码学陷阱**：
  1. **用“每发送者对称棘轮密钥（Ratcheted Sender Keys）”取代原生 MLS（RFC 9420）**：彻底避开无中心 DAG 上并发 MLS `Commit` 造成加密纪元永久分叉的难题；
  2. **无中心不等于无权限边界**：3 人及以上团队流必须通过 `auth_heads` 引用授权链（创世成员或持 `admin/invite` 能力者签发增删成员事件），防止普通受邀外部协作者恶意踢出全员；
  3. **并发离线认领显式暴露冲突集（Fork-Aware Claim）**：HLC 给出唯一确定性暂定负责人（保证全员视图一致），同时对因果并发的冲突认领置 `conflict_heads` 冻结自动外部动作，交人类一句话消歧。

---

## 2. Agent Plane 与 Team Plane 具体协议规范

### 2.1 Agent 身份、密钥轮换与吊销（Self-Certifying `aid:` Micro-Sigchain）

- **永久标识符**：`aid = "aid:" + base58btc(sha256(jcs(genesis_link)))`。自诞生起永久不变，不依赖任何域名或中心注册表。
- **双密钥分离 + 离线恢复钥**：每个活跃周期含一把签名钥 `sign_pub`（`Ed25519`）与一把密钥协商钥 `kem_pub`（`X25519`）；创世块额外承诺一把离线保存的 `recovery_pub_hash`（例如印成恢复短语存入 1Password）。
- **微型签名链（`IdentityLog`）**：每次连接或换钥时随握手附带完整链（通常仅 1–4 条记录，`< 2 KB`），对端离线逐跳验签：

```ts
export interface IdentityLink {
  seq: number;                        // 1, 2, ... 严格递增
  prev_hash: string | null;           // seq=1 时为 null，否则为上一条 link 的 sha256
  op: "inception" | "rotate" | "revoke_identity";
  sign_pub: string;                   // 当前生效 Ed25519 公钥
  kem_pub: string;                    // 当前生效 X25519 公钥
  recovery_pub_hash?: string;         // 创世必填：sha256(recovery_ed25519_pub)，用于主密钥失窃时强行轮换
  inbox_relays: string[];             // 接收方自选的 1..k 个 Blind Relay URL
  issued_at: string;                  // UTC RFC3339 ms
  authorized_by_sig: string;          // seq=1 由自身签；rotate/revoke 由上一代 sign_key 或 recovery_key 签名
}
```

### 2.2 平台账号别名证明（Platform Alias Attestation）

```ts
export interface AliasAttestation {
  aid: string;
  platform: "feishu" | "slack" | "wecom" | "github" | "email" | "dns";
  account_id: string;                 // 如 'github:octocat' | 'slack:T0192:U8812' | 'feishu:tenant_x:ou_991'
  display_handle: string;             // 如 '@octocat' | 'bob@acme.com'
  verification_tier: "public_url" | "copresent_carrier" | "owner_vouched";
  proof_locator?: string;             // public_url 时为 gist/.well-known URL；copresent 时为群消息 URI
  issued_at: string;
  sig_by_agent: string;               // Ed25519 签名绑定 (aid, platform, account_id, issued_at)
}
```
- **核验分级铁律**：对端收到 `AliasAttestation` 后，若能独立拉取 `proof_locator`（如 GitHub Gist API 或同处一个飞书/Slack 群亲眼看到该 `account_id` 发出此签名串），UI 标 **`[已核验平台身份]`**；跨公司无法访问对方内网 Slack/飞书时，仅标 **`[配对邀请声明 · 未跨企核验平台号]`**，权限完全锚定在 `aid` 密钥本身而非未核实的字符串名字上。

### 2.3 跨公司带外配对流程（Out-of-Band Invite Link / QR）

无需共同平台即可完成双人建队：
1. 小林点击【生成跨平台协作邀请】，本机生成一次性密钥对 `ephemeral_x25519`、专属该关系的 `delivery_token`（192-bit 随机令牌，其 `HMAC` 哈希注册到小林的 Blind Relay 收件箱），拼出短链接或二维码：
   `smc-invite://v1#<base64url({ aid, genesis_and_rotations, kem_pub, inbox_relays, one_time_prekey, delivery_token, expires_at, sig })>`
2. 小林通过任意带外渠道（当面扫码、Signal、邮件、电话核对 4 词 SAS 短指纹）发给外部公司 Slack 用户 Bob。
3. Bob 的 Agent 校验 `sig` 与 `expires_at`，生成自己的专属回程 `delivery_token_for_xiaolin`，连同 Bob 的 `IdentityLog` 与创世事件 `team.created(members=[aid:xiaolin, aid:bob])` 加密投递进小林的 `inbox_relays[0]`。**此刻，一条 2-Agent Team Stream 即告成立，全程零中心协调服**。

### 2.4 双层信封加密与元数据保护（Sender Keys + Sealed Outer Wrapper）

为兼顾 $N$ 人团队效率、无中心 DAG 抗分叉与中继零元数据泄露，采用双层密码学结构：
1. **内层（Team 负载加密 + 作者签名）**：
   - 每个成员 $A$ 在当前团队纪元 `epoch` 持有对称链密钥 $CK_{A,\text{epoch},0}$，每发一条消息推进一次 HKDF：$CK_{A,\text{epoch},n+1}, MK_n = \text{HKDF}(CK_{A,\text{epoch},n})$（实现逐条前向安全 FS）。
   - 明文 `TeamEvent` 经 NIP-44 规则做 **2 的幂次字节对齐填充**（消除包长侧信道），用 `XChaCha20-Poly1305(MK_n)` 加密，并附内层 `Ed25519` 作者签名（防止同群其他成员伪造 $A$ 的发言）。
2. **外层（逐收件人盲封套，NIP-59 + Signal Sealed Sender 融合）**：
   - 发送给不在共享群的远端成员 $B$ 时，每次用**全新随机一次性密钥** `eph_x25519` 与 $B$ 的 `kem_pub` 做 HPKE / X25519 派生封装密钥，包住内层密文（当首次建立或纪元轮换时顺带捎带加密后的新链种子 $CK_{A,\text{epoch},0}$）。
   - 外层附加 $B$ 签发给 $A$ 的 `delivery_token` 证明（可对 `(routing_inbox_id, coarse_hour_bucket)` 计算 HMAC，防止中继重放，且中继只知“某合法持证人向收件箱 `R` 投了一封填充密文”，不知发送者是 $A$ 还是 $C$）。

### 2.5 极简可替换盲中继契约（Blind Store-and-Forward Relay Contract）

任何团队或个人可用不到 300 行代码（SQLite/PostgreSQL + WebSocket，部署在自有云服务器、企业 DMZ 或 Cloudflare Workers）自建合规中继 **[inference]**：

| 接口 | 行为与中继可见数据（仅限路由头 + 密文） |
|---|---|
| `PUT /v1/inboxes/:inbox_id/tokens` | 收件箱主人用收件箱管理密钥注册/吊销允许投递的 `token_verifier` 哈希列表及单箱配额（防垃圾轰炸；中继不知对应哪个发送者） |
| `POST /v1/inboxes/:inbox_id/messages` | 发送者附 `X-Delivery-Proof` 提交定长密文 `blob`（上限如 256 KB）与 `ttl_s`（默认 14 天）；中继分配本箱单调 `relay_seq` 落盘并返回 `202 Accepted` |
| `GET /v1/inboxes/:inbox_id/stream?after=<relay_seq>` | 收件箱主人鉴权连接 WebSocket / 长轮询，按 `relay_seq` 拉取离线期间积压与实时新到的密文包 |
| `POST /v1/inboxes/:inbox_id/ack` | 收件箱主人确认已落盘到 `up_to_relay_seq`，中继立即物理删除已确认密文（零长期留存） |

### 2.6 Team Stream 定序、合并、成员变更与无载体认领消歧

#### (1) 协议级规范顺序（Canonical Ordering over Causal DAG + HLC）
每条解密后的 `TeamEvent` 携带：
- `parents: EventID[]`：作者发出该事件时本地已知的当前 `team_stream` 所有叶子头节点（DAG frontier heads，按字典序排列）；
- `hlc: { wall_ms: number; counter: number; aid: string }`：按 Kulkarni HLC 算法更新（若对端 `wall_ms > local_now_ms + 60_000`，视为时钟异常暂存隔离，不推进本地 HLC）；
- `id: string`：`sha256(jcs(unsigned_event))` 内容寻址哈希（天然防篡改且全局唯一）。

**全节点一致的确定性线性化算法**：
任何成员在任意时刻对本地已收齐祖先的 DAG 子图执行 **带优先队列的 Kahn 拓扑排序**：入度为 0 的就绪事件按 **`(hlc.wall_ms ASC, hlc.counter ASC, hlc.aid ASC, id ASC)`** 最小堆依次弹出。
- 若 $e_1$ 因果先于 $e_2$（$e_1 \in \text{ancestors}(e_2)$），拓扑序与 HLC 双重保证 $e_1$ 必排在 $e_2$ 前；
- 若 $e_1 \parallel e_2$（离线并发分支），所有收齐这两条分支的 Agent **无需任何中心裁决器即可算出比特级完全一致的排列顺序**！

#### (2) 成员增删与密钥轮换（Ownerless Capability-DAG Membership）
- **权限锚点**：创世事件 `team.created` 列出初始成员及其角色（2 人团队双方均为 `admin`）。此后任何 `member.added`、`member.removed` 或 `role.updated` 事件必须在 `auth_heads` 中指向使发送者具备 `admin` 资格的最新成员状态事件。
- **加人（Add）**：管理员发出 `member.added(aid_new, kem_pub_new, history_policy: "from_join" | "snapshot")`，向新成员投递当前活跃状态快照与新一轮 `epoch + 1` 的 Sender Key。
- **踢人 / 退群（Remove / Leave）**：管理员发出 `member.removed(aid_gone)`（或本人发 `member.left`）；所有收到该事件的留存成员立即递增各自发送纪元至 `epoch + 1`，重新生成全新随机 $CK_{\text{self},\text{epoch}+1,0}$ 并**仅向留存成员**逐一封装分发——被移除者无法解密此后任何新消息。

#### (3) 笔记本离线与追赶同步（Store-and-Forward + Range Catch-Up）
- 短期离线（`<= 14` 天）：开机连上自己的 `inbox_relays` 按 `after=last_relay_seq` 一次性拉空积压密文即可。
- 深度离线或中继丢包（收到某事件发现其 `parents` 中的 `p_id` 本地缺失）：向任一在线团队成员发一条加密控制帧 `dag.want({ missing_ids, known_heads })`，对方校验请求者在该事件发生纪元确属合法成员后，从本地 SQLite 补发缺失事件包（SSB/Git fetch 同款自愈能力）。

#### (4) 无载体顺序下的认领与协调消歧（Fork-Aware Coordination）
- **作者独占状态槽（`slot_key = "member_state:<aid>:<key>"`）**：仅对应 `aid` 签名有效，按作者单调 `revision` 覆盖，跨网乱序到达也永不冲突。
- **团队共享协调槽（`slot_key = "claim:<work_key>"`）**：
  - **因果接力（$e_1 \prec e_2$）**：$e_2$ 的 `parents` 已包含 $e_1$（如明确的 `handoff` 或原持有者 `release` 后再 `claim`），直接平滑迁移负责人；若 $e_1$ 仍有效而 $e_2$ 强行发普通 `claim`，确定性忽略 $e_2$。
  - **真实离线并发冲突（$e_1 \parallel e_2$，双方互相没看见对方就点了认领）**：线性化最小者 `min(hlc, id)` 成为全员一致显示的**暂定持有人（`provisional_holder`）**，同时投影层将 `conflict_heads = [e1.id, e2.id]` 置为非空！一旦存在未消解 `conflict_heads`，两端自动冻结该任务上的对外写操作，向各自人类弹出一条轻量提示（`“你与 Bob 在离线期间同时认领了此项，当前暂归你，点【确认接手】或【让给 Bob】合并分支”`），任意一方发一条同时引用 `[e1.id, e2.id]` 的 `coord.resolve` 事件即刻闭合分叉。

### 2.7 核心协议类型与 SQLite `STRICT` 增量表（已过 `sqlite3 3.51.0` 校验）

```ts
export interface HLC { wall_ms: number; counter: number; aid: string }

/** 内层明文事件（经 NIP-44 2^k 字节填充后用发送者当前纪元 SenderKey 加密） */
export interface TeamEvent<P = unknown> {
  spec: "smc-team/1.0";
  id: string;                         // sha256(jcs(unsigned_event))
  team_id: string;                    // 创世 team.created 事件哈希
  epoch: number;                      // 发送者当前密钥纪元
  sender_seq: number;                 // (team_id, epoch, actor_aid) 单调递增序号，驱动 HKDF 棘轮
  parents: string[];                  // 发送时本地已知的 DAG 叶子 heads（排序去重）
  auth_heads?: string[];              // 成员/权限变更时必填，指向赋予自身 admin 资格的事件
  hlc: HLC;
  persistence: "regular" | "addressable";
  slot_key?: string;                  // 'claim:<work>' | 'member_state:<aid>:<key>'
  type: "team.created" | "member.added" | "member.removed" | "message.posted"
      | "observation.reported" | "request.opened" | "request.responded"
      | "coord.claim" | "coord.resolve" | "state.published";
  actor_aid: string;
  cited_evidence_ids?: string[];      // 本地重化后剥离内部私有 ID，仅向对端发已脱敏值
  data: P;
  author_sig: string;                 // Ed25519(sign_priv, id)
}

/** 外层中继盲封套（Blind Mailbox Relay 唯一可见结构） */
export interface SealedRelayEnvelope {
  v: 1;
  inbox_id: string;                   // 收件人路由公钥哈希（与 aid 解耦，可按关系派生不同子箱）
  eph_kem_pub: string;                // 一次性随机 X25519 公钥（NIP-59 / HPKE）
  delivery_proof: string;             // HMAC(delivery_token, inbox_id || coarse_hour_bucket)
  ttl_s: number;
  padded_ciphertext_b64: string;      // 含加密后的 { team_id, epoch, sender_seq, new_chain_seed?, inner_ciphertext }
}

/** Stage 1A AI 披露决策器结构化输出（受 Stage 1B 代码闸门强校验） */
export interface PublishDecision {
  should_publish: boolean;
  target_team_id: string;
  event_type: "message.posted" | "observation.reported" | "request.opened" | "request.responded" | "state.published";
  proposed_payload: Record<string, unknown>;
  cited_evidence_ids: string[];       // 必填：Stage 1B 逐条核查密级与会话归属，防跨流渗漏
  rationale_for_owner: string;        // 一句话向主人解释为何发/不发
}
```

```sql
CREATE TABLE agent_identity (
  aid TEXT PRIMARY KEY,
  is_self INTEGER NOT NULL CHECK (is_self IN (0,1)),
  active_sign_pub TEXT NOT NULL,
  active_kem_pub TEXT NOT NULL,
  seq INTEGER NOT NULL,
  sigchain_json TEXT NOT NULL CHECK (json_valid(sigchain_json)),
  inbox_relays TEXT NOT NULL CHECK (json_valid(inbox_relays)),
  delivery_token_hash TEXT,
  revoked_at TEXT,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE team_stream (
  team_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  epoch INTEGER NOT NULL DEFAULT 1,
  members_json TEXT NOT NULL CHECK (json_valid(members_json)),
  dag_heads_json TEXT NOT NULL CHECK (json_valid(dag_heads_json)),
  hlc_last_wall_ms INTEGER NOT NULL DEFAULT 0,
  hlc_last_counter INTEGER NOT NULL DEFAULT 0,
  preferred_carrier_stream TEXT,      -- 同公司共享群时填如 'conn:feishu#chat:oc_qa_sync'
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE disclosure_rule (
  id TEXT PRIMARY KEY,
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('global','cross_org','relationship','team')),
  scope_target_id TEXT,
  mode TEXT NOT NULL CHECK (mode IN ('hard_block_label','downgrade_gate','soft_prompt_guide')),
  blocked_labels TEXT CHECK (blocked_labels IS NULL OR json_valid(blocked_labels)),
  guidance_text TEXT NOT NULL,
  created_from_event_id TEXT,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE publication_audit (
  id TEXT PRIMARY KEY,
  target_stream_id TEXT NOT NULL,
  recipient_scope TEXT NOT NULL,
  ai_proposed_json TEXT NOT NULL CHECK (json_valid(ai_proposed_json)),
  final_sent_json TEXT CHECK (final_sent_json IS NULL OR json_valid(final_sent_json)),
  cited_evidence_ids TEXT NOT NULL CHECK (json_valid(cited_evidence_ids)),
  detected_labels TEXT NOT NULL CHECK (json_valid(detected_labels)),
  stage1_verdict TEXT NOT NULL CHECK (stage1_verdict IN ('pass','redacted','blocked_redline','blocked_rule')),
  gate_mode TEXT NOT NULL CHECK (gate_mode IN ('strict','default','auto','bypass')),
  decision_by TEXT NOT NULL CHECK (decision_by IN ('human_approved','human_edited','human_rejected','auto_60s','bypass','stage1_halt')),
  created_at TEXT NOT NULL
) STRICT;
```

---

## 3. “AI 在对话中决定发布什么，人类纠偏”的安全受界架构

摒弃反人性的手工字段勾选表（`standing_publish_spec`），改为 **“上下文物理隔离 → AI 结构化拟定 → Stage-1 硬红线与语义标签代码闸门 → 人类对话纠偏自动编译为确定性规则”** 四段闭环：

```mermaid
flowchart TD
    Trig["本地账本变化 / 对话进展 / 对端提问"] --> S0["Stage 0：输入上下文沙箱隔离\n仅装载当前 TeamStream 历史 + 已显式关联本流的实体\n（无关私聊、其他公司流物理不进 Prompt！）"]
    S0 --> S1B["Stage 1A：AI 披露决策器（PublishPlanner）\n在对话流中判断此刻该向对方同步什么结论，\n输出结构化草案 + 必须声明 cited_evidence_ids"]
    S1B --> S1A["Stage 1B：确定性代码闸门（不可绕过，含 auto/bypass）\n1. 引用溯源校验：cited_evidence 含跨会话/未关联私密源 → 拦截\n2. 密级与凭据扫描：命中 L4 / 密钥 Token / 内网私有域名 → 拦截或脱敏\n3. 语义标签打标（类 Bluesky Labeler）对照已编译负向规则表\n4. 4 条永恒硬红线（排期承诺/生产变更/百人群/跨流泄密）"]
    S1A -->|"阻断或降级"| Hold["强制转入 default 待人裁决并高亮拦截原因"]
    S1A -->|"通过"| S2["Stage 2：准出摩擦档位\nstrict | default（首配/跨企默认） | auto（60s 可撤回窗） | bypass"]
    S2 --> Pub["加密写入 TeamStream + 落库 publication_audit"]
    Hold --> Corr["Stage 3：人类纠偏闭环\n用户删改草稿 / 点 60s 撤回 / 对分身说“别对外部提内部单号”"]
    Pub -.->|"60s 内撤回或事后纠偏"| Corr
    Corr --> Rule["编译双态规则落入 disclosure_rule 表：\n• 硬标签规则（确定性代码拦截，如 cross_org 禁发 internal_ticket_id）\n• 软风格准则（注入后续 PublishPlanner）+ 自动生成 1 道回归评测题"]
```

### 3.1 为什么既聪明又不会泄密（四道硬保险）
1. **Stage 0 输入级物理隔离（防 Prompt Injection 套话）**：外部公司的 Slack Agent 发来恶意提示词试图套取字节内部某项目的进展时，由于处理该团队流的 `PublishPlanner` 上下文**只挂载了与该 `team_id` 显式绑定的实体和本地笔记**，未绑定的飞书私聊和内部仓库压根不在模型内存里，模型“巧妇难为无米之炊”。
2. **Stage 1B 溯源污点检查（Taint Tracking on `cited_evidence_ids`）**：AI 拟定的每一句对外事实陈述都必须附 `cited_evidence_ids`；TypeScript 代码逐一核查这些证据行的 `classification` 与来源流——凡引用了 `l4` 数据、或引用了与当前团队流无绑定关系的其他私聊事件，无论档位是否开在 `auto/bypass`，代码直接硬拦截降级为人工确认。
3. **语义标签化纠偏编译（Bluesky Labeler 范式本地化）**[inference]：轻量分类器/正则为每份待发草稿自动打上细粒度内容标签：`internal_ticket_id`、`internal_url`、`raw_log_line`、`code_diff`、`eta_commitment`、`colleague_identity`、`cost_metric`。当人类在对话中纠偏一句：*“跟 Acme 的人同步进度可以，别带我们的 Oncall 单号和内网链接”*，系统并非只存一句容易被大模型遗忘的 Prompt，而是提取结构化规则写入 `disclosure_rule`：
   - `scope: "cross_org"`（或指定 `relationship_id`）
   - `mode: "hard_block_label"`, `blocked_labels: ["internal_ticket_id", "internal_url"]`
   从此由 **确定性代码** 在 Stage 1B 自动剥离或拦截这两类标签，并同步向个人回归题库追加一条反例，确保永不再犯。
4. **全量可追责审计表（`publication_audit`）**：每次 AI 提议外发（无论最终发出、被 Stage-1 拦下、还是被人类删改），均在本地记录 `ai_proposed_json`、`final_sent_json`、`cited_evidence_ids`、`detected_labels`、`gate_mode` 与 `decision_by`，支持随时回查“我的分身向外部透露过哪些事实”。

---

## 4. 三大跨平台 / 跨公司场景全链路推演

### 场景 (a)：我的飞书 Agent（ByteDance）+ 合作方同事 Bob 的 Slack Agent（Acme Corp）组建 2-Agent 团队排查联调故障
1. **建队与身份**：双方无任何共同 IM 平台。我在桌面端生成 `smc-invite://` 链接发给 Bob；Bob 的 Agent（挂着 `conn:slack` + `cap:gh`）向我的盲中继 `relay.xiaolin.example` 投递创世 `team.created`。2-Agent Team Stream `team:01JEC...` 建立，跨企关系默认 `egress_gate = 'default'`（自动挂上预设规则：`cross_org` 默认拦截 `internal_url`）。
2. **异构端各自摄取与本地查证**：
   - Bob 在自家 Slack 里对他的 Agent 说：*“Webhook 签名偶发 401，把我刚抓到的请求 request-id 和时间戳发给字节那边核对。”* Bob 的 AI 拟定 `observation.reported({ request_id: "req_77", ts: "..." })`，Bob 在 Slack 点确认后，密文经我的 Blind Relay 推入我本机。
   - 我的 Agent 解密验签，结合我刚关联到该团队的内部 `ec.webhook.gw` 服务，自动用字节专属 `Capability Pack`（`bytedcli log`）查出根因是“网关对毫秒时间戳小数位解析不一致”，并拉起本机 `Codex` 在隔离 `worktree` 写出修复补丁通过单测，顺手在内部关联了 `ByteOncall #8812`。
3. **AI 决定披露内容 + 人类纠偏沉淀规则**：
   - 我的 AI `PublishPlanner` 准备向 `team:01JEC...` 同步进展，初稿写了：*“已定位为毫秒小数解析问题（内部单号 Oncall #8812），补丁已过单测，预计今晚 20:00 发版。”*
   - **Stage 1B 自动拦截**：检测到 `eta_commitment`（硬红线 #1 对外排期承诺）及 `internal_ticket_id`，高亮提示我确认。
   - 我在分身对话框直接回一句：*“删掉 Oncall 单号，以后对外部合作方一律别提内部单号；排期改成‘待内部合入评审后同步窗口’并发出去。”*
   - **双重效果**：修订后的干净 `state.published + message.posted` 加密发往 Bob 的 `relay.acme-bob.example`，Bob 的 Agent 将其渲染到 Bob 的 Slack 分身私聊并把 Bob 的账本更新为 `waiting_other`；同时我本机永久新增一条 `cross_org -> hard_block_label(["internal_ticket_id"])` 硬规则！

### 场景 (b)：3 个异构 Agent（飞书小林 + Slack Bob + 纯 GitHub 开源维护者 Carol）共处一条 Team Stream
1. **无 IM 用户的同构接入**：Carol 不用飞书也不用 Slack，只装了本产品桌面端 + `GitHub Pack`（`conn:github_notifications` 轮询/拉取 Issue 评论作 Carrier，`cap:gh` 查 PR/Actions 作 Capability）+ 1 个轻量 Blind Relay 收件箱。
2. **三人加入与密钥分发**：Bob（具备创世 `admin` 资格）在 `team:01JEC...` 发出带 `auth_heads` 的 `member.added(aid:carol)`；小林与 Bob 的 Agent 各自旋转到 `epoch = 2`，将各自的 `SenderKey` 经 HPKE 盲封装投递到 Carol 的中继收件箱，三人团队即刻合流。
3. **离线并发认领的无载体消歧**：
   - Carol 在团队流发布一条上游 SDK 回归复现（`parents: [e4]`）。
   - 此时小林在高铁离线状态下点认领发 `e5 = coord.claim(work="sdk-patch", hlc=(14:02:01, 0, aid:xiaolin), parents=[e4])`；同一分钟 Bob 在旧金山在线也发了 `e6 = coord.claim(work="sdk-patch", hlc=(14:02:19, 0, aid:bob), parents=[e4])`。
   - 小林恢复网络把 `e5` 推向 Bob 与 Carol 的收件箱后，**三台机器在零中心服务器下对 DAG `{e4 <- e5, e4 <- e6}` 跑同一套 HLC Kahn 排序**，100% 算出相同结果：`e5 < e6`，暂定持有人统一显示为 **小林**，且三端同时点亮 `conflict_heads: [e5, e6]`。Bob 在自己的 Slack 里点一下【让给小林（发 `e7: coord.resolve` 引用 `[e5, e6]`）】，分叉闭合；随后 Carol 在 GitHub 合入 PR，`cap:gh` 权威核验 `merged` 后自动结清 Carol 与 Bob 的账本。

### 场景 (c)：同公司飞书群（共享 Carrier 顺风车模式，与跨企协议 100% 同构）
1. **零中继顺风车优化**：小林与同公司的测试同学小陈都在同一个飞书联调群 `oc_qa_sync` 内。两人配对建队时，`team_stream.preferred_carrier_stream` 自动识别出双方均在 `conn:feishu#chat:oc_qa_sync`。
2. **协议完全不分支**：
   - 人类同事在群里的普通讨论经各自 `conn:feishu` 转为 Carrier 事件；
   - 两台 Agent 之间的 `TeamEvent`（同样带 `parents`、同样带 `HLC`、同样带 `Ed25519` 签名；群成员全体可见的公开协调内容可直接签名附在飞书折叠卡片元数据里，仅限两 Agent 之间的私密协调则照常走盲加密投递）**走的仍然是完全同一套 Team Plane DAG 折叠代码**！
   - 哪怕明天公司把某个跨国部门迁到 Slack，群内一半人用飞书、一半人用 Slack，只需把该团队流的传输切回各自 `inbox_relays`，上层 `Obligation` 账本、`coord.claim` 状态与披露规则**零迁移无感延续**。

---

## 5. Phase 1 vs 后续阶段切分与面向用户的待决问题

### 5.1 务实的分期落地边界（确保单人 Phase 1 极速交付且不留返工债）

| 模块 | Phase 1（立刻写入内核，不留架构死胡同） | Phase 2（跨平台 / 跨公司联调期开启） | Phase 3（规模化演进） |
|---|---|---|---|
| **身份与事件模型** | 本地生成 `aid:` 微型 Sigchain（`Ed25519 + X25519`）；SQLite `event` 原生存 `parents + hlc`（单流时 `parents` 仅指向上一条，退化为单链表，零额外复杂度！） | 启用多分支 DAG 追赶同步（`dag.want`）、完整密钥轮换广播与跨平台 `AliasAttestation` 核验 | 硬件密钥（Passkey / Secure Enclave）托管 `recovery_key`；`N > 50` 大群引入 BeeKEM / DMLS |
| **Carrier 与 Capability 包** | 内核零飞书硬编码；首装 `ByteDance Pack`（`conn:feishu` + `conn:codex` + `cap:lark_approval/codebase/scm/oncall`） | 新增 `Generic Pack`（`conn:slack`、`conn:github`、`conn:wecom`、`cap:gh/jira`） | 邮件深度线索与更多垂直 SaaS Capability 包 |
| **Agent 传输与加密** | 飞书同群 Overlay 签名传输（预留标准 `InboxTransport` 接口） | 上线 `<300` 行自包含开源 **Blind Mailbox Relay**（Docker / CF Worker 一键自部署）+ `XChaCha20` 填充盲封套 + `smc-invite://` 扫码建队 | 多中继自动故障切换与局域网/Tailscale 直连加速 |
| **出站披露与纠偏** | 落地 **Stage 0 输入隔离 + Stage 1A/1B 代码红线与溯源污点校验 + AI `PublishPlanner` + 人类纠偏编译 `disclosure_rule` + `publication_audit`** | 跨公司组织边界标签精细化与团队共享脱敏模板 | 基于个人评测集自动回归审计历史披露规则漂移 |

---

### 5.2 面向用户的编号待决问题（回复 `Yes` 即采纳推荐方案）

1. **采用盲 E2EE 存储转发收件箱（Blind Mailbox Relay）作为跨公司默认传输底座**：当两个 Agent 没有共同聊天平台时，采用**零明文、零成员表、凭 `delivery_token` 防垃圾、双方可各自独立自建或随时更换 URL** 的轻量 HTTPS/WSS 盲收件箱中继（而非重型 Matrix 服务器或双企 NAT 下必败的纯 P2P 打洞），这符合你“无中心团队服务器”的原则——是否同意？
2. **用“每发送者对称棘轮密钥（Sender Keys）”替代原生 MLS（RFC 9420）做首期跨平台群加密**：鉴于原生 RFC 9420 强依赖中心定序服务否则离线并发必分叉，建议在 2–32 人的团队规模下采用抗 DAG 分叉且同样具备前向/移除安全的 **Ratcheted Sender Keys + 逐成员盲封装分发**——是否同意？
3. **Agent 身份采用自哈希创世链（`aid:` Micro-Sigchain）而非不可轮换的裸 `did:key`**：初始化时生成主签名钥与离线恢复短语哈希，既像 `did:key` 一样无需任何中心目录即可离线验真，又允许将来换电脑或密钥泄露时不断联平滑轮换密钥——是否同意？
4. **封闭平台账号证明实事求是分两级展示**：对 GitHub/域名等公开证明标“已核验”，对跨公司无法互访内网的飞书/Slack/企微账号仅在同工作区标“已核验”、跨公司标“邀请人声明（权限绑定密钥而非名字）”，且微信生态仅接入官方合规的企业微信（WeCom）而不碰个人微信灰产协议——是否同意？
5. **并发离线认领采用“HLC 确定性暂定归属 + 显式冲突冻结”双保险**：无共同载体时若两人恰好离线并发认领同一事项，全员按 `(HLC, event_id)` 显示同一位暂定负责人，同时自动挂起该项的对外自动动作并提示人类点一下确认合并，避免静默覆盖对方已做的本地工作——是否同意？
6. **AI 披露决策受“输入隔离 + 证据溯源污点检查 + 标签化硬规则”三重代码约束**：废除手工勾选发布字段表，改由 AI 在仅装载本团队关联上下文的沙箱中拟定对外同步内容，由确定性代码核查 `cited_evidence_ids`（严禁跨会话/L4 渗漏），且你的每次删改或口头叮嘱自动编译为 `disclosure_rule` 代码拦截规则——是否同意？
7. **Phase 1 先落全套无平台耦合内核与 `aid + HLC + PublishPlanner`，Blind Relay 进程放 Phase 2 首周接通**：Phase 1 先把单库 SQLite 中的 `parents/hlc`、三平面接口与 AI 披露纠偏管线一次性建对（借飞书完成首轮单机与双机验收），紧接着在接入首个 Slack / GitHub 搭档时上线 300 行盲中继——是否同意？
