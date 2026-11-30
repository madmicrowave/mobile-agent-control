import AppKit
import SwiftUI

// MARK: - Window-Wide Click-Outside Input Unfocus Monitor

@MainActor
public enum MACOutsideClickUnfocusMonitor {
    private static var isInstalled: Bool = false

    public static func installIfNeeded() {
        guard !isInstalled else { return }
        isInstalled = true

        NSEvent.addLocalMonitorForEvents(matching: .leftMouseDown) { event in
            guard let window = event.window else { return event }
            if NSApp.modalWindow === window && window is NSPanel {
                return event
            }
            if shouldUnfocusFirstResponder(in: window, clickLocationInWindow: event.locationInWindow) {
                window.makeFirstResponder(nil)
            }
            return event
        }
    }

    /// Returns `true` when `window` currently has an editable text input focused and
    /// `point` (in `window` coordinates) falls outside that input and outside any other editable text input.
    public static func shouldUnfocusFirstResponder(
        in window: NSWindow,
        clickLocationInWindow point: NSPoint
    ) -> Bool {
        guard let firstResponder = window.firstResponder else { return false }

        let activeEditorView: NSView
        if let tv = firstResponder as? NSTextView, tv.isEditable {
            activeEditorView = (tv.delegate as? NSView) ?? tv
        } else if let tf = firstResponder as? NSTextField, tf.isEditable {
            activeEditorView = tf
        } else {
            return false
        }

        // Keep focus when clicking inside the currently focused field (cursor placement / text selection)
        let pointInActive = activeEditorView.convert(point, from: nil)
        if activeEditorView.bounds.contains(pointInActive) {
            return false
        }

        // Keep focus transition seamless when clicking directly into another editable text field or filter box
        if let rootView = window.contentView?.superview ?? window.contentView {
            let rootPoint = rootView.convert(point, from: nil)
            if let hitView = rootView.hitTest(rootPoint) {
                var cursor: NSView? = hitView
                while let cur = cursor {
                    if cur is MACSearchFilterContainerView {
                        return false
                    }
                    if let tf = cur as? NSTextField, tf.isEditable {
                        return false
                    }
                    if let tv = cur as? NSTextView, tv.isEditable {
                        return false
                    }
                    cursor = cur.superview
                }
            }
        }

        return true
    }
}

// MARK: - Zero-Jump AppKit Search / Filter Field

public final class MACSearchFilterContainerView: NSView, NSTextFieldDelegate {
    public let iconView: NSImageView
    public let placeholderLabel: NSTextField
    public let inputField: NSTextField
    public let clearButton: NSButton

    public var onTextChanged: ((String) -> Void)?

