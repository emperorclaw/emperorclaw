import SwiftUI
import EmperorCore
import WidgetKit
#if os(iOS)
import UniformTypeIdentifiers
import QuickLook
#endif

struct WorkRoot: View {
    @EnvironmentObject var model: AppModel
    let kind: String
    @State private var connections = false
    var body: some View {
        NavigationStack {
            Group {
                if let workspace = model.selected {
                    if kind == "Messages" { ChatDirectory(workspace: workspace) }
                    else { WorkList(workspace: workspace, kind: kind) }
                } else { ContentUnavailableView("Connect an instance", systemImage: "server.rack", description: Text("Open Connections to add your EmperorClaw server.")) }
            }
            .navigationTitle(kind)
            .toolbar { ToolbarItem(placement: .topBarTrailing) { Button { connections = true } label: { Image(systemName: "server.rack") }.accessibilityLabel("Connections") } }
            .sheet(isPresented: $connections) { ConnectionsView() }
        }.id(model.workspaceKey)
    }
}

struct WorkList: View {
    @EnvironmentObject var model: AppModel
    let workspace: Installation
    let kind: String
    @State private var rows: [WorkItem] = []
    @State private var error: String?
    @State private var loading = true
    @State private var create = false
    @State private var filter = "All"
    @State private var nextBefore: String?
    @Environment(\.scenePhase) private var scene
    @Namespace private var zoom
    var isTasks: Bool { kind == "Projects" }
    var body: some View {
        List {
            if let error { Section { ErrorRow(error: error) { Task { await load() } } } }
            // Skeleton rows hold the layout while the first page loads: no jump when data lands.
            if loading && rows.isEmpty {
                Section { ForEach(0..<4, id: \.self) { _ in WorkRow(title: "Loading the latest work for you", subtitle: "From your team", icon: "circle.dashed").redacted(reason: .placeholder) } }
            }
            if isTasks {
                #if os(iOS)
                Section {
                    ScrollView(.horizontal) {
                        HStack(spacing: 8) {
                            ForEach(["All", "Active", "Blocked", "Completed"], id: \.self) { value in
                                FilterChip(title: value, count: count(for: value), selected: filter == value, namespace: zoom) { withAnimation(Motion.settle) { filter = value } }
                            }
                        }.padding(.vertical, 2)
                    }.scrollIndicators(.hidden)
                }.listRowBackground(Color.clear).listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: 0, trailing: 0))
                #else
                Picker("Show", selection: $filter) { ForEach(["All", "Active", "Blocked", "Completed"], id: \.self) { Text($0) } }
                #endif
            }
            if isTasks {
                ForEach(rows.filter { matches($0, filter) }) { item in
                    NavigationLink { TaskScreen(workspace: workspace, id: item.id).zoomDestination(item.id, in: zoom) } label: { TaskRow(item: item, assignee: agentName(item["assignedAgentId"].text), assigneeAgent: model.snapshots[workspace.id]?.agents.first { $0.id == item["assignedAgentId"].text }).zoomSource(item.id, in: zoom) }
                }
            } else {
                ForEach(inboxGroups, id: \.title) { group in
                    Section {
                        ForEach(group.items) { item in inboxLink(item, tint: group.tint) }
                    } header: {
                        SectionLabel(text: group.title, systemImage: group.icon, tint: group.tint).textCase(nil)
                    }
                }
            }
            if !loading && rows.isEmpty && error == nil {
                if isTasks { Label("No tasks yet", systemImage: "checklist").foregroundStyle(.secondary) }
                else {
                    ContentUnavailableView {
                        VStack(spacing: 14) {
                            Image("Mascot").resizable().interpolation(.high).scaledToFit().frame(height: 120).accessibilityHidden(true)
                            Text("You’re all caught up").font(.title3.bold()).fontDesign(.rounded)
                        }
                    } description: { Text("Decisions, blockers and mentions from your team will land here.") }
                    .listRowBackground(Color.clear)
                }
            }
            if isTasks, nextBefore != nil { Button("Load older tasks") { Task { await load(older: true) } } }
        }
        #if os(iOS)
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(Color(.systemGroupedBackground))
        #endif
        .refreshable { await load() }
        .animation(Motion.settle, value: rows.map(\.id))
        .animation(Motion.settle, value: loading)
        .sensoryFeedback(.selection, trigger: filter)
        #if os(iOS)
        .toolbar { if isTasks { ToolbarItem(placement: .topBarLeading) { Button { create = true } label: { Image(systemName: "plus") }.disabled(!model.mayWrite).accessibilityLabel("New task") } } }
        #endif
        .task(id: scene) {
            guard scene == .active else { return }
            await load()
            while !Task.isCancelled { do { try await Task.sleep(for: .seconds(20)) } catch { break }; await load() }
        }
        .sheet(isPresented: $create, onDismiss: { Task { await load() } }) { NavigationStack { NewTaskScreen(workspace: workspace) } }
    }
    private func matches(_ item: WorkItem, _ filter: String) -> Bool {
        let state = item["state"].text
        return filter == "All" || (filter == "Blocked" && state == "blocked") || (filter == "Completed" && ["done", "cancelled"].contains(state)) || (filter == "Active" && !["done", "cancelled", "blocked"].contains(state))
    }
    private func count(for filter: String) -> Int? { filter == "All" ? nil : rows.filter { matches($0, filter) }.count }
    private func agentName(_ id: String) -> String? { id.isEmpty ? nil : model.snapshots[workspace.id]?.agents.first { $0.id == id }?.name }
    private struct InboxGroup { let title: String; let icon: String; let tint: Color; let items: [WorkItem] }
    private static let actionKinds: Set<String> = ["approval", "decision", "incident", "agent", "paused", "run_failed", "task_blocked", "request", "stalled"]
    /// Same three sections as the web Inbox (attention-rules.ts), most urgent first.
    private var inboxGroups: [InboxGroup] {
        func needsYou(_ item: WorkItem) -> Bool { if case .bool(let required) = item["actionRequired"] { return required }; return Self.actionKinds.contains(item["kind"].text) }
        let decide = rows.filter { needsYou($0) && ["approval", "decision"].contains($0["kind"].text) }
        let blocked = rows.filter { needsYou($0) && !["approval", "decision"].contains($0["kind"].text) }
        let fyi = rows.filter { !needsYou($0) }
        return [InboxGroup(title: "Needs a decision", icon: "hand.raised.fill", tint: .orange, items: decide),
                InboxGroup(title: "Blocked or failing", icon: "exclamationmark.triangle.fill", tint: .red, items: blocked),
                InboxGroup(title: "For your information", icon: "info.circle.fill", tint: .secondary, items: fyi)].filter { !$0.items.isEmpty }
    }
    @ViewBuilder private func inboxLink(_ item: WorkItem, tint: Color) -> some View {
        let subtitle = [item["memberName"].text, item["reason"].text.isEmpty ? item["detail"].text : item["reason"].text].filter { !$0.isEmpty }.joined(separator: " · ")
        if !item["approvalId"].text.isEmpty {
            NavigationLink { ApprovalScreen(workspace: workspace, id: item["approvalId"].text).zoomDestination(item.id, in: zoom) } label: { WorkRow(title: item["title"].text, subtitle: subtitle, icon: "hand.raised", tint: tint).zoomSource(item.id, in: zoom) }
        } else if !item["taskId"].text.isEmpty {
            NavigationLink { TaskScreen(workspace: workspace, id: item["taskId"].text).zoomDestination(item.id, in: zoom) } label: { WorkRow(title: item["title"].text, subtitle: subtitle, icon: "exclamationmark.bubble", tint: tint).zoomSource(item.id, in: zoom) }
        } else {
            NavigationLink { AttentionDetail(workspace: workspace, item: item).zoomDestination(item.id, in: zoom) } label: { WorkRow(title: item["title"].text, subtitle: subtitle, icon: "bubble.left", tint: tint).zoomSource(item.id, in: zoom) }
        }
    }
    private func load(older: Bool = false) async {
        do {
            let result = try await model.client.work(workspace, path: isTasks ? "tasks" : "inbox", query: older ? ["before": nextBefore ?? ""] : [:])
            let incoming = result[isTasks ? "tasks" : "entries"].items.map(WorkItem.init)
            if older { let ids = Set(rows.map(\.id)); rows += incoming.filter { !ids.contains($0.id) } } else { rows = incoming }
            nextBefore = result["nextBefore"].text.isEmpty ? nil : result["nextBefore"].text
            if !isTasks { model.setNeedsYou(inboxGroups.filter { $0.title != "For your information" }.reduce(0) { $0 + $1.items.count }, for: workspace) }
            error = nil
        } catch { self.error = error.localizedDescription; if (error as? MobileFailure)?.invalidatesContent == true { rows = [] } }
        loading = false
    }
}

