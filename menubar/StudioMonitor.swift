import AppKit
import Combine
import Foundation
import SwiftUI

// MARK: - Models (/api/systems/live + /api/dashboard)

struct StudioSnapshot: Decodable {
    let capturedAt: String
    let hardware: Hardware
    let cpu: CPU
    let gpu: GPU
    let memory: Memory
    let network: Network
    let disks: [Disk]
    let splash: Splash
    let services: [StudioService]
    let counts: [String: Int]
    let history: [HistoryPoint]

    struct Hardware: Decodable {
        let chip: String
        let hostname: String
        let cpuTotal: Int
        let gpuCores: Int
        let memTotalBytes: Double
        let uptimeSeconds: Int
        let loadAvg: [Double]
        let processCount: Int
    }

    struct CPU: Decodable {
        let totalPct: Double
        let userPct: Double
        let sysPct: Double
    }

    struct GPU: Decodable {
        let model: String
        let cores: Int
        let devicePct: Double
        let rendererPct: Double
        let tilerPct: Double
        let allocBytes: Double
        let inUseBytes: Double
    }

    struct Memory: Decodable {
        let totalBytes: Double
        let usedBytes: Double
        let appBytes: Double
        let wiredBytes: Double
        let compressedBytes: Double
        let cachedBytes: Double
        let swapUsedBytes: Double
        let usedPct: Double
        let pressureLevel: String
        let pressurePct: Double
    }

    struct Network: Decodable {
        let interface: String
        let rxBytesPerSec: Double
        let txBytesPerSec: Double
        let tailscale: Tailscale

        struct Tailscale: Decodable {
            let connected: Bool
            let ip: String?
            let onlinePeers: Int
            let totalPeers: Int
        }
    }

    struct Disk: Decodable, Identifiable {
        var id: String { mount }
        let mount: String
        let name: String
        let internalDrive: Bool
        let totalBytes: Double
        let usedBytes: Double
        let availBytes: Double
        let usedPct: Double
        let state: String

        enum CodingKeys: String, CodingKey {
            case mount, name, totalBytes, usedBytes, availBytes, usedPct, state
            case internalDrive = "internal"
        }
    }

    struct Splash: Decodable {
        let engineState: String
        let routerState: String
        let latencyMs: Int?
        let activeModel: ActiveModel?
        let models: [ModelItem]
        let rssBytes: Double
        let gpuAllocBytes: Double

        struct ActiveModel: Decodable {
            let id: String
            let shortName: String
            let contextLength: Int
            let vision: Bool
            let reasoning: Bool
            let defaultEffort: String?
        }

        struct ModelItem: Decodable, Identifiable {
            let id: String
            let shortName: String
            let active: Bool
            let contextLength: Int
        }
    }

    struct StudioService: Decodable, Identifiable {
        let id: String
        let name: String
        let description: String
        let category: String
        let state: String
        let detail: String
        let cpuPct: Double
        let rssBytes: Double
        let port: Int?
        let tailscaleUrl: String?
        let canRestart: Bool
    }

    struct HistoryPoint: Decodable {
        let t: Double
        let cpuPct: Double
        let gpuPct: Double
        let memUsedGb: Double
        let rxBps: Double
        let txBps: Double
    }
}

struct DashboardLite: Decodable {
    let snapshot: Inner?

    struct Inner: Decodable {
        let sources: Sources?
    }

    struct Sources: Decodable {
        let weather: WeatherSource?
        let calendar: ListSource?
        let overnight: ListSource?
    }

    struct WeatherSource: Decodable {
        let weather: Weather?
        struct Weather: Decodable {
            let condition: String
            let high: Int
            let low: Int
            let unit: String
            let location: String
        }
    }

    struct ListSource: Decodable {
        let status: String?
        let items: [Item]?
        struct Item: Decodable {
            let label: String?
            let title: String?
            let detail: String?
        }
    }
}

// MARK: - Preferences

final class MonitorPrefs: ObservableObject {
    @AppStorage("baseURL") var baseURL = "https://wilburs-mac-studio.tail9cd25b.ts.net:9443"
    @AppStorage("refreshSec") var refreshSec = 3

    // Selected data shown directly in the macOS Menu Bar
    @AppStorage("barCPU") var barCPU = true
    @AppStorage("barGPU") var barGPU = true
    @AppStorage("barMem") var barMem = true
    @AppStorage("barSplashV2") var barSplash = false
    @AppStorage("barServices") var barServices = false
    @AppStorage("barNet") var barNet = false
    @AppStorage("barWeather") var barWeather = false

