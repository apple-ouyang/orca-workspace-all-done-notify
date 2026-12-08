import AppKit
import Foundation

// MARK: - Wire Protocol

struct IncomingCommand: Decodable {
    let type: String
    let id: String?
    let groupId: String?
    let title: String?
    let subtitle: String?
    let body: String?
    let position: String?
    let durationSeconds: Double?
    let accent: String?
    let sound: Bool?
    let iconPath: String?
}

enum BannerPosition: String {
    case topLeft = "top-left"
    case topRight = "top-right"
    case bottomLeft = "bottom-left"
    case bottomRight = "bottom-right"

    var isTop: Bool {
        self == .topLeft || self == .topRight
    }

    var isLeft: Bool {
        self == .topLeft || self == .bottomLeft
    }
}

func emitEvent(_ payload: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: payload, options: []),
          var line = String(data: data, encoding: .utf8)
    else {
        return
    }
    line.append("\n")
    if let outData = line.data(using: .utf8) {
        FileHandle.standardOutput.write(outData)
    }
}

// MARK: - Non-Activating Floating Panel

final class BannerPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }

    init(contentRect: NSRect) {
        super.init(
            contentRect: contentRect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        isFloatingPanel = true
        hidesOnDeactivate = false
        isOpaque = false
        backgroundColor = .clear
        hasShadow = true
        isMovable = false
        isReleasedWhenClosed = false
        ignoresMouseEvents = false
        // Float above normal app windows and full-screen spaces without stealing focus or appearing in Cmd+Tab.
        level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.floatingWindow)) + 2)
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
    }
}

// MARK: - Close Button

final class CloseCircleButton: NSView {
    var onClose: (() -> Void)?
    private var hovered = false
    private var tracking: NSTrackingArea?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
    }

    required init?(coder: NSCoder) { nil }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let existing = tracking {
            removeTrackingArea(existing)
        }
        let area = NSTrackingArea(
            rect: bounds,
            options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
        tracking = area
    }

    override func mouseEntered(with event: NSEvent) {
        hovered = true
        needsDisplay = true
    }

    override func mouseExited(with event: NSEvent) {
        hovered = false
        needsDisplay = true
    }

    override func mouseDown(with event: NSEvent) {
        onClose?()
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        let bgAlpha: CGFloat = hovered ? 0.22 : 0.08
        NSColor.labelColor.withAlphaComponent(bgAlpha).setFill()
        NSBezierPath(ovalIn: bounds).fill()

        let strokeColor = NSColor.labelColor.withAlphaComponent(hovered ? 0.92 : 0.58)
        strokeColor.setStroke()
        let path = NSBezierPath()
        path.lineWidth = 1.4
        path.lineCapStyle = .round
        let inset: CGFloat = 5.8
        path.move(to: NSPoint(x: bounds.minX + inset, y: bounds.minY + inset))
        path.line(to: NSPoint(x: bounds.maxX - inset, y: bounds.maxY - inset))
        path.move(to: NSPoint(x: bounds.maxX - inset, y: bounds.minY + inset))
        path.line(to: NSPoint(x: bounds.minX + inset, y: bounds.maxY - inset))
        path.stroke()
    }
}

// MARK: - Card View

final class BannerCardView: NSVisualEffectView {
    var onClick: (() -> Void)?
    var onClose: (() -> Void)?
    var onRightClick: (() -> Void)?
    var onHoverChanged: ((Bool) -> Void)?

    private let accentBar = NSView()
    private let iconView = NSImageView()
    private let titleLabel = NSTextField(labelWithString: "")
    private let subtitleLabel = NSTextField(labelWithString: "")
    private let bodyLabel = NSTextField(wrappingLabelWithString: "")
    private let closeButton = CloseCircleButton()
    private var tracking: NSTrackingArea?
    private var isAttention = false

    static let cardWidth: CGFloat = 360
    private static let horizontalPadding: CGFloat = 14
    private static let verticalPadding: CGFloat = 12
    private static let iconSize: CGFloat = 34
    private static let iconGap: CGFloat = 10
    private static let closeSize: CGFloat = 20

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        material = .popover
        blendingMode = .behindWindow
        state = .active
        wantsLayer = true
        layer?.cornerRadius = 14
        layer?.masksToBounds = true
        layer?.borderWidth = 0.75

