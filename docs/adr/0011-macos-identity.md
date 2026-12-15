# 0011 macOS 使用 com.supamec.mac 并迁移偏好设置

已采纳。Phase 1 实施。

新的 bundle ID 为 `com.supamec.mac`。macOS 将偏好设置和系统授权关联到应用身份。已有用户需要保有会话设置，并知道变更身份后在哪里恢复授权。

首次使用新应用域时，`DesktopMigration` 从旧应用域和对应工作区读取 UserDefaults，只填入新域中缺少的键，再记录迁移标记。用户之后更改或删除的偏好在下次启动时保持其选择。新应用在工作台提示用户到系统设置核对麦克风、屏幕录制和辅助功能。用户确认后，应用记录提示状态。系统授权由用户在 macOS 中完成。[迁移实现](../../clients/supamec-mac/Sources/SupaMecClient/DesktopMigration.swift)

工作台、账号会话和样例入口由现在的应用目标承接。旧 `SupaMecCore` 目标和 43177 后端已移除。原生测试在隔离的偏好域验证重复启动与提示状态，桌面启动器测试检查新旧配置选择同一 Core。[原生迁移测试](../../clients/supamec-mac/Tests/SupaMecTests/MigrationAndPathsTests.swift) · [桌面启动器测试](../../core/test/dev-desktop-launcher.test.ts)