    // Sections shown inside the popover
    @AppStorage("secVitals") var secVitals = true
    @AppStorage("secSplash") var secSplash = true
    @AppStorage("secServices") var secServices = true
    @AppStorage("secStorage") var secStorage = true
    @AppStorage("secToday") var secToday = true

    @Published var launchAtLogin: Bool = LaunchAgentHelper.isInstalled()

    func setLaunchAtLogin(_ on: Bool) {
        if on {
            LaunchAgentHelper.install()
        } else {
            LaunchAgentHelper.uninstall()
        }
        launchAtLogin = LaunchAgentHelper.isInstalled()
    }
}

enum LaunchAgentHelper {
    static let label = "com.wil.studio-monitor-menubar"
    static var plistURL: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/LaunchAgents/\(label).plist")
    }

    static func isInstalled() -> Bool {
        FileManager.default.fileExists(atPath: plistURL.path)
    }

    static func install() {
        let execPath = Bundle.main.executablePath ?? "/Applications/StudioMonitor.app/Contents/MacOS/StudioMonitor"
        let plist: [String: Any] = [
            "Label": label,
            "ProgramArguments": [execPath],
            "RunAtLoad": true,
            "KeepAlive": false,
        ]
        do {
            try FileManager.default.createDirectory(
                at: plistURL.deletingLastPathComponent(),
                withIntermediateDirectories: true
            )
            let data = try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0)
            try data.write(to: plistURL, options: .atomic)
        } catch {}
    }

    static func uninstall() {
        try? FileManager.default.removeItem(at: plistURL)
    }
}

// MARK: - Live Store

@MainActor
final class MonitorStore: ObservableObject {
    @Published var snap: StudioSnapshot?
    @Published var dash: DashboardLite?
    @Published var error: String?
    @Published var lastUpdated: Date?
    @Published var isRefreshing = false
    @Published var actionMessage: String?
    @Published var restartingId: String?

    let prefs: MonitorPrefs
    private var liveTask: Task<Void, Never>?
    private var dashTask: Task<Void, Never>?
    private let session: URLSession

    init(prefs: MonitorPrefs) {
        self.prefs = prefs
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 4
        cfg.timeoutIntervalForResource = 6
        self.session = URLSession(configuration: cfg)
        startPolling()
    }

    func startPolling() {
        liveTask?.cancel()
        dashTask?.cancel()

        liveTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                await self.fetchLive()
                let secs = max(1, self.prefs.refreshSec)
                try? await Task.sleep(for: .seconds(secs))
            }
        }

        dashTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                await self.fetchDashboard()
                try? await Task.sleep(for: .seconds(60))
            }
        }
    }

    func refreshNow() {
        Task {
            await fetchLive(force: true)
            await fetchDashboard()
        }
    }

    func fetchLive(force: Bool = false) async {
        let base = prefs.baseURL.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let url = URL(string: "\(base)/api/systems/live\(force ? "?force=1" : "")") else {
            error = "Invalid dashboard URL"
            return
        }
        if force { isRefreshing = true }
        defer { if force { isRefreshing = false } }
        do {
            var req = URLRequest(url: url)
            req.cachePolicy = .reloadIgnoringLocalCacheData
            let (data, resp) = try await session.data(for: req)
            guard let http = resp as? HTTPURLResponse, http.statusCode == 200 else {
                let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
                error = "HTTP \(code)"
                return
            }
            let decoded = try JSONDecoder().decode(StudioSnapshot.self, from: data)
            snap = decoded
            error = nil
            lastUpdated = Date()
        } catch {
            self.error = "Studio unreachable"
        }
    }

    func fetchDashboard() async {
        let base = prefs.baseURL.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let url = URL(string: "\(base)/api/dashboard") else { return }
        do {
            let (data, resp) = try await session.data(from: url)
            guard let http = resp as? HTTPURLResponse, http.statusCode == 200 else { return }
            dash = try JSONDecoder().decode(DashboardLite.self, from: data)
        } catch {}
    }

    func restartService(_ service: StudioSnapshot.StudioService) async {
        let base = prefs.baseURL.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let url = URL(string: "\(base)/api/systems/action") else { return }
        restartingId = service.id
        defer { restartingId = nil }
        do {
            var req = URLRequest(url: url)
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue(base, forHTTPHeaderField: "Origin")
            req.httpBody = try JSONSerialization.data(withJSONObject: [
                "action": "restart-service",
                "serviceId": service.id,
            ])
            let (data, resp) = try await session.data(for: req)
            let ok = (resp as? HTTPURLResponse)?.statusCode == 200
            if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let msg = (obj["message"] ?? obj["error"]) as? String {
                actionMessage = msg
            } else {
                actionMessage = ok ? "Restarted \(service.name)" : "Failed to restart \(service.name)"
            }
            if ok {
                try? await Task.sleep(for: .milliseconds(700))
                await fetchLive(force: true)
            }
            Task {
                try? await Task.sleep(for: .seconds(4))
                self.actionMessage = nil
            }
        } catch {
            actionMessage = "Restart request failed"
        }
    }

    // Overall health for menu bar dot color
    var overallStatus: String {
        guard let s = snap else { return error != nil ? "down" : "unknown" }
        if (s.counts["down"] ?? 0) > 0 || s.splash.engineState == "down" { return "down" }
        if (s.counts["degraded"] ?? 0) > 0 || s.memory.pressureLevel != "normal" || s.disks.contains(where: { $0.state == "over" }) {
            return "warn"
        }
        return "up"
    }

    var menuBarText: String {
        guard let s = snap else { return error != nil ? "Offline" : "Studio" }
        var parts: [String] = []
        if prefs.barCPU {
            parts.append("CPU \(Int(s.cpu.totalPct.rounded()))%")
        }
        if prefs.barGPU {
            parts.append("GPU \(Int(s.gpu.devicePct.rounded()))%")
        }
        if prefs.barMem {
            let gb = s.memory.usedBytes / 1_073_741_824
            parts.append(String(format: "%.0fG", gb))
        }
        if prefs.barSplash, let m = s.splash.activeModel {
            let compact = m.shortName.split(separator: ":").first.map(String.init) ?? m.shortName
            parts.append(compact)
        }
        if prefs.barServices {
            let up = s.counts["up"] ?? 0
            parts.append("\(up)/\(s.services.count)")
        }
        if prefs.barNet {
            parts.append("↓\(fmtRateCompact(s.network.rxBytesPerSec))")
        }
        if prefs.barWeather, let w = dash?.snapshot?.sources?.weather?.weather {
            parts.append("\(w.high)°")
        }
        return parts.joined(separator: " | ")
    }
}

