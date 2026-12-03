// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "SpyMac",
    platforms: [
        .macOS(.v14)
    ],
    products: [
        .executable(name: "SpyMac", targets: ["SpyMac"])
    ],
    targets: [
        .executableTarget(
            name: "SpyMac",
            path: "Sources/SpyMac",
            linkerSettings: [
                .linkedFramework("AppKit"),
                .linkedFramework("SwiftUI"),
                .linkedFramework("WebKit"),
                .linkedFramework("Carbon"),
                .linkedFramework("UserNotifications"),
                .linkedFramework("CoreAudio"),
                .linkedFramework("AVFoundation"),
                .linkedFramework("CoreGraphics")
            ]
        )
    ]
)
