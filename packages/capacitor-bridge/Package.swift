// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "DeskfleetCapacitorBridge",
    platforms: [.iOS(.v16)],
    products: [
        .library(
            name: "DeskfleetCapacitorBridge",
            targets: ["DeskFleetBridge"]
        )
    ],
    dependencies: [
        // Cap sync rewrites this for the apps/web/node_modules/@deskfleet/capacitor-bridge
        // symlink CapApp-SPM consumes; keep the path relative to that symlink entry.
        .package(name: "capacitor-ios", path: "../../@capacitor/ios"),
        .package(url: "https://github.com/firebase/firebase-ios-sdk.git", exact: "13.3.0")
    ],
    targets: [
        .binaryTarget(
            name: "DeskfleetDesktopViewerFFI",
            path: "ios/Frameworks/DeskfleetDesktopViewerFFI.xcframework"
        ),
        .target(
            name: "DeskFleetBridge",
            dependencies: [
                .product(name: "Capacitor", package: "capacitor-ios"),
                .product(name: "FirebaseAnalytics", package: "firebase-ios-sdk"),
                "DeskfleetDesktopViewerFFI"
            ],
            path: "ios/Sources/DeskFleetBridge",
            resources: [.process("PrivacyInfo.xcprivacy")],
            linkerSettings: [
                .linkedFramework("AVFAudio"),
                .linkedFramework("AVFoundation"),
                .linkedFramework("AudioToolbox"),
                .linkedFramework("AuthenticationServices"),
                .linkedFramework("CoreAudio"),
                .linkedFramework("CoreFoundation"),
                .linkedFramework("CoreGraphics"),
                .linkedFramework("CoreText"),
                .linkedFramework("CoreMedia"),
                .linkedFramework("CoreVideo"),
                .linkedFramework("Foundation"),
                .linkedFramework("GameController"),
                .linkedFramework("IOSurface"),
                .linkedFramework("ImageIO"),
                .linkedFramework("Metal"),
                .linkedFramework("QuartzCore"),
                .linkedFramework("ReplayKit"),
                .linkedFramework("SafariServices"),
                .linkedFramework("Security"),
                .linkedFramework("Speech"),
                .linkedFramework("SystemConfiguration"),
                .linkedFramework("UIKit"),
                .linkedFramework("VideoToolbox"),
                .linkedFramework("WebKit"),
                .linkedLibrary("c++"),
                .linkedLibrary("resolv")
            ]
        )
    ]
)
