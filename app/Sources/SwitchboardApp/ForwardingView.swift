import AppKit
import SwiftUI

/// Message forwarding: send new person-to-person messages to a URL the owner chooses (docs/forwarding.md).
/// Off by default; nothing is sent until the owner has seen, in plain words, what goes where, and said yes.
struct ForwardingView: View {
    @Environment(AppModel.self) private var model
    @State private var url = ""
    @State private var token = ""
    @State private var editedURL = false
    @State private var confirmRemove = false

    var body: some View {
        Form {
            Section {
                SettingRow(symbol: Page.forwarding.symbol, tint: Page.forwarding.tint, title: "Forward messages",
                           state: stateLine) {
                    Toggle("Forward messages", isOn: Binding(
                        get: { model.forward.enabled },
                        set: { on in on ? confirmTurnOn() : model.switchForward(false) }
                    ))
                    .toggleStyle(.switch)
                    .labelsHidden()
                    .disabled(model.forwardBusy != nil || (!model.forward.enabled && !model.forwardCanTurnOn))
                } below: {
                    if model.forward.enabled, model.forwardStatus?.state == "reconnect" {
                        Text("Enter a new token below and save it to reconnect.").font(.callout).foregroundStyle(.secondary)
                    }
                }
            } footer: {
                Text("Sends the text of new messages from the channels you choose to a server you run or trust, for example one that keeps track of what you promised people. Off until you turn it on.")
                    .footnote()
            }

            Section {
                TextField("URL", text: $url, prompt: Text("https://example.com/hooks/messages"))
                    .textContentType(.URL)
                    .autocorrectionDisabled()
                    .onChange(of: url) { _, _ in editedURL = true }
                SecureField("Token", text: $token,
                            prompt: Text(model.forwardTokenSaved ? "Saved in your Keychain" : "Paste the token the server gave you"))
                LabeledContent {
                    HStack {
                        Button("Check Connection") { model.checkForward() }
                            .disabled(model.forwardBusy != nil || model.forward.url == nil || !model.forwardTokenSaved || dirty)
                        Button("Save") {
                            model.saveForwardServer(url: url, token: token)
                            token = ""
                            editedURL = false
                        }
                        .keyboardShortcut(.defaultAction)
                        .disabled(model.forwardBusy != nil || !dirty || url.trimmingCharacters(in: .whitespaces).isEmpty)
                    }
                } label: {
                    checkLine
                }
            } header: {
                Text("Server")
            } footer: {
                Text("The full address the server gave you, path included: https only (http is allowed for localhost, for testing). The token is stored in your login Keychain. Check Connection reaches the server with the token and sends no messages.")
                    .footnote()
            }

            Section {
                ForEach(Channel.forwardOrder) { c in
                    Toggle(isOn: Binding(get: { model.forward.on(c) }, set: { on in setChannel(c, on) })) {
                        HStack(spacing: 8) {
                            IconTile(symbol: c.symbol, color: c.tint, size: 20)
                            Text(c.name)
                        }
                    }
                    .disabled(model.forwardBusy != nil || model.forward.url == nil)
                }
            } header: {
                Text("Channels to forward")
            } footer: {
                Text("Only chats with people go: 1:1 chats and groups. Automated senders, short codes, no-reply addresses and unknown numbers you've never answered stay on this Mac. A channel also has to be on in Channels to be read at all.")
                    .footnote()
            }

            if let s = model.forwardStatus, model.forward.url != nil {
                Section("Status") {
                    LabeledContent("Last sent", value: s.last_success_at.map(ChannelHealth.relative) ?? "Never")
                    LabeledContent("Last acknowledged batch", value: s.last_ack > 0 ? "#\(s.last_ack)" : "None yet")
                    LabeledContent("Waiting to send", value: s.queued_messages == 0 ? "Nothing" : "\(s.queued_messages.formatted()) messages")
                    if s.dropped_messages > 0 {
                        LabeledContent("Refused by the server", value: "\(s.dropped_messages.formatted()) messages")
                    }
                    if model.forward.enabled {
                        LabeledContent("") {
                            Button("Send Now") { model.sendForwardNow() }.disabled(model.forwardBusy != nil)
                        }
                    }
                }
            }

            if model.forward.url != nil || model.forwardTokenSaved {
                Section {
                    LabeledContent {
                        Button("Remove…", role: .destructive) { confirmRemove = true }
                            .disabled(model.forwardBusy != nil)
                    } label: {
                        Text("Remove forwarding settings")
                        Text("Turns forwarding off and forgets the URL, the token and any messages waiting to be sent.")
                    }
                }
            }
        }
        .formStyle(.grouped)
        .onAppear {
            model.loadForward()
            url = model.forward.url ?? ""
            editedURL = false
        }
        .onChange(of: model.forward.url) { _, new in
            if !editedURL { url = new ?? "" }
            editedURL = false
        }
        .confirmationDialog("Remove forwarding settings?", isPresented: $confirmRemove) {
            Button("Remove", role: .destructive) { model.clearForward() }
        } message: {
            Text("Forwarding stops, and Switchboard forgets the URL, the token and any messages waiting to be sent. Nothing already sent is affected.")
        }
    }