        accentBar.wantsLayer = true
        addSubview(accentBar)

        iconView.imageScaling = .scaleProportionallyUpOrDown
        iconView.wantsLayer = true
        iconView.layer?.cornerRadius = 8
        iconView.layer?.masksToBounds = true
        addSubview(iconView)

        titleLabel.font = NSFont.systemFont(ofSize: 13, weight: .semibold)
        titleLabel.textColor = .labelColor
        titleLabel.lineBreakMode = .byTruncatingTail
        titleLabel.maximumNumberOfLines = 1
        titleLabel.cell?.truncatesLastVisibleLine = true
        addSubview(titleLabel)

        subtitleLabel.font = NSFont.systemFont(ofSize: 11.5, weight: .medium)
        subtitleLabel.textColor = .secondaryLabelColor
        subtitleLabel.lineBreakMode = .byTruncatingTail
        subtitleLabel.maximumNumberOfLines = 1
        subtitleLabel.cell?.truncatesLastVisibleLine = true
        addSubview(subtitleLabel)

        bodyLabel.font = NSFont.systemFont(ofSize: 12, weight: .regular)
        bodyLabel.textColor = NSColor.labelColor.withAlphaComponent(0.88)
        bodyLabel.lineBreakMode = .byTruncatingTail
        bodyLabel.maximumNumberOfLines = 3
        bodyLabel.cell?.truncatesLastVisibleLine = true
        addSubview(bodyLabel)

        closeButton.onClose = { [weak self] in
            self?.onClose?()
        }
        addSubview(closeButton)

        updateAppearanceColors()
    }

    required init?(coder: NSCoder) { nil }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        updateAppearanceColors()
    }

    private func updateAppearanceColors() {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        if isAttention {
            let color = NSColor.systemOrange
            accentBar.layer?.backgroundColor = color.cgColor
            layer?.borderColor = color.withAlphaComponent(isDark ? 0.55 : 0.45).cgColor
        } else {
            let color = NSColor.systemGreen
            accentBar.layer?.backgroundColor = color.withAlphaComponent(0.85).cgColor
            layer?.borderColor = (isDark ? NSColor.white.withAlphaComponent(0.16) : NSColor.black.withAlphaComponent(0.11)).cgColor
        }
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let existing = tracking {
            removeTrackingArea(existing)
        }
        let area = NSTrackingArea(
            rect: bounds,
            options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
        tracking = area
    }

    override func mouseEntered(with event: NSEvent) {
        onHoverChanged?(true)
    }

    override func mouseExited(with event: NSEvent) {
        onHoverChanged?(false)
    }

    override func mouseDown(with event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        if closeButton.frame.contains(point) {
            onClose?()
            return
        }
        onClick?()
    }

    override func rightMouseDown(with event: NSEvent) {
        onRightClick?()
    }

    func configure(
        title: String,
        subtitle: String?,
        body: String?,
        accent: String?,
        icon: NSImage?
    ) -> CGFloat {
        isAttention = (accent == "attention")
        updateAppearanceColors()

        titleLabel.stringValue = title
        let trimmedSubtitle = subtitle?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        subtitleLabel.stringValue = trimmedSubtitle
        subtitleLabel.isHidden = trimmedSubtitle.isEmpty

        let trimmedBody = body?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        bodyLabel.stringValue = trimmedBody
        bodyLabel.isHidden = trimmedBody.isEmpty

        if let icon = icon {
            iconView.image = icon
        } else if let symbol = NSImage(systemSymbolName: isAttention ? "exclamationmark.triangle.fill" : "bell.fill", accessibilityDescription: nil) {
            iconView.image = symbol
            iconView.contentTintColor = isAttention ? .systemOrange : .controlAccentColor
        }

        let textX = Self.horizontalPadding + 4 + Self.iconSize + Self.iconGap
        let closeMargin: CGFloat = 8
        let titleMaxWidth = Self.cardWidth - textX - Self.horizontalPadding - Self.closeSize - closeMargin
        let textMaxWidth = Self.cardWidth - textX - Self.horizontalPadding

        let titleHeight: CGFloat = 17
        let subtitleHeight: CGFloat = trimmedSubtitle.isEmpty ? 0 : 15

        var bodyHeight: CGFloat = 0
        if !trimmedBody.isEmpty {
            let attrs: [NSAttributedString.Key: Any] = [.font: bodyLabel.font ?? NSFont.systemFont(ofSize: 12)]
            let bounding = (trimmedBody as NSString).boundingRect(
                with: NSSize(width: textMaxWidth, height: 1000),
                options: [.usesLineFragmentOrigin, .usesFontLeading],
                attributes: attrs
            )
            // Cap at 3 lines (~50pt).
            bodyHeight = min(ceil(bounding.height) + 2, 50)
        }

        var contentHeight = titleHeight
        if subtitleHeight > 0 {
            contentHeight += 2 + subtitleHeight
        }
        if bodyHeight > 0 {
            contentHeight += 4 + bodyHeight
        }

        let totalHeight = max(Self.iconSize + Self.verticalPadding * 2, contentHeight + Self.verticalPadding * 2)
        frame = NSRect(x: 0, y: 0, width: Self.cardWidth, height: totalHeight)

        accentBar.frame = NSRect(x: 0, y: 0, width: 3.5, height: totalHeight)
        iconView.frame = NSRect(
            x: Self.horizontalPadding + 3,
            y: totalHeight - Self.verticalPadding - Self.iconSize,
            width: Self.iconSize,
            height: Self.iconSize
        )
        closeButton.frame = NSRect(
            x: Self.cardWidth - Self.horizontalPadding - Self.closeSize,
            y: totalHeight - Self.verticalPadding - Self.closeSize + 2,
            width: Self.closeSize,
            height: Self.closeSize
        )

        var cursorY = totalHeight - Self.verticalPadding - titleHeight
        titleLabel.frame = NSRect(x: textX, y: cursorY, width: titleMaxWidth, height: titleHeight)

        if subtitleHeight > 0 {
            cursorY -= (2 + subtitleHeight)
            subtitleLabel.frame = NSRect(x: textX, y: cursorY, width: textMaxWidth, height: subtitleHeight)
        }
        if bodyHeight > 0 {
            cursorY -= (4 + bodyHeight)
            bodyLabel.frame = NSRect(x: textX, y: cursorY, width: textMaxWidth, height: bodyHeight)
        }

        return totalHeight
    }
}

