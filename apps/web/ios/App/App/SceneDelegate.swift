import DeskFleetBridge
import UIKit

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    func scene(
        _ scene: UIScene,
        willConnectTo session: UISceneSession,
        options connectionOptions: UIScene.ConnectionOptions
    ) {
        if let info = connectionOptions.userActivities.first(where: { $0.activityType == DeskFleetBridge.openSessionActivityType })?.userInfo as? [String: String] {
            session.userInfo = info
        }
    }
}
