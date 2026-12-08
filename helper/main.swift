import AppKit
import Darwin
import Foundation

private struct LinePayload: Decodable {
    let text: String
}

@MainActor
private final class StatusBarController {
    private let statusItem: NSStatusItem
    private let fixedWidth: CGFloat = 260

    init() {
        statusItem = NSStatusBar.system.statusItem(withLength: fixedWidth)
        statusItem.isVisible = true
        if let button = statusItem.button {
            button.lineBreakMode = .byTruncatingTail
            button.alignment = .left
            button.font = NSFont.menuBarFont(ofSize: 0)
            button.title = ""
        }
    }

    func update(text: String) {
        let cleaned = text
            .replacingOccurrences(of: #"[\r\n\t]+"#, with: " ", options: .regularExpression)
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)

        guard let button = statusItem.button else { return }
        button.title = cleaned
    }
}

private func parseParentPid() -> pid_t? {
    let args = CommandLine.arguments
    guard let idx = args.firstIndex(of: "--parent-pid"), idx + 1 < args.count else {
        return nil
    }
    guard let pid = Int32(args[idx + 1]), pid > 1 else {
        return nil
    }
    return pid
}

private func startStdinReader(controller: StatusBarController) {
    DispatchQueue.global(qos: .userInteractive).async {
        var buffer = Data()
        var chunk = [UInt8](repeating: 0, count: 4096)
        let maxLineBytes = 64 * 1024
        let decoder = JSONDecoder()

        while true {
            let n = Darwin.read(STDIN_FILENO, &chunk, chunk.count)
            if n < 0 {
                if errno == EINTR { continue }
                break
            }
            if n == 0 {
                break
            }

            buffer.append(contentsOf: chunk[0..<n])
            if buffer.count > maxLineBytes, !buffer.contains(0x0A) {
                buffer.removeAll(keepingCapacity: false)
                continue
            }

            while let newlineIndex = buffer.firstIndex(of: 0x0A) {
                let lineData = buffer[..<newlineIndex]
                buffer.removeSubrange(...newlineIndex)
                if lineData.isEmpty { continue }
                if let payload = try? decoder.decode(LinePayload.self, from: Data(lineData)) {
                    let text = payload.text
                    DispatchQueue.main.async {
                        controller.update(text: text)
                    }
                }
            }
        }

        DispatchQueue.main.async {
            NSApp.terminate(nil)
        }
    }
}

private func setupSignalSources() -> [DispatchSourceSignal] {
    var sources: [DispatchSourceSignal] = []
    for sig in [SIGTERM, SIGINT] {
        Darwin.signal(sig, SIG_IGN)
        let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
        src.setEventHandler {
            NSApp.terminate(nil)
        }
        src.resume()
        sources.append(src)
    }
    return sources
}

@MainActor
private func runApp() {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)

    let controller = StatusBarController()
    let parentPid = parseParentPid()
    var watchdogTimer: Timer?
    if let pid = parentPid {
        watchdogTimer = Timer.scheduledTimer(withTimeInterval: 5.0, repeats: true) { _ in
            if Darwin.kill(pid, 0) != 0 && errno == ESRCH {
                DispatchQueue.main.async {
                    NSApp.terminate(nil)
                }
            }
        }
    }

    let signalSources = setupSignalSources()
    startStdinReader(controller: controller)

    withExtendedLifetime((controller, watchdogTimer, signalSources)) {
        app.run()
    }
}

MainActor.assumeIsolated {
    runApp()
}
