// swift-tools-version: 5.9
import PackageDescription
let package = Package(
    name: "ForgeNative",
    platforms: [.macOS(.v13)],
    products: [
        .executable(name: "ForgeNative", targets: ["ForgeNative"]),
        .library(name: "ForgeExtensionHost", targets: ["ForgeExtensionHost"])
    ],
    targets: [
        .target(name: "ForgeExtensionHost"),
        .executableTarget(name: "ForgeNative", dependencies: ["ForgeExtensionHost"], resources: [.copy("Resources/Tabler")]),
        .testTarget(name: "ForgeNativeTests", dependencies: ["ForgeNative"]),
        .testTarget(name: "ForgeExtensionHostTests", dependencies: ["ForgeExtensionHost"])
    ]
)