struct WorkRow: View {
    let title: String; let subtitle: String; let icon: String
    var tint: Color? = nil
    var body: some View {
        HStack(alignment: .top, spacing: 14) {
            #if os(iOS)
            Image(systemName: icon).font(.title3.weight(.medium)).foregroundStyle(tint ?? Color.accentColor)
                .frame(width: 44, height: 44).background((tint ?? Color.accentColor).opacity(0.12), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            #endif
            VStack(alignment: .leading, spacing: 8) {
                Text(title).font(.headline).fontDesign(.rounded).fixedSize(horizontal: false, vertical: true)
                if !subtitle.isEmpty { Text(subtitle.replacingOccurrences(of: "_", with: " ")).font(.subheadline).foregroundStyle(.secondary).lineLimit(3) }
            }
        }.padding(.vertical, 12)
    }
}
#if os(iOS)
/// A group conversation: emoji or member avatars, name, last message, time and unread count.
struct GroupRow: View {
    let group: WorkItem
    var body: some View {
        let members = group["members"].items.map { (name: $0["name"].text, id: $0["id"].text, human: $0["kind"].text == "human") }
        let unread = group["unreadCount"].count
        HStack(spacing: 14) {
            Group {
                if !group["icon"].text.isEmpty {
                    Text(group["icon"].text).font(.title2).frame(width: 46, height: 46)
                        .background(Color.accentColor.opacity(0.12), in: RoundedRectangle(cornerRadius: 15, style: .continuous))
                } else if !members.isEmpty {
                    AvatarStack(members: members, size: 26).frame(width: 46, alignment: .leading)
                } else {
                    Image(systemName: "person.2.fill").foregroundStyle(Color.accentColor).frame(width: 46, height: 46)
                        .background(Color.accentColor.opacity(0.12), in: RoundedRectangle(cornerRadius: 15, style: .continuous))
                }
            }.frame(width: 46)
            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(group["title"].text.isEmpty ? "Group" : group["title"].text).font(.headline).fontDesign(.rounded).lineLimit(1)
                        .foregroundStyle(.primary)
                    Spacer(minLength: 4)
                    if let date = ISO8601DateFormatter.fractional.date(from: group["lastMessageAt"].text) ?? ISO8601DateFormatter().date(from: group["lastMessageAt"].text) {
                        Text(date, format: .relative(presentation: .numeric, unitsStyle: .narrow)).font(.caption).foregroundStyle(unread > 0 ? Color.accentColor : .secondary).monospacedDigit()
                    }
                }
                HStack(spacing: 6) {
                    Text(preview).font(.subheadline).foregroundStyle(.secondary).lineLimit(1)
                    Spacer(minLength: 4)
                    if unread > 0 {
                        Text("\(min(unread, 99))").font(.caption2.weight(.bold)).monospacedDigit().rollingNumber(unread).foregroundStyle(.white)
                            .padding(.horizontal, 6).frame(minWidth: 20, minHeight: 20).background(Color.accentColor, in: Capsule())
                    }
                }
            }
        }
        .accessibilityElement(children: .combine)
    }
    private var preview: String {
        let text = group["lastMessageText"].text.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty { let count = group["members"].items.count; return count > 0 ? "\(count) members" : "No messages yet" }
        if text.range(of: #"^\[no-reply\]$"#, options: [.regularExpression, .caseInsensitive]) != nil { return "Nothing more to add" }
        return Self.plain(text)
    }
    /// One readable line from Markdown: no emphasis marks, code ticks, headings or link syntax.
    static func plain(_ markdown: String) -> String {
        var text = markdown.replacingOccurrences(of: #"\[([^\]]+)\]\([^)]*\)"#, with: "$1", options: .regularExpression)
        text = text.replacingOccurrences(of: #"(\*\*|__|`|~~)"#, with: "", options: .regularExpression)
        text = text.replacingOccurrences(of: #"(?m)^\s*(#{1,6}\s+|>\s?|[-*+]\s+|\d+\.\s+)"#, with: "", options: .regularExpression)
        return text.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression).trimmingCharacters(in: .whitespaces)
    }
}
#endif

struct TaskRow: View {
    let item: WorkItem
    var assignee: String?
    var assigneeAgent: Agent? = nil
    var body: some View {
        let style = TaskStateStyle(item["state"].text)
        HStack(alignment: .top, spacing: 14) {
            Image(systemName: style.symbol).font(.title3).foregroundStyle(style.color).symbolRenderingMode(.hierarchical)
                .frame(width: 36, height: 36).background(style.color.opacity(0.12), in: RoundedRectangle(cornerRadius: DS.Radius.tile, style: .continuous))
            VStack(alignment: .leading, spacing: 7) {
                Text(item["title"].text).font(.body.weight(.semibold)).fontDesign(.rounded).lineLimit(3).fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 8) {
                    StatusPill(text: style.label, color: style.color)
                    if let assignee {
                        HStack(spacing: 5) {
                            if let assigneeAgent { AgentMonogram(agent: assigneeAgent, size: 18) } else { Image(systemName: "person.crop.circle") }
                            Text(assignee).lineLimit(1)
                        }.font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
        }.padding(.vertical, 6).accessibilityElement(children: .combine)
    }
}

struct FilterChip: View {
    let title: String
    var count: Int? = nil
    let selected: Bool
    /// Shared by a row of chips so the selection glides from one to the next.
    var namespace: Namespace.ID? = nil
    let action: () -> Void
    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                Text(title)
                if let count, count > 0 { Text(count, format: .number).monospacedDigit().rollingNumber(count).foregroundStyle(selected ? Color.groupedBackground.opacity(0.7) : .secondary) }
            }
            .font(.subheadline.weight(selected ? .semibold : .medium)).fontDesign(.rounded)
            .padding(.horizontal, 14).frame(minHeight: 36)
            .foregroundStyle(selected ? Color.groupedBackground : Color.primary)
            .background {
                ZStack {
                    Capsule().fill(Color.cardSurface)
                    if selected {
                        if let namespace { Capsule().fill(Color.primary).matchedGeometryEffect(id: "chip.selection", in: namespace) }
                        else { Capsule().fill(Color.primary) }
                    }
                }
            }
        }.buttonStyle(PressableStyle(scale: 0.94)).accessibilityAddTraits(selected ? .isSelected : [])
    }
}

struct ErrorRow: View {
    let error: String; let retry: () -> Void
    var body: some View { VStack(alignment: .leading, spacing: 8) { Label(error, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(.orange); Button("Try again", action: retry) } }
}

struct ChatDirectory: View {
    @EnvironmentObject var model: AppModel
    let workspace: Installation
    @State private var groups: [WorkItem] = []
    @State private var error: String?
    @State private var query = ""
    @State private var showAgentConversations = false
    var body: some View {
        Group {
            #if os(iOS)
            ScrollView {
                LazyVStack(alignment: .leading, spacing: DS.Space.xl) {
                    if let error { ErrorRow(error: error) { Task { await load() } } }
                    NavigationLink { ChatScreen(workspace: workspace, title: "Team") } label: {
                        HStack(spacing: DS.Space.l) {
                            Image(systemName: "person.3.sequence.fill").font(.title3).foregroundStyle(.white).symbolRenderingMode(.hierarchical)
                                .frame(width: 52, height: 52)
                                .background(LinearGradient(colors: [Color.accentColor, Color.accentColor.opacity(0.55)], startPoint: .topLeading, endPoint: .bottomTrailing), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                            VStack(alignment: .leading, spacing: 4) {
                                Text("Team room").font(.headline).fontDesign(.rounded)
                                Text("Talk to every agent at once").font(.subheadline).foregroundStyle(.secondary)
                            }
                            Spacer(minLength: 0)
                            Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
                        }
                        .padding(DS.Space.l)
                        .background(LinearGradient(colors: [Color.accentColor.opacity(0.14), Color.cardSurface], startPoint: .topLeading, endPoint: .bottomTrailing), in: RoundedRectangle(cornerRadius: DS.Radius.card, style: .continuous))
                    }.buttonStyle(QuietCardPress())
                    let matching = groups.filter { query.isEmpty || $0["title"].text.localizedCaseInsensitiveContains(query) }
                        .sorted { $0["lastMessageAt"].text > $1["lastMessageAt"].text }
                    let teams = matching.filter { !$0["isAgentPair"].flag }
                    let pairs = matching.filter { $0["isAgentPair"].flag }
                    if !teams.isEmpty {
                        VStack(alignment: .leading, spacing: DS.Space.s) {
                            SectionLabel(text: "Groups", systemImage: "person.2.fill")
                            groupList(teams)
                        }
                    }
                    let agents = (model.snapshots[workspace.id]?.agents ?? []).sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }.filter { query.isEmpty || $0.name.localizedCaseInsensitiveContains(query) }
                    if !agents.isEmpty {
                        VStack(alignment: .leading, spacing: DS.Space.s) {
                            SectionLabel(text: "Agents", systemImage: "sparkles")
                            VStack(spacing: 0) {
                                ForEach(Array(agents.enumerated()), id: \.element.id) { index, agent in
                                    if index > 0 { SoftDivider().padding(.leading, 76) }
                                    NavigationLink { ChatScreen(workspace: workspace, title: agent.name, agentID: agent.id) } label: {
                                        AgentRow(agent: agent).padding(.horizontal, DS.Space.l).padding(.vertical, DS.Space.m).contentShape(Rectangle())
                                    }.buttonStyle(QuietCardPress())
                                }
                            }.background(Color.cardSurface, in: RoundedRectangle(cornerRadius: DS.Radius.card, style: .continuous))
                        }
                    }
                    if !pairs.isEmpty {
                        VStack(alignment: .leading, spacing: DS.Space.s) {
                            Button { withAnimation(Motion.settle) { showAgentConversations.toggle() } } label: {
                                HStack {
                                    SectionLabel(text: "Agent conversations", systemImage: "arrow.left.arrow.right")
                                    Text("\(pairs.count)").font(.caption.weight(.semibold)).monospacedDigit().foregroundStyle(.secondary)
                                        .padding(.horizontal, 7).padding(.vertical, 2).background(Color.cardSurface, in: Capsule())
                                    Spacer()
                                    Image(systemName: "chevron.down").font(.caption.weight(.bold)).foregroundStyle(.secondary)
                                        .rotationEffect(.degrees(showAgentConversations || !query.isEmpty ? 0 : -90))
                                }.contentShape(Rectangle()).frame(minHeight: 32)
                            }.buttonStyle(.plain)
                            .accessibilityHint(showAgentConversations ? "Hide private agent handoffs" : "Show private agent handoffs")
                            if showAgentConversations || !query.isEmpty {
                                Text("Private handoffs between agents. Read-only.").font(.footnote).foregroundStyle(.secondary)
                                groupList(pairs).transition(.opacity.combined(with: .move(edge: .top)))
                            }
                        }
                    }
                }.padding(.horizontal, 20).padding(.vertical, DS.Space.s).frame(maxWidth: 760).frame(maxWidth: .infinity)
            }.background(Color(.systemGroupedBackground)).searchable(text: $query, prompt: "Find a conversation")
                .animation(Motion.settle, value: groups.map { "\($0.id)\($0["lastMessageAt"].text)" })
                .animation(Motion.settle, value: query)
            #else
            List {
                if let error { ErrorRow(error: error) { Task { await load() } } }
                NavigationLink("Team conversation") { ChatScreen(workspace: workspace, title: "Team") }
                ForEach(model.snapshots[workspace.id]?.agents ?? []) { agent in NavigationLink { ChatScreen(workspace: workspace, title: agent.name, agentID: agent.id) } label: { AgentRow(agent: agent) } }
                ForEach(groups) { group in NavigationLink(group["title"].text.isEmpty ? "Group conversation" : group["title"].text) { ChatScreen(workspace: workspace, title: group["title"].text, groupID: group.id) } }
            }
            #endif
        }.task { await model.refresh(); await load() }.refreshable { await model.refresh(); await load() }
    }
    private func load() async { do { groups = try await model.client.work(workspace, path: "groups")["groups"].items.map(WorkItem.init); error = nil } catch { self.error = error.localizedDescription } }
    #if os(iOS)
    private func groupList(_ items: [WorkItem]) -> some View {
        VStack(spacing: 0) {
            ForEach(Array(items.enumerated()), id: \.element.id) { index, group in
                if index > 0 { SoftDivider().padding(.leading, 76) }
                NavigationLink {
                    ChatScreen(workspace: workspace, title: group["title"].text.isEmpty ? "Group" : group["title"].text, groupID: group.id, readOnly: group["isAgentPair"].flag)
                } label: {
                    GroupRow(group: group).padding(.horizontal, DS.Space.l).padding(.vertical, DS.Space.m).contentShape(Rectangle())
                }.buttonStyle(QuietCardPress())
            }
        }.background(Color.cardSurface, in: RoundedRectangle(cornerRadius: DS.Radius.card, style: .continuous))
    }
    #endif
}

struct ChatScreen: View {
    @EnvironmentObject var model: AppModel
    let workspace: Installation
    let title: String
    var agentID: String? = nil
    var groupID: String? = nil
    var context: String? = nil
    /// Private agent-to-agent handoffs: owners may read them, nobody posts.
    var readOnly = false
    @State private var transcript = ChatTranscript()
    @State private var loadingOlder = false
    @State private var conversationGeneration = UUID()
    @State private var regularRequest = UUID()
    @State private var forceBottom = 0
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.openURL) private var openURL
    @State private var draft = ""
    @State private var sendID = UUID()
    @State private var sending = false
    @State private var error: String?
    @State private var attachments: [JSONValue] = []
    #if os(iOS)
    @State private var tray: [ComposerAttachment] = []
    #endif
    @State private var importing = false
    @State private var directID: String?
    @State private var screenID = UUID()
    @State private var chatOptions: [WorkItem] = []
    @State private var showChats = false
    @State private var newChat = false
    @State private var newChatKey = UUID()
    @State private var previewURL: URL?
    @State private var createTask = false
    @State private var attemptedText: String?
    /// The message on its way, shown at once as "Sending…" until the server copy arrives.
    @State private var outgoing: (text: String, files: [JSONValue], id: String)?
    @State private var painted = false
    #if os(iOS)
    @StateObject private var call = VoiceCall()
    #endif
    @Environment(\.scenePhase) private var scene
    var key: String { "draft:\(workspace.id):\(workspace.companyID ?? ""):\(agentID ?? groupID ?? "team"):\(newChat ? "new-" + newChatKey.uuidString : directID ?? "main")" }
    var query: [String: String] {
        var q: [String: String] = ["limit": "50"]
        if let agentID { q["targetAgentId"] = agentID }
        if let groupID { q["threadId"] = groupID }
        if let directID { q["directThreadId"] = directID }
        return q
    }
    var body: some View {
        VStack(spacing: 0) {
            if let context { Text(context).font(.caption).padding(10).frame(maxWidth: .infinity, alignment: .leading).background(.thinMaterial) }
            #if os(iOS)
            ChatWebView(payload: webPayload, workspace: workspace, client: model.client,
                loadOlder: { Task { await load(older: true) } },
                sendPrompt: { prompt in
                    guard !sending, model.mayWrite else { return false }
                    guard draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, attachments.isEmpty else { error = "Send or clear your draft before choosing a reply."; return false }
                    draft = prompt
                    return await send()
                },
                openAttachment: { file in Task { await openAttachment(file) } },
                openLink: { url in openURL(url) },
                didPaintTranscript: { withAnimation(.easeOut(duration: 0.2)) { painted = true } })
                .opacity(painted ? 1 : 0)
                .overlay { if !painted { ProgressView().controlSize(.regular).allowsHitTesting(false) } }
                .id("\(key):\(conversationGeneration)")
                .onChange(of: "\(key):\(conversationGeneration)") { _, _ in painted = false }
            #else
            watchTranscript
            #endif
            if let error { Text(error).font(.caption).foregroundStyle(.orange).padding(8) }
            if error != nil { Button("Start a new message") { draft = ""; attachments = []; sendID = UUID(); error = nil } .font(.caption) }
            #if os(watchOS)
            if !attachments.isEmpty { Text("\(attachments.count) attachment(s) ready").font(.caption).padding(5) }
            #endif
            #if os(iOS)
            if readOnly {
                Label("Private conversation between agents · read-only", systemImage: "lock.fill")
                    .font(.footnote.weight(.medium)).foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity).padding(.vertical, 14).background(.bar)
            } else {
            ChatComposer(draft: $draft, placeholder: "Message \(title)…", canWrite: model.mayWrite, sending: sending, tray: tray,
                         onSend: { Task { await send() } },
                         onAttach: { data, name, mime, kind in attach(data, name: name, mime: mime, kind: kind) },
                         onRemove: removeAttachment,
                         onPickFiles: { importing = true },
                         onVoiceNote: sendVoiceNote)
            .sensoryFeedback(.impact(weight: .light), trigger: sendID)
            .sensoryFeedback(.error, trigger: error)
            }
            #else
            HStack(alignment: .bottom, spacing: 10) {
                TextField("Message or dictate…", text: $draft, axis: .vertical).lineLimit(1...5).accessibilityLabel("Message").disabled(sending)
                Button { Task { await send() } } label: { Image(systemName: sending ? "hourglass" : "arrow.up.circle.fill").font(.title2).frame(minWidth: 44, minHeight: 44) }.disabled(sending || (draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && attachments.isEmpty) || !model.mayWrite).accessibilityLabel("Send message")
            }.padding(10)
            #endif
        }
        .navigationTitle(title)
        #if os(iOS)
        .navigationBarTitleDisplayMode(groupID != nil || agentID != nil || title.count > 18 ? .inline : .large)
        #endif
        .onAppear { draft = UserDefaults.standard.string(forKey: key) ?? ""; if let saved = UserDefaults.standard.string(forKey: key + ":command"), let id = UUID(uuidString: saved) { sendID = id }; if draft.isEmpty, let context { draft = "\(context)\n\n" } }
        .onChange(of: draft) { _, value in UserDefaults.standard.set(value, forKey: key); if let attemptedText, attemptedText != value, !sending { sendID = UUID(); self.attemptedText = nil; UserDefaults.standard.removeObject(forKey: key + ":command") } }
        .task(id: "\(agentID ?? ""):\(groupID ?? ""):\(directID ?? "")") { PushDelegate.onScreen[screenID] = Set([agentID, groupID, directID].compactMap { $0 }) }
        .onDisappear { PushDelegate.onScreen[screenID] = nil }
        .task(id: "\(scene):\(key):\(conversationGeneration)") {
            guard scene == .active else { return }; await load()
            while !Task.isCancelled {
                do { try await Task.sleep(for: .milliseconds(callActive ? 900 : transcript.liveRuns.contains { $0["status"].text == "running" } || !transcript.previews.isEmpty ? 1500 : 3000)) } catch { break }
                await load()
            }
        }
        .toolbar {
            #if os(iOS)
            if let agent = chatAgent { ToolbarItem(placement: .principal) { ChatAgentHeader(agent: agent, working: agentBusy) } }
            #endif
            #if os(iOS)
            if let agentID, model.mayWrite, !readOnly, transcript.runtime["voiceCalls"].flag || call.active {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { startCall(agentID) } label: { Image(systemName: "phone.fill") }
                        .accessibilityLabel("Call \(title)").disabled(call.active)
                }
            }
            #endif
            if agentID != nil { ToolbarItem(placement: .topBarTrailing) { Button("Chats") { Task { await listChats() } }.disabled(sending) } }
            #if os(iOS)
            ToolbarItem(placement: .topBarTrailing) { Button { createTask = true } label: { Image(systemName: "checklist") }.accessibilityLabel("Create task from conversation") }
            #endif
        }
        .sheet(isPresented: $createTask) { NavigationStack { NewTaskScreen(workspace: workspace, initialText: transcript.messages.suffix(6).map { $0["text"].text }.joined(separator: "\n\n")) } }
        .sheet(isPresented: $showChats) {
            NavigationStack { List {
                Button("Main conversation") { switchConversation(nil); showChats = false }
                ForEach(chatOptions) { chat in Button(chat["title"].text.isEmpty ? "Conversation" : chat["title"].text) { switchConversation(chat.id); showChats = false } }
                Button("New conversation") { switchConversation(nil); newChatKey = UUID(); newChat = true; draft = ""; sendID = UUID(); showChats = false }
            }.navigationTitle("Conversations") }
        }
        #if os(iOS)
        .fileImporter(isPresented: $importing, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            guard let urls = try? result.get() else { return }
            for url in urls.prefix(6) {
                let access = url.startAccessingSecurityScopedResource(); defer { if access { url.stopAccessingSecurityScopedResource() } }
                guard let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize, size <= 25 * 1024 * 1024, let data = try? Data(contentsOf: url) else { error = MobileFailure.responseTooLarge.localizedDescription; continue }
                let mime = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
                let kind: ComposerAttachment.Kind = mime.hasPrefix("image/") ? (UIImage(data: data).map { .image($0) } ?? .document(url.pathExtension)) : mime.hasPrefix("audio/") ? .voice(0) : .document(url.pathExtension)
                attach(data, name: url.lastPathComponent, mime: mime, kind: kind)
            }
        }
        .quickLookPreview($previewURL)
        .fullScreenCover(isPresented: Binding(get: { call.phase != .idle }, set: { if !$0 { call.dismiss() } })) {
            VoiceCallView(call: call, agent: chatAgent, name: chatAgent?.name ?? title)
        }
        .onChange(of: transcript) { call.observe(transcript) }
        #endif
    }
    private var callActive: Bool {
        #if os(iOS)
        return call.active
        #else
        return false
        #endif
    }
    #if os(iOS)
    /// A voice call with this agent. The recent conversation seeds the voice, so it knows the context.
    private func startCall(_ agentID: String) {
        let history: [JSONValue] = transcript.messages.suffix(12).compactMap { message in
            let text = String(message["text"].text.prefix(1200)).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty, ["human", "agent"].contains(message["senderType"].text) else { return nil }
            let mine = message["senderType"].text == "human"
            return .object(["type": .string("message"), "role": .string(mine ? "user" : "assistant"),
                            "content": .array([.object(["type": .string(mine ? "input_text" : "output_text"), "text": .string(text)])])])
        }
        call.start(workspace: workspace, client: model.client, agentID: agentID, directID: directID, history: history) { Task { await load() } }
    }
    #endif
    private var chatAgent: Agent? { agentID.flatMap { id in model.snapshots[workspace.id]?.agents.first { $0.id == id } } }
    /// The agent is doing something for this chat right now: a run, typing, a reply forming,
    /// or it has picked up your message and not answered yet.
    private var agentBusy: Bool {
        if transcript.liveRuns.contains(where: { $0["status"].text == "running" }) { return true }
        if transcript.previews.contains(where: { $0["state"].text == "streaming" }) { return true }
        let now = Date()
        if transcript.participants.contains(where: { $0["participantType"].text == "agent" && ((ISO8601DateFormatter.fractional.date(from: $0["typingUntil"].text) ?? ISO8601DateFormatter().date(from: $0["typingUntil"].text)).map { $0 > now } ?? false) }) { return true }
        if let last = transcript.messages.last, last["senderType"].text == "human", ["seen", "acting"].contains(last["deliveryState"].text) { return true }
        return false
    }
    private var webPayload: JSONValue {
        guard case .object(var data) = transcript.payload else { return .null }
        data["agentNames"] = .object(Dictionary((model.snapshots[workspace.id]?.agents ?? []).map { ($0.id, JSONValue.string($0.name)) }, uniquingKeysWith: { _, b in b }))
        data["title"] = .string(title); data["locale"] = .string(Locale.current.identifier)
        data["mayWrite"] = .bool(model.mayWrite && !sending && !readOnly)
        if let outgoing { data["outgoing"] = .object(["text": .string(outgoing.text), "attachments": .array(outgoing.files), "clientMessageId": .string(outgoing.id)]) }
        data["forceBottom"] = .number(Double(forceBottom))
        data["dark"] = .bool(colorScheme == .dark); data["loadingOlder"] = .bool(loadingOlder)
        return .object(data)
    }
    private func switchConversation(_ id: String?) {
        directID = id; newChat = false; transcript = ChatTranscript(); attachments = []; error = nil
        #if os(iOS)
        tray = []
        #endif
        conversationGeneration = UUID(); regularRequest = UUID(); loadingOlder = false; attemptedText = nil
        draft = UserDefaults.standard.string(forKey: key) ?? ""
        sendID = UserDefaults.standard.string(forKey: key + ":command").flatMap(UUID.init(uuidString:)) ?? UUID()
    }
    #if os(watchOS)
    private var watchTranscript: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 12) {
                    if transcript.hasMore { Button("Load earlier messages") { Task { await load(older: true) } }.disabled(loadingOlder) }
                    ForEach(transcript.messages) { message in
                        VStack(alignment: .leading, spacing: 5) {
                            Text(message["senderType"].text == "human" ? "You" : title).font(.caption.bold()).foregroundStyle(.secondary)
                            Text(.init(message["text"].text))
                        }.id(message.id)
                    }
                    ForEach(visibleWatchPreviews) { preview in
                        VStack(alignment: .leading) {
                            Text(.init(preview["text"].text))
                            Text(preview["state"].text == "streaming" ? "Responding…" : "Response pending or interrupted").font(.caption2)
                        }
                    }
                    ForEach(transcript.liveRuns.filter { $0["status"].text == "running" }.map { WorkItem(.object(["id": $0["runId"], "current": $0["current"]])) }) { run in
                        Label(run["current"]["summary"].text.isEmpty ? "Working…" : run["current"]["summary"].text, systemImage: "gearshape.2").font(.caption)
                    }
                    Color.clear.frame(height: 1).id("bottom")
                }.padding(8)
            }
            .defaultScrollAnchor(.bottom)
            .onChange(of: forceBottom) { _, _ in proxy.scrollTo("bottom", anchor: .bottom) }
        }
    }
    private var visibleWatchPreviews: [WorkItem] {
        let ids = Set(transcript.messages.map(\.id))
        return transcript.previews.filter { !ids.contains($0["finalMessageId"].text) }.map { value in
            guard case .object(var map) = value else { return WorkItem(value) }
            map["id"] = value["responseId"]; return WorkItem(.object(map))
        }
    }
    #endif
    private func load(older: Bool = false) async {
        if newChat { transcript.receive(.object(["messages": .array([]), "hasMore": .bool(false)])); return }
        let requestKey = key, generation = conversationGeneration, requestID = UUID()
        if older { guard !loadingOlder else { return }; loadingOlder = true }
        else { regularRequest = requestID }
        defer { if older && requestKey == key && generation == conversationGeneration { loadingOlder = false } }
        do {
            var q = query
            if older { q["before"] = transcript.messages.first?["createdAt"].text }
            let response = try await model.client.work(workspace, path: "chat", query: q)
            guard !Task.isCancelled, key == requestKey, conversationGeneration == generation, older || regularRequest == requestID else { return }
            transcript.receive(response, older: older)
            error = nil
            if !older {
                var previewQuery = query; previewQuery["previews"] = "1"
                let live = try await model.client.work(workspace, path: "chat", query: previewQuery)
                guard !Task.isCancelled, key == requestKey, conversationGeneration == generation, regularRequest == requestID else { return }
                transcript.receivePreviews(live)
            }
        } catch {
            guard !Task.isCancelled, key == requestKey, conversationGeneration == generation, older || regularRequest == requestID else { return }
            self.error = error.localizedDescription
            if (error as? MobileFailure)?.invalidatesContent == true { transcript = ChatTranscript() }
        }
    }
    private func send() async -> Bool {
        guard !sending, model.mayWrite else { return false }
        let requestKey = key, savedDraftKey = key
        let sentDraft = draft, sentFiles = attachments
        #if os(iOS)
        let sentTray = tray
        #endif
        sending = true; defer { sending = false; outgoing = nil }
        // Show the message right away ("Sending…") and clear the composer; a failure puts the draft back.
        attemptedText = sentDraft
        outgoing = (sentDraft, sentFiles, sendID.uuidString.lowercased()); draft = ""; forceBottom += 1
        #if os(iOS)
        tray = []
        #endif
        do {
            UserDefaults.standard.set(sendID.uuidString, forKey: key + ":command")
            let text = context.map { sentDraft.hasPrefix($0) ? sentDraft : "\($0)\n\n\(sentDraft)" } ?? sentDraft
            var body: [String: JSONValue] = ["text": .string(text), "clientMessageId": .string(sendID.uuidString.lowercased()), "attachments": .array(sentFiles.map { .string($0["id"].text) }.filter { $0 != .string("") })]
            if let agentID { body["targetAgentId"] = .string(agentID) }; if let groupID { body["threadId"] = .string(groupID) }; if let directID { body["directThreadId"] = .string(directID) }
            if newChat { body["newChat"] = .object(["clientKey": .string(sendID.uuidString)]) }
            let result = try await model.client.work(workspace, path: "chat", method: "POST", body: .object(body), commandID: sendID)
            guard key == requestKey else { return false }
            if newChat { directID = result["thread"]["id"].text; newChat = false }
            attachments = []; sendID = UUID(); error = nil; forceBottom += 1
            await load()
            UserDefaults.standard.removeObject(forKey: savedDraftKey)
            UserDefaults.standard.removeObject(forKey: savedDraftKey + ":command"); attemptedText = nil
            return true
        } catch {
            if key == requestKey {
                self.error = error.localizedDescription
                if draft.isEmpty { draft = sentDraft }
                #if os(iOS)
                if tray.isEmpty { tray = sentTray }
                #endif
            }
            return false
        }
    }
    #if os(iOS)
    /// Uploads immediately so sending is instant; the chip shows progress or failure.
    private func attach(_ data: Data, name: String, mime: String, kind: ComposerAttachment.Kind) {
        let item = ComposerAttachment(name: name, kind: kind)
        tray.append(item)
        Task {
            do {
                let file = try await model.client.upload(workspace, data: data, name: name, mime: mime, commandID: UUID())
                guard let index = tray.firstIndex(where: { $0.id == item.id }) else { return } // removed meanwhile
                tray[index].uploaded = file; attachments.append(file)
            } catch {
                if let index = tray.firstIndex(where: { $0.id == item.id }) { tray[index].failed = error.localizedDescription }
            }
        }
    }
    private func removeAttachment(_ id: UUID) {
        if let uploaded = tray.first(where: { $0.id == id })?.uploaded { attachments.removeAll { $0["id"] == uploaded["id"] } }
        tray.removeAll { $0.id == id }
    }
    /// Voice notes send as soon as recording stops, like Messages.
    private func sendVoiceNote(_ url: URL, _ duration: TimeInterval) {
        guard let data = try? Data(contentsOf: url) else { error = "The voice note could not be read."; return }
        try? FileManager.default.removeItem(at: url)
        let length = Duration.seconds(duration).formatted(.time(pattern: .minuteSecond))
        let item = ComposerAttachment(name: "Voice note \(length).m4a", kind: .voice(duration))
        tray.append(item)
        Task {
            do {
                let file = try await model.client.upload(workspace, data: data, name: item.name, mime: "audio/mp4", commandID: UUID())
                guard let index = tray.firstIndex(where: { $0.id == item.id }) else { return }
                tray[index].uploaded = file; attachments.append(file)
                if draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { draft = "Voice note (\(length))" }
                _ = await send()
            } catch {
                if let index = tray.firstIndex(where: { $0.id == item.id }) { tray[index].failed = error.localizedDescription }
            }
        }
    }
    #endif
    private func listChats() async { guard let agentID else { return }; do { chatOptions = try await model.client.work(workspace, path: "conversations", query: ["agentId": agentID])["chats"].items.map(WorkItem.init); showChats = true } catch { self.error = error.localizedDescription } }
    private func openAttachment(_ file: JSONValue) async {
        #if os(iOS)
        do { previewURL = try await model.client.download(workspace, id: file["id"].text, name: file["name"].text) } catch { self.error = error.localizedDescription }
        #else
        model.notice = "Review attachments on iPhone."
        #endif
    }
}

