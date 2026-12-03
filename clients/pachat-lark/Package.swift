// swift-tools-version: 5.9
import PackageDescription

let package = Package(
  name: "PachatLark",
  platforms: [.macOS(.v13)],
  products: [.executable(name: "PachatLark", targets: ["PachatApp"])],
  targets: [
    .target(name: "PachatClient", resources: [.copy("Resources/fixture.json")]),
    .executableTarget(name: "PachatApp", dependencies: ["PachatClient"]),
    .testTarget(name: "PachatTests", dependencies: ["PachatClient"]),
  ])
