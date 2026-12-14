import AppKit
import Combine
import Darwin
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

// MARK: - Machine Targets

struct MachineTarget: Codable, Identifiable, Equatable {
    enum Kind: String, Codable {
        case remote
        case local
    }

    let id: String
    var name: String
    let kind: Kind
    var baseURL: String?

    var subtitle: String {
        kind == .local ? "This Mac · Local" : "Remote · Tailnet"
    }
}

func localMacDisplayName() -> String {
    let host = Host.current().localizedName ?? ProcessInfo.processInfo.hostName
    let lower = host.lowercased()
    if lower.contains("macbook pro") { return "MacBook Pro" }
    if lower.contains("macbook air") { return "MacBook Air" }
    if lower.contains("mac studio") { return "This Mac Studio" }
    if lower.contains("mac mini") { return "Mac mini" }
    if lower.contains("imac") { return "iMac" }
    return "This Mac"
}

// MARK: - Local macOS Collector (zero-sudo native telemetry for "This Mac")

final class LocalMacCollector: @unchecked Sendable {
    private let lock = NSLock()
    private var prevUser: UInt64 = 0
    private var prevSys: UInt64 = 0
    private var prevIdle: UInt64 = 0
    private var prevNice: UInt64 = 0
    private var hasCpuBaseline = false

    private var prevRx: Double = 0
    private var prevTx: Double = 0
    private var prevNetAt: TimeInterval = 0

    private var tailscaleCacheAt: TimeInterval = 0
    private var tailscaleCache = StudioSnapshot.Network.Tailscale(connected: false, ip: nil, onlinePeers: 0, totalPeers: 0)

    private var history: [StudioSnapshot.HistoryPoint] = []
    private let staticChip: String
    private let staticCpuTotal: Int
    private let staticMemTotal: Double
    private let staticHostname: String
    private let session: URLSession

    init() {
        self.staticChip = Self.sysctlString("machdep.cpu.brand_string") ?? "Apple Silicon"
        self.staticCpuTotal = ProcessInfo.processInfo.processorCount
        self.staticMemTotal = Double(ProcessInfo.processInfo.physicalMemory)
        self.staticHostname = ProcessInfo.processInfo.hostName.replacingOccurrences(of: ".local", with: "")
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 1.2
        cfg.timeoutIntervalForResource = 1.8
        self.session = URLSession(configuration: cfg)
    }

    private static func sysctlString(_ name: String) -> String? {
        var size = 0
        guard sysctlbyname(name, nil, &size, nil, 0) == 0, size > 0 else { return nil }
        var buf = [CChar](repeating: 0, count: size)
        guard sysctlbyname(name, &buf, &size, nil, 0) == 0 else { return nil }
        return String(cString: buf).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func run(_ path: String, _ args: [String], extraEnv: [String: String]? = nil) -> String {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: path)
        proc.arguments = args
        if let extraEnv {
            var env = ProcessInfo.processInfo.environment
            for (k, v) in extraEnv { env[k] = v }
            proc.environment = env
        }
        let pipe = Pipe()
        proc.standardOutput = pipe
        proc.standardError = Pipe()
        do {
            try proc.run()
            let data = pipe.fileHandleForReading.readDataToEndOfFile()
            proc.waitUntilExit()
            return String(data: data, encoding: .utf8) ?? ""
        } catch {
            return ""
        }
    }

