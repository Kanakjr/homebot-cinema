import SwiftUI
import UIKit
import WebKit

/// Transparent `WKWebView` layered directly above `VideoHostView` (sections 6.1 & 11.2).
struct CinemaWebView: UIViewRepresentable {
    let initialURL: URL
    let serverConfig: ServerConfig
    let session: ScenePlayerSession
    let onFullscreenChanged: (Bool) -> Void

    func makeCoordinator() -> WebViewCoordinator {
        WebViewCoordinator(serverConfig: serverConfig)
    }

    func makeUIView(context: Context) -> UIView {
        let container = UIView()
        container.backgroundColor = .black

        let videoHost = VideoHostView()
        videoHost.translatesAutoresizingMaskIntoConstraints = false
        videoHost.attach(session.engine.layerView)

        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = .default()
        cfg.allowsInlineMediaPlayback = true
        cfg.mediaTypesRequiringUserActionForPlayback = []
        cfg.allowsPictureInPictureMediaPlayback = true
        cfg.preferences.isElementFullscreenEnabled = true

        let controller = cfg.userContentController
        if let shimSource = Self.loadIPadShim(
            pip: true,
            airplay: true,
            backgroundDownloads: true,
            metalfx: MetalFXRenderer.isDeviceSupported,
            offlineBridge: true
        ) {
            let script = WKUserScript(source: shimSource, injectionTime: .atDocumentStart, forMainFrameOnly: true)
            controller.addUserScript(script)
        } else {
            print("[web] ERROR: ipad_shim.js missing from app bundle")
        }

        session.bridge.allowedConfig = serverConfig
        session.bridge.onFullscreenChanged = onFullscreenChanged
        controller.add(WeakScriptMessageHandler(session.bridge), name: "shell")

        let webView = WKWebView(frame: .zero, configuration: cfg)
        webView.translatesAutoresizingMaskIntoConstraints = false
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.allowsBackForwardNavigationGestures = true
        webView.customUserAgent = nil
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        #if DEBUG
        webView.isInspectable = true
        #endif

        session.bridge.webView = webView
        OfflineStore.shared.activeServer = serverConfig
        OfflineStore.shared.bindCookieObserver(to: webView)
        session.homeWatcher.start(
            config: serverConfig,
            webView: webView,
            isBusy: { [weak engine = session.engine] in engine?.hasLoadedPath ?? false }
        )

        container.addSubview(videoHost)
        container.addSubview(webView)
        NSLayoutConstraint.activate([
            videoHost.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            videoHost.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            videoHost.topAnchor.constraint(equalTo: container.topAnchor),
            videoHost.bottomAnchor.constraint(equalTo: container.bottomAnchor),
            webView.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            webView.topAnchor.constraint(equalTo: container.topAnchor),
            webView.bottomAnchor.constraint(equalTo: container.bottomAnchor),
        ])

        webView.load(URLRequest(url: initialURL, cachePolicy: .useProtocolCachePolicy))
        return container
    }

    func updateUIView(_ uiView: UIView, context: Context) {
        context.coordinator.serverConfig = serverConfig
        session.bridge.allowedConfig = serverConfig
        session.bridge.onFullscreenChanged = onFullscreenChanged
        if let webView = session.bridge.webView {
            session.homeWatcher.start(
                config: serverConfig,
                webView: webView,
                isBusy: { [weak engine = session.engine] in engine?.hasLoadedPath ?? false }
            )
        }
    }

    private static func loadIPadShim(
        pip: Bool,
        airplay: Bool,
        backgroundDownloads: Bool,
        metalfx: Bool,
        offlineBridge: Bool
    ) -> String? {
        guard let url = Bundle.main.url(forResource: "ipad_shim", withExtension: "js"),
              let raw = try? String(contentsOf: url, encoding: .utf8) else {
            return nil
        }
        return raw
            .replacingOccurrences(of: "__PIP_SUPPORTED__", with: pip ? "true" : "false")
            .replacingOccurrences(of: "__AIRPLAY_SUPPORTED__", with: airplay ? "true" : "false")
            .replacingOccurrences(of: "__BG_DOWNLOADS_SUPPORTED__", with: backgroundDownloads ? "true" : "false")
            .replacingOccurrences(of: "__METALFX_SUPPORTED__", with: metalfx ? "true" : "false")
            .replacingOccurrences(of: "__OFFLINE_BRIDGE_ENABLED__", with: offlineBridge ? "true" : "false")
    }
}

/// Prevents `WKUserContentController` from creating a retain cycle with `ShellBridge`.
private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?
    init(_ target: WKScriptMessageHandler) {
        self.target = target
    }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(userContentController, didReceive: message)
    }
}
