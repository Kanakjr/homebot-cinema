import SwiftUI
import UIKit

/// Native SwiftUI port of `desktop/dist/offline.html` ("On this iPad", section 8.8).
struct OfflineLibraryView: View {
    @ObservedObject var store = OfflineStore.shared
    var offlineBanner: String?
    var onRetryServer: (() -> Void)?
    var onClose: (() -> Void)?
    var onPlay: (OfflineItem) -> Void

    @State private var confirmDelete: OfflineItem?
    @State private var selectedShowTitle: String?

    private let columns = [GridItem(.adaptive(minimum: 160), spacing: 18)]

    private var movies: [OfflineItem] {
        store.items.filter { $0.kind != "series" }.sorted { $0.addedAt > $1.addedAt }
    }

    private var shows: [(title: String, items: [OfflineItem])] {
        let grouped = Dictionary(grouping: store.items.filter { $0.kind == "series" }) { $0.title }
        return grouped
            .map { ($0.key, $0.value.sorted { ($0.season ?? 0, $0.episode ?? 0) < ($1.season ?? 0, $1.episode ?? 0) }) }
            .sorted { $0.title.localizedCaseInsensitiveCompare($1.title) == .orderedAscending }
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    if let banner = offlineBanner {
                        HStack(spacing: 12) {
                            Image(systemName: "wifi.slash")
                                .foregroundStyle(.orange)
                            Text(banner)
                                .font(.subheadline)
                                .foregroundStyle(.white)
                            Spacer()
                            if let onRetryServer {
                                Button("Retry") {
                                    onRetryServer()
                                }
                                .buttonStyle(.borderedProminent)
                            }
                        }
                        .padding(14)
                        .background(Color(white: 0.14), in: RoundedRectangle(cornerRadius: 12))
                    }

                    storageHeader

                    if store.items.isEmpty {
                        VStack(spacing: 12) {
                            Image(systemName: "arrow.down.circle")
                                .font(.system(size: 46))
                                .foregroundStyle(Color(white: 0.5))
                            Text("No downloads on this iPad yet")
                                .font(.headline)
                                .foregroundStyle(.white)
                            Text("Open any movie or show and tap Download to iPad to watch offline.")
                                .font(.subheadline)
                                .foregroundStyle(Color(white: 0.65))
                                .multilineTextAlignment(.center)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 64)
                    }

                    if !movies.isEmpty {
                        sectionTitle("Movies")
                        LazyVGrid(columns: columns, spacing: 20) {
                            ForEach(movies) { item in
                                posterCard(item: item, subtitle: movieSubtitle(item))
                            }
                        }
                    }

                    if !shows.isEmpty {
                        sectionTitle("TV Shows")
                        LazyVGrid(columns: columns, spacing: 20) {
                            ForEach(shows, id: \.title) { group in
                                showCard(title: group.title, episodes: group.items)
                            }
                        }
                    }
                }
                .padding(24)
            }
            .background(Color.black.ignoresSafeArea())
            .navigationTitle("On this iPad")
            .navigationBarTitleDisplayMode(.large)
            .toolbar {
                if let onClose {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("Done") { onClose() }
                    }
                }
            }
            .navigationDestination(item: $selectedShowTitle) { showTitle in
                let eps = store.items
                    .filter { $0.kind == "series" && $0.title == showTitle }
                    .sorted { ($0.season ?? 0, $0.episode ?? 0) < ($1.season ?? 0, $1.episode ?? 0) }
                showEpisodesView(title: showTitle, episodes: eps)
            }
            .alert(
                "Remove from this iPad?",
                isPresented: Binding(get: { confirmDelete != nil }, set: { if !$0 { confirmDelete = nil } }),
                presenting: confirmDelete
            ) { item in
                Button("Remove", role: .destructive) {
                    store.perform(action: "remove", id: item.id)
                }
                Button("Cancel", role: .cancel) {}
            } message: { item in
                Text(item.fileId == 0
                    ? "Stops tracking \"\(item.title)\" on this iPad. The server keeps downloading it."
                    : "Deletes \"\(item.title)\" from this iPad to free up space.")
            }
        }
        .preferredColorScheme(.dark)
        .onAppear {
            store.refreshFreeSpace()
            store.syncFromPage()
        }
    }

    private var storageHeader: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                VStack(alignment: .leading, spacing: 4) {
                    let used = OfflineRules.humanBytes(store.usedBytes)
                    let free = store.freeBytes.map(OfflineRules.humanBytes) ?? "—"
                    Text("\(used) used by downloads · \(free) free")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(.white)
                    Text("Also visible in the Files app under On My iPad › HomeBot Cinema")
                        .font(.caption)
                        .foregroundStyle(Color(white: 0.6))
                }
                Spacer()
                Toggle("Download over cellular", isOn: $store.allowsCellular)
                    .fixedSize()
                    .tint(.accentColor)
            }
        }
        .padding(16)
        .background(Color(white: 0.1), in: RoundedRectangle(cornerRadius: 14))
    }

    private func sectionTitle(_ title: String) -> some View {
        Text(title)
            .font(.title2.bold())
            .foregroundStyle(.white)
    }

    private func movieSubtitle(_ item: OfflineItem) -> String {
        switch item.state {
        case .done:
            let size = OfflineRules.humanBytes(item.size > 0 ? item.size : item.bytes)
            return item.watched ? "Watched · \(size)" : size
        case .downloading:
            let pct = item.size > 0 ? Int((Double(item.bytes) / Double(item.size)) * 100) : 0
            return "Downloading · \(pct)%"
        case .waiting:
            return item.note ?? "Waiting for server"
        case .queued:
            return "Queued"
        case .paused:
            return "Paused"
        case .signin:
            return "Sign-in needed"
        case .failed:
            return item.error ?? "Failed"
        }
    }

    private func posterCard(item: OfflineItem, subtitle: String) -> some View {
        Button {
            if item.state == .done {
                onPlay(item)
            } else if item.state == .paused || item.state == .failed || item.state == .signin {
                store.perform(action: "resume", id: item.id)
            } else if item.state == .downloading || item.state == .queued {
                store.perform(action: "pause", id: item.id)
            }
        } label: {
            VStack(alignment: .leading, spacing: 8) {
                ZStack(alignment: .topTrailing) {
                    posterImage(for: item)
                        .frame(maxWidth: .infinity)
                        .aspectRatio(2.0 / 3.0, contentMode: .fit)
                        .clipShape(RoundedRectangle(cornerRadius: 12))

                    stateBadge(for: item)
                        .padding(8)
                }
                Text(item.title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.white)
                    .lineLimit(2)
                Text(subtitle)
                    .font(.caption)
                    .foregroundStyle(item.state == .failed || item.state == .signin ? .orange : Color(white: 0.65))
                    .lineLimit(2)
            }
        }
        .buttonStyle(.plain)
        .contextMenu {
            if item.state == .done {
                Button { onPlay(item) } label: { Label("Play", systemImage: "play.fill") }
                Button {
                    store.perform(action: item.watched ? "unwatched" : "watched", id: item.id)
                } label: {
                    Label(item.watched ? "Mark unwatched" : "Mark watched", systemImage: item.watched ? "eye.slash" : "eye")
                }
            } else if item.state == .downloading || item.state == .queued {
                Button { store.perform(action: "pause", id: item.id) } label: { Label("Pause", systemImage: "pause.fill") }
            } else if item.state == .paused || item.state == .failed || item.state == .signin {
                Button { store.perform(action: "resume", id: item.id) } label: { Label("Resume", systemImage: "arrow.clockwise") }
            }
            Button(role: .destructive) { confirmDelete = item } label: {
                Label("Delete", systemImage: "trash")
            }
        }
    }

    private func showCard(title: String, episodes: [OfflineItem]) -> some View {
        let done = episodes.filter { $0.state == .done }.count
        let representative = episodes.first { $0.poster != nil } ?? episodes[0]
        return Button {
            selectedShowTitle = title
        } label: {
            VStack(alignment: .leading, spacing: 8) {
                posterImage(for: representative)
                    .frame(maxWidth: .infinity)
                    .aspectRatio(2.0 / 3.0, contentMode: .fit)
                    .clipShape(RoundedRectangle(cornerRadius: 12))
                Text(title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.white)
                    .lineLimit(2)
                Text("\(done)/\(episodes.count) ready on iPad")
                    .font(.caption)
                    .foregroundStyle(Color(white: 0.65))
            }
        }
        .buttonStyle(.plain)
    }

    private func showEpisodesView(title: String, episodes: [OfflineItem]) -> some View {
        let bySeason = Dictionary(grouping: episodes) { $0.season ?? 0 }
        let seasons = bySeason.keys.sorted()
        return List {
            ForEach(seasons, id: \.self) { season in
                Section(season > 0 ? "Season \(season)" : "Extras") {
                    ForEach(bySeason[season] ?? []) { ep in
                        HStack(spacing: 14) {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(episodeHeading(ep))
                                    .font(.headline)
                                    .foregroundStyle(.white)
                                Text(movieSubtitle(ep))
                                    .font(.caption)
                                    .foregroundStyle(ep.state == .failed || ep.state == .signin ? .orange : Color(white: 0.65))
                            }
                            Spacer()
                            if ep.state == .downloading && ep.size > 0 {
                                ProgressView(value: Double(ep.bytes), total: Double(ep.size))
                                    .frame(width: 70)
                            } else if ep.state == .done {
                                Image(systemName: ep.watched ? "checkmark.circle.fill" : "play.circle.fill")
                                    .font(.title2)
                                    .foregroundStyle(.white)
                            }
                        }
                        .contentShape(Rectangle())
                        .onTapGesture {
                            if ep.state == .done {
                                onPlay(ep)
                            } else if ep.state == .downloading || ep.state == .queued {
                                store.perform(action: "pause", id: ep.id)
                            } else {
                                store.perform(action: "resume", id: ep.id)
                            }
                        }
                        .swipeActions(edge: .trailing) {
                            Button(role: .destructive) {
                                confirmDelete = ep
                            } label: {
                                Label("Delete", systemImage: "trash")
                            }
                        }
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(Color.black.ignoresSafeArea())
        .navigationTitle(title)
    }

    private func episodeHeading(_ ep: OfflineItem) -> String {
        if let s = ep.season, let e = ep.episode {
            return String(format: "S%02lldE%02lld · %@", s, e, ep.name.isEmpty ? ep.title : ep.name)
        }
        return ep.name.isEmpty ? ep.title : ep.name
    }

    @ViewBuilder
    private func posterImage(for item: OfflineItem) -> some View {
        if let url = store.posterURL(for: item), let img = UIImage(contentsOfFile: url.path) {
            Image(uiImage: img)
                .resizable()
                .scaledToFill()
        } else {
            ZStack {
                Color(white: 0.14)
                Image(systemName: "film")
                    .font(.largeTitle)
                    .foregroundStyle(Color(white: 0.45))
            }
        }
    }

    @ViewBuilder
    private func stateBadge(for item: OfflineItem) -> some View {
        switch item.state {
        case .done:
            Image(systemName: item.watched ? "checkmark.circle.fill" : "arrow.down.circle.fill")
                .foregroundStyle(.green)
                .padding(4)
                .background(.ultraThinMaterial, in: Circle())
        case .downloading:
            let pct = item.size > 0 ? Double(item.bytes) / Double(item.size) : 0
            ProgressView(value: pct)
                .progressViewStyle(.circular)
                .tint(.white)
                .padding(6)
                .background(.ultraThinMaterial, in: Circle())
        case .waiting, .queued:
            Image(systemName: "clock.fill")
                .foregroundStyle(.yellow)
                .padding(4)
                .background(.ultraThinMaterial, in: Circle())
        case .paused:
            Image(systemName: "pause.circle.fill")
                .foregroundStyle(.white)
                .padding(4)
                .background(.ultraThinMaterial, in: Circle())
        case .signin, .failed:
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(.orange)
                .padding(4)
                .background(.ultraThinMaterial, in: Circle())
        }
    }
}