// MARK: - Banner Controller

final class BannerEntry {
    var id: String
    let groupId: String?
    let position: BannerPosition
    let panel: BannerPanel
    let cardView: BannerCardView
    var height: CGFloat
    var remainingDuration: TimeInterval
    var timerStart: Date?
    var dismissTimer: Timer?
    var hovered = false

    init(
        id: String,
        groupId: String?,
        position: BannerPosition,
        panel: BannerPanel,
        cardView: BannerCardView,
        height: CGFloat,
        duration: TimeInterval
    ) {
        self.id = id
        self.groupId = groupId
        self.position = position
        self.panel = panel
        self.cardView = cardView
        self.height = height
        self.remainingDuration = duration
    }
}

final class BannerManager {
    private var entries: [BannerEntry] = []
    private var iconCache: [String: NSImage] = [:]
    private let maxVisiblePerCorner = 5
    private let edgeInset: CGFloat = 14
    private let stackSpacing: CGFloat = 10

    private func loadIcon(path: String?) -> NSImage? {
        guard let path = path, !path.isEmpty else { return nil }
        if let cached = iconCache[path] {
            return cached
        }
        if let image = NSImage(contentsOfFile: path) {
            iconCache[path] = image
            return image
        }
        return nil
    }

    private func activeScreen() -> NSScreen? {
        let mouse = NSEvent.mouseLocation
        if let hit = NSScreen.screens.first(where: { NSMouseInRect(mouse, $0.frame, false) }) {
            return hit
        }
        return NSScreen.main ?? NSScreen.screens.first
    }

    private func playSound(accent: String?) {
        let preferred = (accent == "attention") ? "Ping" : "Glass"
        if let sound = NSSound(named: NSSound.Name(preferred)) {
            sound.stop()
            sound.play()
        } else {
            NSSound.beep()
        }
    }

    func handle(_ cmd: IncomingCommand) {
        switch cmd.type {
        case "ping":
            emitEvent(["type": "pong"])
        case "dismiss":
            if let id = cmd.id {
                dismiss(id: id, reason: "remote")
            }
        case "dismissAll":
            for entry in entries {
                dismiss(id: entry.id, reason: "remote")
            }
        case "show":
            show(cmd)
        default:
            break
        }
    }

