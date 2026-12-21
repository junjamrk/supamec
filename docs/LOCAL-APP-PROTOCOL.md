# 本地应用事件协议 v1

在[应用市场](APP-MARKET.md)安装并启用一份 `supamec.scenario.v1` 清单。独立生产者可以用任意语言向本机 Core 提交一条 `observation.v1`，再凭业务对象和修订号查询同一条记录。无需 IM、Node SDK、数据库路径或所有者凭据。安装清单不会下载、启动或托管生产者程序。

```text
独立生产者 → 本机 publish → SQLite 事务提交 → 持久化回执
                                ↓
                         既有 ObservationRunner
                                ↓
独立生产者 → 本机 receipt → 当前状态、清单版本、证据编号
```

## 授权与试跑

先用所有者客户端调用 `GET /api/apps`，核对应用处于 `active`，使用 **installedDigest**。目录中的候选版本可能已经变化。仅所有者可以调用 `POST /api/apps/{id}/producer`，请求体为 `{"digest":"<installedDigest>"}`。每次签发均轮换旧令牌，响应中的 `token` 仅返回一次。Core 仅保存令牌摘要。列表显示 `producerEnabled`。同一接口提交 `{"digest":"<installedDigest>","revoke":true}` 可单独撤销，已入库任务仍按原计划处理。

下面使用已安装的 [ci-triage](../apps/catalog/ci-triage.json)。在可信 Bash 会话中设置本机端口 `PORT` 和已审核的 `INSTALLED_DIGEST`，用未导出的变量接收所有者令牌。请关闭 shell 调试输出。

```bash
read -rs -p "Owner token " owner_token
producer_token=$(printf 'x-mec-token: %s\n' "$owner_token" |
  curl --noproxy '*' -fsS -H @- -H 'content-type: application/json' \
    -d "{\"digest\":\"$INSTALLED_DIGEST\"}" "http://127.0.0.1:$PORT/api/apps/ci-triage/producer" |
  python3 -c 'import json, sys; print(json.load(sys.stdin)["token"])')
unset owner_token
```

仓库内的[示例](../examples/local-app/producer.py)只用 Python 3 标准库。下列命令会提交一条真实的本机测试记录，可能消耗已配置的模型配额。只想验证协议时，直接运行文末的隔离测试。

```bash
SUPAMEC_PRODUCER_TOKEN="$producer_token" python3 examples/local-app/producer.py \
  --port "$PORT" --app ci-triage publish examples/local-app/signal.json
SUPAMEC_PRODUCER_TOKEN="$producer_token" python3 examples/local-app/producer.py \
  --port "$PORT" --app ci-triage receipt examples/local-app/signal.json
unset producer_token
```

生产部署时只向独立程序提供本应用生产者令牌。程序应在受限账户或沙箱中运行，隔离 Core 状态目录、凭据、其他程序环境和文件。接口授权无法隔离共享同一系统账户的任意原生代码。避免在命令参数、日志、代理或公开文件中传递凭据。不要向生产者开放 JSONL 写权限，除非同时信任它使用该独立入口。撤销 API 令牌不会改变文件系统权限。

## 请求和回执

仅支持本机回环连接。使用 `POST`、`Content-Type: application/json` 和 `X-Mec-Producer` 请求头。生产者凭据只允许以下两个操作。没有列表查询、审批、验收、指定执行器或读取模型输出的权限。

**发布**　`/api/app-events/{id}/publish`

```json
{
  "protocol": "supamec.events.v1",
  "signal": {
    "subject": "repo-a",
    "revision": "build-52/attempt-1",
    "observedAt": "2026-01-15T08:00:00.000Z",
    "title": "CI 单元测试",
    "fields": {"failed": true, "category": "flaky"}
  }
}
```

**查询**　`/api/app-events/{id}/receipt`

```json
{"protocol":"supamec.events.v1","subject":"repo-a","revision":"build-52/attempt-1"}
```

**两个操作使用同一回执格式**。HTTP 200 时 `persisted:true` 表示该事件已在本机事务中提交。以下七个字段为完整返回内容。