    private func sampleCPU() -> StudioSnapshot.CPU {
        var numCPUs: natural_t = 0
        var cpuInfo: processor_info_array_t?
        var numCpuInfo: mach_msg_type_number_t = 0
        let kr = host_processor_info(mach_host_self(), PROCESSOR_CPU_LOAD_INFO, &numCPUs, &cpuInfo, &numCpuInfo)
        guard kr == KERN_SUCCESS, let info = cpuInfo else {
            return .init(totalPct: 0, userPct: 0, sysPct: 0)
        }
        defer {
            let size = vm_size_t(numCpuInfo) * vm_size_t(MemoryLayout<integer_t>.stride)
            vm_deallocate(mach_task_self_, vm_address_t(bitPattern: info), size)
        }
        var u: UInt64 = 0, s: UInt64 = 0, i: UInt64 = 0, n: UInt64 = 0
        let stride = Int(CPU_STATE_MAX)
        for cpu in 0..<Int(numCPUs) {
            let base = cpu * stride
            u += UInt64(UInt32(bitPattern: info[base + Int(CPU_STATE_USER)]))
            s += UInt64(UInt32(bitPattern: info[base + Int(CPU_STATE_SYSTEM)]))
            i += UInt64(UInt32(bitPattern: info[base + Int(CPU_STATE_IDLE)]))
            n += UInt64(UInt32(bitPattern: info[base + Int(CPU_STATE_NICE)]))
        }
        lock.lock()
        defer { lock.unlock() }
        if !hasCpuBaseline {
            prevUser = u; prevSys = s; prevIdle = i; prevNice = n
            hasCpuBaseline = true
            let tot = Double(max(1, u + s + i + n))
            let up = Double(u + n) / tot * 100
            let sp = Double(s) / tot * 100
            return .init(totalPct: min(100, (up + sp).rounded(to: 1)), userPct: up.rounded(to: 1), sysPct: sp.rounded(to: 1))
        }
        let du = u >= prevUser ? u - prevUser : 0
        let ds = s >= prevSys ? s - prevSys : 0
        let di = i >= prevIdle ? i - prevIdle : 0
        let dn = n >= prevNice ? n - prevNice : 0
        prevUser = u; prevSys = s; prevIdle = i; prevNice = n
        let tot = Double(max(1, du + ds + di + dn))
        let up = Double(du + dn) / tot * 100
        let sp = Double(ds) / tot * 100
        return .init(totalPct: min(100, (up + sp).rounded(to: 1)), userPct: up.rounded(to: 1), sysPct: sp.rounded(to: 1))
    }