    private func show(_ cmd: IncomingCommand) {
        let id = cmd.id ?? UUID().uuidString
        let groupId = cmd.groupId
        let position = BannerPosition(rawValue: cmd.position ?? "top-left") ?? .topLeft
        let duration = max(0, cmd.durationSeconds ?? 8)
        let title = (cmd.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let displayTitle = title.isEmpty ? "Orca" : title
        let icon = loadIcon(path: cmd.iconPath)

        // Replace existing notification in the same group (if provided) without stacking duplicates.
        if let groupId = groupId, !groupId.isEmpty,
           let existingIndex = entries.firstIndex(where: { $0.groupId == groupId })
        {
            let existing = entries[existingIndex]
            if existing.position == position {
                let previousId = existing.id
                existing.id = id
                if previousId != id {
                    emitEvent(["type": "dismiss", "id": previousId, "reason": "replaced"])
                }
                let newHeight = existing.cardView.configure(
                    title: displayTitle,
                    subtitle: cmd.subtitle,
                    body: cmd.body,
                    accent: cmd.accent,
                    icon: icon
                )
                existing.height = newHeight
                existing.remainingDuration = duration
                scheduleTimer(for: existing)
                rebindCallbacks(for: existing)
                if cmd.sound != false {
                    playSound(accent: cmd.accent)
                }
                layoutCorner(position, animated: true)
                return
            } else {
                dismiss(id: existing.id, reason: "replaced", animated: false)
            }
        }

        // Enforce per-corner cap.
        let sameCorner = entries.filter { $0.position == position }
        if sameCorner.count >= maxVisiblePerCorner, let oldest = sameCorner.first {
            dismiss(id: oldest.id, reason: "overflow", animated: true)
        }

        let cardView = BannerCardView(frame: NSRect(x: 0, y: 0, width: BannerCardView.cardWidth, height: 80))
        let height = cardView.configure(
            title: displayTitle,
            subtitle: cmd.subtitle,
            body: cmd.body,
            accent: cmd.accent,
            icon: icon
        )

        let panel = BannerPanel(contentRect: NSRect(x: 0, y: 0, width: BannerCardView.cardWidth, height: height))
        panel.contentView = cardView

        let entry = BannerEntry(
            id: id,
            groupId: groupId,
            position: position,
            panel: panel,
            cardView: cardView,
            height: height,
            duration: duration
        )
        rebindCallbacks(for: entry)
        entries.append(entry)

        let targetFrame = computeTargetFrame(for: entry)
        let slideOffset: CGFloat = position.isLeft ? -18 : 18
        let startFrame = NSRect(
            x: targetFrame.origin.x + slideOffset,
            y: targetFrame.origin.y,
            width: targetFrame.width,
            height: targetFrame.height
        )

        panel.setFrame(startFrame, display: true)
        panel.alphaValue = 0
        panel.orderFrontRegardless()

        if cmd.sound != false {
            playSound(accent: cmd.accent)
        }

        layoutCorner(position, animated: true)
        scheduleTimer(for: entry)
    }

    private func rebindCallbacks(for entry: BannerEntry) {
        entry.cardView.onClick = { [weak self, weak entry] in
            guard let entry = entry else { return }
            emitEvent(["type": "click", "id": entry.id])
            self?.dismiss(id: entry.id, reason: "click")
        }
        entry.cardView.onClose = { [weak self, weak entry] in
            guard let entry = entry else { return }
            self?.dismiss(id: entry.id, reason: "close")
        }
        entry.cardView.onRightClick = { [weak self, weak entry] in
            guard let entry = entry else { return }
            self?.dismiss(id: entry.id, reason: "right-click")
        }
        entry.cardView.onHoverChanged = { [weak self, weak entry] hovered in
            guard let entry = entry else { return }
            self?.handleHover(entry: entry, hovered: hovered)
        }
    }

    private func handleHover(entry: BannerEntry, hovered: Bool) {
        entry.hovered = hovered
        guard entry.remainingDuration > 0 else { return }
        if hovered {
            if let started = entry.timerStart {
                let elapsed = Date().timeIntervalSince(started)
                entry.remainingDuration = max(1.5, entry.remainingDuration - elapsed)
            }
            entry.dismissTimer?.invalidate()
            entry.dismissTimer = nil
            entry.timerStart = nil
        } else {
            scheduleTimer(for: entry)
        }
    }

    private func scheduleTimer(for entry: BannerEntry) {
        entry.dismissTimer?.invalidate()
        entry.dismissTimer = nil
        entry.timerStart = nil

        guard entry.remainingDuration > 0, !entry.hovered else { return }
        entry.timerStart = Date()
        let entryId = entry.id
        entry.dismissTimer = Timer.scheduledTimer(withTimeInterval: entry.remainingDuration, repeats: false) { [weak self] _ in
            self?.dismiss(id: entryId, reason: "timeout")
        }
    }

    private func computeTargetFrame(for target: BannerEntry) -> NSRect {
        guard let screen = activeScreen() else {
            return NSRect(x: edgeInset, y: edgeInset, width: BannerCardView.cardWidth, height: target.height)
        }
        let visible = screen.visibleFrame
        let cornerEntries = entries.filter { $0.position == target.position }
        let x: CGFloat = target.position.isLeft
            ? visible.minX + edgeInset
            : visible.maxX - edgeInset - BannerCardView.cardWidth

        var offset: CGFloat = 0
        for item in cornerEntries {
            if item.id == target.id {
                break
            }
            offset += item.height + stackSpacing
        }

        let y: CGFloat = target.position.isTop
            ? visible.maxY - edgeInset - target.height - offset
            : visible.minY + edgeInset + offset

        return NSRect(x: x, y: y, width: BannerCardView.cardWidth, height: target.height)
    }

    private func layoutCorner(_ position: BannerPosition, animated: Bool) {
        let cornerEntries = entries.filter { $0.position == position }
        if animated {
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.20
                ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
                for item in cornerEntries {
                    let frame = computeTargetFrame(for: item)
                    item.panel.animator().setFrame(frame, display: true)
                    item.panel.animator().alphaValue = 1
                }
            }
        } else {
            for item in cornerEntries {
                let frame = computeTargetFrame(for: item)
                item.panel.setFrame(frame, display: true)
                item.panel.alphaValue = 1
            }
        }
    }

