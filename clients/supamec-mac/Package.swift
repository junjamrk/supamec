// swift-tools-version: 5.9
import PackageDescription

let package = Package(
  name: "SupaMecMac",
  platforms: [.macOS(.v13)],
  products: [
    .library(name: "SupaMecClient", type: .static, targets: ["SupaMecClient"]),
    .executable(name: "SupaMecMac", targets: ["SupaMecApp"]),
    .executable(name: "supamec-computer-use", targets: ["SupaMecComputerUse"]),
    .executable(name: "supamec-provider-keychain", targets: ["SupaMecProviderKeychain"]),
  ],
  targets: [
    .target(name: "SupaMecAPI"),
    .target(
      name: "SupaMecClient",
      dependencies: ["SupaMecAPI"],
      resources: [
        .copy("Resources/fixture.json"),
        .copy("Resources/SessionResources.json"),
        .copy("Resources/figtree.ttf"),
        .copy("Resources/Figtree-LICENSE.txt"),
        .copy("Resources/sprites"),
      ]
    ),
    .executableTarget(name: "SupaMecApp", dependencies: ["SupaMecClient", "SupaMecAPI"]),
    .executableTarget(name: "SupaMecComputerUse"),
    .executableTarget(name: "SupaMecProviderKeychain"),
    .testTarget(name: "SupaMecTests", dependencies: ["SupaMecClient", "SupaMecAPI"]),
  ]
)
