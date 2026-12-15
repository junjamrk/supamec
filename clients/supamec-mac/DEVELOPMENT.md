# 开发 SupaMec Mac 客户端

正式应用入口位于 [SupaMecApp](Sources/SupaMecApp/)，窗口、账号与收件组件使用 [SupaMecClient](Sources/SupaMecClient/) 访问 Core。SwiftPM 产物名为 `SupaMecMac`，正式 bundle 标识为 `com.supamec.mac`。客户端部署目标为 macOS 13。使用带 macOS SDK 和 Swift Testing 的工具链，在仓库根目录执行下列命令。

## 构建并检查随包样例

```sh
npm run app:swift-build
npm run app:test
npm run app:build
./dist/SupaMec.app/Contents/MacOS/SupaMecMac --check-fixture
```

最后一条命令从应用资源读取合成会话，在终端打印数量并退出。使用 `--fixture` 可以打开样例窗口。需要 release 构建时运行 `npm run app:build:release`。打包脚本从当前 SwiftPM 产物生成应用并执行本地签名。

## 连接 Core 调试

运行 `npm run dev:desktop`，启动器会把回环地址和 `MEC_CORE_TOKEN` 传给桌面应用。若调试中的 Core 使用自定义状态目录和端口，将相同的 `--state-dir` 和 `--port` 传给启动器。独立启动正式可执行文件时，传 `--core <回环地址>` 或提供 `MEC_CORE_URL`，同时提供该实例的令牌。

偏好迁移和一次性权限提示位于 [DesktopMigration.swift](Sources/SupaMecClient/DesktopMigration.swift)。在隔离的偏好域中验证迁移，并用 `--check-fixture` 检查打包后的产物。要测试对真实 Core 的收件或权限变更，使用专门的测试实例。

## 生成 gallery 构建

```sh
gallery_dir=$(mktemp -d)
bash clients/supamec-mac/scripts/build-app.sh --debug --gallery --out "$gallery_dir"
```

gallery 复用工作台视图，将启动入口换成 [host/](host/) 中的场景驱动，bundle 标识为 `com.supamec.mac.gallery`。将生成的 `SupaMec.app/Contents/MacOS/SupaMecMac` 提供给需要操作原生窗口的测试。日常使用和视觉规范分别见[用户指南](../../docs/USER-GUIDE.md)和[设计规范](../../DESIGN.md)。
