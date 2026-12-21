import SwiftUI
import UIKit

/// Minimal native full-screen player for downloaded files (section 8.9).
struct OfflinePlayerView: View {
    @State private var item: OfflineItem
    let onClose: () -> Void

    @StateObject private var controller = OfflinePlayerController()
    @State private var controlsVisible = true
    @State private var isScrubbing = false
    @State private var scrubTime: Double = 0

    init(item: OfflineItem, onClose: @escaping () -> Void) {
        _item = State(initialValue: item)
        self.onClose = onClose
    }

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            MPVContainerRepresentable(view: controller.engine.layerView)
                .ignoresSafeArea()
                .onTapGesture {
                    withAnimation(.easeInOut(duration: 0.2)) {
                        controlsVisible.toggle()
                    }
                }

            if controlsVisible {
                controlsOverlay
                    .transition(.opacity)
            }
        }
        .statusBarHidden(true)
        .persistentSystemOverlays(.hidden)
        .onAppear {
            controller.onEOF = {
                if let next = OfflineStore.shared.nextDownloadedEpisode(after: item) {
                    saveProgressNow()
                    item = next
                    controller.play(item: next)
                } else {
                    saveProgressNow()
                    onClose()
                }
            }
            controller.play(item: item)
        }
        .onDisappear {
            saveProgressNow()
            controller.stop()
        }
    }

    private func saveProgressNow() {
        OfflineStore.shared.recordProgress(
            id: item.id,
            position: controller.position,
            duration: controller.duration
        )
    }

    private var controlsOverlay: some View {
        VStack {
            HStack(spacing: 12) {
                Button {
                    saveProgressNow()
                    onClose()
                } label: {
                    Image(systemName: "chevron.left")
                        .font(.title3.weight(.semibold))
                        .foregroundStyle(.white)
                        .frame(width: 44, height: 44)
                        .background(.ultraThinMaterial, in: Circle())
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text(item.title)
                        .font(.headline)
                        .foregroundStyle(.white)
                    if let s = item.season, let e = item.episode {
                        Text(String(format: "S%02lldE%02lld", s, e))
                            .font(.caption)
                            .foregroundStyle(Color(white: 0.75))
                    }
                }
                Spacer()
                audioMenu
                subMenu
            }
            .padding(20)

            Spacer()

            VStack(spacing: 12) {
                HStack(spacing: 12) {
                    Text(Self.formatTime(isScrubbing ? scrubTime : controller.position))
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.white)
                    Slider(
                        value: Binding(
                            get: { isScrubbing ? scrubTime : controller.position },
                            set: { scrubTime = $0 }
                        ),
                        in: 0...max(controller.duration, 1),
                        onEditingChanged: { editing in
                            isScrubbing = editing
                            if !editing {
                                controller.seek(to: scrubTime)
                            }
                        }
                    )
                    Text(Self.formatTime(controller.duration))
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.white)
                }

                HStack(spacing: 40) {
                    Button {
                        controller.seek(by: -10)
                    } label: {
                        Image(systemName: "gobackward.10")
                            .font(.title)
                            .frame(width: 52, height: 52)
                    }
                    Button {
                        controller.togglePause()
                        saveProgressNow()
                    } label: {
                        Image(systemName: controller.isPaused ? "play.fill" : "pause.fill")
                            .font(.largeTitle)
                            .frame(width: 60, height: 60)
                    }
                    Button {
                        controller.seek(by: 10)
                    } label: {
                        Image(systemName: "goforward.10")
                            .font(.title)
                            .frame(width: 52, height: 52)
                    }
                }
                .foregroundStyle(.white)
            }
            .padding(24)
            .background(
                LinearGradient(
                    colors: [.clear, .black.opacity(0.75)],
                    startPoint: .top,
                    endPoint: .bottom
                )
            )
        }
    }

    private var audioMenu: some View {
        Menu {
            ForEach(controller.audioTracks, id: \.id) { track in
                Button {
                    controller.selectAudio(id: track.id)
                } label: {
                    if track.selected {
                        Label(track.label, systemImage: "checkmark")
                    } else {
                        Text(track.label)
                    }
                }
            }
        } label: {
            Image(systemName: "waveform")
                .foregroundStyle(.white)
                .frame(width: 44, height: 44)
                .background(.ultraThinMaterial, in: Circle())
        }
    }

    private var subMenu: some View {
        Menu {
            Button {
                controller.selectSubtitle(id: nil)
            } label: {
                if controller.subTracks.allSatisfy({ !$0.selected }) {
                    Label("Off", systemImage: "checkmark")
                } else {
                    Text("Off")
                }
            }
            ForEach(controller.subTracks, id: \.id) { track in
                Button {
                    controller.selectSubtitle(id: track.id)
                } label: {
                    if track.selected {
                        Label(track.label, systemImage: "checkmark")
                    } else {
                        Text(track.label)
                    }
                }
            }
        } label: {
            Image(systemName: "captions.bubble")
                .foregroundStyle(.white)
                .frame(width: 44, height: 44)
                .background(.ultraThinMaterial, in: Circle())
        }
    }

    private static func formatTime(_ seconds: Double) -> String {
        let total = max(0, Int(seconds.rounded()))
        let h = total / 3600
        let m = (total % 3600) / 60
        let s = total % 60
        return h > 0 ? String(format: "%d:%02d:%02d", h, m, s) : String(format: "%d:%02d", m, s)
    }
}