    private func sampleGPU() -> StudioSnapshot.GPU {
        let raw = Self.run("/usr/sbin/ioreg", ["-r", "-d", "1", "-w", "0", "-c", "IOAccelerator"])
        func num(_ key: String) -> Double {
            guard let r = raw.range(of: "\"\(key)\"=") else { return 0 }
            let rest = raw[r.upperBound...]
            let digits = rest.prefix { $0.isNumber }
            return Double(digits) ?? 0
        }
        var model = staticChip
        if let m = firstMatch(#""model"\s*=\s*"([^"]+)""#, in: raw) { model = m }
        let cores = Int(firstMatch(#""gpu-core-count"\s*=\s*(\d+)"#, in: raw) ?? "0") ?? 0
        return .init(
            model: model,
            cores: cores,
            devicePct: min(100, num("Device Utilization %")),
            rendererPct: min(100, num("Renderer Utilization %")),
            tilerPct: min(100, num("Tiler Utilization %")),
            allocBytes: num("Alloc system memory"),
            inUseBytes: num("In use system memory")
        )
    }

    private func sampleMemory() -> StudioSnapshot.Memory {
        let vm = Self.run("/usr/bin/vm_stat", [])
        let pageSize = Double(firstMatch(#"page size of (\d+) bytes"#, in: vm) ?? "16384") ?? 16384
        func pages(_ label: String) -> Double {
            Double(firstMatch("(?m)^\(NSRegularExpression.escapedPattern(for: label)):\\s*(\\d+)", in: vm) ?? "0") ?? 0
        }
        let anon = pages("Anonymous pages")
        let purgeable = pages("Pages purgeable")
        let wired = pages("Pages wired down")
        let compressed = pages("Pages occupied by compressor")
        let fileBacked = pages("File-backed pages")

        let appBytes = max(0, anon - purgeable) * pageSize
        let wiredBytes = wired * pageSize
        let compressedBytes = compressed * pageSize
        let cachedBytes = (fileBacked + purgeable) * pageSize
        let usedBytes = min(staticMemTotal, appBytes + wiredBytes + compressedBytes)
        let usedPct = staticMemTotal > 0 ? ((usedBytes / staticMemTotal) * 100).rounded(to: 1) : 0

        let swapOut = Self.run("/usr/sbin/sysctl", ["-n", "vm.swapusage"])
        let swapUsedBytes = parseSwapUsed(swapOut)

        let pLvl = Int(Self.run("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"]).trimmingCharacters(in: .whitespacesAndNewlines)) ?? 1
        let pressureLevel = pLvl >= 4 ? "critical" : pLvl >= 2 ? "warn" : "normal"
        let mpOut = Self.run("/usr/bin/memory_pressure", ["-Q"])
        let freePct = Double(firstMatch(#"free percentage:\s*(\d+)%"#, in: mpOut) ?? "")
        let pressurePct = freePct.map { max(0, min(100, 100 - $0)) } ?? usedPct

        return .init(
            totalBytes: staticMemTotal,
            usedBytes: usedBytes,
            appBytes: appBytes,
            wiredBytes: wiredBytes,
            compressedBytes: compressedBytes,
            cachedBytes: cachedBytes,
            swapUsedBytes: swapUsedBytes,
            usedPct: usedPct,
            pressureLevel: pressureLevel,
            pressurePct: pressurePct
        )
    }

    private func parseSwapUsed(_ text: String) -> Double {
        guard let regex = try? NSRegularExpression(pattern: #"used\s*=\s*([\d.]+)\s*([KMG]?)"#, options: [.caseInsensitive]),
              let match = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
              let valR = Range(match.range(at: 1), in: text),
              let val = Double(text[valR]) else { return 0 }
        let unit: String = Range(match.range(at: 2), in: text).map { String(text[$0]).uppercased() } ?? "M"
        let mult: Double = unit == "G" ? 1_073_741_824 : unit == "K" ? 1024 : 1_048_576
        return val * mult
    }

    private func sampleNetwork() -> StudioSnapshot.Network {
        let raw = Self.run("/usr/sbin/netstat", ["-ibn"])
        var rx: Double = 0
        var tx: Double = 0
        var primary = "en0"
        var best: Double = -1
        var seen = Set<String>()

        for line in raw.split(separator: "\n") {
            let parts = line.split(whereSeparator: { $0.isWhitespace }).map(String.init)
            guard parts.count >= 10 else { continue }
            let iface = parts[0]
            guard iface.hasPrefix("en"), iface.dropFirst(2).allSatisfy(\.isNumber),
                  parts[2].hasPrefix("<Link#"), !seen.contains(iface) else { continue }
            seen.insert(iface)
            let hasAddr = parts.count >= 11 && !parts[3].allSatisfy(\.isNumber)
            let ib = Double(parts[hasAddr ? 6 : 5]) ?? 0
            let ob = Double(parts[hasAddr ? 9 : 8]) ?? 0
            rx += ib
            tx += ob
            if ib + ob > best {
                best = ib + ob
                primary = iface
            }
        }

        let now = Date().timeIntervalSince1970
        lock.lock()
        var rxRate: Double = 0
        var txRate: Double = 0
        if prevNetAt > 0 {
            let dt = max(0.2, now - prevNetAt)
            rxRate = max(0, (rx - prevRx) / dt)
            txRate = max(0, (tx - prevTx) / dt)
        }
        prevRx = rx; prevTx = tx; prevNetAt = now
        let needTs = now - tailscaleCacheAt > 15
        var ts = tailscaleCache
        lock.unlock()

        if needTs {
            ts = probeLocalTailscale()
            lock.lock()
            tailscaleCache = ts
            tailscaleCacheAt = now
            lock.unlock()
        }

        return .init(interface: primary, rxBytesPerSec: rxRate, txBytesPerSec: txRate, tailscale: ts)
    }

    private func probeLocalTailscale() -> StudioSnapshot.Network.Tailscale {
        let bin = "/Applications/Tailscale.app/Contents/MacOS/Tailscale"
        guard FileManager.default.isExecutableFile(atPath: bin) else {
            return .init(connected: false, ip: nil, onlinePeers: 0, totalPeers: 0)
        }
        let raw = Self.run(bin, ["status", "--json"], extraEnv: ["TAILSCALE_BE_CLI": "1"])
        guard let data = raw.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return .init(connected: false, ip: nil, onlinePeers: 0, totalPeers: 0)
        }
        let connected = (obj["BackendState"] as? String) == "Running"
        let ip = (obj["TailscaleIPs"] as? [String])?.first
        let peers = (obj["Peer"] as? [String: [String: Any]])?.values ?? Dictionary<String, [String: Any]>().values
        let online = peers.filter { ($0["Online"] as? Bool) == true }.count
        return .init(connected: connected, ip: ip, onlinePeers: online, totalPeers: peers.count)
    }

    private func sampleDisks() -> [StudioSnapshot.Disk] {
        let raw = Self.run("/bin/df", ["-k"])
        var out: [StudioSnapshot.Disk] = []
        var seen = Set<String>()
        let minBytes: Double = 8 * 1_073_741_824

        for line in raw.split(separator: "\n").dropFirst() {
            let s = String(line)
            guard let regex = try? NSRegularExpression(pattern: #"^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%\s+\d+\s+\d+\s+\S+\s+(.+)$"#),
                  let m = regex.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)),
                  let fsR = Range(m.range(at: 1), in: s),
                  let blkR = Range(m.range(at: 2), in: s),
                  let usedR = Range(m.range(at: 3), in: s),
                  let availR = Range(m.range(at: 4), in: s),
                  let mntR = Range(m.range(at: 6), in: s) else { continue }
            let fs = String(s[fsR])
            let mount = String(s[mntR]).trimmingCharacters(in: .whitespaces)
            guard fs.hasPrefix("/dev/"),
                  mount == "/System/Volumes/Data" || mount.hasPrefix("/Volumes/"),
                  !seen.contains(mount) else { continue }
            seen.insert(mount)
            let total = (Double(s[blkR]) ?? 0) * 1024
            let avail = (Double(s[availR]) ?? 0) * 1024
            let rawUsed = (Double(s[usedR]) ?? 0) * 1024
            guard total >= minBytes else { continue }
            let used = mount == "/System/Volumes/Data" ? max(rawUsed, total - avail) : rawUsed
            let pct = total > 0 ? min(100, ((used / total) * 100).rounded(to: 1)) : 0
            let isInternal = mount == "/System/Volumes/Data"
            let name = isInternal ? "Macintosh HD" : mount.replacingOccurrences(of: "/Volumes/", with: "")
            let state = pct >= 95 ? "over" : pct >= 85 ? "warn" : "ok"
            out.append(.init(mount: mount, name: name, internalDrive: isInternal, totalBytes: total, usedBytes: used, availBytes: avail, usedPct: pct, state: state))
        }
        return out.sorted { a, b in
            if a.internalDrive != b.internalDrive { return a.internalDrive }
            return a.usedPct > b.usedPct
        }
    }

    private func fetchJSON(_ urlStr: String) async -> (ok: Bool, ms: Int, obj: [String: Any]?) {
        guard let url = URL(string: urlStr) else { return (false, 0, nil) }
        let t0 = Date()
        do {
            let (data, resp) = try await session.data(from: url)
            let ms = Int(Date().timeIntervalSince(t0) * 1000)
            let ok = ((resp as? HTTPURLResponse)?.statusCode ?? 500) < 500
            let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            return (ok, ms, obj)
        } catch {
            return (false, 0, nil)
        }
    }

    private func shortModel(_ id: String) -> String {
        let tail = id.contains("/") ? id.split(separator: "/").dropFirst().joined(separator: "/") : id
        return tail.replacingOccurrences(of: "-GGUF", with: "", options: .caseInsensitive)
    }

    func collect() async -> StudioSnapshot {
        let cpu = sampleCPU()
        let gpu = sampleGPU()
        let mem = sampleMemory()
        let net = sampleNetwork()
        let disks = sampleDisks()

        // Uptime & load avg
        let uptimeSec = Int(ProcessInfo.processInfo.systemUptime)
        var loads = [Double](repeating: 0, count: 3)
        getloadavg(&loads, 3)
        let loadAvg = loads.map { ($0 * 100).rounded() / 100 }

        // Local Splash & Router check
        async let splashHealth = fetchJSON("http://127.0.0.1:8000/health")
        async let splashModels = fetchJSON("http://127.0.0.1:8000/v1/models")
        async let routerModels = fetchJSON("http://127.0.0.1:8080/v1/models")
        let (sh, sm, rm) = await (splashHealth, splashModels, routerModels)

        var activeModel: StudioSnapshot.Splash.ActiveModel?
        if let arr = sm.obj?["data"] as? [[String: Any]], let first = arr.first, let id = first["id"] as? String {
            let ctx = (first["context_length"] as? Int) ?? (first["max_model_len"] as? Int) ?? 0
            let vision = (first["vision"] as? Bool) ?? false
            let reasoningObj = first["reasoning"] as? [String: Any]
            let thinks = (reasoningObj?["thinks"] as? Bool) ?? false
            let defEff = reasoningObj?["default"] as? String
            activeModel = .init(id: id, shortName: shortModel(id), contextLength: ctx, vision: vision, reasoning: thinks, defaultEffort: defEff)
        }

        var routerList: [StudioSnapshot.Splash.ModelItem] = []
        if let arr = rm.obj?["data"] as? [[String: Any]] {
            routerList = arr.compactMap { m in
                guard let id = m["id"] as? String else { return nil }
                let active = (m["active"] as? Bool) ?? (activeModel?.id == id)
                let ctx = (m["context_length"] as? Int) ?? (m["max_model_len"] as? Int) ?? 0
                return .init(id: id, shortName: shortModel(id), active: active, contextLength: ctx)
            }
        }

        let splash = StudioSnapshot.Splash(
            engineState: sh.ok ? "up" : "down",
            routerState: rm.ok ? "up" : "down",
            latencyMs: sh.ok ? sh.ms : nil,
            activeModel: activeModel,
            models: routerList,
            rssBytes: 0,
            gpuAllocBytes: gpu.allocBytes
        )

        // Discover local LaunchAgents + Tailscale + Splash
        let lcRaw = Self.run("/bin/launchctl", ["list"])
        var lcMap: [String: (pid: Int?, exit: Int)] = [:]
        for line in lcRaw.split(separator: "\n").dropFirst() {
            let parts = line.split(maxSplits: 2, whereSeparator: { $0.isWhitespace }).map(String.init)
            guard parts.count == 3 else { continue }
            lcMap[parts[2]] = (Int(parts[0]), Int(parts[1]) ?? 0)
        }

        var services: [StudioSnapshot.StudioService] = []
        services.append(.init(
            id: "tailscale",
            name: "Tailscale",
            description: "Tailnet VPN",
            category: "network",
            state: net.tailscale.connected ? "up" : "down",
            detail: net.tailscale.connected ? "\(net.tailscale.ip ?? "Connected") · \(net.tailscale.onlinePeers)/\(net.tailscale.totalPeers) peers" : "Not running",
            cpuPct: 0, rssBytes: 0, port: nil, tailscaleUrl: nil, canRestart: false
        ))

        if sh.ok || lcMap["ai.inco.splash"] != nil {
            services.append(.init(
                id: "splash",
                name: "Splash",
                description: "Local Metal LLM engine",
                category: "ai",
                state: sh.ok ? "up" : "down",
                detail: activeModel.map { "Serving \($0.shortName) · \(sh.ms) ms" } ?? (sh.ok ? "Healthy · \(sh.ms) ms" : "Stopped"),
                cpuPct: 0, rssBytes: 0, port: 8000, tailscaleUrl: nil, canRestart: false
            ))
        }
        if rm.ok || lcMap["ai.inco.splash-router"] != nil {
            services.append(.init(
                id: "splash-router",
                name: "Splash Router",
                description: "Model proxy",
                category: "ai",
                state: rm.ok ? "up" : "down",
                detail: rm.ok ? "Routing \(routerList.count) models · \(rm.ms) ms" : "Stopped",
                cpuPct: 0, rssBytes: 0, port: 8080, tailscaleUrl: nil, canRestart: false
            ))
        }

        // User LaunchAgents in ~/Library/LaunchAgents
        let laDir = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/LaunchAgents")
        if let files = try? FileManager.default.contentsOfDirectory(atPath: laDir.path) {
            let skip = Set(["ai.inco.splash.plist", "ai.inco.splash-router.plist", "com.wil.studio-monitor-menubar.plist"])
            for f in files.sorted() where f.hasSuffix(".plist") && !skip.contains(f) {
                let label = String(f.dropLast(6))
                let shortName = label.split(separator: ".").last.map(String.init)?
                    .replacingOccurrences(of: "-", with: " ")
                    .capitalized ?? label
                let entry = lcMap[label]
                let state: String
                let detail: String
                if let e = entry {
                    if let pid = e.pid {
                        state = "up"; detail = "Running (pid \(pid))"
                    } else if e.exit == 0 || e.exit == -15 {
                        state = "up"; detail = "Loaded · last exit 0"
                    } else {
                        state = "degraded"; detail = "Last run exited \(e.exit)"
                    }
                } else {
                    state = "paused"; detail = "Not loaded"
                }
                services.append(.init(
                    id: label, name: shortName, description: label, category: "sync",
                    state: state, detail: detail, cpuPct: 0, rssBytes: 0, port: nil, tailscaleUrl: nil, canRestart: false
                ))
            }
        }

        let sev: [String: Int] = ["down": 0, "degraded": 1, "unknown": 2, "paused": 3, "up": 4]
        services.sort { (sev[$0.state] ?? 9) < (sev[$1.state] ?? 9) }

        var counts: [String: Int] = ["up": 0, "degraded": 0, "down": 0, "paused": 0, "unknown": 0]
        for s in services { counts[s.state, default: 0] += 1 }

        let nowMs = Date().timeIntervalSince1970 * 1000
        let pt = StudioSnapshot.HistoryPoint(
            t: nowMs,
            cpuPct: cpu.totalPct,
            gpuPct: gpu.devicePct,
            memUsedGb: (mem.usedBytes / 1_073_741_824).rounded(to: 2),
            rxBps: net.rxBytesPerSec,
            txBps: net.txBytesPerSec
        )
        let histCopy = appendHistory(pt)

        return StudioSnapshot(
            capturedAt: ISO8601DateFormatter().string(from: Date()),
            hardware: .init(
                chip: staticChip,
                hostname: staticHostname,
                cpuTotal: staticCpuTotal,
                gpuCores: gpu.cores,
                memTotalBytes: staticMemTotal,
                uptimeSeconds: uptimeSec,
                loadAvg: loadAvg,
                processCount: 0
            ),
            cpu: cpu,
            gpu: gpu,
            memory: mem,
            network: net,
            disks: disks,
            splash: splash,
            services: services,
            counts: counts,
            history: histCopy
        )
    }

    private func appendHistory(_ pt: StudioSnapshot.HistoryPoint) -> [StudioSnapshot.HistoryPoint] {
        lock.withLock {
            history.append(pt)
            if history.count > 60 { history.removeFirst(history.count - 60) }
            return history
        }
    }

    private func firstMatch(_ pattern: String, in text: String) -> String? {
        guard let regex = try? NSRegularExpression(pattern: pattern),
              let m = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
              m.numberOfRanges > 1,
              let r = Range(m.range(at: 1), in: text) else { return nil }
        return String(text[r])
    }
}

private extension Double {
    func rounded(to places: Int) -> Double {
        let p = pow(10.0, Double(places))
        return (self * p).rounded() / p
    }
}

// MARK: - Preferences

final class MonitorPrefs: ObservableObject {
    static let studioId = "mac-studio"
    static let localId = "this-mac"

    @AppStorage("baseURL") var baseURL = "https://wilburs-mac-studio.tail9cd25b.ts.net:9443"
    @AppStorage("selectedMachineId") var selectedMachineId = "mac-studio"
    @AppStorage("customMachinesJson") var customMachinesJson = "[]"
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

    var customMachines: [MachineTarget] {
        guard let data = customMachinesJson.data(using: .utf8),
              let list = try? JSONDecoder().decode([MachineTarget].self, from: data) else { return [] }
        return list
    }

    var allMachines: [MachineTarget] {
        [
            MachineTarget(id: Self.studioId, name: "Mac Studio", kind: .remote, baseURL: baseURL),
            MachineTarget(id: Self.localId, name: localMacDisplayName(), kind: .local, baseURL: nil),
        ] + customMachines
    }

    var selectedMachine: MachineTarget {
        allMachines.first(where: { $0.id == selectedMachineId }) ?? allMachines[0]
    }

    func addRemoteMachine(name: String, url: String) {
        let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanURL = url.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard !cleanName.isEmpty, !cleanURL.isEmpty else { return }
        var list = customMachines
        let id = "remote-\(UUID().uuidString.prefix(8))"
        list.append(MachineTarget(id: id, name: cleanName, kind: .remote, baseURL: cleanURL))
        saveCustomMachines(list)
        selectedMachineId = id
    }

    func removeCustomMachine(id: String) {
        let list = customMachines.filter { $0.id != id }
        saveCustomMachines(list)
        if selectedMachineId == id { selectedMachineId = Self.studioId }
    }

    private func saveCustomMachines(_ list: [MachineTarget]) {
        if let data = try? JSONEncoder().encode(list), let str = String(data: data, encoding: .utf8) {
            customMachinesJson = str
        }
    }

    func setLaunchAtLogin(_ on: Bool) {
        if on { LaunchAgentHelper.install() } else { LaunchAgentHelper.uninstall() }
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
            try FileManager.default.createDirectory(at: plistURL.deletingLastPathComponent(), withIntermediateDirectories: true)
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
    @Published var snapsByMachine: [String: StudioSnapshot] = [:]
    @Published var dash: DashboardLite?
    @Published var error: String?
    @Published var lastUpdated: Date?
    @Published var isRefreshing = false
    @Published var actionMessage: String?
    @Published var restartingId: String?

    let prefs: MonitorPrefs
    private let localCollector = LocalMacCollector()
    private var liveTask: Task<Void, Never>?
    private var dashTask: Task<Void, Never>?
    private let session: URLSession

    var currentMachine: MachineTarget { prefs.selectedMachine }
    var snap: StudioSnapshot? { snapsByMachine[currentMachine.id] }

    init(prefs: MonitorPrefs) {
        self.prefs = prefs
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 4
        cfg.timeoutIntervalForResource = 6
        self.session = URLSession(configuration: cfg)
        startPolling()
    }

    func selectMachine(_ id: String) {
        guard prefs.selectedMachineId != id else { return }
        prefs.selectedMachineId = id
        error = nil
        objectWillChange.send()
        Task { await fetchLive(force: true) }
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
        let machine = currentMachine
        if force { isRefreshing = true }
        defer { if force { isRefreshing = false } }

        if machine.kind == .local {
            let collector = localCollector
            let snapshot = await Task.detached(priority: .utility) {
                await collector.collect()
            }.value
            if currentMachine.id == machine.id {
                snapsByMachine[machine.id] = snapshot
                error = nil
                lastUpdated = Date()
            }
            return
        }

        let base = (machine.baseURL ?? prefs.baseURL).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let url = URL(string: "\(base)/api/systems/live\(force ? "?force=1" : "")") else {
            error = "Invalid dashboard URL"
            return
        }
        do {
            var req = URLRequest(url: url)
            req.cachePolicy = .reloadIgnoringLocalCacheData
            let (data, resp) = try await session.data(for: req)
            guard let http = resp as? HTTPURLResponse, http.statusCode == 200 else {
                let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
                if currentMachine.id == machine.id { error = "HTTP \(code)" }
                return
            }
            let decoded = try JSONDecoder().decode(StudioSnapshot.self, from: data)
            if currentMachine.id == machine.id {
                snapsByMachine[machine.id] = decoded
                error = nil
                lastUpdated = Date()
            }
        } catch {
            if currentMachine.id == machine.id {
                self.error = "\(machine.name) unreachable"
            }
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
        guard currentMachine.kind == .remote else { return }
        let base = (currentMachine.baseURL ?? prefs.baseURL).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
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

    var overallStatus: String {
        guard let s = snap else { return error != nil ? "down" : "unknown" }
        if (s.counts["down"] ?? 0) > 0 { return "down" }
        if (s.counts["degraded"] ?? 0) > 0 || s.memory.pressureLevel != "normal" || s.disks.contains(where: { $0.state == "over" }) {
            return "warn"
        }
        return "up"
    }

    var menuBarText: String {
        guard let s = snap else { return error != nil ? "Offline" : currentMachine.name }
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
    @State private var newMachineName = ""
    @State private var newMachineURL = ""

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
                            if prefs.secSplash && (s.splash.activeModel != nil || s.splash.engineState == "up" || store.currentMachine.kind == .remote) {
                                splashCard(s)
                            }
                            if prefs.secServices && !s.services.isEmpty { servicesCard(s) }
                            if prefs.secStorage && !s.disks.isEmpty { storageCard(s) }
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
                Menu {
                    ForEach(prefs.allMachines) { m in
                        Button {
                            store.selectMachine(m.id)
                        } label: {
                            HStack {
                                Image(systemName: m.kind == .local ? "laptopcomputer" : "desktopcomputer")
                                Text("\(m.name)  (\(m.kind == .local ? "This Mac" : "Remote"))")
                                if m.id == store.currentMachine.id {
                                    Image(systemName: "checkmark")
                                }
                            }
                        }
                    }
                    Divider()
                    Button {
                        showCustomize = true
                    } label: {
                        Label("Manage Machines…", systemImage: "plus.circle")
                    }
                } label: {
                    HStack(spacing: 4) {
                        Text(store.currentMachine.name)
                            .font(.system(size: 13.5, weight: .semibold))
                        Image(systemName: "chevron.down")
                            .font(.system(size: 9.5, weight: .semibold))
                            .foregroundColor(.secondary)
                    }
                }
                .menuStyle(.borderlessButton)
                .fixedSize()
                .help("Switch monitored machine")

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
            .help("Customize visible metrics & machines")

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
                Text("Can't reach \(store.currentMachine.name)").font(.system(size: 12.5, weight: .semibold))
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
                    Text(s.network.tailscale.connected ? "\(s.network.tailscale.onlinePeers) peers" : "No tailnet")
                        .font(.system(size: 10.5))
                        .foregroundColor(s.network.tailscale.connected ? .hdOk : .secondary)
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
                    if s.splash.rssBytes > 0 { Text("RAM \(fmtBytes(s.splash.rssBytes))") }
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
                Text("\(s.disks.count) volume\(s.disks.count == 1 ? "" : "s")").font(.system(size: 11)).foregroundColor(.secondary)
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
                    Text("Machines")
                        .font(.system(size: 12, weight: .semibold))
                    ForEach(prefs.allMachines) { m in
                        HStack(spacing: 6) {
                            Image(systemName: m.kind == .local ? "laptopcomputer" : "desktopcomputer")
                                .font(.caption).foregroundColor(.secondary)
                            Text(m.name).font(.system(size: 12, weight: .medium))
                            Text(m.kind == .local ? "Local" : "Remote")
                                .font(.caption2).foregroundColor(.secondary)
                            Spacer()
                            if m.id != MonitorPrefs.studioId && m.id != MonitorPrefs.localId {
                                Button {
                                    prefs.removeCustomMachine(id: m.id)
                                } label: {
                                    Image(systemName: "trash").font(.caption).foregroundColor(.hdOver)
                                }
                                .buttonStyle(.borderless)
                            }
                        }
                    }
                    HStack(spacing: 6) {
                        TextField("Name", text: $newMachineName)
                            .textFieldStyle(.roundedBorder)
                            .font(.system(size: 11.5))
                            .frame(width: 90)
                        TextField("https://host.ts.net:9443", text: $newMachineURL)
                            .textFieldStyle(.roundedBorder)
                            .font(.system(size: 11, design: .monospaced))
                        Button("Add") {
                            prefs.addRemoteMachine(name: newMachineName, url: newMachineURL)
                            newMachineName = ""
                            newMachineURL = ""
                            store.refreshNow()
                        }
                        .font(.system(size: 11.5))
                        .disabled(newMachineName.trimmingCharacters(in: .whitespaces).isEmpty || newMachineURL.trimmingCharacters(in: .whitespaces).isEmpty)
                    }
                }

                Divider()

                VStack(alignment: .leading, spacing: 6) {
                    Text("Show in Menu Bar")
                        .font(.system(size: 12, weight: .semibold))
                    Text("Pick which live values appear in the top bar.")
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

                    TextField("Mac Studio URL", text: $prefs.baseURL)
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
            if store.currentMachine.kind == .local {
                Button("Activity Monitor ↗") {
                    NSWorkspace.shared.open(URL(fileURLWithPath: "/System/Applications/Utilities/Activity Monitor.app"))
                }
                .font(.system(size: 11.5, weight: .medium))
                .buttonStyle(.borderless)
            }
            Button("Dashboard ↗") {
                let base = (store.currentMachine.baseURL ?? prefs.baseURL).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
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

// MARK: - AppKit Status Bar Controller (Left-click = Dashboard/Activity Monitor, Right-click = Popover)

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
            btn.sendAction(on: [.leftMouseUp, .rightMouseUp])
            btn.target = self
            btn.action = #selector(handleStatusClick(_:))
            btn.toolTip = "Left-click: Open Dashboard · Right-click: Live Menu & Switch Machine"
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

    private func updateStatusButton() {
        guard let btn = statusItem?.button else { return }
        btn.image = nil

        let text = store.menuBarText
        let font = NSFont.monospacedDigitSystemFont(ofSize: 12, weight: .medium)
        if text.isEmpty {
            btn.attributedTitle = NSAttributedString(string: store.currentMachine.name, attributes: [.font: font])
            return
        }
        let attr = NSMutableAttributedString()
        let segs = text.components(separatedBy: " | ")
        for (i, seg) in segs.enumerated() {
            if i > 0 {
                attr.append(NSAttributedString(string: "   ", attributes: [
                    .font: NSFont.systemFont(ofSize: 11, weight: .regular),
                ]))
            }
            attr.append(NSAttributedString(string: seg, attributes: [.font: font]))
        }
        btn.attributedTitle = attr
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
            if store.currentMachine.kind == .local {
                NSWorkspace.shared.open(URL(fileURLWithPath: "/System/Applications/Utilities/Activity Monitor.app"))
            } else {
                let base = (store.currentMachine.baseURL ?? prefs.baseURL).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                if let url = URL(string: "\(base)/t/systems") {
                    NSWorkspace.shared.open(url)
                }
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
