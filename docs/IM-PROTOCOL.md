# 可选的 IM 账号与跨端事项

默认安装可以直接处理本地文件和代码。启动无需 IM 账号。未安装的来源不会探测账号、启动命令行工具或载入 IM 客户端。

## 本人来源

打开「设置与市场 → 市场」，找到来源并选「安装」。按页面提示完成授权。已连接的账号列在「来源」页。安装后，工作区会显示对应的私聊和群聊，GitHub 单独显示评审会话。用本机所有者身份操作。断开会停用发送、等待已开始的投递、清除凭证和仅由该账号提供的归档，不可撤销。中断后重新启动 Core 将继续清理。

- `GET /api/sources` 返回能力、风险、连接状态、账号和有效写权限。`POST /api/sources/{sourceId}/install` 接收空对象或当前登录步骤的表单。`POST /api/sources/{sourceId}/disconnect` 断开账号。本机密钥库存储凭证。
- 在开启写入的宿主上，按会话等级处理回复。确认会带上收件人、草稿版本、当前授权和受众。换账号、断开重连或受众变化后需要重新生成草稿。只有回读到对应消息才显示送达。超时后先核对原会话，避免重发。`--observe-only` 禁止写入。
- `dingtalk.dws` 选择组织已授权的本人身份，按 `corpId:userId` 填写配置。`feishu.cli` 使用官方命令行已登录的配置。`feishu.larkagentx` 使用独立的网页桥，存在账号风险。两个飞书入口分别安装。
- 微信、企业微信使用[本机来源接口](LOCAL-IM-SOURCES.md)。同账号、同房间且消息标识完全一致的读取来源共用一份会话。多个已授权发送端同时可用时，优先选风险较低者。身份不确定时停止发送。桌面端必须有对应的读取端。
- `github.user` 以只读方式连接。已有命令行凭证时可以留空令牌栏。

## 单独配置的扩展

以下配置适用于宿主明确管理的扩展和受限的机器人接入。一个归档标识只能挂载一次。

1. 在桌面端的场景包列表启用所需扩展，或编辑 `~/.mec/config.json`，在已有的 `packs.enabled` 数组中加入扩展 ID。指定了 `--state-dir` 或 `--config` 时，以该位置为准。数组是完整清单，直接复制只含一个扩展的配置会省略其他默认包。
2. 在 `connectors` 下指定账号或安装实例。只开启扩展不会自动选择账号。`--live` 不会替你选择账号，`--observe-only` 禁止写入，已配置的读取仍会运行。修改配置后重启 Core。
3. 在桌面端停用扩展并重启 Core。也可用所有者身份请求 `POST /api/packs/<id>/disable` 或 `POST /api/packs/<id>/enable`。若返回 HTTP 202 和 `restartRequired: true`，当前进程仍维持原状态。重启后查询 `GET /api/packs` 核对实际启用项和可用项，启动日志中的 `connectors` 可用于核对装配的账号。装配成功不代表上游账号已登录或可读写。

持久开关按当前用户和数据库保存，优先于配置文件中的包清单。在初始化连接器前读取这些选择。没有持久选择时，显式清单（包括空数组）生效。没有清单时，兼容已有的明确账号配置，例如 `connectors.feishu.larkx.account` 或 `connectors.im-ingress.dingtalk`。要只停用账号并保留扩展，可设 `connectors.<扩展 ID>.enabled` 为 `false`。

旧版初始化向导可能仅因检测到 `lark-cli` 就将 `feishu` 写入清单。检测记录仍在、未指定飞书账号且没有用户选择时，Core 会保留原文件，暂停该扩展并给出启动提示。需要继续使用时，请明确配置账号并重启。重新执行 `npm run core:init` 会保留已有清单和连接器配置。

## 飞书

