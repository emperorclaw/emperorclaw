import SwiftUI
import WebKit
import AVFoundation
import EmperorCore

/// A voice call with a Hermes agent (prototype).
///
/// The audio runs in a small hidden web page (`ChatWeb/call.html`): one WebRTC
/// connection from this phone straight to OpenAI's live voice model, as in
/// Hermes' GPT-Live mode. This object keeps every credential on the native side:
/// it trades the page's offer for OpenAI's answer through Emperor (the agent's
/// bridge opens the session with the agent's own key), sends each request the
/// voice delegates to the agent as a chat message, and feeds the agent's reply
/// back to the voice to be spoken.
@MainActor final class VoiceCall: NSObject, ObservableObject, WKScriptMessageHandler, WKUIDelegate, WKNavigationDelegate {
    enum Phase: Equatable { case idle, connecting, live, ended(String?) }
    @Published private(set) var phase: Phase = .idle
    @Published private(set) var speaking = false
    @Published private(set) var muted = false
    /// What the agent is doing for the request in flight ("Reading the report"), or nil.
    @Published private(set) var working: String?

    private(set) var webView: WKWebView?
    private var documentURL: URL?
    private var workspace: Installation?
    private var client: MobileClient?
    private var agentID = ""
    private var directID: String?
    private var history: [JSONValue] = []
    private var onSent: () -> Void = {}
    private let callID = UUID()
    private struct Delegation { let id: String; let messageID: String; let started: Date; var spoken = 0; var lastThought = "" }
    private var delegation: Delegation?
    private var endTimer: Task<Void, Never>?

    var active: Bool { phase == .connecting || phase == .live }