private struct MPVContainerRepresentable: UIViewRepresentable {
    let view: UIView
    func makeUIView(context: Context) -> UIView { view }
    func updateUIView(_ uiView: UIView, context: Context) {}
}

@MainActor
final class OfflinePlayerController: ObservableObject {
    struct Track: Identifiable {
        let id: Int
        let label: String
        let selected: Bool
    }

    let engine = MPVEngine()
    @Published var position: Double = 0
    @Published var duration: Double = 0
    @Published var isPaused: Bool = false
    @Published var audioTracks: [Track] = []
    @Published var subTracks: [Track] = []

    var onEOF: (() -> Void)?
    private var currentItemID: String?
    private var saveTimer: Timer?

    init() {
        engine.onProperty = { [weak self] name, value in
            Task { @MainActor in
                self?.handle(name: name, value: value)
            }
        }
        engine.onEnded = { [weak self] reason in
            if case .eof = reason {
                Task { @MainActor in
                    self?.onEOF?()
                }
            }
        }
        for p in ["time-pos", "duration", "pause", "track-list"] {
            engine.observe(p)
        }
    }

    func play(item: OfflineItem) {
        guard let url = OfflineStore.shared.fileURL(for: item),
              FileManager.default.fileExists(atPath: url.path) else {
            return
        }
        currentItemID = item.id
        let start = OfflineRules.resumeAt(position: item.position, duration: item.duration, watched: item.watched)
        let opts = OfflineRules.fileOptions(start: start, subPick: item.subPick)
        position = Double(start)
        duration = item.duration
        isPaused = false
        engine.loadLocalFile(path: url.path, options: opts)

        saveTimer?.invalidate()
        saveTimer = Timer.scheduledTimer(withTimeInterval: 10, repeats: true) { [weak self] _ in
            Task { @MainActor in
                guard let self, let id = self.currentItemID else { return }
                OfflineStore.shared.recordProgress(id: id, position: self.position, duration: self.duration)
            }
        }
    }

    func stop() {
        saveTimer?.invalidate()
        saveTimer = nil
        engine.stop()
    }

    func togglePause() {
        engine.setProperty("pause", !isPaused)
    }

    func seek(by delta: Double) {
        let target = max(0, min(duration > 0 ? duration : .greatestFiniteMagnitude, position + delta))
        seek(to: target)
    }

    func seek(to seconds: Double) {
        position = max(0, seconds)
        engine.setProperty("time-pos", position)
    }

    func selectAudio(id: Int) {
        engine.setProperty("aid", id)
    }

    func selectSubtitle(id: Int?) {
        if let id {
            engine.setProperty("sid", id)
        } else {
            engine.setProperty("sid", "no")
        }
    }

    private func handle(name: String, value: Any?) {
        switch name {
        case "time-pos":
            if let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(), n.doubleValue.isFinite {
                position = max(0, n.doubleValue)
            }
        case "duration":
            if let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(), n.doubleValue.isFinite {
                duration = max(0, n.doubleValue)
            }
        case "pause":
            isPaused = (value as? Bool) ?? false
        case "track-list":
            guard let list = value as? [[String: Any]] else { return }
            var aud: [Track] = []
            var sub: [Track] = []
            for t in list {
                guard let idNum = (t["id"] as? NSNumber)?.intValue,
                      let type = t["type"] as? String else { continue }
                let selected = (t["selected"] as? Bool) ?? false
                let lang = (t["lang"] as? String)?.uppercased() ?? ""
                let title = (t["title"] as? String) ?? ""
                let label = [title, lang].filter { !$0.isEmpty }.joined(separator: " · ")
                let finalLabel = label.isEmpty ? "Track \(idNum)" : label
                if type == "audio" {
                    aud.append(Track(id: idNum, label: finalLabel, selected: selected))
                } else if type == "sub" {
                    sub.append(Track(id: idNum, label: finalLabel, selected: selected))
                }
            }
            audioTracks = aud
            subTracks = sub
        default:
            break
        }
    }
}