    public init(placeholder: String, initialText: String = "", fontSize: CGFloat = 11.5) {
        self.iconView = NSImageView()
        self.placeholderLabel = NSTextField(labelWithString: placeholder)
        self.inputField = NSTextField(string: initialText)
        self.clearButton = NSButton()
        super.init(frame: .zero)

        translatesAutoresizingMaskIntoConstraints = false

        // Magnifying glass icon
        if let img = NSImage(systemSymbolName: "magnifyingglass", accessibilityDescription: nil) {
            let cfg = NSImage.SymbolConfiguration(pointSize: 11, weight: .regular)
            iconView.image = img.withSymbolConfiguration(cfg) ?? img
        }
        iconView.contentTintColor = .secondaryLabelColor
        iconView.translatesAutoresizingMaskIntoConstraints = false
        iconView.setContentHuggingPriority(.required, for: .horizontal)
        iconView.setContentCompressionResistancePriority(.required, for: .horizontal)

        let font = NSFont.systemFont(ofSize: fontSize)

        // Static placeholder label (never touched by AppKit field editor on focus, so 0.0px jump)
        placeholderLabel.font = font
        placeholderLabel.textColor = .placeholderTextColor
        placeholderLabel.drawsBackground = false
        placeholderLabel.isBordered = false
        placeholderLabel.isBezeled = false
        placeholderLabel.isEditable = false
        placeholderLabel.isSelectable = false
        placeholderLabel.refusesFirstResponder = true
        placeholderLabel.usesSingleLineMode = true
        placeholderLabel.lineBreakMode = .byTruncatingTail
        placeholderLabel.translatesAutoresizingMaskIntoConstraints = false
        placeholderLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        // Editable input field with nil placeholderString so AppKit never swaps placeholder geometry
        inputField.placeholderString = nil
        inputField.font = font
        inputField.textColor = .labelColor
        inputField.drawsBackground = false
        inputField.isBordered = false
        inputField.isBezeled = false
        inputField.focusRingType = .none
        inputField.usesSingleLineMode = true
        inputField.cell?.wraps = false
        inputField.cell?.isScrollable = true
        inputField.delegate = self
        inputField.translatesAutoresizingMaskIntoConstraints = false
        inputField.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        // Clear button
        if let clearImg = NSImage(systemSymbolName: "xmark.circle.fill", accessibilityDescription: "Clear filter") {
            let cfg = NSImage.SymbolConfiguration(pointSize: 11, weight: .regular)
            clearButton.image = clearImg.withSymbolConfiguration(cfg) ?? clearImg
        }
        clearButton.isBordered = false
        clearButton.bezelStyle = .inline
        clearButton.imagePosition = .imageOnly
        clearButton.contentTintColor = .secondaryLabelColor
        clearButton.target = self
        clearButton.action = #selector(handleClearClicked)
        clearButton.translatesAutoresizingMaskIntoConstraints = false

        addSubview(iconView)
        addSubview(placeholderLabel)
        addSubview(inputField)
        addSubview(clearButton)

        NSLayoutConstraint.activate([
            iconView.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 8),
            iconView.centerYAnchor.constraint(equalTo: centerYAnchor),
            iconView.widthAnchor.constraint(equalToConstant: 13),
            iconView.heightAnchor.constraint(equalToConstant: 13),

            // Pin placeholderLabel and inputField to identical leading, trailing, and vertical center constraints
            placeholderLabel.leadingAnchor.constraint(equalTo: iconView.trailingAnchor, constant: 4),
            placeholderLabel.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -22),
            placeholderLabel.centerYAnchor.constraint(equalTo: centerYAnchor),

            inputField.leadingAnchor.constraint(equalTo: placeholderLabel.leadingAnchor),
            inputField.trailingAnchor.constraint(equalTo: placeholderLabel.trailingAnchor),
            inputField.centerYAnchor.constraint(equalTo: placeholderLabel.centerYAnchor),

            clearButton.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -6),
            clearButton.centerYAnchor.constraint(equalTo: centerYAnchor),
            clearButton.widthAnchor.constraint(equalToConstant: 14),
            clearButton.heightAnchor.constraint(equalToConstant: 14)
        ])

        syncAccessoriesVisibility()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    public override func mouseDown(with event: NSEvent) {
        window?.makeFirstResponder(inputField)
    }

    public func updateText(_ newText: String) {
        if inputField.stringValue != newText {
            inputField.stringValue = newText
        }
        syncAccessoriesVisibility()
    }

    public func updatePlaceholder(_ newPlaceholder: String) {
        if placeholderLabel.stringValue != newPlaceholder {
            placeholderLabel.stringValue = newPlaceholder
        }
    }

    private func syncAccessoriesVisibility() {
        let isEmpty = inputField.stringValue.isEmpty
        placeholderLabel.isHidden = !isEmpty
        clearButton.isHidden = isEmpty
    }

    @objc private func handleClearClicked() {
        inputField.stringValue = ""
        syncAccessoriesVisibility()
        onTextChanged?("")
    }

    public func controlTextDidChange(_ obj: Notification) {
        syncAccessoriesVisibility()
        onTextChanged?(inputField.stringValue)
    }

    public func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
        if commandSelector == #selector(NSResponder.cancelOperation(_:)) {
            if !inputField.stringValue.isEmpty {
                inputField.stringValue = ""
                syncAccessoriesVisibility()
                onTextChanged?("")
            } else {
                window?.makeFirstResponder(nil)
            }
            return true
        }
        return false
    }
}

public struct MACSearchFilterField: NSViewRepresentable {
    public let placeholder: String
    @Binding public var text: String
    public var fontSize: CGFloat

    public init(_ placeholder: String, text: Binding<String>, fontSize: CGFloat = 11.5) {
        self.placeholder = placeholder
        self._text = text
        self.fontSize = fontSize
    }

    public func makeNSView(context: Context) -> MACSearchFilterContainerView {
        let view = MACSearchFilterContainerView(
            placeholder: placeholder,
            initialText: text,
            fontSize: fontSize
        )
        view.onTextChanged = { updated in
            if self.text != updated {
                self.text = updated
            }
        }
        return view
    }

    public func updateNSView(_ nsView: MACSearchFilterContainerView, context: Context) {
        nsView.onTextChanged = { updated in
            if self.text != updated {
                self.text = updated
            }
        }
        nsView.updatePlaceholder(placeholder)
        nsView.updateText(text)
    }
}


// MARK: - Native Multi-Row Selectable Logbook Console with Smart Auto-Scroll

public struct MACLogbookConsoleEntry: Equatable, Identifiable {
    public let id: UInt64
    public let badgeLabel: String
    public let badgeColor: NSColor
    public let lineNumber: String
    public let workspaceName: String?
    public let messageText: String
    public let messageColor: NSColor