    func start(workspace: Installation, client: MobileClient, agentID: String, directID: String?, history: [JSONValue], onSent: @escaping () -> Void) {
        guard !active else { return }
        self.workspace = workspace; self.client = client; self.agentID = agentID; self.directID = directID
        self.history = history; self.onSent = onSent
        delegation = nil; working = nil; muted = false; speaking = false; endTimer?.cancel()
        phase = .connecting
        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetoothHFP])
        try? session.setActive(true)
        guard let url = Bundle.main.url(forResource: "call", withExtension: "html", subdirectory: "ChatWeb") else { phase = .ended("The call engine is missing from this build."); return }
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = []
        configuration.userContentController.add(self, name: "call")
        let view = WKWebView(frame: CGRect(x: 0, y: 0, width: 1, height: 1), configuration: configuration)
        view.uiDelegate = self; view.navigationDelegate = self
        documentURL = url
        view.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
        webView = view
    }

    func end() {
        guard active else { return }
        run("window.call.end()")
        // The voice says goodbye with session.closed; don't wait forever for it.
        endTimer = Task { [weak self] in try? await Task.sleep(for: .seconds(4)); self?.finish(nil) }
    }

    func toggleMute() { muted.toggle(); run("window.call.mute(m)", ["m": muted]) }

    func dismiss() { if !active { phase = .idle } }

    private func finish(_ reason: String?) {
        endTimer?.cancel()
        if active || phase == .idle { phase = .ended(reason) }
        delegation = nil; working = nil; speaking = false
        webView?.configuration.userContentController.removeScriptMessageHandler(forName: "call")
        webView?.stopLoading(); webView = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        if reason == nil { phase = .idle }
    }

    private func run(_ script: String, _ arguments: [String: Any] = [:]) {
        webView?.callAsyncJavaScript(script, arguments: arguments, in: nil, in: .page) { _ in }
    }

    // MARK: page

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { run("window.call.start({})") }
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        decisionHandler(action.request.url == documentURL ? .allow : .cancel)
    }
    /// The microphone, for our bundled call page only (the person tapped Call).
    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        decisionHandler(frame.isMainFrame && frame.request.url == documentURL && type == .microphone ? .grant : .deny)
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, message.frameInfo.request.url == documentURL,
              let body = message.body as? [String: Any], let type = body["type"] as? String else { return }
        switch type {
        case "offer":
            guard let sdp = body["sdp"] as? String, sdp.utf8.count < 60_000 else { return }
            Task { await openSession(sdp) }
        case "state":
            switch body["state"] as? String {
            case "live": if phase == .connecting { phase = .live }
            case "ended":
                let reason = body["reason"] as? String
                finish(["close_requested", "closed", "replaced"].contains(reason ?? "") ? nil : "The call dropped.")
            default: break
            }
        case "speaking": speaking = body["speaking"] as? Bool ?? false
        case "delegation":
            guard let id = body["id"] as? String, let prompt = body["prompt"] as? String else { return }
            Task { await delegate(id: id, prompt: prompt, context: body["context"] as? String ?? "") }
        case "error":
            if phase == .connecting { finish(body["message"] as? String ?? "The call could not start.") }
        default: break
        }
    }

    private func openSession(_ sdp: String) async {
        guard let workspace, let client else { return }
        do {
            let result = try await client.work(workspace, path: "voice/session", method: "POST", body: .object([
                "agentId": .string(agentID), "sdp": .string(sdp), "history": .array(history),
                "language": .string(Locale.current.language.languageCode?.identifier ?? "en"),
            ]), commandID: UUID())
            run("window.call.answer(sdp)", ["sdp": result["sdp"].text])
        } catch {
            run("window.call.fail(m)", ["m": error.localizedDescription])
            finish(error.localizedDescription)
        }
    }

    /// A request the voice handed to the agent: an ordinary chat message, answered as a voice turn.
    private func delegate(id: String, prompt: String, context: String) async {
        guard let workspace, let client else { return }
        let messageID = UUID()
        // The server returns ids in lowercase; compare the same way.
        delegation = Delegation(id: id, messageID: messageID.uuidString.lowercased(), started: Date())
        working = String(localized: "Checking…")
        var body: [String: JSONValue] = [
            "text": .string(String(prompt.prefix(4000))), "clientMessageId": .string(messageID.uuidString.lowercased()), "targetAgentId": .string(agentID),
            "voice": .object(["callId": .string(callID.uuidString), "delegationId": .string(id), "context": .string(String(context.suffix(6000)))]),
        ]
        if let directID { body["directThreadId"] = .string(directID) }
        do {
            _ = try await client.work(workspace, path: "chat", method: "POST", body: .object(body), commandID: messageID)
            onSent()
        } catch {
            run("window.call.speak(d, t)", ["d": id, "t": "Sorry, I couldn't reach the agent for that."])
            if delegation?.id == id { delegation = nil; working = nil }
        }
    }

    /// Follows the agent's answer to the request in flight: progress becomes quiet
    /// "thinking" for the voice, finished sentences are handed over to be spoken.
    func observe(_ transcript: ChatTranscript) {
        guard active, var current = delegation else { return }
        // Replies come after the request; if its copy is not loaded yet, after the moment it was asked.
        let asked = transcript.messages.first { $0["clientMessageId"].text.lowercased() == current.messageID }
        let after = asked?["createdAt"].text ?? ISO8601DateFormatter.fractional.string(from: current.started.addingTimeInterval(-2))
        let replies = transcript.messages.filter { $0["senderType"].text == "agent" && $0["createdAt"].text > after && !$0["text"].text.isEmpty && $0["text"].text.trimmingCharacters(in: .whitespaces) != "[no-reply]" }
        let streaming = transcript.previews.last { $0["state"].text == "streaming" && !$0["text"].text.isEmpty && $0["finalMessageId"] == .null }
        let running = transcript.liveRuns.first { $0["status"].text == "running" && ($0["agentId"].text.isEmpty || $0["agentId"].text == agentID) }
        if let summary = running?["current"]["summary"].text, !summary.isEmpty, summary != current.lastThought {
            current.lastThought = summary; working = summary
            run("window.call.think(d, t)", ["d": current.id, "t": "Still working: \(summary). Not done yet."])
        }
        let settled = running == nil && streaming == nil && !replies.isEmpty
        let full = Self.speakable(replies.isEmpty ? streaming?["text"].text ?? "" : replies.map { $0["text"].text }.joined(separator: "\n"))
        if full.count > current.spoken {
            let rest = String(full.dropFirst(current.spoken))
            // While it is still being written, hand over whole sentences only.
            let cut = settled ? rest.count : (rest.range(of: ". ", options: .backwards).map { rest.distance(from: rest.startIndex, to: $0.lowerBound) + 1 } ?? 0)
            if cut > 0 {
                run("window.call.speak(d, t)", ["d": current.id, "t": String(rest.prefix(cut))])
                current.spoken += cut
            }
        }
        if settled || Date().timeIntervalSince(current.started) > 600 { delegation = nil; working = nil; return }
        delegation = current
    }

    /// Markdown to plain sentences a voice can say.
    static func speakable(_ markdown: String) -> String {
        var text = markdown.replacingOccurrences(of: "```[\\s\\S]*?```", with: " ", options: .regularExpression)
        text = text.replacingOccurrences(of: "\\[([^\\]]+)\\]\\([^)]*\\)", with: "$1", options: .regularExpression)
        text = text.replacingOccurrences(of: "(?m)^\\s*(#{1,6}|[-*+]|\\d+\\.)\\s+", with: "", options: .regularExpression)
        text = text.replacingOccurrences(of: "[*_`>|]", with: "", options: .regularExpression)
        return text.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression).trimmingCharacters(in: .whitespaces)
    }
}