    private var dirty: Bool {
        !token.isEmpty || url.trimmingCharacters(in: .whitespaces) != (model.forward.url ?? "")
    }

    private var stateLine: StateLine {
        if model.forwardBusy == "switch" { return StateLine(text: "Applying…", tone: .busy) }
        guard model.forward.enabled else {
            if model.forward.url == nil { return StateLine(text: "Off. Enter a server below to start.") }
            if !model.forwardTokenSaved { return StateLine(text: "Off. Enter the token below.") }
            if model.forward.chosen.isEmpty { return StateLine(text: "Off. Choose a channel below.") }
            return StateLine(text: "Off")
        }
        let host = model.forward.host ?? "the server"
        guard let s = model.forwardStatus else { return StateLine(text: "Starting…", tone: .busy) }
        switch s.state {
        case "reconnect": return StateLine(text: "Reconnect needed: \(host) refused the token", tone: .attention)
        case "no_token": return StateLine(text: "No token saved", tone: .attention)
        case "paused": return StateLine(text: "Paused by \(host); waiting messages are kept")
        case "retrying":
            let when = s.next_attempt_at.map { " · trying again \(ChannelHealth.relative($0))" } ?? ""
            return StateLine(text: "\(host) didn't respond\(when)", tone: .attention)
        case "ok":
            let at = s.last_success_at.map(ChannelHealth.relative) ?? "recently"
            return StateLine(text: "Sending to \(host) · last sent \(at)", tone: .good)
        default:
            return StateLine(text: "On · sending to \(host)", tone: .good)
        }
    }

    @ViewBuilder private var checkLine: some View {
        switch model.forwardBusy {
        case "check": StateLine(text: "Checking…", tone: .busy)
        case "run": StateLine(text: "Sending…", tone: .busy)
        case "save": StateLine(text: "Saving…", tone: .busy)
        default:
            if let a = model.forwardAnswer {
                StateLine(text: a.message, tone: a.ok ? .good : .attention)
            } else if let c = model.forwardStatus?.last_check {
                StateLine(text: "\(c.message) (\(ChannelHealth.relative(c.at)))",
                          tone: ["ok", "paused"].contains(c.result) ? .good : .attention)
            } else {
                StateLine(text: model.forwardTokenSaved ? "Token saved" : "No token saved")
            }
        }
    }

    private func confirmTurnOn() {
        Self.ask(title: "Send your messages to \(model.forward.host ?? "this server")?",
                 message: model.forwardDisclosure(), go: "Start Forwarding") { model.switchForward(true) }
    }

    /// Adding a channel while forwarding is on sends more: ask first. Removing one never needs a question.
    private func setChannel(_ c: Channel, _ on: Bool) {
        guard on, model.forward.enabled else { return model.setForwardChannel(c, on) }
        Self.ask(title: "Also forward \(c.name)?", message: model.forwardDisclosure(adding: c),
                 go: "Forward \(c.name)") { model.setForwardChannel(c, true) }
    }

    /// An NSAlert sheet, as for channel modes: Return is Cancel, so the yes takes a click.
    static func ask(title: String, message: String, go: String, then: @escaping () -> Void) {
        let a = NSAlert()
        a.messageText = title
        a.informativeText = message
        a.alertStyle = .warning
        let yes = a.addButton(withTitle: go)
        let cancel = a.addButton(withTitle: "Cancel")
        yes.keyEquivalent = ""
        cancel.keyEquivalent = "\r"
        let done: (NSApplication.ModalResponse) -> Void = { r in if r == .alertFirstButtonReturn { then() } }
        if let w = (NSApp.delegate as? AppDelegate)?.settingsWindow, w.isVisible {
            a.beginSheetModal(for: w, completionHandler: done)
        } else {
            done(a.runModal())
        }
    }
}