// MARK: - Formatting

func fmtBytes(_ bytes: Double) -> String {
    guard bytes.isFinite && bytes > 0 else { return "0 B" }
    let units = ["B", "KB", "MB", "GB", "TB"]
    var v = bytes
    var i = 0
    while v >= 1024 && i < units.count - 1 {
        v /= 1024
        i += 1
    }
    return i <= 1 ? String(format: "%.0f %@", v, units[i]) : String(format: v >= 100 ? "%.0f %@" : "%.1f %@", v, units[i])
}

func fmtRate(_ bps: Double) -> String {
    if bps < 1024 { return "\(Int(max(0, bps))) B/s" }
    if bps < 1_048_576 { return String(format: "%.0f KB/s", bps / 1024) }
    return String(format: "%.1f MB/s", bps / 1_048_576)
}

func fmtRateCompact(_ bps: Double) -> String {
    if bps < 1024 { return "\(Int(max(0, bps)))B" }
    if bps < 1_048_576 { return String(format: "%.0fK", bps / 1024) }
    return String(format: "%.1fM", bps / 1_048_576)
}

func fmtUptime(_ sec: Int) -> String {
    let d = sec / 86400
    let h = (sec % 86400) / 3600
    let m = (sec % 3600) / 60
    if d > 0 { return "\(d)d \(h)h" }
    if h > 0 { return "\(h)h \(m)m" }
    return "\(m)m"
}

func fmtCtx(_ n: Int) -> String {
    if n >= 1_000_000 { return "\(n / 1_048_576)M ctx" }
    if n >= 1000 { return "\(n / 1024)K ctx" }
    return "\(n)"
}

// MARK: - Palette

extension Color {
    static let hdAccent = Color(red: 0.373, green: 0.816, blue: 0.796)  // #5FD0CB
    static let hdOk = Color(red: 0.247, green: 0.839, blue: 0.557)      // #3FD68E
    static let hdWarn = Color(red: 0.949, green: 0.706, blue: 0.255)    // #F2B441
    static let hdOver = Color(red: 0.957, green: 0.365, blue: 0.384)    // #F45D62
    static let hdGpu = Color(red: 0.765, green: 0.859, blue: 0.431)     // #C3DB6E
    static let hdMem = Color(red: 0.557, green: 0.620, blue: 0.941)     // #8E9EF0
}

func statusColor(_ state: String) -> Color {
    switch state {
    case "up", "ok", "normal": return .hdOk
    case "degraded", "warn": return .hdWarn
    case "down", "over", "critical": return .hdOver
    default: return .secondary
    }
}

// MARK: - Sparkline View

