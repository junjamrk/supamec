// swift-tools-version: 5.9
import PackageDescription

let package = Package(
  name: "SupaMecMac",
  platforms: [.macOS(.v13)],
  products: [
    .library(name: "SupaMecClient", type: .static, targets: ["SupaMecClient"]),
    .executable(name: "SupaMecMac", targets: ["SupaMecApp"]),
    .executable(name: "SupaMecCore", targets: ["SupaMecCore"]),
  ],
  targets: [
    .target(
      name: "SupaMecClient",
      resources: [
        .copy("Resources/fixture.json"),
        .copy("Resources/figtree.ttf"),
        .copy("Resources/Figtree-LICENSE.txt"),
        .copy("Resources/sprites"),
      ]
    ),
    .executableTarget(name: "SupaMecApp", dependencies: ["SupaMecClient"]),
    .executableTarget(name: "SupaMecCore", dependencies: ["SupaMecClient"]),
    .testTarget(name: "SupaMecTests", dependencies: ["SupaMecClient"]),
  ]
)