| 字段 | 说明 |
| --- | --- |
| `protocol` | 固定为 `supamec.events.v1`，未知协议拒绝 |
| `persisted` | 固定为 `true`，独立于执行结果 |
| `eventId` | 宿主生成的不透明事件编号，重发保持一致 |
| `version`、`digest` | 当前批准清单版本及 SHA-256 摘要，区别于生产者的业务修订号 |
| `status` | `baseline` 表示仅归档，`pending`、`running` 表示待处理或处理中，`completed` 表示处理完成，`failed`、`revoked` 表示失败或撤销，`verified`、`rejected` 表示独立验收结论 |
| `evidenceId` | 有独立反馈时，取事件编号、证据引用及证据版本组成的 JSON 数组的 SHA-256，否则为 `null`。不传证据正文、原始引用、专家输出、错误详情或决策上下文 |

`completed` 可能包含按条件跳过的专家。生产者无法通过提交 `fields` 改写状态。需要验收时，由所有者或获准的可信宿主另行回读。证据摘要用于关联记录，不能单独证明证据真实可靠。

## 修订、重试与旧入口

- 用稳定的上游对象和业务版本构造 `subject` 和 `revision`。先原子保存完整事件文件，再投递。断线后保留原文件，重试沿用原时间戳与内容。示例最多发起四次请求，在传输错误、408、429 或服务端错误后按 0.25、0.5、1 秒退避。进程重启可继续提交同一文件。
- 相同所有者、来源、安装、对象和修订号只创建一条记录。时间转 UTC 毫秒，字段按键排序。重复发布返回已有状态，不重启失败任务。修正原始内容必须使用新业务修订号。响应丢失时可先查询，也可原样重发。交付去重不保证外部系统副作用恰好执行一次。
- HTTP 400 表示请求格式错误或观测时间晚于宿主时间，403 表示授权或来源不合法，404 表示该授权下找不到对应记录或操作，409 表示修订内容冲突或修订已被其他清单版本占用。413 表示超出请求 64 KiB 或规范化单条观测 16 KiB 的限制，415 表示媒体类型错误。最多 64 个平铺字段，字段名不能包含首尾空白或使用 `__proto__`，精确的大整数请用字符串表示。
- 令牌跨正常重启有效。停用、卸载、更新已批准版本都会移除令牌，重新启用后须重新签发。清单更新保留安装身份，旧事件无法跨版本查询或重放。卸载后重装会使用新身份。轮换令牌不删除当前授权的历史。
- [原 JSONL](APP-MARKET.md) 仍执行首次基线和增量扫描。HTTP 发布成功入库后异步唤醒同一个执行队列，无须等待轮询或模型完成。允许补送早于扫描窗口的记录，不推进文件检查点。两条入口共享去重和历史。若先经 JSONL 建立基线，同修订 HTTP 重发也只会得到 `baseline`。队列已占用时按序处理，配额与延迟重试时间仍然生效。

## 可执行契约

用 Node 24 和项目锁定依赖，从仓库根目录按需导出 JSON Schema Draft 7。独立程序只需读取导出的文件。清单直接由当前宿主定义生成，包含可选的 `workflow.capability`、`assistants[].route` 和 `learning.autoBatchSize`。跨字段依赖、时间、字节预算和工作流权限仍以宿主校验为准。

```sh
node examples/local-app/schema.mjs manifest
node examples/local-app/schema.mjs publish
node examples/local-app/schema.mjs receipt
node examples/local-app/schema.mjs response
HOME="$(mktemp -d)" node --test core/test/local-app-protocol.test.ts
```

[契约测试](../core/test/local-app-protocol.test.ts)使用临时数据库和本地模型夹具。真实 Python 子进程通过回环网络发布，代理在第一次数据库提交后断开响应。测试核验原样重发、单次归档、跨重启处理、独立验收、越权拒绝、令牌轮换、升级与重新安装。禁用回环套接字的环境会明确跳过跨进程用例。
