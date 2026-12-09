import AppKit
import ApplicationServices
import Darwin
import Foundation
import ImageIO
import QuartzCore

private struct IncomingPayload: Decodable {
    let text: String?
    let title: String?
    let artist: String?
    let playing: Bool?
    let hasTrack: Bool?
    let coverUrl: String?
    let fallbackControl: String?
}

private enum ThemeTokens {
    static let cardWidth: CGFloat = 260
    static let cardCornerRadius: CGFloat = 16
    static let buttonCornerRadius: CGFloat = 14

    static let fallbackTint = NSColor(srgbRed: 0x18 / 255.0, green: 0x18 / 255.0, blue: 0x1B / 255.0, alpha: 0.48)
    static let coverTint = NSColor(srgbRed: 0x18 / 255.0, green: 0x18 / 255.0, blue: 0x1B / 255.0, alpha: 0.16)
    static let scrimTop = NSColor(srgbRed: 14.0 / 255.0, green: 14.0 / 255.0, blue: 18.0 / 255.0, alpha: 0.26)
    static let scrimBottom = NSColor(srgbRed: 10.0 / 255.0, green: 10.0 / 255.0, blue: 14.0 / 255.0, alpha: 0.46)
    static let hoverBg = NSColor(white: 1.0, alpha: 0.16)
    static let cardBorder = NSColor(white: 1.0, alpha: 0.14)
    static let divider = NSColor(white: 1.0, alpha: 0.12)
    static let ink = NSColor(srgbRed: 0xF7 / 255.0, green: 0xF7 / 255.0, blue: 0xF8 / 255.0, alpha: 1.0)
    static let muted = NSColor(white: 1.0, alpha: 0.72)
}

private enum MediaKeyCode {
    static let play: Int = 16
    static let next: Int = 17
    static let previous: Int = 18
}

private func cleanSingleLine(_ text: String) -> String {
    text
        .replacingOccurrences(of: #"[\r\n\t]+"#, with: " ", options: .regularExpression)
        .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
        .trimmingCharacters(in: .whitespacesAndNewlines)
}

private func writeStdoutJSON(_ payload: [String: String]) {
    guard var data = try? JSONSerialization.data(withJSONObject: payload, options: []) else {
        return
    }
    data.append(0x0A)
    data.withUnsafeBytes { rawBuf in
        guard let base = rawBuf.baseAddress else { return }
        var written = 0
        while written < rawBuf.count {
            let res = Darwin.write(STDOUT_FILENO, base.advanced(by: written), rawBuf.count - written)
            if res > 0 {
                written += res
            } else if res < 0 && errno == EINTR {
                continue
            } else {
                break
            }
        }
    }
}

private func decodeThumbnailCGImage(from data: Data, maxPixelSize: Int = 520) -> CGImage? {
    let sourceOptions: [CFString: Any] = [
        kCGImageSourceShouldCache: false,
    ]
    guard let source = CGImageSourceCreateWithData(data as CFData, sourceOptions as CFDictionary) else {
        return nil
    }
    let thumbOptions: [CFString: Any] = [
        kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceShouldCacheImmediately: true,
        kCGImageSourceCreateThumbnailWithTransform: true,
        kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
    ]
    return CGImageSourceCreateThumbnailAtIndex(source, 0, thumbOptions as CFDictionary)
}

private func normalizedCoverURL(_ url: URL) -> URL {
    guard let host = url.host?.lowercased(), host.hasSuffix(".music.126.net") else {
        return url
    }
    guard var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
        return url
    }
    if components.scheme?.lowercased() == "http" {
        components.scheme = "https"
    }
    if url.query == nil || url.query?.isEmpty == true {
        components.queryItems = [URLQueryItem(name: "param", value: "512y512")]
    }
    return components.url ?? url
}

@MainActor
private final class CoverImageLoader {
    nonisolated private static let maxPayloadBytes = 32 * 1024 * 1024
    private let cache = NSCache<NSString, CGImage>()
    private let session: URLSession
    private var currentUrl = ""
    private var inFlightUrl = ""
    private var activeTask: URLSessionDataTask?

    init() {
        cache.countLimit = 24
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 12
        config.timeoutIntervalForResource = 20
        config.urlCache = nil
        session = URLSession(configuration: config)
    }

    func cancel() {
        activeTask?.cancel()
        activeTask = nil
        currentUrl = ""
        inFlightUrl = ""
    }

    func load(urlString: String, completion: @escaping @MainActor (CGImage?) -> Void) {
        let trimmed = urlString.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            cancel()
            completion(nil)
            return
        }

