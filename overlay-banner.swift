import AppKit
import CoreGraphics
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
    let screen: String?
    let durationSeconds: Double?
    let accent: String?
    let sound: Bool?
    let iconPath: String?
    let clearAllLabel: String?
    let moreLabelTemplate: String?
}

enum ScreenTargetMode: String {
    case largest = "largest"
    case mouse = "mouse"
    case main = "main"
}

enum BannerPosition: String, CaseIterable {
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

// MARK: - Non-Activating Controls & Panel

final class StackPanel: NSPanel {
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
        hasShadow = false
        isMovable = false
        isReleasedWhenClosed = false
        ignoresMouseEvents = false
        level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.floatingWindow)) + 2)
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
    }
}

final class NonActivatingButton: NSButton {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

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
        let bgAlpha: CGFloat = hovered ? 0.24 : 0.09
        NSColor.labelColor.withAlphaComponent(bgAlpha).setFill()
        NSBezierPath(ovalIn: bounds).fill()

        let strokeColor = NSColor.labelColor.withAlphaComponent(hovered ? 0.94 : 0.62)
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

// MARK: - Clear-All Pill Bar (Shown Above Expanded Stack)

final class StackToolbarView: NSVisualEffectView {
    var onClearAll: (() -> Void)?

    private let countLabel = NSTextField(labelWithString: "")
    private let clearButton = NonActivatingButton(title: "Clear all", target: nil, action: nil)

    static let barHeight: CGFloat = 28

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        material = .popover
        blendingMode = .behindWindow
        state = .active
        wantsLayer = true
        layer?.cornerRadius = 11
        layer?.masksToBounds = true
        layer?.borderWidth = 0.75

        countLabel.font = NSFont.systemFont(ofSize: 11, weight: .semibold)
        countLabel.textColor = .secondaryLabelColor
        addSubview(countLabel)

        clearButton.isBordered = false
        clearButton.font = NSFont.systemFont(ofSize: 11, weight: .semibold)
        clearButton.contentTintColor = .labelColor
        clearButton.target = self
        clearButton.action = #selector(handleClearAll)
        addSubview(clearButton)

        updateColors()
    }

    required init?(coder: NSCoder) { nil }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        updateColors()
    }

    private func updateColors() {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        layer?.borderColor = (isDark ? NSColor.white.withAlphaComponent(0.16) : NSColor.black.withAlphaComponent(0.11)).cgColor
    }

    @objc private func handleClearAll() {
        onClearAll?()
    }

    func configure(count: Int, clearAllLabel: String, width: CGFloat) {
        let isZh = clearAllLabel.unicodeScalars.contains { $0.value >= 0x4E00 && $0.value <= 0x9FFF }
        countLabel.stringValue = isZh ? "共 \(count) 条通知" : "\(count) notifications"
        clearButton.title = clearAllLabel
        clearButton.sizeToFit()
        let btnW = max(56, clearButton.frame.width + 10)
        countLabel.frame = NSRect(x: 12, y: 6, width: width - btnW - 24, height: 16)
        clearButton.frame = NSRect(x: width - btnW - 8, y: 4, width: btnW, height: 20)
    }
}

// MARK: - Card View (Shadow Wrapper + Frosted Glass Inner Card)

final class BannerCardView: NSView {
    var onClick: (() -> Void)?
    var onClose: (() -> Void)?
    var onRightClick: (() -> Void)?

    private let glassView = NSVisualEffectView()
    private let accentBar = NSView()
    private let iconView = NSImageView()
    private let titleLabel = NSTextField(wrappingLabelWithString: "")
    private let stackBadge = NSTextField(labelWithString: "")
    private let subtitleLabel = NSTextField(labelWithString: "")
    private let bodyLabel = NSTextField(wrappingLabelWithString: "")
    private let closeButton = CloseCircleButton()
    private var isAttention = false
    private var currentWidth: CGFloat = BannerCardView.cardWidth
    private var currentHeight: CGFloat = 80
    private var storedSubtitle: String = ""
    private var storedBody: String = ""
    private var badgeText: String = ""

    static let cardWidth: CGFloat = 440
    private static let horizontalPadding: CGFloat = 14
    private static let verticalPadding: CGFloat = 12
    private static let iconSize: CGFloat = 34
    private static let iconGap: CGFloat = 10
    private static let closeSize: CGFloat = 20

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.masksToBounds = false

        let shadow = NSShadow()
        shadow.shadowBlurRadius = 12
        shadow.shadowOffset = NSSize(width: 0, height: -4)
        shadow.shadowColor = NSColor.black.withAlphaComponent(0.24)
        self.shadow = shadow

        glassView.material = .popover
        glassView.blendingMode = .behindWindow
        glassView.state = .active
        glassView.wantsLayer = true
        glassView.layer?.cornerRadius = 14
        glassView.layer?.masksToBounds = true
        glassView.layer?.borderWidth = 0.75
        addSubview(glassView)

        accentBar.wantsLayer = true
        glassView.addSubview(accentBar)

        iconView.imageScaling = .scaleProportionallyUpOrDown
        iconView.wantsLayer = true
        iconView.layer?.cornerRadius = 8
        iconView.layer?.masksToBounds = true
        glassView.addSubview(iconView)