struct MiniSparkline: View {
    let values: [Double]
    let maxVal: Double
    let color: Color

    var body: some View {
        GeometryReader { geo in
            let safeMax = max(maxVal, values.max() ?? 1, 1)
            let w = geo.size.width
            let h = geo.size.height
            let pts: [CGPoint] = {
                guard !values.isEmpty else { return [] }
                if values.count == 1 {
                    let y = h - CGFloat(min(safeMax, max(0, values[0])) / safeMax) * h
                    return [CGPoint(x: 0, y: y), CGPoint(x: w, y: y)]
                }
                return values.enumerated().map { idx, val in
                    let x = CGFloat(idx) / CGFloat(values.count - 1) * w
                    let y = h - CGFloat(min(safeMax, max(0, val)) / safeMax) * h
                    return CGPoint(x: x, y: y)
                }
            }()

            if pts.count >= 2 {
                Path { p in
                    p.move(to: CGPoint(x: 0, y: h))
                    for pt in pts { p.addLine(to: pt) }
                    p.addLine(to: CGPoint(x: w, y: h))
                    p.closeSubpath()
                }
                .fill(color.opacity(0.16))

                Path { p in
                    p.move(to: pts[0])
                    for pt in pts.dropFirst() { p.addLine(to: pt) }
                }
                .stroke(color, style: StrokeStyle(lineWidth: 1.5, lineCap: .round, lineJoin: .round))
            }
        }
        .frame(height: 22)
    }
}

// MARK: - Popover UI

struct PopoverContent: View {
    @ObservedObject var store: MonitorStore
    @ObservedObject var prefs: MonitorPrefs
    @State private var showCustomize = false
    @State private var showAllServices = false

    var body: some View {
        VStack(spacing: 0) {
            header
            Divider()

            if let msg = store.actionMessage {
                HStack(spacing: 6) {
                    Image(systemName: "checkmark.circle.fill").foregroundColor(.hdOk)
                    Text(msg).font(.caption).lineLimit(1)
                    Spacer()
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 7)
                .background(Color.hdOk.opacity(0.10))
                Divider()
            }

            if showCustomize {
                customizeView
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        if let err = store.error, store.snap == nil {
                            offlineBanner(err)
                        }
                        if let s = store.snap {
                            if prefs.secVitals { vitalsGrid(s) }
                            if prefs.secSplash { splashCard(s) }
                            if prefs.secServices { servicesCard(s) }
                            if prefs.secStorage { storageCard(s) }
                        }
                        if prefs.secToday { todayCard }
                    }
                    .padding(12)
                }
                .frame(maxHeight: 540)
            }