        if let cached = cache.object(forKey: trimmed as NSString) {
            activeTask?.cancel()
            activeTask = nil
            currentUrl = trimmed
            inFlightUrl = ""
            completion(cached)
            return
        }

        if trimmed == currentUrl && trimmed == inFlightUrl {
            return
        }

        activeTask?.cancel()
        activeTask = nil
        currentUrl = trimmed
        inFlightUrl = trimmed
        completion(nil)

        if trimmed.hasPrefix("/") {
            loadLocalFile(url: URL(fileURLWithPath: trimmed), key: trimmed, completion: completion)
            return
        }

        guard let url = URL(string: trimmed), let scheme = url.scheme?.lowercased() else {
            inFlightUrl = ""
            return
        }

        if scheme == "file" {
            loadLocalFile(url: url, key: trimmed, completion: completion)
            return
        }

        guard scheme == "http" || scheme == "https" else {
            inFlightUrl = ""
            return
        }

        var request = URLRequest(url: normalizedCoverURL(url))
        request.timeoutInterval = 12
        let task = session.dataTask(with: request) { [weak self] data, response, error in
            var decoded: CGImage?
            if error == nil,
               let http = response as? HTTPURLResponse,
               (200..<300).contains(http.statusCode),
               let data,
               data.count <= Self.maxPayloadBytes
            {
                decoded = decodeThumbnailCGImage(from: data)
            }
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    self?.finishLoad(key: trimmed, image: decoded, completion: completion)
                }
            }
        }
        activeTask = task
        task.resume()
    }

    private func loadLocalFile(url: URL, key: String, completion: @escaping @MainActor (CGImage?) -> Void) {
        DispatchQueue.global(qos: .utility).async { [weak self] in
            var decoded: CGImage?
            let size = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
            if size <= Self.maxPayloadBytes,
               let data = try? Data(contentsOf: url, options: .mappedIfSafe),
               data.count <= Self.maxPayloadBytes
            {
                decoded = decodeThumbnailCGImage(from: data)
            }
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    self?.finishLoad(key: key, image: decoded, completion: completion)
                }
            }
        }
    }

    private func finishLoad(key: String, image: CGImage?, completion: @escaping @MainActor (CGImage?) -> Void) {
        guard currentUrl == key else { return }
        activeTask = nil
        inFlightUrl = ""
        if let image {
            cache.setObject(image, forKey: key as NSString)
        }
        completion(image)
    }
}

@MainActor
private enum MediaKeyController {
    static func perform(action: String) {
        let keyCode: Int
        switch action {
        case "prev":
            keyCode = MediaKeyCode.previous
        case "toggle":
            keyCode = MediaKeyCode.play
        case "next":
            keyCode = MediaKeyCode.next
        default:
            return
        }

        guard AXIsProcessTrusted() else {
            writeStdoutJSON(["controlError": "need_setup"])
            return
        }

        postMediaKey(keyCode: keyCode, keyDown: true)
        postMediaKey(keyCode: keyCode, keyDown: false)
    }

    private static func postMediaKey(keyCode: Int, keyDown: Bool) {
        let flags = NSEvent.ModifierFlags(rawValue: keyDown ? 0xA00 : 0xB00)
        let data1 = (keyCode << 16) | ((keyDown ? 0xA : 0xB) << 8)
        let event = NSEvent.otherEvent(
            with: .systemDefined,
            location: .zero,
            modifierFlags: flags,
            timestamp: 0,
            windowNumber: 0,
            context: nil,
            subtype: 8,
            data1: data1,
            data2: -1
        )
        event?.cgEvent?.post(tap: .cghidEventTap)
    }
}

private enum IconKind: Equatable {
    case previous
    case play
    case pause
    case next
}

private final class ControlIconButton: NSView {
    var onTap: (() -> Void)?
    var iconKind: IconKind {
        didSet {
            if oldValue != iconKind {
                updateIconPath()
                updateAccessibilityLabel()
            }
        }
    }

    private let iconSize: CGFloat
    private let hoverLayer = CALayer()
    private let iconLayer = CAShapeLayer()
    private var trackingArea: NSTrackingArea?
    private var isHovered = false
    private var isPressed = false

