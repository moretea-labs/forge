// swift-tools-version: 5.9
import PackageDescription

let package = Package(
  name: "ForgeNative",
  defaultLocalization: "zh-Hans",
  platforms: [.macOS(.v13)],
  products: [
    .executable(name: "ForgeNative", targets: ["ForgeNative"]),
    .library(name: "ForgeLocalization", targets: ["ForgeLocalization"]),
    .library(name: "ForgeExtensionHost", targets: ["ForgeExtensionHost"]),
    .library(name: "ForgeBrowserHost", targets: ["ForgeBrowserHost"]),
  ],
  targets: [
    .target(
      name: "ForgeLocalization",
      resources: [.process("Resources")]
    ),
    .target(name: "ForgeExtensionHost", dependencies: ["ForgeLocalization"]),
    .target(name: "ForgeBrowserHost", dependencies: ["ForgeLocalization"]),
    .executableTarget(
      name: "ForgeNative",
      dependencies: ["ForgeLocalization", "ForgeExtensionHost", "ForgeBrowserHost"]
    ),
    .testTarget(name: "ForgeNativeTests", dependencies: ["ForgeNative", "ForgeLocalization"]),
    .testTarget(name: "ForgeExtensionHostTests", dependencies: ["ForgeExtensionHost"]),
    .testTarget(name: "ForgeBrowserHostTests", dependencies: ["ForgeBrowserHost"]),
  ]
)
