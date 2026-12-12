// swift-tools-version: 5.9
import PackageDescription

// Plugin propio de Mezquita PDF. «npx cap sync ios» lo añade solo a CapApp-SPM
// (el nombre del paquete tiene que ser «EscanerDocumentos», derivado de «escaner-documentos»).
let package = Package(
    name: "EscanerDocumentos",
    platforms: [.iOS(.v15)],
    products: [
        .library(
            name: "EscanerDocumentos",
            targets: ["EscanerDocumentosPlugin"])
    ],
    dependencies: [
        .package(url: "https://github.com/ionic-team/capacitor-swift-pm.git", from: "8.0.0")
    ],
    targets: [
        .target(
            name: "EscanerDocumentosPlugin",
            dependencies: [
                .product(name: "Capacitor", package: "capacitor-swift-pm"),
                .product(name: "Cordova", package: "capacitor-swift-pm")
            ],
            path: "ios/Sources/EscanerDocumentosPlugin")
    ]
)
