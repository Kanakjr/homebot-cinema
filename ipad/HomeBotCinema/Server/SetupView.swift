import SwiftUI

/// SwiftUI port of `desktop/dist/setup.html` (section 4.2).
/// Validates public + optional local home-network address and verifies reachability (`GET /api/me`).
struct SetupView: View {
    let initialConfig: ServerConfig?
    let allowCancel: Bool
    let onConnected: (ServerConfig) -> Void
    let onCancel: (() -> Void)?

    @State private var publicText: String = ""
    @State private var localText: String = ""
    @State private var errorMessage: String?
    @State private var connecting = false

    init(
        initialConfig: ServerConfig? = nil,
        allowCancel: Bool = false,
        onConnected: @escaping (ServerConfig) -> Void,
        onCancel: (() -> Void)? = nil
    ) {
        self.initialConfig = initialConfig
        self.allowCancel = allowCancel
        self.onConnected = onConnected
        self.onCancel = onCancel
    }

    var body: some View {
        ZStack {
            Color(red: 0.02, green: 0.02, blue: 0.024).ignoresSafeArea()

            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    RoundedRectangle(cornerRadius: 12)
                        .fill(
                            LinearGradient(
                                colors: [Color(red: 0.95, green: 0.48, blue: 0.14), Color(red: 1.0, green: 0.84, blue: 0.0)],
                                startPoint: .topLeading,
                                endPoint: .bottomTrailing
                            )
                        )
                        .frame(width: 44, height: 44)

                    VStack(alignment: .leading, spacing: 6) {
                        Text("Connect to your server")
                            .font(.title2.bold())
                            .foregroundStyle(.white)
                        Text("HomeBot Cinema plays from your own server. Enter the address you open it at in a browser.")
                            .font(.subheadline)
                            .foregroundStyle(Color(white: 0.65))
                    }

                    VStack(alignment: .leading, spacing: 6) {
                        Text("Server address")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.white)
                        TextField("cinema.example.com", text: $publicText)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .keyboardType(.URL)
                            .textContentType(.URL)
                            .padding(12)
                            .background(Color(red: 0.02, green: 0.02, blue: 0.024))
                            .overlay(
                                RoundedRectangle(cornerRadius: 10)
                                    .stroke(Color(white: 0.2), lineWidth: 1)
                            )
                            .clipShape(RoundedRectangle(cornerRadius: 10))
                            .foregroundStyle(.white)
                    }

                    VStack(alignment: .leading, spacing: 6) {
                        Text("Home-network address")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.white)
                        Text("Optional. When the server answers here (for example http://192.168.1.20:3002), the app uses it directly.")
                            .font(.caption)
                            .foregroundStyle(Color(white: 0.65))
                        TextField("http://192.168.1.20:3002", text: $localText)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .keyboardType(.URL)
                            .textContentType(.URL)
                            .padding(12)
                            .background(Color(red: 0.02, green: 0.02, blue: 0.024))
                            .overlay(
                                RoundedRectangle(cornerRadius: 10)
                                    .stroke(Color(white: 0.2), lineWidth: 1)
                            )
                            .clipShape(RoundedRectangle(cornerRadius: 10))
                            .foregroundStyle(.white)
                        Text("The app will ask to find devices on your local network. Allow it so the app can use your home address.")
                            .font(.caption2)
                            .foregroundStyle(Color(white: 0.55))
                            .padding(.top, 2)
                    }

                    if let errorMessage, !errorMessage.isEmpty {
                        Text(errorMessage)
                            .font(.footnote)
                            .foregroundStyle(Color(red: 1.0, green: 0.54, blue: 0.54))
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }

                    Button {
                        submit()
                    } label: {
                        Text(connecting ? "Connecting…" : "Connect")
                            .font(.headline)
                            .foregroundStyle(Color.black)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 13)
                            .background(
                                LinearGradient(
                                    colors: [Color(red: 0.95, green: 0.48, blue: 0.14), Color(red: 1.0, green: 0.84, blue: 0.0)],
                                    startPoint: .leading,
                                    endPoint: .trailing
                                ),
                                in: Capsule()
                            )
                    }
                    .disabled(connecting)
                    .opacity(connecting ? 0.6 : 1.0)
                    .padding(.top, 4)

                    if allowCancel, let onCancel {
                        Button("Cancel", action: onCancel)
                            .frame(maxWidth: .infinity)
                            .foregroundStyle(Color(white: 0.7))
                            .padding(.top, 2)
                    }
                }
                .padding(32)
                .frame(maxWidth: 460)
                .background(
                    RoundedRectangle(cornerRadius: 18)
                        .fill(Color(red: 0.055, green: 0.055, blue: 0.067))
                        .overlay(
                            RoundedRectangle(cornerRadius: 18)
                                .stroke(Color(white: 0.17), lineWidth: 1)
                        )
                )
                .padding(24)
            }
        }
        .preferredColorScheme(.dark)
        .onAppear {
            if let initialConfig {
                publicText = initialConfig.public
                localText = initialConfig.local
            }
        }
    }

    private func submit() {
        errorMessage = nil
        let config: ServerConfig
        do {
            config = try ServerConfig.validate(public: publicText, local: localText)
        } catch {
            errorMessage = error.localizedDescription
            return
        }
        connecting = true
        Task {
            let ok = await AppState.probeReachable(origin: config.public, timeout: 4.0)
            await MainActor.run {
                connecting = false
                if ok {
                    do {
                        try ServerConfig.save(config)
                        onConnected(config)
                    } catch {
                        errorMessage = error.localizedDescription
                    }
                } else {
                    errorMessage = "Could not reach \(config.public). Check the address and your connection."
                }
            }
        }
    }
}