    public init(
        id: UInt64,
        badgeLabel: String,
        badgeColor: NSColor,
        lineNumber: String,
        workspaceName: String?,
        messageText: String,
        messageColor: NSColor
    ) {
        self.id = id
        self.badgeLabel = badgeLabel
        self.badgeColor = badgeColor
        self.lineNumber = lineNumber
        self.workspaceName = workspaceName
        self.messageText = messageText
        self.messageColor = messageColor
    }
}

public final class MACLogbookScrollView: NSScrollView {
    public var onUserScrollWheel: ((CGFloat) -> Void)?

    public override func scrollWheel(with event: NSEvent) {
        super.scrollWheel(with: event)
        onUserScrollWheel?(event.scrollingDeltaY)
    }
}

public final class MACLogbookConsoleContainerView: NSView, NSLayoutManagerDelegate {
    public let scrollView: MACLogbookScrollView
    public let textView: NSTextView

    public private(set) var isAutoScrollEnabled: Bool = true
    public var onAutoScrollChanged: ((Bool) -> Void)?

    private var renderedEntries: [MACLogbookConsoleEntry] = []
    private var renderedWorkspaceColWidth: Int = 0
    private var renderedLineNumColWidth: Int = 3
    private var renderedEmptyMessage: String? = nil
    private var isShowingEmptyPlaceholder: Bool = false
    private var lastAppliedScrollTrigger: Int = 0
    private var isProgrammaticScroll: Bool = false

    public static let bottomThresholdPoints: CGFloat = 18.0