        titleLabel.font = NSFont.systemFont(ofSize: 13, weight: .semibold)
        titleLabel.textColor = .labelColor
        titleLabel.usesSingleLineMode = false
        titleLabel.lineBreakMode = .byWordWrapping
        titleLabel.maximumNumberOfLines = 2
        titleLabel.cell?.wraps = true
        titleLabel.cell?.isScrollable = false
        titleLabel.cell?.truncatesLastVisibleLine = true
        glassView.addSubview(titleLabel)

        stackBadge.font = NSFont.monospacedDigitSystemFont(ofSize: 10.5, weight: .semibold)
        stackBadge.alignment = .center
        stackBadge.wantsLayer = true
        stackBadge.layer?.cornerRadius = 8
        stackBadge.layer?.masksToBounds = true
        stackBadge.isHidden = true
        glassView.addSubview(stackBadge)

        subtitleLabel.font = NSFont.systemFont(ofSize: 11.5, weight: .medium)
        subtitleLabel.textColor = .secondaryLabelColor
        subtitleLabel.lineBreakMode = .byTruncatingTail
        subtitleLabel.maximumNumberOfLines = 1
        subtitleLabel.cell?.truncatesLastVisibleLine = true
        glassView.addSubview(subtitleLabel)

        bodyLabel.font = NSFont.systemFont(ofSize: 12, weight: .regular)
        bodyLabel.textColor = NSColor.labelColor.withAlphaComponent(0.88)
        bodyLabel.usesSingleLineMode = false
        bodyLabel.lineBreakMode = .byWordWrapping
        bodyLabel.maximumNumberOfLines = 8
        bodyLabel.cell?.wraps = true
        bodyLabel.cell?.isScrollable = false
        bodyLabel.cell?.truncatesLastVisibleLine = true
        glassView.addSubview(bodyLabel)

        closeButton.onClose = { [weak self] in
            self?.onClose?()
        }
        glassView.addSubview(closeButton)

