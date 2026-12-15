// swift-tools-version: 5.9
import PackageDescription

let package = Package(
  name: "ForgeNative",
  platforms: [.macOS(.v13)],
  products: [
    .executable(name: "ForgeNative", targets: ["ForgeNative"]),
    .library(name: "ForgeExtensionHost", targets: ["ForgeExtensionHost"]),
    .library(name: "ForgeBrowserHost", targets: ["ForgeBrowserHost"]),
  ],
  targets: [
    .target(name: "ForgeExtensionHost"),
    .target(name: "ForgeBrowserHost"),
    .executableTarget(
      name: "ForgeNative", dependencies: ["ForgeExtensionHost", "ForgeBrowserHost"]),
    .testTarget(name: "ForgeNativeTests", dependencies: ["ForgeNative"]),
    .testTarget(name: "ForgeExtensionHostTests", dependencies: ["ForgeExtensionHost"]),
    .testTarget(name: "ForgeBrowserHostTests", dependencies: ["ForgeBrowserHost"]),
  ]
)