    public override init(frame frameRect: NSRect) {
        self.scrollView = MACLogbookScrollView(frame: frameRect)
        self.textView = NSTextView(frame: NSRect(origin: .zero, size: frameRect.size))
        super.init(frame: frameRect)

        wantsLayer = true
        layer?.cornerRadius = 10
        layer?.masksToBounds = true
        layer?.backgroundColor = NSColor(calibratedRed: 0.05, green: 0.07, blue: 0.12, alpha: 1.0).cgColor

        scrollView.translatesAutoresizingMaskIntoConstraints = false
        scrollView.drawsBackground = false
        scrollView.hasVerticalScroller = true
        scrollView.hasHorizontalScroller = false
        scrollView.autohidesScrollers = true
        scrollView.borderType = .noBorder
        scrollView.contentView.postsBoundsChangedNotifications = true

        textView.isEditable = false
        textView.isSelectable = true
        textView.isRichText = true
        textView.importsGraphics = false
        textView.drawsBackground = false
        textView.textContainerInset = NSSize(width: 10, height: 10)
        textView.isVerticallyResizable = true
        textView.isHorizontallyResizable = false
        textView.autoresizingMask = [.width]
        textView.textContainer?.widthTracksTextView = true
        textView.textContainer?.containerSize = NSSize(
            width: max(100, frameRect.width),
            height: CGFloat.greatestFiniteMagnitude
        )
        textView.selectedTextAttributes = [
            .backgroundColor: NSColor.selectedTextBackgroundColor,
            .foregroundColor: NSColor.selectedTextColor
        ]
        textView.layoutManager?.delegate = self

        scrollView.documentView = textView
        addSubview(scrollView)

        NSLayoutConstraint.activate([
            scrollView.leadingAnchor.constraint(equalTo: leadingAnchor),
            scrollView.trailingAnchor.constraint(equalTo: trailingAnchor),
            scrollView.topAnchor.constraint(equalTo: topAnchor),
            scrollView.bottomAnchor.constraint(equalTo: bottomAnchor)
        ])

        scrollView.onUserScrollWheel = { [weak self] deltaY in
            self?.handleUserScroll(scrollingDeltaY: deltaY)
        }

        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleClipViewBoundsChanged(_:)),
            name: NSView.boundsDidChangeNotification,
            object: scrollView.contentView
        )
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
    }

    public override func layout() {
        super.layout()
        if isAutoScrollEnabled {
            scrollToBottom()
        }
    }

    public func isScrolledToBottom() -> Bool {
        guard let docView = scrollView.documentView else { return true }
        let docHeight = docView.frame.height
        let clipBounds = scrollView.contentView.bounds
        if docHeight <= clipBounds.height + 1.0 {
            return true
        }
        return (clipBounds.maxY >= docHeight - Self.bottomThresholdPoints)
    }

    public func handleUserScroll(scrollingDeltaY: CGFloat) {
        if scrollingDeltaY > 0 && !isScrolledToBottom() {
            setAutoScroll(false)
        } else {
            setAutoScroll(isScrolledToBottom())
        }
    }

    @objc private func handleClipViewBoundsChanged(_ notification: Notification) {
        guard !isProgrammaticScroll else { return }
        setAutoScroll(isScrolledToBottom())
    }

    public func setAutoScroll(_ enabled: Bool) {
        guard isAutoScrollEnabled != enabled else { return }
        isAutoScrollEnabled = enabled
        onAutoScrollChanged?(enabled)
    }

    public func scrollToLatestAndEnableAutoScroll() {
        setAutoScroll(true)
        scrollToBottom()
    }

    public func scrollToBottom() {
        guard let storage = textView.textStorage else { return }
        isProgrammaticScroll = true
        defer { isProgrammaticScroll = false }

        if let tc = textView.textContainer {
            textView.layoutManager?.ensureLayout(for: tc)
        }
        let docHeight = textView.frame.height
        let clipHeight = scrollView.contentView.bounds.height
        if docHeight > clipHeight {
            let targetOrigin = NSPoint(x: 0, y: max(0, docHeight - clipHeight))
            scrollView.contentView.scroll(to: targetOrigin)
            scrollView.reflectScrolledClipView(scrollView.contentView)
        } else if storage.length > 0 {
            textView.scrollRangeToVisible(NSRange(location: storage.length, length: 0))
        }
    }

    public func updateContent(
        entries: [MACLogbookConsoleEntry],
        emptyMessage: String,
        scrollTrigger: Int
    ) {
        let forceScrollToLatest = (scrollTrigger != lastAppliedScrollTrigger)
        if forceScrollToLatest {
            lastAppliedScrollTrigger = scrollTrigger
            setAutoScroll(true)
        }

        guard let storage = textView.textStorage else { return }

        if entries.isEmpty {
            if renderedEmptyMessage != emptyMessage || !renderedEntries.isEmpty {
                renderedEntries = []
                renderedWorkspaceColWidth = 0
                renderedLineNumColWidth = 3
                renderedEmptyMessage = emptyMessage
                isShowingEmptyPlaceholder = true
                isProgrammaticScroll = true
                storage.beginEditing()
                storage.setAttributedString(Self.makeEmptyAttributedString(emptyMessage))
                storage.endEditing()
                isProgrammaticScroll = false
            }
            return
        }

        renderedEmptyMessage = nil
        isShowingEmptyPlaceholder = false

        let preservedScrollOrigin = scrollView.contentView.bounds.origin
        let preservedSelections = textView.selectedRanges

        let wsColWidth = entries.reduce(0) { currentMax, entry in
            guard let ws = Self.normalizedWorkspaceLabel(entry.workspaceName) else { return currentMax }
            return max(currentMax, ws.count)
        }
        let lineNumColWidth = entries.reduce(3) { currentMax, entry in
            max(currentMax, entry.lineNumber.count)
        }

        if entries == renderedEntries
            && wsColWidth == renderedWorkspaceColWidth
            && lineNumColWidth == renderedLineNumColWidth {
            if forceScrollToLatest || isAutoScrollEnabled {
                scrollToBottom()
            }
            return
        }

        let rowParagraphStyle = Self.makeParagraphStyle(wsColWidth: wsColWidth, lineNumColWidth: lineNumColWidth)
        let nlAttributes: [NSAttributedString.Key: Any] = [
            .font: Self.messageSeparatorFont,
            .paragraphStyle: rowParagraphStyle
        ]

        // Fast incremental append when new log lines arrive without altering existing prefix or column widths
        let canAppend = !renderedEntries.isEmpty
            && wsColWidth == renderedWorkspaceColWidth
            && lineNumColWidth == renderedLineNumColWidth
            && entries.count > renderedEntries.count
            && Array(entries.prefix(renderedEntries.count)) == renderedEntries

        isProgrammaticScroll = true
        storage.beginEditing()
        if canAppend {
            let added = entries.suffix(from: renderedEntries.count)
            for item in added {
                if storage.length > 0 {
                    storage.append(NSAttributedString(string: "\n", attributes: nlAttributes))
                }
                storage.append(Self.formatEntry(
                    item,
                    wsColWidth: wsColWidth,
                    lineNumColWidth: lineNumColWidth,
                    paragraphStyle: rowParagraphStyle
                ))
            }
        } else {
            let full = NSMutableAttributedString()
            for (idx, item) in entries.enumerated() {
                if idx > 0 {
                    full.append(NSAttributedString(string: "\n", attributes: nlAttributes))
                }
                full.append(Self.formatEntry(
                    item,
                    wsColWidth: wsColWidth,
                    lineNumColWidth: lineNumColWidth,
                    paragraphStyle: rowParagraphStyle
                ))
            }
            storage.setAttributedString(full)
        }
        storage.endEditing()
        renderedEntries = entries
        renderedWorkspaceColWidth = wsColWidth
        renderedLineNumColWidth = lineNumColWidth

        if let tc = textView.textContainer {
            textView.layoutManager?.ensureLayout(for: tc)
        }
        isProgrammaticScroll = false

        if forceScrollToLatest || isAutoScrollEnabled {
            scrollToBottom()
        } else {
            // Keep exact viewport position & active multi-row selection when scrolled up
            isProgrammaticScroll = true
            let maxY = max(0, textView.frame.height - scrollView.contentView.bounds.height)
            let clampedY = min(preservedScrollOrigin.y, maxY)
            scrollView.contentView.scroll(to: NSPoint(x: preservedScrollOrigin.x, y: clampedY))
            scrollView.reflectScrolledClipView(scrollView.contentView)
            let totalLen = storage.length
            let validRanges = preservedSelections.filter { val in
                let r = val.rangeValue
                return r.location + r.length <= totalLen
            }
            if !validRanges.isEmpty {
                textView.selectedRanges = validRanges
            }
            isProgrammaticScroll = false
        }
    }

    private static let badgeFont = NSFont.monospacedSystemFont(ofSize: 9.5, weight: .bold)
    private static let lineNumberFont = NSFont.monospacedSystemFont(ofSize: 10.5, weight: .regular)
    private static let messageSeparatorFont = NSFont.monospacedSystemFont(ofSize: 11.5, weight: .regular)
    private static let messageFont = NSFont.monospacedSystemFont(ofSize: 11.5, weight: .medium)
    private static let rowLineSpacing: CGFloat = 2.5
    private static let rowParagraphSpacing: CGFloat = 3.0
    private static let minimumEntryUsedLineHeight: CGFloat = {
        NSLayoutManager().defaultLineHeight(for: messageFont) + rowLineSpacing
    }()
    private static let maxWorkspaceBadgeChars: Int = 18

    public func layoutManager(
        _ layoutManager: NSLayoutManager,
        shouldSetLineFragmentRect lineFragmentRect: UnsafeMutablePointer<NSRect>,
        lineFragmentUsedRect: UnsafeMutablePointer<NSRect>,
        baselineOffset: UnsafeMutablePointer<CGFloat>,
        in textContainer: NSTextContainer,
        forGlyphRange glyphRange: NSRange
    ) -> Bool {
        guard !isShowingEmptyPlaceholder else { return false }
        let minUsed = Self.minimumEntryUsedLineHeight
        if lineFragmentUsedRect.pointee.size.height < minUsed {
            lineFragmentUsedRect.pointee.size.height = minUsed
            if lineFragmentRect.pointee.size.height < minUsed {
                lineFragmentRect.pointee.size.height = minUsed
            }
            return true
        }
        return false
    }

    private static func normalizedWorkspaceLabel(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        if trimmed.count > maxWorkspaceBadgeChars {
            return String(trimmed.prefix(maxWorkspaceBadgeChars - 1)) + "…"
        }
        return trimmed
    }

    private static func makeParagraphStyle(wsColWidth: Int, lineNumColWidth: Int) -> NSParagraphStyle {
        let prefix = NSMutableAttributedString()
        let badgeChars = 9 + (wsColWidth > 0 ? (wsColWidth + 4) : 0)
        prefix.append(NSAttributedString(
            string: String(repeating: "M", count: badgeChars),
            attributes: [.font: badgeFont]
        ))
        prefix.append(NSAttributedString(
            string: String(repeating: "0", count: 2 + lineNumColWidth),
            attributes: [.font: lineNumberFont]
        ))
        prefix.append(NSAttributedString(
            string: "MM",
            attributes: [.font: messageSeparatorFont]
        ))

        let p = NSMutableParagraphStyle()
        p.lineSpacing = 2.5
        p.paragraphSpacing = 3.0
        p.headIndent = ceil(prefix.size().width)
        return p
    }

    private static func makeEmptyAttributedString(_ text: String) -> NSAttributedString {
        NSAttributedString(
            string: text,
            attributes: [
                .font: NSFont.monospacedSystemFont(ofSize: 12, weight: .regular),
                .foregroundColor: NSColor(calibratedWhite: 0.65, alpha: 1.0)
            ]
        )
    }

    private static func formatEntry(
        _ item: MACLogbookConsoleEntry,
        wsColWidth: Int,
        lineNumColWidth: Int,
        paragraphStyle: NSParagraphStyle
    ) -> NSAttributedString {
        let line = NSMutableAttributedString()

        // 1. Log Type Badge Pill (fixed 7-char inner width so columns align cleanly across multi-row copy)
        let trimmedBadge = String(item.badgeLabel.prefix(7))
        let padCount = max(0, 7 - trimmedBadge.count)
        let leftPad = padCount / 2
        let rightPad = padCount - leftPad
        let badgeStr = " " + String(repeating: " ", count: leftPad) + trimmedBadge + String(repeating: " ", count: rightPad) + " "
        line.append(NSAttributedString(
            string: badgeStr,
            attributes: [
                .font: badgeFont,
                .foregroundColor: NSColor.white,
                .backgroundColor: item.badgeColor.withAlphaComponent(0.85),
                .paragraphStyle: paragraphStyle
            ]
        ))

        // 2. Workspace Badge Column (aligned across rows when any workspace is present)
        if wsColWidth > 0 {
            line.append(NSAttributedString(
                string: "  ",
                attributes: [
                    .font: badgeFont,
                    .paragraphStyle: paragraphStyle
                ]
            ))
            if let ws = normalizedWorkspaceLabel(item.workspaceName) {
                let wsPad = max(0, wsColWidth - ws.count)
                let wsLeft = wsPad / 2
                let wsRight = wsPad - wsLeft
                let wsBadgeStr = " " + String(repeating: " ", count: wsLeft) + ws + String(repeating: " ", count: wsRight) + " "
                line.append(NSAttributedString(
                    string: wsBadgeStr,
                    attributes: [
                        .font: badgeFont,
                        .foregroundColor: NSColor.white,
                        .backgroundColor: NSColor(calibratedRed: 0.18, green: 0.48, blue: 0.88, alpha: 0.90),
                        .paragraphStyle: paragraphStyle
                    ]
                ))
            } else {
                line.append(NSAttributedString(
                    string: String(repeating: " ", count: wsColWidth + 2),
                    attributes: [
                        .font: badgeFont,
                        .paragraphStyle: paragraphStyle
                    ]
                ))
            }
        }

        // 3. Log Number Column
        let numPadded = item.lineNumber.count < lineNumColWidth
            ? String(repeating: " ", count: lineNumColWidth - item.lineNumber.count) + item.lineNumber
            : item.lineNumber
        line.append(NSAttributedString(
            string: "  " + numPadded,
            attributes: [
                .font: lineNumberFont,
                .foregroundColor: NSColor(calibratedWhite: 0.58, alpha: 1.0),
                .paragraphStyle: paragraphStyle
            ]
        ))

        // 4. Message Text
        line.append(NSAttributedString(
            string: "  ",
            attributes: [
                .font: messageSeparatorFont,
                .paragraphStyle: paragraphStyle
            ]
        ))
        line.append(NSAttributedString(
            string: item.messageText,
            attributes: [
                .font: messageFont,
                .foregroundColor: item.messageColor,
                .paragraphStyle: paragraphStyle
            ]
        ))

        return line
    }
}