    override var isFlipped: Bool { true }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    init(kind: IconKind, iconSize: CGFloat) {
        self.iconKind = kind
        self.iconSize = iconSize
        super.init(frame: .zero)

        wantsLayer = true
        layer?.masksToBounds = false

        hoverLayer.backgroundColor = ThemeTokens.hoverBg.cgColor
        hoverLayer.cornerRadius = ThemeTokens.buttonCornerRadius
        hoverLayer.cornerCurve = .continuous
        hoverLayer.opacity = 0
        layer?.addSublayer(hoverLayer)

        iconLayer.isGeometryFlipped = true
        iconLayer.fillColor = ThemeTokens.ink.cgColor
        iconLayer.shadowColor = NSColor.black.cgColor
        iconLayer.shadowOpacity = 0.40
        iconLayer.shadowRadius = 2.5
        iconLayer.shadowOffset = CGSize(width: 0, height: 1)
        layer?.addSublayer(iconLayer)

        setAccessibilityElement(true)
        setAccessibilityRole(.button)
        updateAccessibilityLabel()
        updateIconPath()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        updateContentsScale()
    }

    override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        updateContentsScale()
    }

    private func updateContentsScale() {
        let scale = window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2.0
        layer?.contentsScale = scale
        hoverLayer.contentsScale = scale
        iconLayer.contentsScale = scale
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let existing = trackingArea {
            removeTrackingArea(existing)
        }
        let area = NSTrackingArea(
            rect: .zero,
            options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
        trackingArea = area
    }

    override func resetCursorRects() {
        addCursorRect(bounds, cursor: .pointingHand)
    }

    override func layout() {
        super.layout()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        hoverLayer.frame = bounds
        iconLayer.bounds = CGRect(x: 0, y: 0, width: iconSize, height: iconSize)
        iconLayer.position = CGPoint(x: bounds.midX, y: bounds.midY)
        CATransaction.commit()
    }

    override func mouseEntered(with event: NSEvent) {
        isHovered = true
        updateAppearance(animated: true)
    }

    override func mouseExited(with event: NSEvent) {
        isHovered = false
        if !isPressed {
            updateAppearance(animated: true)
        }
    }

    override func mouseDown(with event: NSEvent) {
        isPressed = true
        updateAppearance(animated: true)
    }

    override func mouseDragged(with event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        let inside = bounds.contains(point)
        isHovered = inside
        isPressed = inside
        updateAppearance(animated: true)
    }

    override func mouseUp(with event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        let inside = bounds.contains(point)
        let shouldFire = isPressed && inside
        isPressed = false
        isHovered = inside
        updateAppearance(animated: true)
        if shouldFire {
            onTap?()
        }
    }

    override func accessibilityPerformPress() -> Bool {
        onTap?()
        return true
    }

    func resetInteractionState() {
        isHovered = false
        isPressed = false
        updateAppearance(animated: false)
    }

    private func updateAppearance(animated: Bool) {
        CATransaction.begin()
        CATransaction.setDisableActions(!animated)
        CATransaction.setAnimationDuration(isPressed ? 0.10 : 0.12)
        CATransaction.setAnimationTimingFunction(CAMediaTimingFunction(name: .easeOut))
        hoverLayer.opacity = (isHovered || isPressed) ? 1.0 : 0.0
        iconLayer.transform = isPressed
            ? CATransform3DMakeScale(0.86, 0.86, 1.0)
            : CATransform3DIdentity
        CATransaction.commit()
    }

    private func updateAccessibilityLabel() {
        let label: String
        switch iconKind {
        case .previous: label = "上一首"
        case .play: label = "播放"
        case .pause: label = "暂停"
        case .next: label = "下一首"
        }
        setAccessibilityLabel(label)
    }

    private func updateIconPath() {
        let s = iconSize / 24.0
        let path = CGMutablePath()

        switch iconKind {
        case .previous:
            path.move(to: CGPoint(x: 19.4 * s, y: 7.4 * s))
            path.addLine(to: CGPoint(x: 13.0 * s, y: 12.0 * s))
            path.addLine(to: CGPoint(x: 19.4 * s, y: 16.6 * s))
            path.closeSubpath()

            path.move(to: CGPoint(x: 11.0 * s, y: 7.4 * s))
            path.addLine(to: CGPoint(x: 4.6 * s, y: 12.0 * s))
            path.addLine(to: CGPoint(x: 11.0 * s, y: 16.6 * s))
            path.closeSubpath()

            iconLayer.strokeColor = ThemeTokens.ink.cgColor
            iconLayer.lineWidth = 2.6 * s
            iconLayer.lineCap = .round
            iconLayer.lineJoin = .round

        case .next:
            path.move(to: CGPoint(x: 4.6 * s, y: 7.4 * s))
            path.addLine(to: CGPoint(x: 11.0 * s, y: 12.0 * s))
            path.addLine(to: CGPoint(x: 4.6 * s, y: 16.6 * s))
            path.closeSubpath()

            path.move(to: CGPoint(x: 13.0 * s, y: 7.4 * s))
            path.addLine(to: CGPoint(x: 19.4 * s, y: 12.0 * s))
            path.addLine(to: CGPoint(x: 13.0 * s, y: 16.6 * s))
            path.closeSubpath()

            iconLayer.strokeColor = ThemeTokens.ink.cgColor
            iconLayer.lineWidth = 2.6 * s
            iconLayer.lineCap = .round
            iconLayer.lineJoin = .round

        case .play:
            path.move(to: CGPoint(x: 8.0 * s, y: 6.6 * s))
            path.addLine(to: CGPoint(x: 17.8 * s, y: 12.0 * s))
            path.addLine(to: CGPoint(x: 8.0 * s, y: 17.4 * s))
            path.closeSubpath()

            iconLayer.strokeColor = ThemeTokens.ink.cgColor
            iconLayer.lineWidth = 4.4 * s
            iconLayer.lineCap = .round
            iconLayer.lineJoin = .round

        case .pause:
            path.addRoundedRect(
                in: CGRect(x: 6.5 * s, y: 5.0 * s, width: 3.5 * s, height: 14.0 * s),
                cornerWidth: 1.6 * s,
                cornerHeight: 1.6 * s
            )
            path.addRoundedRect(
                in: CGRect(x: 14.0 * s, y: 5.0 * s, width: 3.5 * s, height: 14.0 * s),
                cornerWidth: 1.6 * s,
                cornerHeight: 1.6 * s
            )

            iconLayer.strokeColor = nil
            iconLayer.lineWidth = 0
        }

        iconLayer.path = path
    }
}

