import SwiftUI
import UIKit

/// Root view per scene: handles setup sheet, startup check, live web+video container, and background pause.
struct SceneRoot: View {
    @ObservedObject var appState: AppState
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var session = ScenePlayerSession()
    @State private var playingOfflineItem: OfflineItem?

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()

            switch appState.phase {
            case .checking:
                VStack(spacing: 12) {
                    ProgressView()
                        .tint(.white)
                    Text("Connecting to HomeBot Cinema…")
                        .font(.subheadline)
                        .foregroundStyle(Color(white: 0.7))
                }
            case .needsSetup:
                SetupView(
                    initialConfig: appState.server,
                    allowCancel: false,
                    onConnected: { cfg in
                        appState.didConfigureServer(cfg)
                    }
                )
            case .ready(let origin):
                if let config = appState.server {
                    CinemaWebView(
                        initialURL: origin,
                        serverConfig: config,
                        session: session,
                        onFullscreenChanged: { fs in
                            appState.prefersFullscreenChrome = fs
                        }
                    )
                    .ignoresSafeArea()
                }
            case .unreachable(let message):
                if OfflineStore.shared.hasAnyDownloads {
                    OfflineLibraryView(
                        offlineBanner: message,
                        onRetryServer: { appState.startUpCheck() },
                        onPlay: { item in playingOfflineItem = item }
                    )
                } else {
                    VStack(spacing: 16) {
                        Image(systemName: "wifi.exclamationmark")
                            .font(.system(size: 40))
                            .foregroundStyle(Color(white: 0.75))
                        Text(message)
                            .font(.headline)
                            .multilineTextAlignment(.center)
                            .foregroundStyle(.white)
                            .frame(maxWidth: 420)
                        HStack(spacing: 12) {
                            Button("Retry") {
                                appState.startUpCheck()
                            }
                            .buttonStyle(.borderedProminent)
                            Button("Change Server…") {
                                appState.showSetupSheet = true
                            }
                            .buttonStyle(.bordered)
                            .tint(.white)
                        }
                    }
                    .padding()
                }
            }
        }
        .preferredColorScheme(.dark)
        .statusBarHidden(true)
        .persistentSystemOverlays(.hidden)
        .sheet(isPresented: $appState.showSetupSheet) {
            SetupView(
                initialConfig: appState.server,
                allowCancel: appState.server != nil,
                onConnected: { cfg in
                    appState.didConfigureServer(cfg)
                },
                onCancel: {
                    appState.showSetupSheet = false
                }
            )
        }
        .sheet(isPresented: $appState.showOfflineLibrary) {
            OfflineLibraryView(
                onClose: { appState.showOfflineLibrary = false },
                onPlay: { item in
                    appState.showOfflineLibrary = false
                    if session.engine.isPlaying {
                        session.engine.setProperty("pause", true)
                    }
                    playingOfflineItem = item
                }
            )
        }
        .fullScreenCover(item: $playingOfflineItem) { item in
            OfflinePlayerView(item: item) {
                playingOfflineItem = nil
            }
        }
        .onAppear {
            OfflineStore.shared.activeServer = appState.server
            OfflineStore.shared.onOpenRequested = {
                appState.showOfflineLibrary = true
            }
            if case .checking = appState.phase {
                appState.startUpCheck()
            }
        }
        .onChange(of: scenePhase) { _, newPhase in
            session.handleScenePhase(newPhase)
        }
    }
}

/// Per-scene owner of `HybridPlayerEngine`, `ShellBridge`, and `NowPlaying` binding.
@MainActor
final class ScenePlayerSession: ObservableObject {
    let engine: HybridPlayerEngine
    let bridge: ShellBridge
    let homeWatcher = HomeModeWatcher()
    private var backgroundPauseWork: DispatchWorkItem?

    init() {
        let engine = HybridPlayerEngine()
        let bridge = ShellBridge(engine: engine)
        self.engine = engine
        self.bridge = bridge
        NowPlaying.shared.bind(engine: engine, bridge: bridge)
    }

    deinit {
        backgroundPauseWork?.cancel()
        homeWatcher.stop()
    }

    func handleScenePhase(_ phase: ScenePhase) {
        switch phase {
        case .background:
            engine.setAppInBackground(true)
            backgroundPauseWork?.cancel()
            if engine.isPlaying && !engine.shouldKeepPlayingInBackground {
                if engine.canAutoStartPiP {
                    // Give iPadOS auto-PiP a moment to fire willStart/didStart before pausing on background.
                    let work = DispatchWorkItem { [weak self] in
                        guard let self else { return }
                        if self.engine.isPlaying && !self.engine.shouldKeepPlayingInBackground {
                            self.engine.setProperty("pause", true)
                        }
                    }
                    backgroundPauseWork = work
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.9, execute: work)
                } else {
                    engine.setProperty("pause", true)
                }
            }
            bridge.reportSceneVisibility(visible: false)
        case .active:
            backgroundPauseWork?.cancel()
            backgroundPauseWork = nil
            engine.setAppInBackground(false)
            bridge.reportSceneVisibility(visible: true)
            OfflineStore.shared.pollSoon()
            Task { await OfflineStore.shared.flushProgressQueue() }
        case .inactive:
            break
        @unknown default:
            break
        }
    }
}