        updateAppearanceColors()
    }

    required init?(coder: NSCoder) { nil }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    // Route all clicks inside the card (except the close button) directly to BannerCardView so
    // non-activating first-mouse clicks on labels/glass are never swallowed by child views.
    override func hitTest(_ point: NSPoint) -> NSView? {
        guard !isHidden && alphaValue > 0.01 else { return nil }
        let local = convert(point, from: superview)
        guard bounds.contains(local) else { return nil }
        let closePoint = glassView.convert(local, from: self)
        if closeButton.frame.contains(closePoint) {
            return closeButton
        }
        return self
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        updateAppearanceColors()
    }

    private func updateAppearanceColors() {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        if isAttention {
            let color = NSColor.systemOrange
            accentBar.layer?.backgroundColor = color.cgColor
            glassView.layer?.borderColor = color.withAlphaComponent(isDark ? 0.58 : 0.48).cgColor
        } else {
            let color = NSColor.systemGreen
            accentBar.layer?.backgroundColor = color.withAlphaComponent(0.85).cgColor
            glassView.layer?.borderColor = (isDark ? NSColor.white.withAlphaComponent(0.18) : NSColor.black.withAlphaComponent(0.12)).cgColor
        }
        stackBadge.textColor = isDark ? NSColor.white.withAlphaComponent(0.92) : NSColor.black.withAlphaComponent(0.78)
        stackBadge.layer?.backgroundColor = (isDark ? NSColor.white.withAlphaComponent(0.16) : NSColor.black.withAlphaComponent(0.09)).cgColor
    }

    override func mouseDown(with event: NSEvent) {
        let point = glassView.convert(event.locationInWindow, from: nil)
        if closeButton.frame.contains(point) {
            onClose?()
            return
        }
        onClick?()
    }

    override func rightMouseDown(with event: NSEvent) {
        onRightClick?()
    }

    func setCollapsedBadge(_ text: String?) {
        let trimmed = text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if badgeText == trimmed { return }
        badgeText = trimmed
        stackBadge.stringValue = trimmed
        stackBadge.isHidden = trimmed.isEmpty
        layoutContents(width: currentWidth, height: currentHeight)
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
        storedSubtitle = subtitle?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        subtitleLabel.stringValue = storedSubtitle
        subtitleLabel.isHidden = storedSubtitle.isEmpty

        storedBody = body?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        bodyLabel.stringValue = storedBody
        bodyLabel.isHidden = storedBody.isEmpty

        if let icon = icon {
            iconView.image = icon
        } else if let symbol = NSImage(
            systemSymbolName: isAttention ? "exclamationmark.triangle.fill" : "bell.fill",
            accessibilityDescription: nil
        ) {
            iconView.image = symbol
            iconView.contentTintColor = isAttention ? .systemOrange : .controlAccentColor
        }

        let measured = measureHeight(forWidth: Self.cardWidth)
        currentWidth = Self.cardWidth
        currentHeight = measured
        layoutContents(width: currentWidth, height: currentHeight)
        return measured
    }

    private func measureLabelHeight(_ label: NSTextField, width: CGFloat, maxHeight: CGFloat) -> CGFloat {
        label.preferredMaxLayoutWidth = width
        let size = label.sizeThatFits(NSSize(width: width, height: maxHeight))
        return min(ceil(size.height), maxHeight)
    }

    private func computeBadgeWidth() -> CGFloat {
        guard !badgeText.isEmpty else { return 0 }
        let attrs: [NSAttributedString.Key: Any] = [.font: stackBadge.font ?? NSFont.systemFont(ofSize: 10.5, weight: .semibold)]
        let size = (badgeText as NSString).size(withAttributes: attrs)
        return ceil(size.width) + 12
    }

    func measureHeight(forWidth width: CGFloat) -> CGFloat {
        let textX = Self.horizontalPadding + 4 + Self.iconSize + Self.iconGap
        let badgeWidth = computeBadgeWidth()
        let rightReserved = Self.horizontalPadding + Self.closeSize + 8 + (badgeWidth > 0 ? badgeWidth + 6 : 0)
        let titleMaxWidth = max(80, width - textX - rightReserved)
        let textMaxWidth = max(120, width - textX - Self.horizontalPadding)

        let titleHeight = max(17, measureLabelHeight(titleLabel, width: titleMaxWidth, maxHeight: 38))
        let subtitleHeight: CGFloat = storedSubtitle.isEmpty ? 0 : 15

        var bodyHeight: CGFloat = 0
        if !storedBody.isEmpty {
            bodyHeight = measureLabelHeight(bodyLabel, width: textMaxWidth, maxHeight: 152)
        }

        var contentHeight = titleHeight
        if subtitleHeight > 0 { contentHeight += 3 + subtitleHeight }
        if bodyHeight > 0 { contentHeight += 5 + bodyHeight }

        return max(Self.iconSize + Self.verticalPadding * 2, contentHeight + Self.verticalPadding * 2)
    }

    override func layout() {
        super.layout()
        if bounds.width > 10 && bounds.height > 10 {
            currentWidth = bounds.width
            currentHeight = bounds.height
            layoutContents(width: bounds.width, height: bounds.height)
        }
    }

    private func layoutContents(width: CGFloat, height: CGFloat) {
        glassView.frame = NSRect(x: 0, y: 0, width: width, height: height)
        accentBar.frame = NSRect(x: 0, y: 0, width: 3.5, height: height)
        iconView.frame = NSRect(
            x: Self.horizontalPadding + 3,
            y: height - Self.verticalPadding - Self.iconSize,
            width: Self.iconSize,
            height: Self.iconSize
        )
        closeButton.frame = NSRect(
            x: width - Self.horizontalPadding - Self.closeSize,
            y: height - Self.verticalPadding - Self.closeSize + 2,
            width: Self.closeSize,
            height: Self.closeSize
        )

        let textX = Self.horizontalPadding + 4 + Self.iconSize + Self.iconGap
        let badgeWidth = computeBadgeWidth()
        if badgeWidth > 0 {
            stackBadge.frame = NSRect(
                x: closeButton.frame.minX - badgeWidth - 6,
                y: height - Self.verticalPadding - 17,
                width: badgeWidth,
                height: 17
            )
        }

        let rightReserved = Self.horizontalPadding + Self.closeSize + 8 + (badgeWidth > 0 ? badgeWidth + 6 : 0)
        let titleMaxWidth = max(80, width - textX - rightReserved)
        let textMaxWidth = max(120, width - textX - Self.horizontalPadding)

        let titleHeight = max(17, measureLabelHeight(titleLabel, width: titleMaxWidth, maxHeight: 38))
        let subtitleHeight: CGFloat = storedSubtitle.isEmpty ? 0 : 15

        var cursorY = height - Self.verticalPadding - titleHeight
        titleLabel.frame = NSRect(x: textX, y: cursorY, width: titleMaxWidth, height: titleHeight)

        if subtitleHeight > 0 {
            cursorY -= (3 + subtitleHeight)
            subtitleLabel.frame = NSRect(x: textX, y: cursorY, width: textMaxWidth, height: subtitleHeight)
        }
        if !storedBody.isEmpty {
            let availableBodyH = max(16, cursorY - 5 - Self.verticalPadding)
            let actualBodyH = min(availableBodyH, measureLabelHeight(bodyLabel, width: textMaxWidth, maxHeight: availableBodyH))
            bodyLabel.frame = NSRect(x: textX, y: cursorY - 5 - actualBodyH, width: textMaxWidth, height: actualBodyH)
        }
    }
}

// MARK: - Top-Down Flipped Hover-Aware Root Container

final class StackContainerView: NSView {
    var onHoverChanged: ((Bool) -> Void)?
    private var tracking: NSTrackingArea?

    // Flipped coordinates (y=0 at top-left) keep top-corner cards completely stationary when
    // the transparent panel expands downward, eliminating resize flicker.
    override var isFlipped: Bool { true }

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
        onHoverChanged?(true)
    }

    override func mouseExited(with event: NSEvent) {
        onHoverChanged?(false)
    }
}

// MARK: - Corner Stack Controller

final class BannerEntry {
    var id: String
    let groupId: String?
    let cardView: BannerCardView
    var height: CGFloat
    var remainingDuration: TimeInterval
    var timerStart: Date?
    var dismissTimer: Timer?

