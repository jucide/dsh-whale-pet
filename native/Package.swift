// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "WhalePet",
    platforms: [
        .macOS(.v14)
    ],
    products: [
        .executable(name: "WhalePet", targets: ["WhalePet"])
    ],
    targets: [
        .executableTarget(
            name: "WhalePet",
            path: "Sources/WhalePet",
            linkerSettings: [
                .linkedFramework("AppKit"),
                .linkedFramework("SwiftUI"),
                .linkedFramework("Carbon"),
                .linkedFramework("Network"),
                .linkedFramework("ImageIO"),
                .linkedFramework("ApplicationServices"),
                .linkedFramework("ServiceManagement")
            ]
        )
    ]
)
