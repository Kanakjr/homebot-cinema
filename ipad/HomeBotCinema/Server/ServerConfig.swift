import Foundation

/// Port of `desktop/src-tauri/src/server.rs`.
/// Stores the chosen public and optional home-network (private) server origins.
struct ServerConfig: Codable, Equatable {
    var `public`: String
    var local: String

    init(public: String, local: String = "") {
        self.public = `public`
        self.local = local
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.public = try c.decode(String.self, forKey: .public)
        self.local = try c.decodeIfPresent(String.self, forKey: .local) ?? ""
    }

    static let placeholderOrigin = "https://cinema.example.com"

    enum ValidationError: LocalizedError, Equatable {
        case message(String)

        var errorDescription: String? {
            switch self {
            case .message(let text): return text
            }
        }
    }

    /// `localhost`, `*.local`, `127.*`, `10.*`, `192.168.*`, `172.16.*`–`172.31.*`.
    static func isPrivateHost(_ host: String) -> Bool {
        let h = host.lowercased()
        if h == "localhost" || h.hasSuffix(".local") || h.hasPrefix("127.") || h.hasPrefix("10.") || h.hasPrefix("192.168.") {
            return true
        }
        let parts = h.split(separator: ".", omittingEmptySubsequences: false)
        if parts.first == "172", parts.count >= 2, let b = UInt8(parts[1]) {
            return (16...31).contains(b)
        }
        return false
    }

    /// `scheme://host[:port]` of a typed address, or why it is not usable.
    /// Plain `http` is allowed only for private hosts; a missing scheme defaults to `https`.
    static func normalize(_ input: String, allowEmpty: Bool) throws -> String {
        let raw = input.trimmingCharacters(in: .whitespacesAndNewlines)
        if raw.isEmpty {
            if allowEmpty { return "" }
            throw ValidationError.message("Enter your server's address.")
        }
        let withScheme = raw.contains("://") ? raw : "https://\(raw)"
        guard let comps = URLComponents(string: withScheme),
              let scheme = comps.scheme?.lowercased(),
              let rawHost = comps.host, !rawHost.isEmpty else {
            throw ValidationError.message("\"\(raw)\" is not a web address.")
        }
        let host = rawHost.lowercased()
        switch scheme {
        case "https":
            break
        case "http":
            guard isPrivateHost(host) else {
                throw ValidationError.message("Use https:// for addresses outside your home network.")
            }
        default:
            throw ValidationError.message("\(scheme):// addresses are not supported.")
        }
        let defaultPort = (scheme == "https") ? 443 : 80
        let portPart: String
        if let port = comps.port, port != defaultPort {
            portPart = ":\(port)"
        } else {
            portPart = ""
        }
        return "\(scheme)://\(host)\(portPart)"
    }

    /// Validate both fields. The local address must be private (it skips Cloudflare on the home network).
    static func validate(public publicRaw: String, local localRaw: String) throws -> ServerConfig {
        let pub = try normalize(publicRaw, allowEmpty: false)
        let loc = try normalize(localRaw, allowEmpty: true)
        if !loc.isEmpty {
            let host = URLComponents(string: loc)?.host ?? ""
            guard isPrivateHost(host) else {
                throw ValidationError.message("The home-network address must be a local one (localhost, 192.168.x.x, 10.x.x.x…).")
            }
            if loc == pub {
                return ServerConfig(public: pub, local: "")
            }
        }
        return ServerConfig(public: pub, local: loc)
    }

    /// Build-time defaults from Info.plist (`CinemaOrigin`, `CinemaLocalOrigin`).
    /// Returns nil when unset or equal to the placeholder `https://cinema.example.com`.
    static func fromBundle(_ bundle: Bundle = .main) -> ServerConfig? {
        let pub = (bundle.object(forInfoDictionaryKey: "CinemaOrigin") as? String ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let loc = (bundle.object(forInfoDictionaryKey: "CinemaLocalOrigin") as? String ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !pub.isEmpty else { return nil }
        guard let cfg = try? validate(public: pub, local: loc) else { return nil }
        if cfg.public == placeholderOrigin { return nil }
        return cfg
    }

    static func configFileURL(fileManager: FileManager = .default) -> URL? {
        guard let base = fileManager.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else {
            return nil
        }
        return base.appendingPathComponent("server.json", isDirectory: false)
    }

    static func load(from url: URL? = configFileURL()) -> ServerConfig? {
        guard let url, let data = try? Data(contentsOf: url),
              let decoded = try? JSONDecoder().decode(ServerConfig.self, from: data) else {
            return nil
        }
        return try? validate(public: decoded.public, local: decoded.local)
    }

    static func save(_ config: ServerConfig, to url: URL? = configFileURL()) throws {
        guard let url else {
            throw ValidationError.message("No Application Support folder available.")
        }
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        let data = try encoder.encode(config)
        try data.write(to: url, options: .atomic)
    }

    static func clear(at url: URL? = configFileURL()) {
        guard let url else { return }
        try? FileManager.default.removeItem(at: url)
    }

    /// True if `candidate` shares scheme, host and effective port with either configured origin.
    func allowsOrigin(of candidate: URL) -> Bool {
        if let pubURL = URL(string: self.public), Self.sameOrigin(candidate, pubURL) {
            return true
        }
        if !self.local.isEmpty, let locURL = URL(string: self.local), Self.sameOrigin(candidate, locURL) {
            return true
        }
        return false
    }

    static func sameOrigin(_ a: URL, _ b: URL) -> Bool {
        guard let sa = a.scheme?.lowercased(), let sb = b.scheme?.lowercased(),
              let ha = a.host?.lowercased(), let hb = b.host?.lowercased() else {
            return false
        }
        let pa = a.port ?? (sa == "https" ? 443 : 80)
        let pb = b.port ?? (sb == "https" ? 443 : 80)
        return sa == sb && ha == hb && pa == pb
    }

    static func originURL(of url: URL) -> URL? {
        guard let scheme = url.scheme?.lowercased(), let host = url.host?.lowercased() else {
            return nil
        }
        var comps = URLComponents()
        comps.scheme = scheme
        comps.host = host
        let defaultPort = (scheme == "https") ? 443 : 80
        if let port = url.port, port != defaultPort {
            comps.port = port
        }
        return comps.url
    }

    static func sameOrigin(scheme: String, host: String, port: Int, against origin: URL) -> Bool {
        guard let os = origin.scheme?.lowercased(), let oh = origin.host?.lowercased() else {
            return false
        }
        let op = origin.port ?? (os == "https" ? 443 : 80)
        let effectivePort = port > 0 ? port : (scheme.lowercased() == "https" ? 443 : 80)
        return scheme.lowercased() == os && host.lowercased() == oh && effectivePort == op
    }
}