private final class NonActivatingPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

private final class BackdropLayerView: NSView {
    private let baseTintLayer = CALayer()
    private let coverLayer = CALayer()
    private let scrimLayer = CAGradientLayer()

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.masksToBounds = true

        baseTintLayer.backgroundColor = ThemeTokens.fallbackTint.cgColor
        layer?.addSublayer(baseTintLayer)

        coverLayer.contentsGravity = .resizeAspectFill
        coverLayer.masksToBounds = true
        coverLayer.opacity = 0
        layer?.addSublayer(coverLayer)

        scrimLayer.colors = [
            ThemeTokens.scrimTop.cgColor,
            ThemeTokens.scrimBottom.cgColor,
        ]
        // Unflipped layer coordinates: y = 1.0 is top, y = 0.0 is bottom.
        scrimLayer.startPoint = CGPoint(x: 0.5, y: 1.0)
        scrimLayer.endPoint = CGPoint(x: 0.5, y: 0.0)
        layer?.addSublayer(scrimLayer)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        updateContentsScale()
    }

    override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        updateContentsScale()
    }

    private func updateContentsScale() {
        let scale = window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2.0
        layer?.contentsScale = scale
        baseTintLayer.contentsScale = scale
        coverLayer.contentsScale = scale
        scrimLayer.contentsScale = scale
    }

    override func layout() {
        super.layout()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        baseTintLayer.frame = bounds
        coverLayer.frame = bounds
        scrimLayer.frame = bounds
        CATransaction.commit()
    }

    func setCoverImage(_ image: CGImage?, animated: Bool) {
        CATransaction.begin()
        CATransaction.setDisableActions(!animated)
        CATransaction.setAnimationDuration(0.28)
        CATransaction.setAnimationTimingFunction(CAMediaTimingFunction(name: .easeInEaseOut))

        if animated {
            let fade = CATransition()
            fade.type = .fade
            fade.duration = 0.28
            fade.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            coverLayer.add(fade, forKey: kCATransition)
        } else {
            coverLayer.removeAnimation(forKey: kCATransition)
        }

        if let image {
            baseTintLayer.backgroundColor = ThemeTokens.coverTint.cgColor
            coverLayer.contents = image
            coverLayer.opacity = 0.68
        } else {
            baseTintLayer.backgroundColor = ThemeTokens.fallbackTint.cgColor
            coverLayer.contents = nil
            coverLayer.opacity = 0
        }

        CATransaction.commit()
    }
}

private final class CardRootView: NSView {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        layer?.contentsScale = window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2.0
    }
}

@MainActor
private final class LyricsPopoverController {
    var onAction: ((String) -> Void)?