    init(
        id: String,
        groupId: String?,
        cardView: BannerCardView,
        height: CGFloat,
        duration: TimeInterval
    ) {
        self.id = id
        self.groupId = groupId
        self.cardView = cardView
        self.height = height
        self.remainingDuration = duration
    }
}

final class CornerStack {
    let position: BannerPosition
    private let panel: StackPanel
    private let container: StackContainerView
    private let toolbar = StackToolbarView(frame: .zero)
    private var entries: [BannerEntry] = [] // Index 0 = newest (front of collapsed stack)
    private var expanded = false
    private var isHovered = false
    private var collapseTimer: Timer?
    private var hoverWatchdog: Timer?
    private var layoutGeneration = 0
    private var screenMode: ScreenTargetMode = .largest
    private var clearAllLabel = "Clear all"
    private var moreLabelTemplate = "+{n}"

    private let maxStoredEntries = 12
    private let maxExpandedVisible = 7
    private let maxCollapsedPeeks = 2
    private let peekStepY: CGFloat = 10
    private let peekInsetX: CGFloat = 9
    private let shadowPadX: CGFloat = 14
    private let shadowPadY: CGFloat = 14
    private let edgeInset: CGFloat = 12
    private let stackSpacing: CGFloat = 8

    init(position: BannerPosition) {
        self.position = position
        self.panel = StackPanel(contentRect: NSRect(x: 0, y: 0, width: 100, height: 100))
        self.container = StackContainerView(frame: NSRect(x: 0, y: 0, width: 100, height: 100))
        self.container.autoresizingMask = [.width, .height]
        self.container.wantsLayer = true
        self.panel.contentView = self.container

        self.toolbar.isHidden = true
        self.toolbar.alphaValue = 0
        self.toolbar.onClearAll = { [weak self] in
            self?.dismissAll(reason: "clear-all")
        }
        self.container.addSubview(self.toolbar)

        self.container.onHoverChanged = { [weak self] hovered in
            self?.handleHoverChanged(hovered)
        }
    }

    var isEmpty: Bool { entries.isEmpty }