个人账号通过 [LarkAgentX](https://github.com/cv-cat/LarkAgentX)（`larkx`）读取全部会话和实时推送。SupaMec 不附带也不复制 LarkAgentX，只附带调用它的桥接脚本，由你自行安装并登录：

```sh
git clone https://github.com/cv-cat/LarkAgentX.git && cd LarkAgentX
python3 -m venv .venv && .venv/bin/pip install -e .
.venv/bin/lark auth qr        # 用飞书 App 扫码，凭证写入 ~/.larkx
```

LarkAgentX 走飞书网页端的非公开协议，没有开源许可证，作者声明仅供学习研究。使用它可能违反飞书的服务条款，账号存在被风控或封禁的风险，企业租户的账号归属雇主，请先确认可以接受。桥接只读取会话列表、按位置拉取历史并接收推送，不会标记已读或添加表情回应。来源市场按实际的本人授权、写入能力和会话等级决定能否发送，所有投递通过外发闸门。不愿承担上述风险时，改用下文的官方 CLI。

以下示例保留默认四个包，并只读取一个明确配置的个人账号与会话。`python` 填安装了 LarkAgentX 的解释器（例如上面的 `.venv/bin/python`），`home` 填 LarkAgentX 的数据目录（默认 `~/.larkx`），默认账号写 `"default"`，其他账号写 `lark` 创建的账号 ID。示例标识和路径需要替换成本机已授权账号的设置。

```json
{
  "profile": "full",
  "observeOnly": true,
  "packs": { "enabled": ["coding", "research", "github", "voice", "feishu"] },
  "connectors": {
    "feishu": {
      "larkx": {
        "enabled": true, "account": "work",
        "home": "/absolute/path/to/account-home", "python": "/absolute/path/to/python3",
        "region": "feishu", "userId": "123456", "roomIds": ["789012"]
      },
      "cli": { "enabled": false }
    }
  }
}
```

如需单独使用已登录的官方 CLI，可改为 `"cli": {"enabled": true, "profile": "work"}`，移除或停用 `larkx`。两条连接独立选择，开启一个不会搜索或启用另一个。仅配置审批项目的个人宿主继续独立读取审批，不会附带开启聊天订阅。

## Slack 与 Telegram

两者以本人账号同步可见会话，默认补录最近 90 天并接收实时推送。Slack 的用户令牌必须有 `chat:write` 才能发言。Telegram 来源由宿主提供可选的 `@mtcute/node`，旧会话凭证需要重新授权。两者通过同一个外发闸门发送文字并回读核对。

| 连接器 | 登录方式 | 接收 | 外发 |
| --- | --- | --- | --- |
| slack | 用应用内的预填清单在你的工作区创建私有 Slack 应用（Socket Mode），填入 `xapp-` 应用令牌和 `xoxp-` 用户令牌。工作区管理员可能需要批准 | 频道、私有频道、群私信和私信，含线程回复、编辑和删除；附件只记元数据 | [chat.postMessage](https://docs.slack.dev/reference/methods/chat.postMessage/) 后回读核对 |
| telegram | 在 [my.telegram.org](https://my.telegram.org) 取得 API ID 与 API Hash，再用手机号、验证码和两步验证密码登录 MTProto 会话 | 私聊、群组、超级群组和论坛话题；广播频道默认跳过 | 发送后回读核对 |

`excludeConversations`（Slack）和 `excludePeers`（Telegram）中的会话从不读取或归档。

## 钉钉与微信机器人安装实例

在 `full` 守护进程中启用 `im-ingress`，并在 `connectors.im-ingress` 下声明安装实例。下面的例子只允许读取，所有标识、文件路径和环境变量名均为示例。

```json
{
  "profile": "full",
  "observeOnly": true,
  "capabilities": { "write": false },
  "packs": { "enabled": ["im-ingress"] },
  "connectors": {
    "im-ingress": {
      "dingtalk": [
        {
          "tenant": "corp1", "accountId": "robot1",
          "live": { "credentialEnv": "MEC_IM_DINGTALK_PRIMARY" },
          "rooms": [{ "id": "cid1", "kind": "group" }]
        },
        {
          "tenant": "corp2", "accountId": "robot2",
          "journalPath": "/absolute/path/verified.jsonl",
          "rooms": [{ "id": "cid2", "kind": "group" }]
        }
      ],
      "wechat": [
        {
          "tenant": "private", "accountId": "bot1",
          "live": { "credentialEnv": "MEC_IM_WECHAT_PERSONAL" },
          "rooms": [{ "id": "user1", "kind": "dm" }]
        }
      ]
    }
  }
}
```

每个平台可使用数组，也可沿用单个对象。数组中的每个实例按平台、租户和账号摘要生成稳定的连接器名称，顺序不影响身份。旧的单对象配置保留 `im-平台名`。由单对象迁入数组会改变连接器名并重新建立基线。配置变更后重启守护进程。不要为同一机器人启动多个消费进程。

## 在线来源

只有受信任的宿主显式启用 `liveCliMode` 才能建立在线连接。每个账号使用独立的环境变量引用，密钥由部署环境提供，禁止写入配置、记录文件及测试。凭证缺失或与运行中授权不匹配时停止处理。调用连接器的 `revoke()` 会中止未完成的网络操作。永久撤销还需从配置中移除该安装并在上游吊销凭证。

| 平台 | 账号、租户与凭证引用 | 接收边界 | 外发与证据 |
| --- | --- | --- | --- |
| dingtalk | 机器人应用 clientId、企业 Corp ID、`MEC_IM_DINGTALK_*` clientSecret | [Stream](https://github.com/open-dingtalk/dingtalk-stream-sdk-python/blob/main/dingtalk_stream/stream.py) 订阅机器人回调。只接收同企业文本，逐条处理后确认，无远端历史补录 | 只允许向近期收到回调的原房间使用仍有效的[会话回复地址](https://github.com/open-dingtalk/dingtalk-stream-sdk-python/blob/main/dingtalk_stream/chatbot.py)，只记受理 |
| wechat | iLink bot ID、本地隔离域、`MEC_IM_WECHAT_*` 绑定令牌 | [iLink 协议](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md) 在官方默认端点轮询，仅接收发给当前账号的单条私聊文本 | 使用当前进程收到的对应私聊上下文回复，只记受理 |

在线支持范围是普通文本。登录、换取凭证、附件、编辑和群成员同步未包含在本协议中。队列型来源保留平台原始时间，可接收延迟记录。iLink 游标及两个平台的回复上下文只驻留在进程中，重启后历史可用性取决于平台，回复需重新获得上下文。轮询源首轮只建立基线，钉钉实时流无初始历史。

## 本地回放

每行是受信任网关已经验签的 JSON 对象。每个安装独占一个不超过 16 MiB 的普通文件。使用绝对路径，拒绝符号链接。不得将未鉴权的公网请求直接写入文件。

```json
{"platform":"dingtalk","tenant":"corp2","accountId":"robot2","payload":{"robotCode":"robot2","chatbotCorpId":"corp2","senderCorpId":"corp2","senderId":"U1","conversationId":"cid2","conversationType":"2","msgtype":"text","msgId":"m1","createAt":1800000000123,"text":{"content":"请确认会议时间"}}}
```

钉钉 payload 为 Stream 回调中的 data 对象，微信为 iLink 单条消息。iLink 的大整数消息 ID 可以使用十进制字符串。回放没有发送能力。遇到跨租户、跨账号、同一文件内同 ID 不同内容或错误房间类型时拒绝该页，只报告行号。

## 机器人接入的身份与逐笔审批

会话和消息的 Ref 使用平台及租户作为命名空间，nativeId 分别是账号与房间、账号与房间与消息 ID 的 JSON 数组。参与者 Ref 保留上游原始 ID。PeopleIndex 的 accountId 为 `connector.me().owner` 返回的本次安装 Ref，区别于配置中的原生 accountId。关联必须由用户确认，撤回使用 `revokeIdentity`。同名、相同裸 ID 或相似标题不能证明同一人。消息默认进入私有档案，发送者为外部不可信主体。

在线发送必须同时满足五项条件。

1. 宿主允许写入，关闭只读模式。
2. 对指定在线账号的具体房间显式设置 `allowSend: true`。
3. 草稿进入 OutboundGate，绑定用户、目标、受众、版本和安装授权。只支持普通 send 文本，不支持提及、改写、编辑或任意 webhook。
4. 用户逐笔确认并确认命中的红线。自动策略不能调用该发送通道，原始连接器 write 也拒绝直接发送。
5. 发送前再次核对安装、房间和凭证。凭证或房间授权变化后需要新草稿。

写入前落库，重放同一审批按幂等键去重。只有独立读回且匹配才能标记 confirmed。超时、验证码据不一致或只有 provider_accepted 时状态为 unknown，不自动重发。进程重启后缺失回读线索的发送保持未确认，需要人工核实。已被平台接受的消息不能通过本地撤权撤回。

## 同一事项与会议改期

受信任宿主提供 `authorizeSharedMatter`，对每条来源独立核对用户确认、当前账号可见性、授权版本、责任 ID 和修订。若各端原生租户不同，两端授权必须明确指向同一个业务实体的 businessTenant。读取 `engine.sharedBusinessMatter(leftLoopId, rightLoopId)` 时会重新核对私聊存档、两人名单、普通敏感度、当前身份关联、信号与业务证据。回传只含责任 ID 和版本，不会拼接聊天记录或授予发信权限。

`engine.meetingReschedules().review(request)` 接受 leftLoopId、rightLoopId、calendar、startIso 和 endIso。业务责任类型须为 calendar.event，私有证据中须包含 title、etag 两个文本字段和 start、end 两个毫秒时间字段。部署 personal-ops 的本地日历写入器后，用户核对改期详情并以自己的身份和本次摘要调用 `approve(gate, request, {confirmedBy, digest})`。只允许改动同一已配置回环 CalDAV 集合中由本应用创建的单次个人预留，不支持带参与人、重复规则或未知字段的事件。写前核对旧时段和强 ETag，使用 If-Match，读回同一个 UID、新时段与新版本后再次核对授权，原子关闭两条关联任务。日历账号授权和独立业务校验由宿主提供。没有默认开启的跨端合并，也不会自动通知他人。

## 验证

在仓库根目录使用 Node 24。常规测试使用模拟平台响应、隔离 SQLite 和本机临时 HTTP 服务，不连接真实 IM。

```sh
node --test core/test/optional-messaging.test.ts core/test/im-ingress.test.ts core/test/im-live.test.ts core/test/person-identity.test.ts core/test/shared-matter.test.ts
```

使用现有的隔离服务辅助程序和已安装的本机 Radicale 可运行真实 CalDAV 读写。该命令在随机回环端口启动独立服务，使用新的临时目录，退出时停止服务并清理。需要 core/test/radicale-server.mjs 中 RADICALE_BIN 指向可执行程序。

```sh
MEC_TEST_RADICALE=1 node --test core/test/shared-matter.test.ts
```

以上测试不验证平台生产账号的实际授权、限流、VPN、消息送达或人工验收。
