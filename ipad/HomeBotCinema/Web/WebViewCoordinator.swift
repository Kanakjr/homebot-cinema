import SafariServices
import UIKit
import WebKit

/// Navigation policy, UI panels, and crash recovery for `WKWebView` (section 11.2).
final class WebViewCoordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
    var serverConfig: ServerConfig
    private var lastURL: URL?

    init(serverConfig: ServerConfig) {
        self.serverConfig = serverConfig
        super.init()
    }

    private func isAllowedInApp(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased() else { return false }
        if scheme == "about" || scheme == "data" || scheme == "blob" { return true }
        guard scheme == "http" || scheme == "https" else { return false }
        if serverConfig.allowsOrigin(of: url) { return true }
        if let host = url.host?.lowercased(), host == "cloudflareaccess.com" || host.hasSuffix(".cloudflareaccess.com") {
            return true
        }
        // Cloudflare Access may redirect through identity providers (Google, GitHub, Apple, etc.) during sign-in.
        // Main-frame redirects during authentication stay in the web view; explicit external links open in SFSafariViewController.
        return false
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }
        // Target="_blank" links to external hosts open in SFSafariViewController.
        if navigationAction.targetFrame == nil {
            if isAllowedInApp(url) {
                webView.load(navigationAction.request)
            } else if url.scheme == "https" || url.scheme == "http" {
                presentExternal(url, from: webView)
            }
            decisionHandler(.cancel)
            return
        }
        if navigationAction.targetFrame?.isMainFrame == true {
            if url.scheme == "http" || url.scheme == "https" {
                // Allow explicit linkActivated external hosts in Safari; allow auth redirects inside WKWebView.
                if navigationAction.navigationType == .linkActivated && !isAllowedInApp(url) {
                    presentExternal(url, from: webView)
                    decisionHandler(.cancel)
                    return
                }
                if isAllowedInApp(url) {
                    lastURL = url
                }
            }
        }
        decisionHandler(.allow)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        print("[web] content process terminated; reloading")
        if webView.url != nil {
            webView.reload()
        } else if let url = lastURL ?? URL(string: serverConfig.public) {
            webView.load(URLRequest(url: url))
        }
    }

    // MARK: - WKUIDelegate (alert / confirm / prompt fallback for sign-in pages)

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        guard let vc = presenter(for: webView) else {
            completionHandler()
            return
        }
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
        vc.present(alert, animated: true)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        guard let vc = presenter(for: webView) else {
            completionHandler(false)
            return
        }
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(false) })
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
        vc.present(alert, animated: true)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (String?) -> Void
    ) {
        guard let vc = presenter(for: webView) else {
            completionHandler(nil)
            return
        }
        let alert = UIAlertController(title: nil, message: prompt, preferredStyle: .alert)
        alert.addTextField { $0.text = defaultText }
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(nil) })
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in
            completionHandler(alert.textFields?.first?.text)
        })
        vc.present(alert, animated: true)
    }

    private func presentExternal(_ url: URL, from view: UIView) {
        guard let vc = presenter(for: view) else { return }
        let safari = SFSafariViewController(url: url)
        vc.present(safari, animated: true)
    }

    private func presenter(for view: UIView) -> UIViewController? {
        var responder: UIResponder? = view
        while let next = responder?.next {
            if let vc = next as? UIViewController {
                return vc.presentedViewController ?? vc
            }
            responder = next
        }
        return nil
    }
}