    var isVisible: Bool { panel.isVisible && !isClosing }
    var wasJustHiddenByMonitor: Bool {
        ProcessInfo.processInfo.systemUptime - lastMonitorHideUptime < 0.25
    }

    private let panel: NonActivatingPanel
    private let cardView = CardRootView()
    private let glassView = NSVisualEffectView()
    private let backdropView = BackdropLayerView()
    private let titleLabel = NSTextField(labelWithString: "")
    private let artistLabel = NSTextField(labelWithString: "")
    private let prevButton = ControlIconButton(kind: .previous, iconSize: 22)
    private let playPauseButton = ControlIconButton(kind: .play, iconSize: 24)
    private let nextButton = ControlIconButton(kind: .next, iconSize: 22)

    private weak var anchorButton: NSStatusBarButton?
    private var globalMouseMonitor: Any?
    private var localMouseMonitor: Any?
    private var localKeyMonitor: Any?
    private var screenObserver: NSObjectProtocol?
    private var animationToken: UInt = 0
    private var isClosing = false
    private var openEventTimestamp: TimeInterval = 0
    private var lastMonitorHideUptime: TimeInterval = 0

    init() {
        panel = NonActivatingPanel(
            contentRect: NSRect(x: 0, y: 0, width: ThemeTokens.cardWidth, height: 122),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.isFloatingPanel = true
        panel.level = .popUpMenu
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
        panel.backgroundColor = .clear
        panel.isOpaque = false
        panel.hasShadow = true
        panel.isMovable = false
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false

        setupViews()
    }

    private func setupViews() {
        cardView.translatesAutoresizingMaskIntoConstraints = false
        cardView.wantsLayer = true
        if let cardLayer = cardView.layer {
            cardLayer.masksToBounds = true
            cardLayer.cornerRadius = ThemeTokens.cardCornerRadius
            cardLayer.cornerCurve = .continuous
            cardLayer.borderWidth = 1.0
            cardLayer.borderColor = ThemeTokens.cardBorder.cgColor
        }

        glassView.translatesAutoresizingMaskIntoConstraints = false
        glassView.material = .hudWindow
        glassView.blendingMode = .behindWindow
        glassView.state = .active
        glassView.appearance = NSAppearance(named: .darkAqua)
        glassView.wantsLayer = true
        glassView.layer?.masksToBounds = true
        glassView.layer?.cornerRadius = ThemeTokens.cardCornerRadius
        glassView.layer?.cornerCurve = .continuous

        backdropView.translatesAutoresizingMaskIntoConstraints = false

        titleLabel.translatesAutoresizingMaskIntoConstraints = false
        titleLabel.font = NSFont.systemFont(ofSize: 15, weight: .bold)
        titleLabel.textColor = ThemeTokens.ink
        titleLabel.lineBreakMode = .byTruncatingTail
        titleLabel.maximumNumberOfLines = 1
        titleLabel.usesSingleLineMode = true
        titleLabel.cell?.truncatesLastVisibleLine = true
        titleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        titleLabel.setContentHuggingPriority(.defaultLow, for: .horizontal)
        Self.applyTextShadow(to: titleLabel)

        artistLabel.translatesAutoresizingMaskIntoConstraints = false
        artistLabel.font = NSFont.systemFont(ofSize: 13, weight: .medium)
        artistLabel.textColor = ThemeTokens.muted
        artistLabel.lineBreakMode = .byTruncatingTail
        artistLabel.maximumNumberOfLines = 1
        artistLabel.usesSingleLineMode = true
        artistLabel.cell?.truncatesLastVisibleLine = true
        artistLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        artistLabel.setContentHuggingPriority(.defaultLow, for: .horizontal)
        Self.applyTextShadow(to: artistLabel)

        let metaStack = NSStackView(views: [titleLabel, artistLabel])
        metaStack.translatesAutoresizingMaskIntoConstraints = false
        metaStack.orientation = .vertical
        metaStack.alignment = .leading
        metaStack.spacing = 4
        metaStack.detachesHiddenViews = true

        let dividerView = NSView()
        dividerView.translatesAutoresizingMaskIntoConstraints = false
        dividerView.wantsLayer = true
        dividerView.layer?.backgroundColor = ThemeTokens.divider.cgColor

        prevButton.translatesAutoresizingMaskIntoConstraints = false
        playPauseButton.translatesAutoresizingMaskIntoConstraints = false
        nextButton.translatesAutoresizingMaskIntoConstraints = false

        prevButton.onTap = { [weak self] in self?.onAction?("prev") }
        playPauseButton.onTap = { [weak self] in self?.onAction?("toggle") }
        nextButton.onTap = { [weak self] in self?.onAction?("next") }

        let controlsStack = NSStackView(views: [prevButton, playPauseButton, nextButton])
        controlsStack.translatesAutoresizingMaskIntoConstraints = false
        controlsStack.orientation = .horizontal
        controlsStack.alignment = .centerY
        controlsStack.spacing = 12

        cardView.addSubview(glassView)
        cardView.addSubview(backdropView)
        cardView.addSubview(metaStack)
        cardView.addSubview(dividerView)
        cardView.addSubview(controlsStack)
        panel.contentView = cardView

        NSLayoutConstraint.activate([
            cardView.widthAnchor.constraint(equalToConstant: ThemeTokens.cardWidth),

            glassView.topAnchor.constraint(equalTo: cardView.topAnchor),
            glassView.leadingAnchor.constraint(equalTo: cardView.leadingAnchor),
            glassView.trailingAnchor.constraint(equalTo: cardView.trailingAnchor),
            glassView.bottomAnchor.constraint(equalTo: cardView.bottomAnchor),

            backdropView.topAnchor.constraint(equalTo: cardView.topAnchor),
            backdropView.leadingAnchor.constraint(equalTo: cardView.leadingAnchor),
            backdropView.trailingAnchor.constraint(equalTo: cardView.trailingAnchor),
            backdropView.bottomAnchor.constraint(equalTo: cardView.bottomAnchor),

            metaStack.topAnchor.constraint(equalTo: cardView.topAnchor, constant: 14),
            metaStack.leadingAnchor.constraint(equalTo: cardView.leadingAnchor, constant: 16),
            metaStack.trailingAnchor.constraint(equalTo: cardView.trailingAnchor, constant: -16),

            dividerView.topAnchor.constraint(equalTo: metaStack.bottomAnchor, constant: 12),
            dividerView.leadingAnchor.constraint(equalTo: cardView.leadingAnchor, constant: 14),
            dividerView.trailingAnchor.constraint(equalTo: cardView.trailingAnchor, constant: -14),
            dividerView.heightAnchor.constraint(equalToConstant: 1),

            controlsStack.topAnchor.constraint(equalTo: dividerView.bottomAnchor, constant: 8),
            controlsStack.centerXAnchor.constraint(equalTo: cardView.centerXAnchor),
            controlsStack.bottomAnchor.constraint(equalTo: cardView.bottomAnchor, constant: -10),

            prevButton.widthAnchor.constraint(equalToConstant: 52),
            prevButton.heightAnchor.constraint(equalToConstant: 44),
            playPauseButton.widthAnchor.constraint(equalToConstant: 56),
            playPauseButton.heightAnchor.constraint(equalToConstant: 44),
            nextButton.widthAnchor.constraint(equalToConstant: 52),
            nextButton.heightAnchor.constraint(equalToConstant: 44),
        ])
    }

    private static func applyTextShadow(to label: NSTextField) {
        label.wantsLayer = true
        label.layer?.shadowColor = NSColor.black.cgColor
        label.layer?.shadowOpacity = 0.55
        label.layer?.shadowRadius = 2.5
        label.layer?.shadowOffset = CGSize(width: 0, height: -1)
    }

    func setCoverImage(_ image: CGImage?) {
        backdropView.setCoverImage(image, animated: panel.isVisible)
    }

    func update(title: String, artist: String, playing: Bool, fallbackTitle: String) {
        let resolvedTitle = title.isEmpty ? fallbackTitle : title
        titleLabel.stringValue = resolvedTitle
        titleLabel.isHidden = resolvedTitle.isEmpty
        artistLabel.stringValue = artist
        artistLabel.isHidden = artist.isEmpty
        playPauseButton.iconKind = playing ? .pause : .play

        if panel.isVisible {
            reposition()
        }
    }

    func show(anchorButton button: NSStatusBarButton, title: String, artist: String, playing: Bool, fallbackTitle: String) {
        anchorButton = button
        isClosing = false
        animationToken &+= 1
        let token = animationToken
        openEventTimestamp = NSApp.currentEvent?.timestamp ?? 0
        lastMonitorHideUptime = 0

        prevButton.resetInteractionState()
        playPauseButton.resetInteractionState()
        nextButton.resetInteractionState()

        update(title: title, artist: artist, playing: playing, fallbackTitle: fallbackTitle)
        reposition()

        panel.alphaValue = 0
        panel.orderFrontRegardless()
        installMonitors()

        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = 0.16
            ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
            panel.animator().alphaValue = 1
        } completionHandler: { [weak self] in
            MainActor.assumeIsolated {
                guard let self, self.animationToken == token else { return }
                self.panel.alphaValue = 1
            }
        }
    }