public struct MACLogbookConsoleView: NSViewRepresentable {
    public let entries: [MACLogbookConsoleEntry]
    public let emptyMessage: String
    @Binding public var autoScroll: Bool
    public let scrollTrigger: Int

    public init(
        entries: [MACLogbookConsoleEntry],
        emptyMessage: String,
        autoScroll: Binding<Bool>,
        scrollTrigger: Int
    ) {
        self.entries = entries
        self.emptyMessage = emptyMessage
        self._autoScroll = autoScroll
        self.scrollTrigger = scrollTrigger
    }

    public func makeNSView(context: Context) -> MACLogbookConsoleContainerView {
        let view = MACLogbookConsoleContainerView(frame: NSRect(x: 0, y: 0, width: 760, height: 420))
        view.onAutoScrollChanged = { updated in
            DispatchQueue.main.async {
                if self.autoScroll != updated {
                    self.autoScroll = updated
                }
            }
        }
        view.updateContent(entries: entries, emptyMessage: emptyMessage, scrollTrigger: scrollTrigger)
        return view
    }

    public func updateNSView(_ nsView: MACLogbookConsoleContainerView, context: Context) {
        nsView.onAutoScrollChanged = { updated in
            DispatchQueue.main.async {
                if self.autoScroll != updated {
                    self.autoScroll = updated
                }
            }
        }
        nsView.updateContent(entries: entries, emptyMessage: emptyMessage, scrollTrigger: scrollTrigger)
    }
}

