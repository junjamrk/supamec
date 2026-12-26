# 目录应用的打包与签名

当前客户端只运行 `supamec.app.v2` 目录应用。以 [stock-desk](../apps/stock-desk/) 为例，`app.json` 声明页面、动作和权限，`ui/` 保存页面，`worker/index.mjs` 提供可选的后台工作进程。目录规则与可用的 SDK 见[应用开发指南](../core/extensions/app-scaffold.ts)和[清单校验](../core/extensions/directory-app-manifest.ts)。

## 本机验证

用 Node 24，在已执行 `npm ci` 的仓库根目录运行。示例创建一次性测试密钥，不安装应用，也不修改内置目录。

```sh
set -e
tool=scripts/app-distribution.mjs
work="$(mktemp -d)"
node "$tool" lint apps/stock-desk
node "$tool" keygen "$work/example"
node "$tool" export-pkg apps/stock-desk "$work/example.key" "$work/stock-desk.supamecpkg"
node "$tool" verify-pkg "$work/stock-desk.supamecpkg" "$work/example.pub"
node "$tool" verify-registry apps/registry/registry.json apps/registry/publisher.pub
```

- `lint` 的 `passed` 应为 `true`。导出和验证结果中的 `id`、`version`、`publisherKeyId` 和 `snapshotSha256` 应一致。
- 用指定公钥验证时，`trustedByPinnedKey` 应为 `true`。向别人分发前，通过独立可信的渠道核对发布者公钥。发布时只提供包与公钥，私钥由发布者保管。试完后可删除这次创建的临时目录。
- `verify-registry` 检查[内置目录](../apps/registry/registry.json)的签名。目录协议为 `supamec.registry.v1`，应用包协议为 `supamec.pkg.v2`，两者独立版本化。

## 从目录安装

1. 使用 `node scripts/app-distribution.mjs sign-registry <unsigned-registry.json> <publisher.key> <registry.json>` 签署准备好的目录。分发前用同一发布者的公钥验证。`refresh-registry` 会重写目录和公钥，省略私钥会产生一次性密钥对。已有发布者应保留原密钥。
2. 所有者在「市场」中核对发布者、权限和应用内容。Core 比较获批的快照摘要与实际内容，绑定应用标识与发布者。内容已变化时需重新审阅。见[安装逻辑](../core/extensions/directory-app-installer.ts)。
3. 应用动作由 Core 检查授权并保存收据。更新权限、改动文件和卸载时的效果见[真机验证清单](VERIFICATION.md)。卸载时可选择保留应用数据，动作记录仍保留。

用 `npm run core:test -- core/test/app-default-install.test.ts core/test/app-actions-model.test.ts` 验证安装、隔离、授权和订单恢复。