struct TaskScreen: View {
    @EnvironmentObject var model: AppModel
    let workspace: Installation
    let id: String
    @State private var story: JSONValue = .null
    @State private var note = ""
    @State private var error: String?
    @State private var busy = false
    @State private var commandID = UUID()
    @State private var agent = ""
    @State private var lastBody: JSONValue?
    @State private var briefExpanded = false
    @State private var assigning = false
    @State private var saved = 0
    var task: JSONValue { story["task"] }
    var taskContext: String { "Task: \(task["title"].text) [\(id)]" }
    var body: some View {
        List {
            if let error { ErrorRow(error: error) { Task { await load() } } }
            #if os(iOS)
            if story != .null {
                Section { header }.listRowInsets(EdgeInsets(top: 18, leading: 18, bottom: 18, trailing: 18))
                if !task["blockedReason"].text.isEmpty {
                    Section {
                        Label { Text(task["blockedReason"].text).font(.subheadline) } icon: { Image(systemName: "exclamationmark.octagon.fill").foregroundStyle(.red) }
                    } header: { SectionLabel(text: "Blocked", systemImage: "hand.raised.fill", tint: .red).textCase(nil) }
                }
                if !task["description"].text.isEmpty {
                    Section {
                        let long = task["description"].text.count > 600
                        RichTextBlock(text: task["description"].text, workspace: workspace)
                            .frame(maxHeight: long && !briefExpanded ? 220 : nil, alignment: .top)
                            .clipped()
                            .overlay(alignment: .bottom) {
                                if long && !briefExpanded {
                                    LinearGradient(colors: [.clear, Color.cardSurface], startPoint: .top, endPoint: .bottom).frame(height: 64).allowsHitTesting(false)
                                }
                            }
                        if long {
                            Button { withAnimation(Motion.settle) { briefExpanded.toggle() } } label: {
                                Label(briefExpanded ? "Show less" : "Show full brief", systemImage: briefExpanded ? "chevron.up" : "chevron.down").font(.subheadline.weight(.semibold))
                            }
                        }
                    } header: { SectionLabel(text: "Brief", systemImage: "doc.text").textCase(nil) }
                }
                Section { actions } header: { SectionLabel(text: "Actions", systemImage: "bolt.fill").textCase(nil) }
                Section {
                    if story["entries"].items.isEmpty { Text("No activity yet").foregroundStyle(.secondary) }
                    ForEach(Array(story["entries"].items.enumerated()), id: \.offset) { _, entry in
                        TaskTimelineRow(workspace: workspace, taskID: id, entry: entry)
                    }
                    if story["hasMore"].flag { Button("Load older activity") { Task { await load(older: true) } } }
                } header: { SectionLabel(text: "Activity and results", systemImage: "clock.arrow.circlepath").textCase(nil) }
            } else if error == nil {
                HStack { Spacer(); ProgressView(); Spacer() }.listRowBackground(Color.clear)
            }
            #else
            Section {
                Text(task["title"].text).font(.headline)
                Text(TaskStateStyle(task["state"].text).label).font(.caption).foregroundStyle(.secondary)
                if !task["description"].text.isEmpty { RichTextBlock(text: task["description"].text, workspace: workspace) }
                if !task["blockedReason"].text.isEmpty { Label(task["blockedReason"].text, systemImage: "exclamationmark.triangle").foregroundStyle(.orange) }
                Text(task["projectName"].text).font(.caption)
            }
            Section("Activity and results") {
                ForEach(Array(story["entries"].items.enumerated()), id: \.offset) { _, entry in
                    TaskTimelineRow(workspace: workspace, taskID: id, entry: entry)
                }
            }
            #endif
        }
        .navigationTitle("Task")
        #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
        .listStyle(.insetGrouped)
        #endif
        .task { await load() }.refreshable { await load() }
        .overlay { if story == .null && error == nil { ProgressView() } }
        .animation(Motion.settle, value: task["state"].text)
        .animation(Motion.settle, value: story["entries"].items.count)
        .sensoryFeedback(.success, trigger: saved)
    }
    #if os(iOS)
    private var header: some View {
        let style = TaskStateStyle(task["state"].text)
        return VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 8) {
                StatusPill(text: style.label, color: style.color).id(style.label).transition(.scale(scale: 0.8).combined(with: .opacity))
                if task["priority"].count > 0 { StatusPill(text: "P\(task["priority"].count)", color: .orange) }
                if task["approval"]["pending"].count > 0 { StatusPill(text: "Awaiting approval", color: .orange) }
                Spacer()
            }
            Text(task["title"].text).font(.title3.weight(.bold)).fontDesign(.rounded).fixedSize(horizontal: false, vertical: true)
            VStack(alignment: .leading, spacing: 8) {
                if !task["owner"]["name"].text.isEmpty {
                    metaRow(label: "Owner") {
                        HStack(spacing: 8) {
                            if let agent = model.snapshots[workspace.id]?.agents.first(where: { $0.id == task["owner"]["id"].text }) { AgentMonogram(agent: agent, size: 24) }
                            else { MemberMonogram(name: task["owner"]["name"].text, id: task["owner"]["id"].text, size: 22, isHuman: task["owner"]["type"].text == "human") }
                            Text(task["owner"]["name"].text).font(.subheadline.weight(.medium))
                        }
                    }
                } else { metaRow(label: "Owner") { Text("Unassigned").font(.subheadline).foregroundStyle(.secondary) } }
                if !task["projectName"].text.isEmpty { metaRow(label: "Project") { Text(task["projectName"].text).font(.subheadline).lineLimit(2) } }
                if !task["customerName"].text.isEmpty { metaRow(label: "Client") { Text(task["customerName"].text).font(.subheadline) } }
                if let date = ISO8601DateFormatter.fractional.date(from: task["updatedAt"].text) ?? ISO8601DateFormatter().date(from: task["updatedAt"].text) {
                    metaRow(label: "Updated") { Text(date, format: .relative(presentation: .named)).font(.subheadline).foregroundStyle(.secondary) }
                }
            }
        }
    }
    private func metaRow<Content: View>(label: String, @ViewBuilder content: () -> Content) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(label).font(.footnote.weight(.semibold).smallCaps()).foregroundStyle(.secondary).frame(width: 64, alignment: .leading)
            content()
        }
    }
    @ViewBuilder private var actions: some View {
        let agents = (model.snapshots[workspace.id]?.agents ?? []).sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
        Menu {
            ForEach(agents) { a in
                NavigationLink { ChatScreen(workspace: workspace, title: a.name, agentID: a.id, context: taskContext) } label: { Label(a.name, systemImage: a.isWorking ? "bolt.fill" : "person") }
            }
        } label: { Label("Ask an agent about this", systemImage: "bubble.left.and.text.bubble.right") }
        if model.mayWrite {
            Button { assigning = true } label: {
                HStack {
                    Label("Assign to…", systemImage: "person.crop.circle.badge.plus")
                    Spacer()
                    if !task["owner"]["name"].text.isEmpty { Text(task["owner"]["name"].text).foregroundStyle(.secondary).lineLimit(1) }
                }
            }.disabled(busy)
            .sheet(isPresented: $assigning) {
                AssigneePicker(options: assigneeOptions(story["assignees"], agents: model.snapshots[workspace.id]?.agents ?? []),
                               current: task["owner"]["id"].text.isEmpty ? nil : "\(task["owner"]["type"].text):\(task["owner"]["id"].text)") { choice in
                    let assignee: JSONValue = choice.map { .object(["type": .string($0.kind.rawValue), "id": .string($0.id)]) } ?? .null
                    Task { await mutate(path: "tasks/\(id)", method: "PATCH", body: .object(["assignee": assignee])) }
                }
            }
            Menu {
                ForEach(["inbox", "in_progress", "review", "blocked", "done", "failed"], id: \.self) { state in
                    let style = TaskStateStyle(state)
                    Button { Task { await mutate(path: "tasks/\(id)", method: "PATCH", body: .object(["state": .string(state)])) } } label: { Label(style.label, systemImage: style.symbol) }
                }
            } label: { Label("Change status", systemImage: "arrow.triangle.2.circlepath") }.disabled(busy)
            HStack(alignment: .bottom, spacing: 8) {
                TextField("Add a comment…", text: $note, axis: .vertical).lineLimit(1...5)
                Button { Task { if await mutate(path: "tasks/\(id)/notes", method: "POST", body: .object(["comment": .string(note)])) { note = "" } } } label: {
                    Image(systemName: "arrow.up.circle.fill").font(.title2)
                }.disabled(note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || busy).accessibilityLabel("Add comment")
            }
        }
    }
    #endif
    private func load(older: Bool = false) async { do { let result = try await model.client.work(workspace, path: "tasks/\(id)", query: older ? ["before": story["nextBefore"].text] : [:]); if older, case .object(var values) = result { values["entries"] = .array(story["entries"].items + result["entries"].items); story = .object(values) } else { story = result }; error = nil } catch { self.error = error.localizedDescription; if (error as? MobileFailure)?.invalidatesContent == true { story = .null } } }
    private func mutate(path: String, method: String, body: JSONValue) async -> Bool { busy = true; defer { busy = false }; if body != lastBody { commandID = UUID(); lastBody = body }; do { _ = try await model.client.work(workspace, path: path, method: method, body: body, commandID: commandID); commandID = UUID(); lastBody = nil; error = nil; saved += 1; await load(); return true } catch { self.error = error.localizedDescription; return false } }
}

