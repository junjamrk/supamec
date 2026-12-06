// swift-tools-version: 5.9
import PackageDescription

let package = Package(
  name: "PachatLark",
  platforms: [.macOS(.v13)],
  products: [
    .library(name: "PachatClient", type: .static, targets: ["PachatClient"]),
    .executable(name: "PachatLark", targets: ["PachatApp"]),
    .executable(name: "PachatCore", targets: ["PachatCore"]),
  ],
  targets: [
    .target(
      name: "PachatClient",
      resources: [
        .copy("Resources/fixture.json"),
        .copy("Resources/figtree.ttf"),
        .copy("Resources/Figtree-LICENSE.txt"),
        .copy("Resources/sprites"),
      ]
    ),
    .executableTarget(name: "PachatApp", dependencies: ["PachatClient"]),
    .executableTarget(name: "PachatCore", dependencies: ["PachatClient"]),
    .testTarget(name: "PachatTests", dependencies: ["PachatClient"]),
  ]
)