    private func screenSortKey(_ screen: NSScreen) -> (Double, Double, Double) {
        let logicArea = Double(screen.frame.width * screen.frame.height)
        let displayId = (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value ?? 0
        let mm = CGDisplayScreenSize(displayId)
        let physAreaMM = Double(mm.width * mm.height)
        let scale = Double(screen.backingScaleFactor)
        let pixelArea = logicArea * scale * scale
        return (logicArea, physAreaMM, pixelArea)
    }

    private func targetScreen() -> NSScreen? {
        let screens = NSScreen.screens
        guard !screens.isEmpty else { return NSScreen.main }
        switch screenMode {
        case .largest:
            return screens.max { a, b in
                let ka = screenSortKey(a)
                let kb = screenSortKey(b)
                if ka.0 != kb.0 { return ka.0 < kb.0 }
                if ka.1 != kb.1 { return ka.1 < kb.1 }
                return ka.2 < kb.2
            }
        case .mouse:
            let mouse = NSEvent.mouseLocation
            if let hit = screens.first(where: { NSMouseInRect(mouse, $0.frame, false) }) {
                return hit
            }
            return NSScreen.main ?? screens.first
        case .main:
            return screens.first ?? NSScreen.main
        }
    }

    func handleScreenParametersChanged() {
        if !entries.isEmpty {
            relayout(animated: false)
        }
    }

    // Reorder subviews ONLY when actual z-order differs (never re-insert existing views during hover!).
    private func syncZOrderIfNeeded() {
        var desired: [NSView] = entries.reversed().map { $0.cardView }
        desired.append(toolbar)
        let current = container.subviews.filter { view in desired.contains(where: { $0 === view }) }
        if current.count == desired.count && zip(current, desired).allSatisfy({ $0 === $1 }) {
            return
        }
        var rank: [ObjectIdentifier: Int] = [:]
        for (idx, view) in desired.enumerated() {
            rank[ObjectIdentifier(view)] = idx
        }
        withUnsafeMutablePointer(to: &rank) { ptr in
            container.sortSubviews({ a, b, ctx in
                guard let ctx = ctx else { return .orderedSame }
                let map = ctx.assumingMemoryBound(to: [ObjectIdentifier: Int].self).pointee
                let ra = map[ObjectIdentifier(a)] ?? -1
                let rb = map[ObjectIdentifier(b)] ?? -1
                if ra < rb { return .orderedAscending }
                if ra > rb { return .orderedDescending }
                return .orderedSame
            }, context: ptr)
        }
    }

    func upsert(
        id: String,
        groupId: String?,
        title: String,
        subtitle: String?,
        body: String?,
        accent: String?,
        icon: NSImage?,
        duration: TimeInterval,
        screenMode: ScreenTargetMode,
        clearAllLabel: String?,
        moreLabelTemplate: String?
    ) {
        self.screenMode = screenMode
        if let label = clearAllLabel, !label.isEmpty {
            self.clearAllLabel = label
        }
        if let tpl = moreLabelTemplate, !tpl.isEmpty {
            self.moreLabelTemplate = tpl
        }

        if let groupId = groupId, !groupId.isEmpty,
           let existingIndex = entries.firstIndex(where: { $0.groupId == groupId })
        {
            let existing = entries.remove(at: existingIndex)
            let previousId = existing.id
            existing.id = id
            if previousId != id {
                emitEvent(["type": "dismiss", "id": previousId, "reason": "replaced"])
            }
            existing.height = existing.cardView.configure(
                title: title,
                subtitle: subtitle,
                body: body,
                accent: accent,
                icon: icon
            )
            existing.remainingDuration = duration
            entries.insert(existing, at: 0)
            syncZOrderIfNeeded()
            rebindCallbacks(for: existing)
            scheduleTimer(for: existing)
            relayout(animated: true)
            return
        }

        while entries.count >= maxStoredEntries {
            if let oldest = entries.last {
                dismiss(id: oldest.id, reason: "overflow", animated: false)
            } else {
                break
            }
        }

        let cardView = BannerCardView(frame: NSRect(x: shadowPadX, y: shadowPadY, width: BannerCardView.cardWidth, height: 80))
        let height = cardView.configure(
            title: title,
            subtitle: subtitle,
            body: body,
            accent: accent,
            icon: icon
        )
        cardView.alphaValue = 0

        let entry = BannerEntry(
            id: id,
            groupId: groupId,
            cardView: cardView,
            height: height,
            duration: duration
        )
        rebindCallbacks(for: entry)
        container.addSubview(cardView)
        entries.insert(entry, at: 0)
        syncZOrderIfNeeded()

        scheduleTimer(for: entry)
        relayout(animated: true, newlyInsertedId: id)
    }

    func contains(id: String) -> Bool {
        entries.contains(where: { $0.id == id })
    }

    func containsGroup(_ groupId: String) -> Bool {
        entries.contains(where: { $0.groupId == groupId })
    }

    func dismiss(id: String, reason: String, animated: Bool = true) {
        guard let idx = entries.firstIndex(where: { $0.id == id }) else { return }
        let entry = entries.remove(at: idx)
        entry.dismissTimer?.invalidate()
        entry.dismissTimer = nil

        if reason != "click" {
            emitEvent(["type": "dismiss", "id": entry.id, "reason": reason])
        }

        if entries.count <= 1 {
            expanded = false
            hoverWatchdog?.invalidate()
            hoverWatchdog = nil
        }

        if animated {
            NSAnimationContext.runAnimationGroup({ ctx in
                ctx.duration = 0.14
                ctx.timingFunction = CAMediaTimingFunction(name: .easeIn)
                entry.cardView.animator().alphaValue = 0
            }, completionHandler: {
                DispatchQueue.main.async {
                    entry.cardView.removeFromSuperview()
                }
            })
        } else {
            entry.cardView.removeFromSuperview()
        }

        relayout(animated: animated)
    }

    func dismissByGroup(_ groupId: String, reason: String) {
        if let entry = entries.first(where: { $0.groupId == groupId }) {
            dismiss(id: entry.id, reason: reason, animated: false)
        }
    }

    func dismissAll(reason: String) {
        collapseTimer?.invalidate()
        collapseTimer = nil
        hoverWatchdog?.invalidate()
        hoverWatchdog = nil
        expanded = false
        isHovered = false
        let current = entries
        entries.removeAll()
        for entry in current {
            entry.dismissTimer?.invalidate()
            entry.dismissTimer = nil
            emitEvent(["type": "dismiss", "id": entry.id, "reason": reason])
            entry.cardView.removeFromSuperview()
        }
        toolbar.isHidden = true
        toolbar.alphaValue = 0
        panel.orderOut(nil)
    }

    private func rebindCallbacks(for entry: BannerEntry) {
        entry.cardView.onClick = { [weak self, weak entry] in
            guard let self = self, let entry = entry else { return }
            // Clicking a peeked card underneath while collapsed expands first so user never misclicks a hidden item.
            if !self.expanded && self.entries.count > 1 && self.entries.first?.id != entry.id {
                self.expandNow()
                return
            }
            emitEvent(["type": "click", "id": entry.id])
            self.dismiss(id: entry.id, reason: "click")
        }
        entry.cardView.onClose = { [weak self, weak entry] in
            guard let entry = entry else { return }
            self?.dismiss(id: entry.id, reason: "close")
        }
        entry.cardView.onRightClick = { [weak self, weak entry] in
            guard let entry = entry else { return }
            self?.dismiss(id: entry.id, reason: "right-click")
        }
    }

    private func handleHoverChanged(_ hovered: Bool) {
        isHovered = hovered
        if hovered {
            collapseTimer?.invalidate()
            collapseTimer = nil
            pauseAllTimers()
            if entries.count > 1 && !expanded {
                expandNow()
            }
        } else {
            resumeAllTimers()
            if expanded {
                scheduleCollapseCheck()
            }
        }
    }

    private func expandNow() {
        guard entries.count > 1 else { return }
        expanded = true
        startHoverWatchdog()
        relayout(animated: true)
    }

    private func startHoverWatchdog() {
        hoverWatchdog?.invalidate()
        hoverWatchdog = Timer.scheduledTimer(withTimeInterval: 0.30, repeats: true) { [weak self] _ in
            guard let self = self else { return }
            guard self.expanded else {
                self.hoverWatchdog?.invalidate()
                self.hoverWatchdog = nil
                return
            }
            let mouse = NSEvent.mouseLocation
            let graceRect = self.panel.frame.insetBy(dx: -18, dy: -18)
            if !NSMouseInRect(mouse, graceRect, false) {
                self.isHovered = false
                self.expanded = false
                self.hoverWatchdog?.invalidate()
                self.hoverWatchdog = nil
                self.resumeAllTimers()
                self.relayout(animated: true)
            }
        }
    }

    private func scheduleCollapseCheck() {
        collapseTimer?.invalidate()
        collapseTimer = Timer.scheduledTimer(withTimeInterval: 0.28, repeats: false) { [weak self] _ in
            guard let self = self else { return }
            let mouse = NSEvent.mouseLocation
            let graceRect = self.panel.frame.insetBy(dx: -18, dy: -18)
            if NSMouseInRect(mouse, graceRect, false) {
                self.isHovered = true
                return
            }
            self.isHovered = false
            if self.expanded {
                self.expanded = false
                self.hoverWatchdog?.invalidate()
                self.hoverWatchdog = nil
                self.relayout(animated: true)
            }
        }
    }

    private func pauseAllTimers() {
        let now = Date()
        for entry in entries where entry.remainingDuration > 0 {
            if let start = entry.timerStart {
                entry.remainingDuration = max(1.5, entry.remainingDuration - now.timeIntervalSince(start))
            }
            entry.dismissTimer?.invalidate()
            entry.dismissTimer = nil
            entry.timerStart = nil
        }
    }

    private func resumeAllTimers() {
        for entry in entries where entry.remainingDuration > 0 {
            scheduleTimer(for: entry)
        }
    }

    private func scheduleTimer(for entry: BannerEntry) {
        entry.dismissTimer?.invalidate()
        entry.dismissTimer = nil
        entry.timerStart = nil
        guard entry.remainingDuration > 0, !isHovered else { return }
        entry.timerStart = Date()
        let entryId = entry.id
        entry.dismissTimer = Timer.scheduledTimer(withTimeInterval: entry.remainingDuration, repeats: false) { [weak self] _ in
            self?.dismiss(id: entryId, reason: "timeout")
        }
    }

    private func formatMoreBadge(extraCount: Int) -> String {
        if moreLabelTemplate.contains("{n}") {
            return moreLabelTemplate.replacingOccurrences(of: "{n}", with: "\(extraCount)")
        }
        return "+\(extraCount)"
    }

    // Resize the transparent panel without shifting any existing subviews on screen.
    private func resizePanelKeepingScreenPositions(to targetFrame: NSRect) {
        let oldFrame = panel.frame
        let oldTopY = oldFrame.maxY
        let newTopY = targetFrame.maxY
        let deltaTop = newTopY - oldTopY // In flipped coordinates (y=0 at panel top), moving panel top upward shifts subview y downward by +deltaTop.

        CATransaction.begin()
        CATransaction.setDisableActions(true)
        panel.setFrame(targetFrame, display: false)
        container.frame = NSRect(x: 0, y: 0, width: targetFrame.width, height: targetFrame.height)
        if abs(deltaTop) > 0.5 {
            for entry in entries {
                var f = entry.cardView.frame
                f.origin.y += deltaTop
                entry.cardView.frame = f
            }
            if !toolbar.isHidden {
                var tf = toolbar.frame
                tf.origin.y += deltaTop
                toolbar.frame = tf
            }
        }
        CATransaction.commit()
    }

    private func relayout(animated: Bool, newlyInsertedId: String? = nil) {
        layoutGeneration += 1
        let generation = layoutGeneration

        guard !entries.isEmpty else {
            toolbar.isHidden = true
            toolbar.alphaValue = 0
            panel.orderOut(nil)
            return
        }
        guard let screen = targetScreen() else { return }
        let visible = screen.visibleFrame

        let showExpanded = expanded && entries.count > 1
        let panelWidth = BannerCardView.cardWidth + shadowPadX * 2

        var cardFrames: [String: NSRect] = [:]
        var cardAlphas: [String: CGFloat] = [:]
        var toolbarFrame = NSRect.zero
        var showToolbar = false
        var contentHeight: CGFloat = 0

        if showExpanded {
            showToolbar = true
            for item in entries {
                item.cardView.setCollapsedBadge(nil)
                item.height = item.cardView.measureHeight(forWidth: BannerCardView.cardWidth)
            }
            let visibleEntries = Array(entries.prefix(maxExpandedVisible))
            let maxContentHeight = max(220, visible.height - edgeInset * 2 - shadowPadY * 2)

            var fitted: [BannerEntry] = []
            var usedH: CGFloat = StackToolbarView.barHeight + stackSpacing
            for item in visibleEntries {
                let nextH = usedH + item.height + (fitted.isEmpty ? 0 : stackSpacing)
                if !fitted.isEmpty && fitted.count >= 2 && nextH > maxContentHeight {
                    break
                }
                fitted.append(item)
                usedH = nextH
            }

            contentHeight = usedH
            let panelHeight = contentHeight + shadowPadY * 2

            if position.isTop {
                // Place summary count + Clear-All bar at the very top above expanded cards.
                toolbarFrame = NSRect(
                    x: shadowPadX,
                    y: shadowPadY,
                    width: BannerCardView.cardWidth,
                    height: StackToolbarView.barHeight
                )
                var cursorY = shadowPadY + StackToolbarView.barHeight + stackSpacing
                for item in fitted {
                    cardFrames[item.id] = NSRect(x: shadowPadX, y: cursorY, width: BannerCardView.cardWidth, height: item.height)
                    cardAlphas[item.id] = 1.0
                    cursorY += item.height + stackSpacing
                }
            } else {
                // Bottom corner: keep newest card anchored at bottom, expand upward, toolbar at top.
                toolbarFrame = NSRect(
                    x: shadowPadX,
                    y: shadowPadY,
                    width: BannerCardView.cardWidth,
                    height: StackToolbarView.barHeight
                )
                var cursorBottom = panelHeight - shadowPadY
                for item in fitted {
                    let y = cursorBottom - item.height
                    cardFrames[item.id] = NSRect(x: shadowPadX, y: y, width: BannerCardView.cardWidth, height: item.height)
                    cardAlphas[item.id] = 1.0
                    cursorBottom = y - stackSpacing
                }
            }

            for item in entries where cardFrames[item.id] == nil {
                cardAlphas[item.id] = 0
            }
            toolbar.configure(count: entries.count, clearAllLabel: clearAllLabel, width: BannerCardView.cardWidth)
        } else {
            let front = entries[0]
            front.cardView.setCollapsedBadge(entries.count > 1 ? formatMoreBadge(extraCount: entries.count - 1) : nil)
            front.height = front.cardView.measureHeight(forWidth: BannerCardView.cardWidth)
            let peekCount = min(maxCollapsedPeeks, max(0, entries.count - 1))
            contentHeight = front.height + CGFloat(peekCount) * peekStepY
            let panelHeight = contentHeight + shadowPadY * 2

            // In flipped coordinates: for top corners, front card sits at top (y = shadowPadY) and peeks step downward (+y).
            // For bottom corners, front card sits at bottom (panelHeight - shadowPadY - front.height) and peeks step upward (-y).
            let frontY: CGFloat = position.isTop
                ? shadowPadY
                : (panelHeight - shadowPadY - front.height)

            for (idx, item) in entries.enumerated() {
                if idx == 0 {
                    cardFrames[item.id] = NSRect(
                        x: shadowPadX,
                        y: frontY,
                        width: BannerCardView.cardWidth,
                        height: front.height
                    )
                    cardAlphas[item.id] = 1.0
                } else if idx <= peekCount {
                    item.cardView.setCollapsedBadge(nil)
                    let shrink = CGFloat(idx) * peekInsetX
                    let width = BannerCardView.cardWidth - shrink * 2
                    let stepOffset = CGFloat(idx) * peekStepY
                    let y = position.isTop ? (frontY + stepOffset) : (frontY - stepOffset)
                    cardFrames[item.id] = NSRect(
                        x: shadowPadX + shrink,
                        y: y,
                        width: width,
                        height: front.height
                    )
                    cardAlphas[item.id] = idx == 1 ? 0.88 : 0.72
                } else {
                    item.cardView.setCollapsedBadge(nil)
                    let shrink = CGFloat(peekCount) * peekInsetX
                    let width = BannerCardView.cardWidth - shrink * 2
                    let stepOffset = CGFloat(peekCount) * peekStepY
                    let y = position.isTop ? (frontY + stepOffset) : (frontY - stepOffset)
                    cardFrames[item.id] = NSRect(x: shadowPadX + shrink, y: y, width: width, height: front.height)
                    cardAlphas[item.id] = 0
                }
            }
        }

        let panelHeight = contentHeight + shadowPadY * 2
        let panelX: CGFloat = position.isLeft
            ? (visible.minX + edgeInset - shadowPadX)
            : (visible.maxX - edgeInset - BannerCardView.cardWidth - shadowPadX)
        let panelY: CGFloat = position.isTop
            ? (visible.maxY - edgeInset - contentHeight - shadowPadY)
            : (visible.minY + edgeInset - shadowPadY)
        let targetPanelFrame = NSRect(x: panelX, y: panelY, width: panelWidth, height: panelHeight)

        let wasHidden = !panel.isVisible
        if wasHidden {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            panel.setFrame(targetPanelFrame, display: true)
            container.frame = NSRect(x: 0, y: 0, width: panelWidth, height: panelHeight)
            CATransaction.commit()
            panel.orderFrontRegardless()
        }

        // Pre-position a brand-new card slightly off-side for a crisp slide-in.
        if let newId = newlyInsertedId, let newEntry = entries.first(where: { $0.id == newId }), let finalFrame = cardFrames[newId] {
            let slideX: CGFloat = position.isLeft ? -18 : 18
            newEntry.cardView.frame = NSRect(
                x: finalFrame.origin.x + slideX,
                y: finalFrame.origin.y,
                width: finalFrame.width,
                height: finalFrame.height
            )
            newEntry.cardView.alphaValue = 0
        }

        let growing = !wasHidden && targetPanelFrame.height > panel.frame.height + 0.5
        let shrinking = !wasHidden && targetPanelFrame.height < panel.frame.height - 0.5

        // When growing, expand the transparent panel FIRST while keeping existing cards stationary on screen,
        // so cards animate smoothly inside a fixed-size window with zero resize flicker.
        if growing || (!shrinking && !wasHidden && panel.frame != targetPanelFrame) {
            resizePanelKeepingScreenPositions(to: targetPanelFrame)
        }

        // When shrinking (e.g. collapsing), animate inside the current larger panel first, then shrink after completion.
        let panelTopDuringAnim = panel.frame.maxY
        let deltaYForCurrentPanel = shrinking ? (panelTopDuringAnim - targetPanelFrame.maxY) : 0

        if showToolbar {
            toolbar.isHidden = false
            var tf = toolbarFrame
            tf.origin.y += deltaYForCurrentPanel
            if toolbar.alphaValue < 0.05 {
                CATransaction.begin()
                CATransaction.setDisableActions(true)
                toolbar.frame = tf
                CATransaction.commit()
            }
        }

        if animated {
            NSAnimationContext.runAnimationGroup({ ctx in
                ctx.duration = 0.20
                ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
                if showToolbar {
                    var tf = toolbarFrame
                    tf.origin.y += deltaYForCurrentPanel
                    toolbar.animator().frame = tf
                    toolbar.animator().alphaValue = 1
                } else {
                    toolbar.animator().alphaValue = 0
                }
                for item in entries {
                    let targetAlpha = cardAlphas[item.id] ?? 0
                    if var targetFrame = cardFrames[item.id] {
                        targetFrame.origin.y += deltaYForCurrentPanel
                        item.cardView.isHidden = false
                        item.cardView.animator().frame = targetFrame
                    }
                    item.cardView.animator().alphaValue = targetAlpha
                }
            }, completionHandler: { [weak self] in
                DispatchQueue.main.async {
                    guard let self = self, self.layoutGeneration == generation else { return }
                    if shrinking {
                        self.resizePanelKeepingScreenPositions(to: targetPanelFrame)
                    }
                    if !showToolbar {
                        self.toolbar.isHidden = true
                    }
                    for item in self.entries {
                        if (cardAlphas[item.id] ?? 0) <= 0.01 {
                            item.cardView.isHidden = true
                        }
                    }
                    self.container.updateTrackingAreas()
                }
            })
        } else {
            if shrinking {
                resizePanelKeepingScreenPositions(to: targetPanelFrame)
            }
            toolbar.isHidden = !showToolbar
            toolbar.alphaValue = showToolbar ? 1 : 0
            if showToolbar {
                toolbar.frame = toolbarFrame
            }
            for item in entries {
                let targetAlpha = cardAlphas[item.id] ?? 0
                if let targetFrame = cardFrames[item.id] {
                    item.cardView.frame = targetFrame
                }
                item.cardView.alphaValue = targetAlpha
                item.cardView.isHidden = targetAlpha <= 0.01
            }
            container.updateTrackingAreas()
        }
    }
}

// MARK: - Top-Level Banner Manager

final class BannerManager {
    private var stacks: [BannerPosition: CornerStack] = [:]
    private var iconCache: [String: NSImage] = [:]