// MARK: - Reliable AppKit Hover Tooltip Overlay for Non-Control SwiftUI Badges

public final class MACToolTipNSView: NSView {
    public var tooltipText: String = "" {
        didSet {
            if oldValue != tooltipText {
                refreshToolTip()
            }
        }
    }

    public override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = false
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    public override func setFrameSize(_ newSize: NSSize) {
        super.setFrameSize(newSize)
        refreshToolTip()
    }

    public override func layout() {
        super.layout()
        refreshToolTip()
    }

    public override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        refreshToolTip()
    }

    private func refreshToolTip() {
        self.toolTip = nil
        if !tooltipText.isEmpty {
            self.toolTip = tooltipText
        }
    }
}

public struct MACToolTipOverlay: NSViewRepresentable {
    public let text: String

    public init(_ text: String) {
        self.text = text
    }

    public func makeNSView(context: Context) -> MACToolTipNSView {
        let view = MACToolTipNSView(frame: .zero)
        view.tooltipText = text
        return view
    }

    public func updateNSView(_ nsView: MACToolTipNSView, context: Context) {
        nsView.tooltipText = text
    }
}

// MARK: - Persistent Multi-Pane Host (Preserves State, Sub-Sections & Scroll Offsets Across Tab Switches)

public final class MACPersistentPanesNSView: NSView {
    private var hosts: [AnyHashable: NSHostingView<AnyView>] = [:]
    public private(set) var activeKey: AnyHashable?

