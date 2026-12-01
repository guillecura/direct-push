// swift-tools-version: 6.0
// The Swift client of direct-push (clients/swift): add this repository in Xcode or as
// .package(url: "https://github.com/guillecura/direct-push", from: "1.0.0").
import PackageDescription

let package = Package(
    name: "DirectPush",
    platforms: [.iOS(.v15), .macOS(.v12)],
    products: [
        .library(name: "DirectPush", targets: ["DirectPush"]),
    ],
    targets: [
        .target(name: "DirectPush", path: "clients/swift/Sources/DirectPush"),
        .testTarget(
            name: "DirectPushTests", dependencies: ["DirectPush"], path: "clients/swift/Tests/DirectPushTests",
            resources: [.copy("Fixtures")]
        ),
    ]
)
