import Foundation

public func isLoopbackWebURL(_ url: URL) -> Bool {
    guard let scheme = url.scheme?.lowercased(),
          scheme == "http" || scheme == "https",
          url.user == nil,
          url.password == nil,
          let host = url.host?.lowercased(),
          host == "127.0.0.1" || host == "localhost" || host == "::1" || host == "[::1]" else {
        return false
    }
    if let port = url.port {
        return (1...65535).contains(port)
    }
    return true
}