    public var hostedPaneCount: Int {
        hosts.count
    }

    public func paneView<Key: Hashable>(for key: Key) -> NSView? {
        hosts[AnyHashable(key)]
    }

    public func update<Key: Hashable>(
        keys: [Key],
        selectedKey: Key,
        makeContent: (Key) -> AnyView
    ) {
        let validSet = Set(keys.map { AnyHashable($0) })

        // Prune removed keys (e.g. deleted workspace records)
        for existingKey in Array(hosts.keys) where !validSet.contains(existingKey) {
            hosts[existingKey]?.removeFromSuperview()
            hosts.removeValue(forKey: existingKey)
        }

        let selectedErased = AnyHashable(selectedKey)

        // Lazily create the selected pane on first visit and update its SwiftUI rootView in-place
        if let existingSelected = hosts[selectedErased] {
            existingSelected.rootView = makeContent(selectedKey)
        } else if validSet.contains(selectedErased) {
            let host = NSHostingView(rootView: makeContent(selectedKey))
            host.sizingOptions = []
            host.translatesAutoresizingMaskIntoConstraints = false
            addSubview(host)
            NSLayoutConstraint.activate([
                host.leadingAnchor.constraint(equalTo: leadingAnchor),
                host.trailingAnchor.constraint(equalTo: trailingAnchor),
                host.topAnchor.constraint(equalTo: topAnchor),
                host.bottomAnchor.constraint(equalTo: bottomAnchor)
            ])
            hosts[selectedErased] = host
        }

        // Toggle AppKit NSView visibility so inactive panes keep exact NSScrollView offsets & @StateObjects
        for (erasedKey, host) in hosts {
            let shouldHide = (erasedKey != selectedErased)
            if host.isHidden != shouldHide {
                if shouldHide,
                   let win = window,
                   let responder = win.firstResponder as? NSView,
                   responder.isDescendant(of: host) {
                    win.makeFirstResponder(nil)
                }
                host.isHidden = shouldHide
            }
        }

        activeKey = selectedErased
    }
}

public struct MACPersistentPanesHost<Key: Hashable>: NSViewRepresentable {
    public let keys: [Key]
    public let selectedKey: Key
    public let makeContent: (Key) -> AnyView

    public init(
        keys: [Key],
        selectedKey: Key,
        @ViewBuilder content: @escaping (Key) -> some View
    ) {
        self.keys = keys
        self.selectedKey = selectedKey
        self.makeContent = { key in AnyView(content(key)) }
    }

    public func makeNSView(context: Context) -> MACPersistentPanesNSView {
        let view = MACPersistentPanesNSView(frame: .zero)
        view.update(keys: keys, selectedKey: selectedKey, makeContent: makeContent)
        return view
    }

    public func updateNSView(_ nsView: MACPersistentPanesNSView, context: Context) {
        nsView.update(keys: keys, selectedKey: selectedKey, makeContent: makeContent)
    }
}

// MARK: - Logbook Workspace Tag & Message Extractor (Immune to Embedded [ws:...] in Code/Grep Output)