private struct TaskAgentChatLink: View {
    let workspace: Installation
    let agent: Agent
    let context: String
    var body: some View { NavigationLink { ChatScreen(workspace: workspace, title: agent.name, agentID: agent.id, context: context) } label: { Text(agent.name) } }
}

private struct TaskTimelineRow: View {
    @EnvironmentObject var model: AppModel
    let workspace: Installation
    let taskID: String
    let entry: JSONValue
    @State private var fileURL: URL?
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Image(systemName: symbol).font(.footnote.weight(.semibold)).foregroundStyle(tint)
                    .frame(width: 24, height: 24).background(tint.opacity(0.14), in: Circle())
                    .alignmentGuide(.firstTextBaseline) { $0[.bottom] - 7 }
                Text(heading).font(.subheadline.weight(.semibold)).fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 4)
                if let date = ISO8601DateFormatter.fractional.date(from: entry["at"].text) ?? ISO8601DateFormatter().date(from: entry["at"].text) {
                    Text(date, format: .relative(presentation: .numeric, unitsStyle: .narrow)).font(.caption).foregroundStyle(.secondary).monospacedDigit()
                }
            }
            VStack(alignment: .leading, spacing: 6) {
                ForEach(["text", "note", "body", "summary", "status"], id: \.self) { field in if !entry[field].text.isEmpty { RichTextBlock(text: entry[field].text, workspace: workspace) } }
            if entry["kind"].text == "artifact" {
                Button("Open result") {
                    #if os(iOS)
                    Task { do { fileURL = try await model.client.download(workspace, id: entry["id"].text, name: entry["title"].text) } catch { model.notice = error.localizedDescription } }
                    #else
                    model.watchLink.handoff(workspace: workspace, kind: "task", id: taskID)
                    #endif
                }.font(.subheadline.weight(.semibold))
            }
            }.padding(.leading, 34)
        }
        .padding(.vertical, 4)
        #if os(iOS)
        .quickLookPreview($fileURL)
        #endif
    }
    /// Who did it ("Builder"), or what it is for results and approvals.
    private var heading: String {
        if !entry["title"].text.isEmpty { return entry["title"].text }
        if !entry["actor"]["name"].text.isEmpty { return entry["actor"]["name"].text }
        if !entry["senderName"].text.isEmpty { return entry["senderName"].text }
        switch entry["kind"].text {
        case "approval": return "Approval"
        case "artifact": return "Result"
        case "message": return "Message"
        default: return entry["actor"]["type"].text == "system" ? "System" : "Update"
        }
    }
    private var symbol: String {
        switch entry["tone"].text {
        case "note": return "text.bubble.fill"
        case "state": return "arrow.triangle.2.circlepath"
        case "assign": return "person.fill"
        case "created": return "plus"
        case "problem": return "exclamationmark"
        default: break
        }
        switch entry["kind"].text {
        case "artifact": return "doc.richtext"
        case "approval": return "checkmark.seal"
        case "message": return "bubble.left.fill"
        default:
            let type = entry["eventType"].text
            if type.contains("done") || type.contains("complete") { return "checkmark" }
            if type.contains("block") || type.contains("fail") { return "exclamationmark" }
            if type.contains("assign") || type.contains("claim") { return "person.fill" }
            return "circle.fill"
        }
    }
    private var tint: Color {
        switch entry["tone"].text {
        case "note": return .accentColor
        case "state": return .indigo
        case "assign": return .teal
        case "created": return .green
        case "problem": return .red
        default: break
        }
        switch entry["kind"].text {
        case "artifact": return .indigo
        case "approval": return .orange
        case "message": return .accentColor
        default:
            let type = entry["eventType"].text
            if type.contains("done") || type.contains("complete") { return .green }
            if type.contains("block") || type.contains("fail") { return .red }
            return .secondary
        }
    }
}

