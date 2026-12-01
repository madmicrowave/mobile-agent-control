import AppKit

@MainActor
public final class MACPasswordPromptDialogController: NSObject {
    public let panel: NSPanel
    public let secureField: NSSecureTextField
    public let plainField: NSTextField
    public let showCheckbox: NSButton
    public let cancelButton: NSButton
    public let confirmButton: NSButton
    public let informativeLabel: NSTextField

    private(set) var submittedPassword: String?

    public init(isRestart: Bool, initialPassword: String? = nil, appIcon: NSImage? = nil) {
        let prefill = initialPassword?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let panelWidth: CGFloat = 384

        self.panel = NSPanel(
            contentRect: NSRect(x: 0, y: 0, width: panelWidth, height: 270),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        self.secureField = NSSecureTextField()
        self.plainField = NSTextField()
        self.showCheckbox = NSButton(checkboxWithTitle: "Show password", target: nil, action: nil)
        self.cancelButton = NSButton(title: "Cancel", target: nil, action: nil)
        self.confirmButton = NSButton(title: isRestart ? "Restart AI MAC" : "Start Bot", target: nil, action: nil)
        self.informativeLabel = NSTextField(wrappingLabelWithString: "")
        super.init()

        panel.titleVisibility = .hidden
        panel.titlebarAppearsTransparent = true
        panel.isMovableByWindowBackground = true
        panel.level = .modalPanel
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false

        let rootStack = NSStackView()
        rootStack.orientation = .vertical
        rootStack.alignment = .leading
        rootStack.spacing = 12
        rootStack.translatesAutoresizingMaskIntoConstraints = false
        rootStack.edgeInsets = NSEdgeInsets(top: 10, left: 22, bottom: 20, right: 22)

        // 1. App Icon
        if let iconImg = appIcon ?? NSApp.applicationIconImage {
            let iconView = NSImageView()
            iconView.image = iconImg
            iconView.imageScaling = .scaleProportionallyUpOrDown
            iconView.wantsLayer = true
            iconView.layer?.cornerRadius = 12
            iconView.layer?.masksToBounds = true
            iconView.translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([
                iconView.widthAnchor.constraint(equalToConstant: 52),
                iconView.heightAnchor.constraint(equalToConstant: 52)
            ])
            rootStack.addArrangedSubview(iconView)
        }

        // 2. Title
        let titleLabel = NSTextField(labelWithString: isRestart ? "Restart AI MAC Application" : "Start MAC Bot Session")
        titleLabel.font = NSFont.systemFont(ofSize: 14.5, weight: .bold)
        titleLabel.textColor = .labelColor
        titleLabel.translatesAutoresizingMaskIntoConstraints = false
        rootStack.addArrangedSubview(titleLabel)
        rootStack.setCustomSpacing(6, after: titleLabel)

        // 3. Informative text
        let infoText: String
        if isRestart {
            infoText = prefill.isEmpty
                ? "Enter a session password to reboot the AI MAC application and Telegram bot:"
                : "AI MAC and the Telegram bot will reboot completely. Press Return to keep your current session password, or enter a new password:"
        } else {
            infoText = "Enter a session password for this bot run (used to unlock Telegram). Your Mac will be prevented from sleeping while MAC is running."
        }
        informativeLabel.stringValue = infoText
        informativeLabel.font = NSFont.systemFont(ofSize: 12)
        informativeLabel.textColor = .secondaryLabelColor
        informativeLabel.maximumNumberOfLines = 4
        informativeLabel.preferredMaxLayoutWidth = panelWidth - 44
        informativeLabel.translatesAutoresizingMaskIntoConstraints = false
        rootStack.addArrangedSubview(informativeLabel)

        // 4. Password Field Container (Secure + Plain toggle)
        let fieldContainer = NSView()
        fieldContainer.translatesAutoresizingMaskIntoConstraints = false

        secureField.placeholderString = "Session password..."
        secureField.usesSingleLineMode = true
        secureField.bezelStyle = .roundedBezel
        secureField.font = NSFont.systemFont(ofSize: 13)
        secureField.translatesAutoresizingMaskIntoConstraints = false
        if !prefill.isEmpty {
            secureField.stringValue = prefill
        }

        plainField.placeholderString = "Session password..."
        plainField.usesSingleLineMode = true
        plainField.bezelStyle = .roundedBezel
        plainField.font = NSFont.systemFont(ofSize: 13)
        plainField.isHidden = true
        plainField.translatesAutoresizingMaskIntoConstraints = false
        if !prefill.isEmpty {
            plainField.stringValue = prefill
        }

        fieldContainer.addSubview(secureField)
        fieldContainer.addSubview(plainField)
        NSLayoutConstraint.activate([
            fieldContainer.heightAnchor.constraint(equalToConstant: 26),
            secureField.leadingAnchor.constraint(equalTo: fieldContainer.leadingAnchor),
            secureField.trailingAnchor.constraint(equalTo: fieldContainer.trailingAnchor),
            secureField.topAnchor.constraint(equalTo: fieldContainer.topAnchor),
            secureField.bottomAnchor.constraint(equalTo: fieldContainer.bottomAnchor),
            plainField.leadingAnchor.constraint(equalTo: fieldContainer.leadingAnchor),
            plainField.trailingAnchor.constraint(equalTo: fieldContainer.trailingAnchor),
            plainField.topAnchor.constraint(equalTo: fieldContainer.topAnchor),
            plainField.bottomAnchor.constraint(equalTo: fieldContainer.bottomAnchor)
        ])
        rootStack.addArrangedSubview(fieldContainer)
        rootStack.setCustomSpacing(8, after: fieldContainer)

        // 5. Show Password Checkbox
        showCheckbox.target = self
        showCheckbox.action = #selector(handleToggleShowPassword(_:))
        showCheckbox.font = NSFont.systemFont(ofSize: 12)
        showCheckbox.translatesAutoresizingMaskIntoConstraints = false
        rootStack.addArrangedSubview(showCheckbox)
        rootStack.setCustomSpacing(16, after: showCheckbox)

        // 6. Horizontal Button Row: Cancel on Left, Primary Action (Restart AI MAC / Start Bot) on Right, Same Line
        cancelButton.target = self
        cancelButton.action = #selector(handleCancelClicked)
        cancelButton.bezelStyle = .rounded
        cancelButton.controlSize = .large
        cancelButton.keyEquivalent = "\u{1b}"
        cancelButton.translatesAutoresizingMaskIntoConstraints = false

        confirmButton.target = self
        confirmButton.action = #selector(handleConfirmClicked)
        confirmButton.bezelStyle = .rounded
        confirmButton.controlSize = .large
        confirmButton.keyEquivalent = "\r"
        confirmButton.translatesAutoresizingMaskIntoConstraints = false

        let buttonRow = NSStackView(views: [cancelButton, confirmButton])
        buttonRow.orientation = .horizontal
        buttonRow.alignment = .centerY
        buttonRow.distribution = .fillEqually
        buttonRow.spacing = 10
        buttonRow.translatesAutoresizingMaskIntoConstraints = false
        rootStack.addArrangedSubview(buttonRow)

        let contentView = NSView(frame: NSRect(x: 0, y: 0, width: panelWidth, height: 270))
        contentView.addSubview(rootStack)
        panel.contentView = contentView

        NSLayoutConstraint.activate([
            rootStack.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),
            rootStack.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
            rootStack.topAnchor.constraint(equalTo: contentView.topAnchor),
            rootStack.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),
            fieldContainer.widthAnchor.constraint(equalToConstant: panelWidth - 44),
            buttonRow.widthAnchor.constraint(equalToConstant: panelWidth - 44)
        ])