    func hide(fromMonitor: Bool = false) {
        if fromMonitor {
            lastMonitorHideUptime = ProcessInfo.processInfo.systemUptime
        } else {
            lastMonitorHideUptime = 0
        }
        guard panel.isVisible else {
            removeMonitors()
            return
        }
        if isClosing { return }
        isClosing = true
        animationToken &+= 1
        let token = animationToken
        removeMonitors()

        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = 0.11
            ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
            panel.animator().alphaValue = 0
        } completionHandler: { [weak self] in
            MainActor.assumeIsolated {
                guard let self, self.animationToken == token else { return }
                self.isClosing = false
                self.panel.orderOut(nil)
            }
        }
    }

    private func reposition() {
        guard let button = anchorButton, let buttonScreenRect = screenRect(of: button) else {
            return
        }
        cardView.layoutSubtreeIfNeeded()
        let panelSize = cardView.fittingSize
        let screen = screenContaining(rect: buttonScreenRect) ?? NSScreen.main
        let visibleFrame = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)

        let desiredCardX = buttonScreenRect.midX - ThemeTokens.cardWidth / 2.0
        let minCardX = visibleFrame.minX + 8.0
        let maxCardX = max(minCardX, visibleFrame.maxX - 8.0 - ThemeTokens.cardWidth)
        let clampedCardX = min(max(desiredCardX, minCardX), maxCardX)

        let panelX = round(clampedCardX)
        let desiredPanelY = buttonScreenRect.minY - 6.0 - panelSize.height
        let panelY = round(max(visibleFrame.minY + 8.0, desiredPanelY))

        panel.setFrame(NSRect(origin: NSPoint(x: panelX, y: panelY), size: panelSize), display: true)
        panel.invalidateShadow()
    }

    private func screenRect(of view: NSView) -> NSRect? {
        guard let win = view.window else { return nil }
        let inWindow = view.convert(view.bounds, to: nil)
        return win.convertToScreen(inWindow)
    }

    private func screenContaining(rect: NSRect) -> NSScreen? {
        let center = NSPoint(x: rect.midX, y: rect.midY)
        return NSScreen.screens.first(where: { $0.frame.contains(center) })
            ?? NSScreen.screens.first(where: { $0.frame.intersects(rect) })
    }

    private func isClickOnAnchorButton(_ event: NSEvent, at screenLocation: NSPoint) -> Bool {
        guard let button = anchorButton, let win = button.window else {
            return false
        }
        if event.window === win {
            return true
        }
        if win.frame.insetBy(dx: -2, dy: -6).contains(screenLocation) {
            return true
        }
        if let buttonRect = screenRect(of: button), buttonRect.insetBy(dx: -2, dy: -6).contains(screenLocation) {
            return true
        }
        return false
    }

    private func handleMouseEvent(_ event: NSEvent) {
        guard isVisible else { return }
        if openEventTimestamp > 0 && event.timestamp == openEventTimestamp {
            return
        }
        let loc = NSEvent.mouseLocation
        if panel.frame.contains(loc) {
            return
        }
        if event.type == .leftMouseDown && isClickOnAnchorButton(event, at: loc) {
            return
        }
        hide(fromMonitor: true)
    }

    private func installMonitors() {
        removeMonitors()
        let mask: NSEvent.EventTypeMask = [.leftMouseDown, .rightMouseDown]
        globalMouseMonitor = NSEvent.addGlobalMonitorForEvents(matching: mask) { [weak self] event in
            MainActor.assumeIsolated {
                self?.handleMouseEvent(event)
            }
        }
        localMouseMonitor = NSEvent.addLocalMonitorForEvents(matching: mask) { [weak self] event in
            MainActor.assumeIsolated {
                self?.handleMouseEvent(event)
            }
            return event
        }
        localKeyMonitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown]) { [weak self] event in
            if event.keyCode == 53 {
                MainActor.assumeIsolated {
                    self?.hide()
                }
                return nil
            }
            return event
        }
        screenObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.hide()
            }
        }
    }

    func removeMonitors() {
        if let m = globalMouseMonitor {
            NSEvent.removeMonitor(m)
            globalMouseMonitor = nil
        }
        if let m = localMouseMonitor {
            NSEvent.removeMonitor(m)
            localMouseMonitor = nil
        }
        if let m = localKeyMonitor {
            NSEvent.removeMonitor(m)
            localKeyMonitor = nil
        }
        if let obs = screenObserver {
            NotificationCenter.default.removeObserver(obs)
            screenObserver = nil
        }
    }
}

