import SwiftUI

@main
struct HomeBotCinemaApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @StateObject private var appState = AppState()

    var body: some Scene {
        WindowGroup {
            SceneRoot(appState: appState)
        }
        .commands {
            CommandMenu("Server") {
                Button("Change Server…") {
                    appState.showSetupSheet = true
                }
                Button("On this iPad") {
                    appState.showOfflineLibrary = true
                }
                .keyboardShortcut("8", modifiers: .command)
            }
        }
    }
}