/// Keeps the call page in the window, so WebKit treats its audio as foreground media.
private struct CallPageHost: UIViewRepresentable {
    let view: WKWebView
    func makeUIView(context: Context) -> UIView { let host = UIView(); host.addSubview(view); return host }
    func updateUIView(_ host: UIView, context: Context) { if view.superview !== host { host.addSubview(view) } }
}

/// The call screen: the agent's face, alive while it talks or works.
struct VoiceCallView: View {
    @ObservedObject var call: VoiceCall
    let agent: Agent?
    let name: String
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var status: String {
        switch call.phase {
        case .connecting: return String(localized: "Connecting…")
        case .ended(let reason): return reason ?? String(localized: "Call ended")
        default: return call.working ?? (call.speaking ? String(localized: "Speaking") : String(localized: "Listening"))
        }
    }

    var body: some View {
        let hue = agent?.hue ?? 0.55
        ZStack {
            LinearGradient(colors: [Color(hue: hue, saturation: 0.5, brightness: 0.28), Color(hue: hue, saturation: 0.6, brightness: 0.08)], startPoint: .top, endPoint: .bottom)
                .ignoresSafeArea()
            if let page = call.webView { CallPageHost(view: page).frame(width: 1, height: 1).opacity(0.01).accessibilityHidden(true) }
            VStack(spacing: 18) {
                Spacer()
                ZStack {
                    ForEach(0..<2) { ring in
                        Circle().stroke(Color(hue: hue, saturation: 0.55, brightness: 0.95).opacity(0.35), lineWidth: 2)
                            .frame(width: 150, height: 150)
                            .scaleEffect(call.speaking && !reduceMotion ? 1.25 + Double(ring) * 0.22 : 1)
                            .opacity(call.speaking ? 0.9 - Double(ring) * 0.35 : 0)
                            .animation(reduceMotion ? nil : .easeInOut(duration: 0.9).repeatForever(autoreverses: true).delay(Double(ring) * 0.2), value: call.speaking)
                    }
                    if let agent { AgentMonogram(agent: agent, size: 132, working: call.working != nil || call.speaking) }
                    else { Image(systemName: "person.wave.2.fill").font(.system(size: 56)).frame(width: 132, height: 132).background(.white.opacity(0.12), in: Circle()) }
                }
                Text(name).font(.title.weight(.semibold)).foregroundStyle(.white)
                Text(status).font(.callout).foregroundStyle(.white.opacity(0.75)).multilineTextAlignment(.center)
                    .lineLimit(2).padding(.horizontal, 32).contentTransition(.opacity).animation(.easeInOut(duration: 0.3), value: status)
                Spacer()
                HStack(spacing: 56) {
                    if call.active {
                        CallButton(symbol: call.muted ? "mic.slash.fill" : "mic.fill", label: call.muted ? "Unmute" : "Mute", tint: call.muted ? .white : .white.opacity(0.18), foreground: call.muted ? .black : .white) { call.toggleMute() }
                        CallButton(symbol: "phone.down.fill", label: "End call", tint: .red, foreground: .white) { call.end() }
                    } else {
                        CallButton(symbol: "xmark", label: "Close", tint: .white.opacity(0.18), foreground: .white) { call.dismiss() }
                    }
                }
                .padding(.bottom, 40)
            }
        }
        .sensoryFeedback(.impact, trigger: call.phase)
    }
}

private struct CallButton: View {
    let symbol: String, label: LocalizedStringKey, tint: Color, foreground: Color, action: () -> Void
    var body: some View {
        Button(action: action) {
            Image(systemName: symbol).font(.title2.weight(.semibold)).foregroundStyle(foreground)
                .frame(width: 72, height: 72).background(tint, in: Circle())
        }
        .buttonStyle(.plain).accessibilityLabel(label)
    }
}