    private func stack(for position: BannerPosition) -> CornerStack {
        if let existing = stacks[position] {
            return existing
        }
        let created = CornerStack(position: position)
        stacks[position] = created
        return created
    }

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
                for corner in stacks.values where corner.contains(id: id) {
                    corner.dismiss(id: id, reason: "remote")
                }
            }
        case "dismissAll":
            for corner in stacks.values {
                corner.dismissAll(reason: "remote")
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
        let screenMode = ScreenTargetMode(rawValue: cmd.screen ?? "largest") ?? .largest
        let duration = max(0, cmd.durationSeconds ?? 0)
        let title = (cmd.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let displayTitle = title.isEmpty ? "Orca" : title
        let icon = loadIcon(path: cmd.iconPath)

        if let groupId = groupId, !groupId.isEmpty {
            for (pos, corner) in stacks where pos != position && corner.containsGroup(groupId) {
                corner.dismissByGroup(groupId, reason: "replaced")
            }
        }

        let targetStack = stack(for: position)
        targetStack.upsert(
            id: id,
            groupId: groupId,
            title: displayTitle,
            subtitle: cmd.subtitle,
            body: cmd.body,
            accent: cmd.accent,
            icon: icon,
            duration: duration,
            screenMode: screenMode,
            clearAllLabel: cmd.clearAllLabel,
            moreLabelTemplate: cmd.moreLabelTemplate
        )

        if cmd.sound != false {
            playSound(accent: cmd.accent)
        }
    }
    func handleScreenParametersChanged() {
        for corner in stacks.values {
            corner.handleScreenParametersChanged()
        }
    }
}

// MARK: - App Entrypoint

final class OverlayAppDelegate: NSObject, NSApplicationDelegate {
    private let manager = BannerManager()

    func applicationDidFinishLaunching(_ notification: Notification) {
        NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.manager.handleScreenParametersChanged()
        }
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