            Divider()
            footer
        }
        .frame(width: 360)
    }

    private var header: some View {
        HStack(spacing: 8) {
            Circle()
                .fill(statusColor(store.overallStatus))
                .frame(width: 8, height: 8)
            VStack(alignment: .leading, spacing: 1) {
                Text("Mac Studio")
                    .font(.system(size: 13.5, weight: .semibold))
                if let hw = store.snap?.hardware {
                    Text("\(hw.chip) · \(hw.cpuTotal)c · \(Int((hw.memTotalBytes / 1_073_741_824).rounded())) GB · up \(fmtUptime(hw.uptimeSeconds))")
                        .font(.system(size: 11))
                        .foregroundColor(.secondary)
                        .monospacedDigit()
                } else {
                    Text(store.error ?? "Connecting…")
                        .font(.system(size: 11))
                        .foregroundColor(.secondary)
                }
            }
            Spacer()
            Button {
                showCustomize.toggle()
            } label: {
                Image(systemName: showCustomize ? "xmark" : "slider.horizontal.3")
                    .font(.system(size: 12.5, weight: .medium))
            }
            .buttonStyle(.borderless)
            .help("Customize visible metrics")

            Button {
                store.refreshNow()
            } label: {
                Image(systemName: "arrow.clockwise")
                    .font(.system(size: 12.5, weight: .medium))
            }
            .buttonStyle(.borderless)
            .disabled(store.isRefreshing)
            .help("Refresh now")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
    }

    private func offlineBanner(_ err: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "wifi.exclamationmark").foregroundColor(.hdOver)
            VStack(alignment: .leading, spacing: 2) {
                Text("Can't reach Studio").font(.system(size: 12.5, weight: .semibold))
                Text("\(err) — check Tailscale on your laptop.").font(.caption).foregroundColor(.secondary)
            }
            Spacer()
        }
        .padding(10)
        .background(Color.hdOver.opacity(0.10))
        .clipShape(RoundedRectangle(cornerRadius: 8))
    }

    private func vitalsGrid(_ s: StudioSnapshot) -> some View {
        LazyVGrid(columns: [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)], spacing: 8) {
            // CPU
            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    Label("CPU", systemImage: "cpu").font(.caption).foregroundColor(.secondary)
                    Spacer()
                    Text("\(Int(s.cpu.userPct.rounded()))u \(Int(s.cpu.sysPct.rounded()))s")
                        .font(.system(size: 10.5)).foregroundColor(.secondary).monospacedDigit()
                }
                Text(String(format: "%.1f%%", s.cpu.totalPct))
                    .font(.system(size: 20, weight: .semibold, design: .rounded)).monospacedDigit()
                MiniSparkline(values: s.history.map(\.cpuPct), maxVal: 100, color: .hdAccent)
            }
            .padding(10)
            .background(Color.primary.opacity(0.04))
            .clipShape(RoundedRectangle(cornerRadius: 9))

            // GPU
            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    Label("GPU", systemImage: "gauge.with.dots.needle.33percent").font(.caption).foregroundColor(.secondary)
                    Spacer()
                    Text("\(fmtBytes(s.gpu.allocBytes))").font(.system(size: 10.5)).foregroundColor(.secondary).monospacedDigit()
                }
                Text("\(Int(s.gpu.devicePct.rounded()))%")
                    .font(.system(size: 20, weight: .semibold, design: .rounded)).monospacedDigit()
                MiniSparkline(values: s.history.map(\.gpuPct), maxVal: 100, color: .hdGpu)
            }
            .padding(10)
            .background(Color.primary.opacity(0.04))
            .clipShape(RoundedRectangle(cornerRadius: 9))

            // Memory
            VStack(alignment: .leading, spacing: 5) {
                HStack {
                    Label("Memory", systemImage: "memorychip").font(.caption).foregroundColor(.secondary)
                    Spacer()
                    Text("\(Int(s.memory.pressurePct.rounded()))%")
                        .font(.system(size: 10, weight: .semibold))
                        .padding(.horizontal, 5).padding(.vertical, 1)
                        .background(statusColor(s.memory.pressureLevel).opacity(0.18))
                        .foregroundColor(statusColor(s.memory.pressureLevel))
                        .clipShape(Capsule())
                }
                HStack(alignment: .firstTextBaseline, spacing: 3) {
                    Text(String(format: "%.1f", s.memory.usedBytes / 1_073_741_824))
                        .font(.system(size: 20, weight: .semibold, design: .rounded)).monospacedDigit()
                    Text("/ \(Int((s.memory.totalBytes / 1_073_741_824).rounded())) GB")
                        .font(.caption).foregroundColor(.secondary).monospacedDigit()
                }
                GeometryReader { geo in
                    let tot = max(1, s.memory.totalBytes)
                    HStack(spacing: 1.5) {
                        Color.hdMem.frame(width: geo.size.width * CGFloat(s.memory.appBytes / tot))
                        Color.hdWarn.frame(width: geo.size.width * CGFloat(s.memory.wiredBytes / tot))
                        Color.hdOver.frame(width: geo.size.width * CGFloat(s.memory.compressedBytes / tot))
                        Color.hdAccent.opacity(0.35).frame(width: geo.size.width * CGFloat(s.memory.cachedBytes / tot))
                        Spacer(minLength: 0)
                    }
                    .background(Color.primary.opacity(0.08))
                    .clipShape(Capsule())
                }
                .frame(height: 6)
            }
            .padding(10)
            .background(Color.primary.opacity(0.04))
            .clipShape(RoundedRectangle(cornerRadius: 9))

            // Network
            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    Label("Network", systemImage: "network").font(.caption).foregroundColor(.secondary)
                    Spacer()
                    Text("\(s.network.tailscale.onlinePeers) peers")
                        .font(.system(size: 10.5))
                        .foregroundColor(s.network.tailscale.connected ? .hdOk : .hdOver)
                        .monospacedDigit()
                }
                VStack(alignment: .leading, spacing: 1) {
                    Text("↓ \(fmtRate(s.network.rxBytesPerSec))")
                        .font(.system(size: 12.5, weight: .semibold)).monospacedDigit()
                    Text("↑ \(fmtRate(s.network.txBytesPerSec))")
                        .font(.system(size: 11.5)).foregroundColor(.secondary).monospacedDigit()
                }
                MiniSparkline(values: s.history.map(\.rxBps), maxVal: 65_536, color: .hdAccent)
            }
            .padding(10)
            .background(Color.primary.opacity(0.04))
            .clipShape(RoundedRectangle(cornerRadius: 9))
        }
    }

    private func splashCard(_ s: StudioSnapshot) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack {
                Label("Splash AI", systemImage: "sparkles")
                    .font(.system(size: 12, weight: .semibold))
                Spacer()
                HStack(spacing: 5) {
                    Circle().fill(statusColor(s.splash.engineState)).frame(width: 6, height: 6)
                    Text(s.splash.engineState.capitalized)
                        .font(.system(size: 11, weight: .medium))
                        .foregroundColor(statusColor(s.splash.engineState))
                }
            }
            if let m = s.splash.activeModel {
                Text(m.shortName)
                    .font(.system(size: 12.5, weight: .semibold, design: .monospaced))
                    .lineLimit(1)
                    .truncationMode(.middle)
                HStack(spacing: 10) {
                    Text(fmtCtx(m.contextLength))
                    Text("RAM \(fmtBytes(s.splash.rssBytes))")
                    if let ms = s.splash.latencyMs { Text("\(ms) ms") }
                    Spacer()
                    if let splashSvc = s.services.first(where: { $0.id == "splash" }), splashSvc.canRestart {
                        Button("Restart") {
                            Task { await store.restartService(splashSvc) }
                        }
                        .font(.system(size: 11, weight: .medium))
                        .buttonStyle(.borderless)
                        .disabled(store.restartingId == "splash")
                    }
                }
                .font(.system(size: 11))
                .foregroundColor(.secondary)
                .monospacedDigit()
            } else {
                Text("No active model on :8000").font(.caption).foregroundColor(.secondary)
            }
        }
        .padding(10)
        .background(Color.primary.opacity(0.04))
        .clipShape(RoundedRectangle(cornerRadius: 9))
    }

    private func servicesCard(_ s: StudioSnapshot) -> some View {
        let up = s.counts["up"] ?? 0
        let list = showAllServices ? s.services : Array(s.services.prefix(6))
        return VStack(alignment: .leading, spacing: 6) {
            HStack {
                Label("Services", systemImage: "bolt.horizontal.circle")
                    .font(.system(size: 12, weight: .semibold))
                Spacer()
                Text("\(up)/\(s.services.count) up")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundColor(up == s.services.count ? .hdOk : .hdWarn)
                    .monospacedDigit()
            }

            ForEach(list) { svc in
                HStack(spacing: 7) {
                    Circle().fill(statusColor(svc.state)).frame(width: 6.5, height: 6.5)
                    Text(svc.name).font(.system(size: 12, weight: .medium)).lineLimit(1)
                    Spacer(minLength: 4)
                    Text(svc.detail)
                        .font(.system(size: 11))
                        .foregroundColor(.secondary)
                        .lineLimit(1)
                        .truncationMode(.tail)
                    if svc.canRestart && svc.state != "up" {
                        Button {
                            Task { await store.restartService(svc) }
                        } label: {
                            Image(systemName: "arrow.trianglehead.2.clockwise")
                                .font(.system(size: 10.5))
                        }
                        .buttonStyle(.borderless)
                        .help("Restart \(svc.name)")
                    }
                }
                .padding(.vertical, 1.5)
            }

            if s.services.count > 6 {
                Button(showAllServices ? "Show fewer" : "Show all \(s.services.count) services") {
                    showAllServices.toggle()
                }
                .font(.system(size: 11, weight: .medium))
                .buttonStyle(.borderless)
                .foregroundColor(.hdAccent)
                .padding(.top, 2)
            }
        }
        .padding(10)
        .background(Color.primary.opacity(0.04))
        .clipShape(RoundedRectangle(cornerRadius: 9))
    }

    private func storageCard(_ s: StudioSnapshot) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack {
                Label("Storage", systemImage: "externaldrive")
                    .font(.system(size: 12, weight: .semibold))
                Spacer()
                Text("\(s.disks.count) volumes").font(.system(size: 11)).foregroundColor(.secondary)
            }
            ForEach(s.disks) { d in
                VStack(alignment: .leading, spacing: 3) {
                    HStack {
                        Text(d.name).font(.system(size: 11.5, weight: .medium)).lineLimit(1)
                        Spacer()
                        Text("\(Int(d.usedPct.rounded()))% · \(fmtBytes(d.availBytes)) free")
                            .font(.system(size: 11))
                            .foregroundColor(d.state == "ok" ? .secondary : statusColor(d.state))
                            .monospacedDigit()
                    }
                    GeometryReader { geo in
                        ZStack(alignment: .leading) {
                            Capsule().fill(Color.primary.opacity(0.08))
                            Capsule()
                                .fill(d.state == "ok" ? Color.hdAccent : statusColor(d.state))
                                .frame(width: geo.size.width * CGFloat(min(100, d.usedPct) / 100))
                        }
                    }
                    .frame(height: 4.5)
                }
            }
        }
        .padding(10)
        .background(Color.primary.opacity(0.04))
        .clipShape(RoundedRectangle(cornerRadius: 9))
    }

    @ViewBuilder
    private var todayCard: some View {
        let wx = store.dash?.snapshot?.sources?.weather?.weather
        let nextEv = store.dash?.snapshot?.sources?.calendar?.items?.first
        let replies = store.dash?.snapshot?.sources?.overnight?.items?.count ?? 0
        if wx != nil || nextEv != nil || replies > 0 {
            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Label("Today", systemImage: "sun.max")
                        .font(.system(size: 12, weight: .semibold))
                    Spacer()
                    if let wx {
                        Text("\(wx.high)° / \(wx.low)° · \(wx.location)")
                            .font(.system(size: 11)).foregroundColor(.secondary).monospacedDigit()
                    }
                }
                if let ev = nextEv, let title = ev.title {
                    HStack(spacing: 6) {
                        Image(systemName: "calendar").font(.caption).foregroundColor(.hdAccent)
                        Text(title).font(.system(size: 12)).lineLimit(1)
                        Spacer()
                        if let lbl = ev.label {
                            Text(lbl).font(.system(size: 11)).foregroundColor(.secondary)
                        }
                    }
                }
                if replies > 0 {
                    HStack(spacing: 6) {
                        Image(systemName: "envelope").font(.caption).foregroundColor(.secondary)
                        Text("\(replies) overnight message\(replies == 1 ? "" : "s")")
                            .font(.system(size: 11.5)).foregroundColor(.secondary)
                    }
                }
            }
            .padding(10)
            .background(Color.primary.opacity(0.04))
            .clipShape(RoundedRectangle(cornerRadius: 9))
        }
    }

    private var customizeView: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                VStack(alignment: .leading, spacing: 6) {
                    Text("Show in Menu Bar")
                        .font(.system(size: 12, weight: .semibold))
                    Text("Pick which live values appear beside the icon.")
                        .font(.caption).foregroundColor(.secondary)
                    Toggle("CPU %", isOn: $prefs.barCPU)
                    Toggle("GPU %", isOn: $prefs.barGPU)
                    Toggle("Memory Used (GB)", isOn: $prefs.barMem)
                    Toggle("Splash Active Model", isOn: $prefs.barSplash)
                    Toggle("Services Up Count", isOn: $prefs.barServices)
                    Toggle("Network Download Rate", isOn: $prefs.barNet)
                    Toggle("Today Weather High", isOn: $prefs.barWeather)
                }
                .toggleStyle(.checkbox)

                Divider()

                VStack(alignment: .leading, spacing: 6) {
                    Text("Sections in Popover")
                        .font(.system(size: 12, weight: .semibold))
                    Toggle("System Vitals & Sparklines", isOn: $prefs.secVitals)
                    Toggle("Splash AI", isOn: $prefs.secSplash)
                    Toggle("Studio Services", isOn: $prefs.secServices)
                    Toggle("Storage Volumes", isOn: $prefs.secStorage)
                    Toggle("Today (Weather & Calendar)", isOn: $prefs.secToday)
                }
                .toggleStyle(.checkbox)

                Divider()

                VStack(alignment: .leading, spacing: 8) {
                    Text("Connection & Startup")
                        .font(.system(size: 12, weight: .semibold))
                    Picker("Refresh", selection: $prefs.refreshSec) {
                        Text("2s").tag(2)
                        Text("3s").tag(3)
                        Text("5s").tag(5)
                        Text("15s").tag(15)
                    }
                    .pickerStyle(.segmented)
                    .onChange(of: prefs.refreshSec) { _, _ in store.startPolling() }

                    Toggle("Launch at login", isOn: Binding(
                        get: { prefs.launchAtLogin },
                        set: { prefs.setLaunchAtLogin($0) }
                    ))
                    .toggleStyle(.checkbox)

                    TextField("Dashboard URL", text: $prefs.baseURL)
                        .textFieldStyle(.roundedBorder)
                        .font(.system(size: 11.5, design: .monospaced))
                }
            }
            .padding(14)
        }
        .frame(maxHeight: 500)
    }

    private var footer: some View {
        HStack {
            if let t = store.lastUpdated {
                Text("Live · \(t, style: .time)")
                    .font(.system(size: 11))
                    .foregroundColor(.secondary)
                    .monospacedDigit()
            } else {
                Text("Connecting…").font(.system(size: 11)).foregroundColor(.secondary)
            }
            Spacer()
            Button("Dashboard ↗") {
                let base = prefs.baseURL.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                if let url = URL(string: "\(base)/t/systems") {
                    NSWorkspace.shared.open(url)
                }
            }
            .font(.system(size: 11.5, weight: .medium))
            .buttonStyle(.borderless)

            Button("Quit") {
                NSApplication.shared.terminate(nil)
            }
            .font(.system(size: 11.5))
            .foregroundColor(.secondary)
            .buttonStyle(.borderless)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
    }
}

