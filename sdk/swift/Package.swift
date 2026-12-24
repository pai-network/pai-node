// swift-tools-version: 5.10
import PackageDescription

let package = Package(
    name: "PaiDevice",
    platforms: [.iOS(.v15), .macOS(.v12)],
    products: [
        .library(name: "PaiDevice", targets: ["PaiDevice"]),
    ],
    dependencies: [
        // libsodium, as a binary framework for Apple's systems. Only its C interface is used.
        .package(url: "https://github.com/jedisct1/swift-sodium.git", from: "0.12.0"),
    ],
    targets: [
        .target(name: "PaiDevice", dependencies: [.product(name: "Clibsodium", package: "swift-sodium")]),
        .testTarget(name: "PaiDeviceTests", dependencies: ["PaiDevice"], resources: [.copy("vectors.json")]),
    ]
)
