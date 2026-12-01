import Capacitor
import UIKit

final class RootViewController: UIViewController {
    static let canvasBackground = UIColor { traitCollection in
        traitCollection.userInterfaceStyle == .dark
            ? UIColor(red: 23.0 / 255.0, green: 25.0 / 255.0, blue: 31.0 / 255.0, alpha: 1.0)
            : UIColor(red: 251.0 / 255.0, green: 251.0 / 255.0, blue: 253.0 / 255.0, alpha: 1.0)
    }

    private let bridgeViewController = CAPBridgeViewController()

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Self.canvasBackground

        addChild(bridgeViewController)
        let bridgeView = bridgeViewController.view!
        bridgeView.backgroundColor = Self.canvasBackground
        bridgeView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(bridgeView)

        NSLayoutConstraint.activate([
            bridgeView.topAnchor.constraint(equalTo: view.topAnchor),
            bridgeView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            bridgeView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            bridgeView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
        ])
        bridgeViewController.didMove(toParent: self)
        if let webView = bridgeViewController.webView {
            webView.backgroundColor = Self.canvasBackground
            webView.underPageBackgroundColor = Self.canvasBackground
            webView.scrollView.backgroundColor = Self.canvasBackground
            webView.scrollView.contentInsetAdjustmentBehavior = .never
        }
        if UIDevice.current.userInterfaceIdiom == .pad {
            NotificationCenter.default.addObserver(
                self,
                selector: #selector(clearWebViewInputAssistantItems),
                name: UIResponder.keyboardWillShowNotification,
                object: nil
            )
        }
    }

    @objc private func clearWebViewInputAssistantItems() {
        guard let webView = bridgeViewController.webView else { return }
        var responders: [UIResponder] = [webView]
        if let contentView = webView.scrollView.subviews.first(where: {
            String(describing: type(of: $0)).hasPrefix("WKContent")
        }) {
            responders.append(contentView)
        }
        for responder in responders {
            let item = responder.inputAssistantItem
            if !item.leadingBarButtonGroups.isEmpty {
                item.leadingBarButtonGroups = []
            }
            if !item.trailingBarButtonGroups.isEmpty {
                item.trailingBarButtonGroups = []
            }
        }
    }

    override var childForStatusBarStyle: UIViewController? {
        bridgeViewController
    }

    override var childForStatusBarHidden: UIViewController? {
        bridgeViewController
    }

    override var supportedInterfaceOrientations: UIInterfaceOrientationMask {
        bridgeViewController.supportedInterfaceOrientations
    }
}

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }

        let window = UIWindow(windowScene: windowScene)
        window.backgroundColor = RootViewController.canvasBackground
        window.rootViewController = RootViewController()
        window.makeKeyAndVisible()
        self.window = window

        SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        SceneDelegateProxy.shared.scene(scene, openURLContexts: URLContexts)
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        SceneDelegateProxy.shared.scene(scene, continue: userActivity)
    }
}