        contentView.layoutSubtreeIfNeeded()
        let fitting = contentView.fittingSize
        panel.setContentSize(NSSize(width: panelWidth, height: max(220, fitting.height)))
        panel.initialFirstResponder = secureField
    }

    public var currentValue: String {
        plainField.isHidden ? secureField.stringValue : plainField.stringValue
    }

    @objc private func handleToggleShowPassword(_ sender: NSButton) {
        let show = (sender.state == .on)
        if show {
            plainField.stringValue = secureField.stringValue
            secureField.isHidden = true
            plainField.isHidden = false
            panel.makeFirstResponder(plainField)
        } else {
            secureField.stringValue = plainField.stringValue
            plainField.isHidden = true
            secureField.isHidden = false
            panel.makeFirstResponder(secureField)
        }
    }

    @objc public func handleCancelClicked() {
        submittedPassword = nil
        if NSApp.modalWindow === panel {
            NSApp.stopModal(withCode: .cancel)
        }
        panel.orderOut(nil)
    }

    @objc public func handleConfirmClicked() {
        let trimmed = currentValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            NSSound.beep()
            informativeLabel.stringValue = "⚠️ Session password cannot be empty. Please enter a password:"
            informativeLabel.textColor = .systemOrange
            panel.contentView?.layoutSubtreeIfNeeded()
            panel.makeFirstResponder(plainField.isHidden ? secureField : plainField)
            return
        }
        submittedPassword = trimmed
        if NSApp.modalWindow === panel {
            NSApp.stopModal(withCode: .OK)
        }
        panel.orderOut(nil)
    }

    public func runModalPrompt(selectPrefill: Bool) -> String? {
        NSApp.activate(ignoringOtherApps: true)
        panel.center()
        panel.makeKeyAndOrderFront(nil)
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.panel.makeFirstResponder(self.secureField)
            if selectPrefill && !self.secureField.stringValue.isEmpty {
                self.secureField.selectText(nil)
            }
        }
        let response = NSApp.runModal(for: panel)
        panel.orderOut(nil)
        return response == .OK ? submittedPassword : nil
    }
}

@MainActor
public enum PasswordPromptPanel {
    public static func makeDialogController(
        isRestart: Bool,
        initialPassword: String? = nil,
        appIcon: NSImage? = nil
    ) -> MACPasswordPromptDialogController {
        MACPasswordPromptDialogController(
            isRestart: isRestart,
            initialPassword: initialPassword,
            appIcon: appIcon
        )
    }

    public static func promptForSessionPassword(isRestart: Bool, initialPassword: String? = nil) -> String? {
        let prefill = initialPassword?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let controller = makeDialogController(isRestart: isRestart, initialPassword: prefill)
        return controller.runModalPrompt(selectPrefill: !prefill.isEmpty)
    }
}