extension WorkspaceLink: @retroactive Identifiable {
    public var id: String { "\(installationID):\(companyID):\(kind):\(resourceID)" }
}

struct ResourceSheet: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.dismiss) private var dismiss
    let link: WorkspaceLink
    var body: some View {
        NavigationStack { Group {
            if let workspace = model.selected, workspace.id == link.installationID, workspace.companyID == link.companyID {
                if link.kind == "approval" { ApprovalScreen(workspace: workspace, id: link.resourceID) }
                else if link.kind == "task" { TaskScreen(workspace: workspace, id: link.resourceID) }
                else if let agent = model.snapshots[workspace.id]?.agents.first(where: { $0.id == link.resourceID }) { ChatScreen(workspace: workspace, title: agent.name, agentID: agent.id) }
                else { WorkList(workspace: workspace, kind: "Inbox") }
            }
        }.toolbar { ToolbarItem(placement: .cancellationAction) { Button("Done") { dismiss() } } } }
    }
}

struct NewTaskScreen: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.dismiss) private var dismiss
    let workspace: Installation
    var initialText = ""
    @State private var title = ""
    @State private var description = ""
    @State private var project = ""
    @State private var agent = ""
    #if os(iOS)
    @State private var assignee: AssigneeOption?
    @State private var assigning = false
    #endif
    @State private var assignees: JSONValue = .null
    @State private var projects: [WorkItem] = []
    @State private var error: String?
    @State private var busy = false
    @State private var commandID = UUID()
    @State private var lastBody: JSONValue?
    var body: some View {
        Form {
            if let error { Text(error).foregroundStyle(.orange) }
            TextField("Task title", text: $title)
            TextField("Description", text: $description, axis: .vertical).lineLimit(3...8)
            Picker("Project", selection: $project) { Text("General").tag(""); ForEach(projects) { Text($0["goal"].text).tag($0.id) } }
            #if os(iOS)
            Button { assigning = true } label: {
                HStack {
                    Text("Assignee").foregroundStyle(.primary)
                    Spacer()
                    if let assignee {
                        MemberMonogram(name: assignee.name, id: assignee.id, size: 22, isHuman: assignee.kind == .human)
                        Text(assignee.name).foregroundStyle(.secondary)
                    } else { Text("Unassigned").foregroundStyle(.secondary) }
                    Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
                }
            }
            .sheet(isPresented: $assigning) {
                AssigneePicker(options: assigneeOptions(assignees, agents: model.snapshots[workspace.id]?.agents ?? []), current: assignee?.key) { assignee = $0 }
            }
            #else
            Picker("Agent", selection: $agent) { Text("Unassigned").tag(""); ForEach(model.snapshots[workspace.id]?.agents ?? []) { Text($0.name).tag($0.id) } }
            #endif
            Button(busy ? "Creating…" : "Create task") { Task { await create() } }.disabled(title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || busy)
        }.navigationTitle("New task").toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
            .task {
                description = initialText
                do { projects = try await model.client.work(workspace, path: "projects")["projects"].items.map(WorkItem.init) } catch { self.error = error.localizedDescription }
                // Older servers have no assignees route: fall back to the agent roster.
                assignees = (try? await model.client.work(workspace, path: "assignees")) ?? .object(["agents": .array((model.snapshots[workspace.id]?.agents ?? []).map { .object(["id": .string($0.id), "name": .string($0.name)]) })])
            }
    }
    private func create() async { busy = true; defer { busy = false }; do { var body: [String: JSONValue] = ["title": .string(title), "description": .string(description), "useDefaultProject": .bool(project.isEmpty)]; if !project.isEmpty { body["projectId"] = .string(project) }; if !agent.isEmpty { body["assignedAgentId"] = .string(agent) }
        #if os(iOS)
        if let assignee { body["assignee"] = .object(["type": .string(assignee.kind.rawValue), "id": .string(assignee.id)]) }
        #endif
        let payload = JSONValue.object(body); if lastBody != payload { commandID = UUID(); lastBody = payload }; _ = try await model.client.work(workspace, path: "tasks", method: "POST", body: payload, commandID: commandID); dismiss() } catch { self.error = error.localizedDescription } }
}