@MainActor
private final class StatusBarController: NSObject {
    private let statusItem: NSStatusItem
    private let fixedWidth: CGFloat = 260
    private let popover = LyricsPopoverController()
    private let coverLoader = CoverImageLoader()

    private var currentText = ""
    private var currentTitle = ""
    private var currentArtist = ""
    private var currentCoverUrl = ""
    private var isPlaying = false
    private var hasTrack = false

    override init() {
        statusItem = NSStatusBar.system.statusItem(withLength: fixedWidth)
        super.init()

        statusItem.isVisible = true
        if let button = statusItem.button {
            button.lineBreakMode = .byTruncatingTail
            button.alignment = .left
            button.font = NSFont.menuBarFont(ofSize: 0)
            button.title = ""
            button.target = self
            button.action = #selector(statusBarButtonClicked)
            button.sendAction(on: [.leftMouseDown])
        }

        popover.onAction = { action in
            writeStdoutJSON(["action": action])
        }
    }

    func apply(payload: IncomingPayload) {
        if let fallback = payload.fallbackControl {
            MediaKeyController.perform(action: fallback)
            return
        }

        if let text = payload.text {
            currentText = cleanSingleLine(text)
            statusItem.button?.title = currentText
        }
        if let title = payload.title {
            currentTitle = cleanSingleLine(title)
        }
        if let artist = payload.artist {
            currentArtist = cleanSingleLine(artist)
        }
        if let playing = payload.playing {
            isPlaying = playing
        }
        if let hasTrack = payload.hasTrack {
            self.hasTrack = hasTrack
        } else if !currentText.isEmpty || !currentTitle.isEmpty {
            self.hasTrack = true
        }

        if let coverUrl = payload.coverUrl {
            let cleanedUrl = coverUrl.trimmingCharacters(in: .whitespacesAndNewlines)
            if cleanedUrl != currentCoverUrl {
                currentCoverUrl = cleanedUrl
                updateCover()
            }
        }

        if !self.hasTrack {
            if !currentCoverUrl.isEmpty {
                currentCoverUrl = ""
                updateCover()
            }
            popover.hide()
            return
        }

        if popover.isVisible {
            popover.update(
                title: currentTitle,
                artist: currentArtist,
                playing: isPlaying,
                fallbackTitle: currentText
            )
        }
    }