// MARK: - AppKit Status Bar Controller (Left-click = Dashboard, Right-click = Popover)

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    private let prefs = MonitorPrefs()
    private lazy var store = MonitorStore(prefs: prefs)
    private var statusItem: NSStatusItem!
    private var popover: NSPopover!
    private var cancellables = Set<AnyCancellable>()
    private var eventMonitor: Any?

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)

        let pop = NSPopover()
        pop.behavior = .transient
        pop.animates = true
        pop.contentViewController = NSHostingController(rootView: PopoverContent(store: store, prefs: prefs))
        popover = pop

        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let btn = item.button {
            btn.imagePosition = .imageLeading
            btn.sendAction(on: [.leftMouseUp, .rightMouseUp])
            btn.target = self
            btn.action = #selector(handleStatusClick(_:))
            btn.toolTip = "Left-click: Open Studio Dashboard · Right-click: Live Menu"
        }
        statusItem = item

        updateStatusButton()

        store.objectWillChange
            .merge(with: prefs.objectWillChange)
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in
                Task { @MainActor [weak self] in self?.updateStatusButton() }
            }
            .store(in: &cancellables)

        eventMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] _ in
            Task { @MainActor [weak self] in
                if self?.popover.isShown == true {
                    self?.popover.performClose(nil)
                }
            }
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        if let m = eventMonitor { NSEvent.removeMonitor(m) }
    }

    private func nsStatusColor(_ state: String) -> NSColor {
        switch state {
        case "up", "ok", "normal": return NSColor(red: 0.247, green: 0.839, blue: 0.557, alpha: 1)
        case "degraded", "warn": return NSColor(red: 0.949, green: 0.706, blue: 0.255, alpha: 1)
        case "down", "over", "critical": return NSColor(red: 0.957, green: 0.365, blue: 0.384, alpha: 1)
        default: return .secondaryLabelColor
        }
    }

    private func updateStatusButton() {
        guard let btn = statusItem?.button else { return }
        let symName = store.overallStatus == "down" ? "exclamationmark.triangle.fill" : "desktopcomputer"
        let cfg = NSImage.SymbolConfiguration(pointSize: 13, weight: .medium)
            .applying(.init(paletteColors: [nsStatusColor(store.overallStatus), .labelColor]))
        let img = NSImage(systemSymbolName: symName, accessibilityDescription: "Studio Monitor")?
            .withSymbolConfiguration(cfg)
        img?.isTemplate = false
        btn.image = img

        let text = store.menuBarText
        if text.isEmpty {
            btn.attributedTitle = NSAttributedString(string: "")
        } else {
            let font = NSFont.monospacedDigitSystemFont(ofSize: 12, weight: .medium)
            let attr = NSMutableAttributedString(string: " ", attributes: [.font: font])
            let segs = text.components(separatedBy: " | ")
            for (i, seg) in segs.enumerated() {
                if i > 0 {
                    attr.append(NSAttributedString(string: " | ", attributes: [
                        .font: NSFont.systemFont(ofSize: 11, weight: .regular),
                        .foregroundColor: NSColor.tertiaryLabelColor,
                    ]))
                }
                attr.append(NSAttributedString(string: seg, attributes: [.font: font]))
            }
            btn.attributedTitle = attr
        }
    }

    @objc private func handleStatusClick(_ sender: NSStatusBarButton) {
        let ev = NSApp.currentEvent
        let isRightClick = ev?.type == .rightMouseUp || (ev?.modifierFlags.contains(.control) == true)
        if isRightClick {
            if popover.isShown {
                popover.performClose(sender)
            } else {
                popover.show(relativeTo: sender.bounds, of: sender, preferredEdge: .minY)
                NSApp.activate(ignoringOtherApps: true)
            }
        } else {
            if popover.isShown { popover.performClose(sender) }
            let base = prefs.baseURL.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            if let url = URL(string: "\(base)/t/systems") {
                NSWorkspace.shared.open(url)
            }
        }
    }
}

@main
struct StudioMonitorApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) var appDelegate

    var body: some Scene {
        Settings { EmptyView() }
    }
}