#if os(iOS)
/// Agents and people from an `assignees` payload, enriched with live roster status.
func assigneeOptions(_ assignees: JSONValue, agents roster: [Agent]) -> [AssigneeOption] {
    let byID = Dictionary(roster.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
    let agents = assignees["agents"].items.map { item -> AssigneeOption in
        let live = byID[item["id"].text]
        return AssigneeOption(kind: .agent, id: item["id"].text, name: item["name"].text, detail: live.map { $0.paused == true ? "Paused" : $0.statusLabel } ?? "", working: live?.isWorking ?? false)
    }
    let people = assignees["members"].items.map { AssigneeOption(kind: .human, id: $0["id"].text, name: $0["name"].text, detail: "Person") }
    return agents + people
}
#endif

struct ApprovalScreen: View {
    @EnvironmentObject var model: AppModel
    let workspace: Installation
    let id: String
    @State private var detail: JSONValue = .null
    @State private var error: String?
    @State private var decision: String?
    @State private var busy = false
    @State private var commandID = UUID()
    @State private var note = ""
    @State private var decided = 0
    var approval: JSONValue { detail["approval"] }
    private var tasks: [WorkItem] { detail["tasks"].items.map(WorkItem.init) }
    private var requester: Agent? { model.snapshots[workspace.id]?.agents.first { $0.id == approval["requesterAgentId"].text } }
    private var details: [ApprovalField] { ApprovalField.from(approval["metadataJson"]) }
    var body: some View {
        List {
            if let error { ErrorRow(error: error) { Task { await load() } } }
            if detail != .null {
                Section {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack(alignment: .firstTextBaseline) {
                            Text(ApprovalCopy.kind(approval)).font(.caption.weight(.semibold)).foregroundStyle(.secondary).textCase(.uppercase)
                            Spacer()
                            StatusPill(text: ApprovalCopy.status(approval["status"].text), color: ApprovalCopy.tint(approval["status"].text))
                                .id(approval["status"].text).transition(.scale(scale: 0.8).combined(with: .opacity))
                        }
                        Text(ApprovalCopy.title(approval, tasks: tasks)).font(.system(.title3, design: .rounded).weight(.semibold))
                        HStack(spacing: 8) {
                            if let requester { AgentMonogram(agent: requester, size: 22) }
                            Text(requester.map { "Asked by \($0.name)" } ?? "Asked by an agent").font(.subheadline)
                            if let date = ISO8601DateFormatter.fractional.date(from: approval["requestedAt"].text) ?? ISO8601DateFormatter().date(from: approval["requestedAt"].text) {
                                Text("· \(date, style: .relative) ago").font(.subheadline).foregroundStyle(.secondary)
                            }
                        }
                    }.padding(.vertical, 4)
                }
                // A permission ask's rationale is only its arguments joined on one
                // line (lib/action-policy-server.ts); Details shows them properly.
                if !approval["rationale"].text.isEmpty && approval["metadataJson"]["args"].items.isEmpty {
                    Section("Why") { RichTextBlock(text: approval["rationale"].text, workspace: workspace) }
                }
                // Everything the action would do must be visible before deciding.
                if !details.isEmpty {
                    Section("Details") {
                        ForEach(details) { field in
                            if let taskID = field.taskID {
                                NavigationLink { TaskScreen(workspace: workspace, id: taskID) } label: { Label("Open the related task", systemImage: "checklist") }
                            } else if field.stacked {
                                VStack(alignment: .leading, spacing: 6) {
                                    Text(field.label).font(.caption).foregroundStyle(.secondary)
                                    Text(field.value).font(field.isCode ? .callout.monospaced() : .body)
                                        #if os(iOS)
                                        .textSelection(.enabled)
                                        #endif
                                }.padding(.vertical, 4)
                            } else {
                                LabeledContent(field.label) { Text(field.value).multilineTextAlignment(.trailing) }
                            }
                        }
                    }
                }
                if !tasks.isEmpty {
                    Section(tasks.count == 1 ? "Task" : "Tasks") {
                        ForEach(tasks) { task in
                            NavigationLink { TaskScreen(workspace: workspace, id: task.id) } label: {
                                Label(task["inputJson"]["title"].text.isEmpty ? "Untitled task" : task["inputJson"]["title"].text, systemImage: "checklist")
                            }
                        }
                    }
                }
                if approval["status"].text != "pending" {
                    Section("Decision") {
                        if let date = ISO8601DateFormatter.fractional.date(from: approval["resolvedAt"].text) ?? ISO8601DateFormatter().date(from: approval["resolvedAt"].text) {
                            LabeledContent(ApprovalCopy.status(approval["status"].text)) { Text(date, format: .dateTime.day().month().hour().minute()) }
                        }
                        if !approval["resolutionNote"].text.isEmpty { Text(approval["resolutionNote"].text) }
                    }
                }
            }
            if approval["status"].text == "pending" && detail["mobileDecision"]["mayDecide"].flag {
                #if os(watchOS)
                if detail["mobileDecision"]["watchEligible"].flag {
                    Button("Approve") { decision = "approved" }.disabled(busy)
                    Button("Reject", role: .destructive) { decision = "rejected" }.disabled(busy)
                }
                Button("Review on iPhone") { model.watchLink.handoff(workspace: workspace, kind: "approval", id: id) }
                #else
                Section { TextField("Note for the agent (optional)", text: $note, axis: .vertical) }
                Section {
                    HStack(spacing: 12) {
                        Button(role: .destructive) { decision = "rejected" } label: { Text("Reject").frame(maxWidth: .infinity) }.buttonStyle(.bordered)
                        Button { decision = "approved" } label: { Text("Approve").frame(maxWidth: .infinity) }.buttonStyle(.borderedProminent)
                    }.controlSize(.large).disabled(busy).listRowBackground(Color.clear).listRowInsets(EdgeInsets())
                }
                #endif
            }
        }.navigationTitle("Approval").task { await load() }.refreshable { await load() }
        .overlay { if detail == .null && error == nil { ProgressView() } }
        .animation(Motion.settle, value: approval["status"].text)
        .animation(Motion.settle, value: detail == .null)
        .sensoryFeedback(trigger: decided) { _, _ in approval["status"].text == "approved" ? .success : .impact(weight: .medium) }
        .confirmationDialog("Confirm this decision for \(workspace.name)?", isPresented: Binding(get: { decision != nil }, set: { if !$0 { decision = nil } })) {
            if let choice = decision { Button(choice == "approved" ? "Approve action" : "Reject action", role: choice == "rejected" ? .destructive : nil) { Task { await decide(choice) }; decision = nil } }
        } message: { Text("The server will check current permissions and whether this request is still pending.") }
    }
    private func load() async { do { detail = try await model.client.work(workspace, path: "approvals/\(id)"); error = nil } catch { self.error = error.localizedDescription; if (error as? MobileFailure)?.invalidatesContent == true { detail = .null } } }
    private func decide(_ status: String) async { busy = true; defer { busy = false }; do { _ = try await model.client.work(workspace, path: "approvals/\(id)", method: "PATCH", body: .object(["status": .string(status), "resolutionNote": .string(note)]), commandID: commandID); commandID = UUID(); await load(); decided += 1 } catch { let message = error.localizedDescription; await load(); self.error = message } }
}