    private func dismiss(id: String, reason: String, animated: Bool = true) {
        guard let index = entries.firstIndex(where: { $0.id == id }) else { return }
        let entry = entries.remove(at: index)
        entry.dismissTimer?.invalidate()
        entry.dismissTimer = nil

        if reason != "click" {
            emitEvent(["type": "dismiss", "id": entry.id, "reason": reason])
        }

        let finishClose = {
            entry.panel.orderOut(nil)
            entry.panel.close()
        }

        if animated {
            NSAnimationContext.runAnimationGroup({ ctx in
                ctx.duration = 0.16
                ctx.timingFunction = CAMediaTimingFunction(name: .easeIn)
                entry.panel.animator().alphaValue = 0
            }, completionHandler: {
                DispatchQueue.main.async {
                    finishClose()
                }
            })
        } else {
            finishClose()
        }

        layoutCorner(entry.position, animated: animated)
    }
}

// MARK: - App Entrypoint

final class OverlayAppDelegate: NSObject, NSApplicationDelegate {
    private let manager = BannerManager()

    func applicationDidFinishLaunching(_ notification: Notification) {
        emitEvent(["type": "ready"])
        startStdinReader()
    }

    private func startStdinReader() {
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            var buffer = Data()
            let stdinHandle = FileHandle.standardInput
            while true {
                let chunk = stdinHandle.availableData
                if chunk.isEmpty {
                    // EOF: parent process exited or closed pipe.
                    DispatchQueue.main.async {
                        NSApp.terminate(nil)
                    }
                    return
                }
                buffer.append(chunk)
                while let newlineRange = buffer.firstRange(of: Data([0x0A])) {
                    let lineData = buffer.subdata(in: buffer.startIndex..<newlineRange.lowerBound)
                    buffer.removeSubrange(buffer.startIndex...newlineRange.lowerBound)
                    guard !lineData.isEmpty else { continue }
                    if let cmd = try? JSONDecoder().decode(IncomingCommand.self, from: lineData) {
                        DispatchQueue.main.async {
                            self?.manager.handle(cmd)
                        }
                    }
                }
            }
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = OverlayAppDelegate()
app.delegate = delegate
app.run()