public enum MACLogbookWorkspaceParser {
    private static let trailingWsRegex = try? NSRegularExpression(pattern: #"\s+\[ws:([^\[\]\r\n]+)\]\s*$"#)
    private static let stageExecRegex = try? NSRegularExpression(pattern: #"^\[stage\]\s+AI Agent Executing:\s*(.+)$"#)
    private static let wsSelectedRegex = try? NSRegularExpression(pattern: #"^\[workspace\]\s*.*Workspace selected:\s*(.+)$"#)
    private static let quotedWsRegex = try? NSRegularExpression(pattern: #"workspace\s+"([^"\\$`\[\]\r\n]+)""#)

    public static func buildCanonicalMap(from workspaces: [MACWorkspace]) -> [String: String] {
        var map: [String: String] = [:]
        for ws in workspaces {
            let label = ws.label.trimmingCharacters(in: .whitespacesAndNewlines)
            let id = ws.id.trimmingCharacters(in: .whitespacesAndNewlines)
            let canonical = !label.isEmpty ? label : id
            guard !canonical.isEmpty else { continue }
            if !label.isEmpty {
                map[label.lowercased()] = canonical
            }
            if !id.isEmpty {
                map[id.lowercased()] = canonical
            }
        }
        return map
    }

    public static func sanitizeWorkspaceCandidate(
        _ raw: String,
        canonicalMap: [String: String],
        isExplicitTrailingTag: Bool
    ) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 48 else { return nil }

        if let matchedCanonical = canonicalMap[trimmed.lowercased()] {
            return matchedCanonical
        }

        // Reject obvious source code, shell, template literal, or regex fragments
        let disallowedTokens = [
            "${", "\\(", "\\", "`", "\"", "?.upperBound", "?.lowerBound",
            ");", "==", "&&", "||", "[", "]", "{ ", " }"
        ]
        for tok in disallowedTokens where trimmed.contains(tok) {
            return nil
        }

        if trimmed == "NAME" && !canonicalMap.isEmpty {
            return nil
        }

        // For untagged fallback matches, require an actual configured workspace match whenever workspaces exist
        if !isExplicitTrailingTag && !canonicalMap.isEmpty {
            return nil
        }

        return trimmed
    }

    public static func extract(
        from rawLine: String,
        canonicalMap: [String: String] = [:]
    ) -> (workspaceName: String?, cleanMessage: String) {
        var cleanMsg = rawLine
        var wsName: String? = nil

        // 1. Strictly match ONLY a trailing ` [ws:...]` tag at the end of the line
        let nsMsg = cleanMsg as NSString
        if let regex = trailingWsRegex,
           let match = regex.firstMatch(in: cleanMsg, options: [], range: NSRange(location: 0, length: nsMsg.length)),
           match.numberOfRanges >= 2 {
            let candidateRaw = nsMsg.substring(with: match.range(at: 1))
            if let validWs = sanitizeWorkspaceCandidate(
                candidateRaw,
                canonicalMap: canonicalMap,
                isExplicitTrailingTag: true
            ) {
                wsName = validWs
                if let swiftRange = Range(match.range(at: 0), in: cleanMsg) {
                    cleanMsg.removeSubrange(swiftRange)
                }
            }
        }

        // 2. Safe fallback extraction on genuine status lines when no trailing [ws:...] tag is present
        if wsName == nil {
            let currentNS = cleanMsg as NSString
            let fullRange = NSRange(location: 0, length: currentNS.length)
            if let execMatch = stageExecRegex?.firstMatch(in: cleanMsg, options: [], range: fullRange),
               execMatch.numberOfRanges >= 2 {
                let raw = currentNS.substring(with: execMatch.range(at: 1))
                wsName = sanitizeWorkspaceCandidate(raw, canonicalMap: canonicalMap, isExplicitTrailingTag: false)
            } else if let selMatch = wsSelectedRegex?.firstMatch(in: cleanMsg, options: [], range: fullRange),
                      selMatch.numberOfRanges >= 2 {
                let raw = currentNS.substring(with: selMatch.range(at: 1))
                wsName = sanitizeWorkspaceCandidate(raw, canonicalMap: canonicalMap, isExplicitTrailingTag: false)
            } else if !Self.looksLikeCodeOrCommandOutput(cleanMsg),
                      let quoteMatch = quotedWsRegex?.firstMatch(in: cleanMsg, options: [], range: fullRange),
                      quoteMatch.numberOfRanges >= 2 {
                let raw = currentNS.substring(with: quoteMatch.range(at: 1))
                wsName = sanitizeWorkspaceCandidate(raw, canonicalMap: canonicalMap, isExplicitTrailingTag: false)
            }
        }

        // 3. Strip leading [category] prefix
        let prefixes = [
            "[MAC] ", "[bot] ", "[telegram] ", "[agent] ", "[tool] ",
            "[git] ", "[jenkins] ", "[github] ", "[gcp] ", "[ci] ",
            "[cli] ", "[stage] ", "[workspace] "
        ]
        for prefix in prefixes where cleanMsg.hasPrefix(prefix) {
            cleanMsg = String(cleanMsg.dropFirst(prefix.count))
            break
        }

        return (wsName, cleanMsg)
    }

    private static func looksLikeCodeOrCommandOutput(_ line: String) -> Bool {
        var body = line
        for p in ["[agent] ", "[tool] ", "[cli] "] where body.hasPrefix(p) {
            body = String(body.dropFirst(p.count))
            break
        }
        let trimmed = body.trimmingCharacters(in: .whitespaces)
        if trimmed.hasPrefix("$ ") || trimmed.hasPrefix("//") || trimmed.hasPrefix("/*") || trimmed.hasPrefix("*") {
            return true
        }
        if trimmed.range(of: #"^[A-Za-z0-9_./-]+:\d+:"#, options: .regularExpression) != nil {
            return true
        }
        return false
    }
}