/// Plain-language copy for an approval, matching the web card (lib/approval-card-copy.ts).
enum ApprovalCopy {
    static func actionName(_ approval: JSONValue) -> String {
        let label = approval["metadataJson"]["actionLabel"].text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !label.isEmpty { return label }
        let type = approval["actionType"].text
        if type == "task_done" { return "Mark task done" }
        return humanize(type)
    }
    static func kind(_ approval: JSONValue) -> String {
        approval["actionType"].text == "task_done" ? "Finish task" : "Permission request"
    }
    static func title(_ approval: JSONValue, tasks: [WorkItem]) -> String {
        let task = tasks.first?["inputJson"]["title"].text ?? ""
        let action = actionName(approval)
        if task.isEmpty { return action }
        return approval["actionType"].text == "task_done" ? task : "\(action): \(task)"
    }
    static func status(_ raw: String) -> String {
        switch raw {
        case "pending": return "Waiting"
        case "approved": return "Approved"
        case "rejected": return "Rejected"
        case "dismissed": return "Dismissed"
        case "expired": return "Expired"
        default: return humanize(raw)
        }
    }
    static func tint(_ raw: String) -> Color {
        switch raw { case "pending": return .orange; case "approved": return .green; case "rejected": return .red; default: return .secondary }
    }
    /// "send_email" → "Send email", "toAddress" → "To address".
    static func humanize(_ key: String) -> String {
        var out = ""
        for (i, ch) in key.enumerated() {
            if ch == "_" || ch == "-" || ch == "." { out.append(" "); continue }
            if ch.isUppercase, i > 0, out.last != " " { out.append(" ") }
            out.append(contentsOf: String(ch).lowercased())
        }
        let trimmed = out.trimmingCharacters(in: .whitespaces)
        return trimmed.prefix(1).uppercased() + trimmed.dropFirst()
    }
}