    private func updateCover() {
        let url = currentCoverUrl
        if url.isEmpty {
            coverLoader.cancel()
            popover.setCoverImage(nil)
            return
        }
        coverLoader.load(urlString: url) { [weak self] image in
            guard let self, self.currentCoverUrl == url else { return }
            self.popover.setCoverImage(image)
        }
    }

    @objc private func statusBarButtonClicked() {
        if popover.isVisible {
            popover.hide()
            return
        }
        if popover.wasJustHiddenByMonitor {
            return
        }
        guard !currentText.isEmpty, let button = statusItem.button else {
            return
        }
        popover.show(
            anchorButton: button,
            title: currentTitle,
            artist: currentArtist,
            playing: isPlaying,
            fallbackTitle: currentText
        )
    }

    func cleanup() {
        coverLoader.cancel()
        popover.removeMonitors()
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
                if let payload = try? decoder.decode(IncomingPayload.self, from: Data(lineData)) {
                    DispatchQueue.main.async {
                        controller.apply(payload: payload)
                    }
                }
            }
        }

        DispatchQueue.main.async {
            controller.cleanup()
            NSApp.terminate(nil)
        }
    }
}

private func setupSignalSources(controller: StatusBarController) -> [DispatchSourceSignal] {
    var sources: [DispatchSourceSignal] = []
    for sig in [SIGTERM, SIGINT] {
        Darwin.signal(sig, SIG_IGN)
        let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
        src.setEventHandler {
            MainActor.assumeIsolated {
                controller.cleanup()
                NSApp.terminate(nil)
            }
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
                    controller.cleanup()
                    NSApp.terminate(nil)
                }
            }
        }
    }

    let signalSources = setupSignalSources(controller: controller)
    startStdinReader(controller: controller)

    withExtendedLifetime((controller, watchdogTimer, signalSources)) {
        app.run()
    }
}

MainActor.assumeIsolated {
    runApp()
}
