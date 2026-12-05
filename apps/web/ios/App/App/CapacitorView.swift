import SwiftUI

/// Hosts the DeskFleet root bridge controller (canvas chrome + CAPBridgeViewController).
struct CapacitorView: UIViewControllerRepresentable {
    func makeUIViewController(context: Context) -> RootViewController {
        RootViewController()
    }

    func updateUIViewController(_ uiViewController: RootViewController, context: Context) {}
}