/// One readable line of what an approval would do, from its stored arguments.
struct ApprovalField: Identifiable {
    let id: String
    let key: String
    let label: String
    let value: String
    let isCode: Bool
    var isLong: Bool { isCode || value.count > 120 || value.contains("\n") }
    /// Too long to sit beside its label.
    var stacked: Bool { isLong || value.count > 32 }
    /// A task this action is about ("task_id": uuid): shown as a link, not a raw id.
    var taskID: String? {
        let k = key.lowercased().replacingOccurrences(of: "_", with: "")
        return k == "taskid" && UUID(uuidString: value) != nil ? value : nil
    }
    /// Bookkeeping keys that are not part of what the action does.
    private static let hidden: Set<String> = ["kind", "actionKey", "actionLabel", "tokenId", "argsHash", "threadId", "cardMessageId", "createdBy", "source"]
    static func from(_ metadata: JSONValue) -> [ApprovalField] {
        var fields: [ApprovalField] = []
        // Action asks store [{field, value}] under "args" (lib/action-policy-rules.ts).
        var args: [ApprovalField] = []
        for (i, item) in metadata["args"].items.enumerated() where !item["field"].text.isEmpty {
            args.append(make(id: "args.\(i)", key: item["field"].text, raw: item["value"]))
        }
        // Who and what first (to, subject, from), other facts next, long text (an email body) last.
        let order = ["to", "cc", "bcc", "subject", "from", "replyto", "title", "name", "url"]
        func rank(_ field: ApprovalField) -> Int {
            if field.isLong { return 1000 }
            let key = field.key.lowercased().replacingOccurrences(of: "_", with: "")
            return order.firstIndex(of: key) ?? 500
        }
        fields += args.enumerated().sorted { (rank($0.element), $0.offset) < (rank($1.element), $1.offset) }.map(\.element)
        for key in ["actionArgs", "actionArgsJson"] where metadata[key] != .null {
            fields += flatten(metadata[key], prefix: key)
        }
        if case .object(let object) = metadata {
            for (key, value) in object.sorted(by: { $0.key < $1.key }) where !hidden.contains(key) && !key.hasSuffix("Id") && !key.hasSuffix("Ids") && !["args", "actionArgs", "actionArgsJson"].contains(key) && value != .null {
                fields.append(make(id: key, key: key, raw: value))
            }
        }
        return fields
    }
    private static func flatten(_ value: JSONValue, prefix: String) -> [ApprovalField] {
        if case .object(let object) = value {
            return object.sorted { $0.key < $1.key }.filter { $0.value != .null }.map { make(id: "\(prefix).\($0.key)", key: $0.key, raw: $0.value) }
        }
        return [make(id: prefix, key: "Arguments", raw: value)]
    }
    private static func make(id: String, key: String, raw: JSONValue) -> ApprovalField {
        let (text, code) = render(raw)
        return ApprovalField(id: id, key: key, label: ApprovalCopy.humanize(key), value: text, isCode: code)
    }
    /// Strings stay text unless they are JSON; objects and arrays are shown indented.
    private static func render(_ raw: JSONValue) -> (String, Bool) {
        switch raw {
        case .string(let s):
            let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
            if (trimmed.hasPrefix("{") || trimmed.hasPrefix("[")), let data = trimmed.data(using: .utf8), let parsed = try? JSONDecoder().decode(JSONValue.self, from: data) { return (pretty(parsed), true) }
            return (s, false)
        case .bool(let b): return (b ? "Yes" : "No", false)
        case .number(let n): return (n.rounded() == n && abs(n) < 1e15 ? String(Int64(n)) : String(n), false)
        case .array(let items) where items.allSatisfy({ if case .string = $0 { return true }; return false }):
            return (items.map(\.text).joined(separator: ", "), false)
        case .object, .array: return (pretty(raw), true)
        default: return (raw.text, false)
        }
    }
    private static func pretty(_ value: JSONValue) -> String {
        let encoder = JSONEncoder(); encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        return (try? encoder.encode(value)).flatMap { String(data: $0, encoding: .utf8) } ?? ""
    }
}

struct AttentionDetail: View {
    @EnvironmentObject var model: AppModel
    let workspace: Installation
    let item: WorkItem
    var body: some View { List {
        Text(item["title"].text).font(.headline); RichTextBlock(text: item["reason"].text, workspace: workspace)
        if let agent = model.snapshots[workspace.id]?.agents.first(where: { $0.id == item["agentId"].text }) { NavigationLink("Ask \(agent.name)") { ChatScreen(workspace: workspace, title: agent.name, agentID: agent.id, context: item["title"].text) } }
        Button("Mark read") { Task { do { _ = try await model.client.work(workspace, path: "inbox/state", method: "POST", body: .object(["items": .array([.object(["key": .string(item.id), "fingerprint": item["fingerprint"]])]), "action": .string("read")])) } catch { model.notice = error.localizedDescription } } }
    }.navigationTitle("Needs you") }
}

struct HomeSummary: View {
    @EnvironmentObject var model: AppModel
    let workspace: Installation
    @State private var count: Int?
    @State private var spending: JSONValue = .null
    var body: some View {
        Section("Needs you") { NavigationLink { WorkList(workspace: workspace, kind: "Inbox").navigationTitle("Inbox") } label: { Label(count.map { "\($0) need your attention" } ?? "Review your inbox", systemImage: "tray") } }
        if spending != .null { Section("This month · estimated") { Text(Double(spending["costCents"].count) / 100, format: .currency(code: "USD")).font(.title2.bold()); if spending["budgetCents"].count > 0 { Text("Budget: \(Double(spending["budgetCents"].count) / 100, format: .currency(code: "USD"))").font(.caption) } } }
        Section("Work") { NavigationLink("Tasks and results") { WorkList(workspace: workspace, kind: "Projects").navigationTitle("Tasks") } }
        .task(id: model.snapshots[workspace.id]?.updatedAt) { do { count = try await model.client.work(workspace, path: "inbox")["counts"]["needsYou"].count; if let snapshot = model.snapshots[workspace.id], let company = workspace.companyID { WidgetCache.write(.init(installationID: workspace.id, companyID: company, name: "\(workspace.name) · \(model.companyName)", working: snapshot.workingCount, total: snapshot.agents.count, needsYou: count, date: Date())); WidgetCenter.shared.reloadAllTimelines() } } catch { count = nil }; spending = (try? await model.client.work(workspace, path: "spending")) ?? .null }
    }
}
