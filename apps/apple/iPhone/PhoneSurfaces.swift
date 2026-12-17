import SwiftUI
import EmperorCore

/// Offline web components share presentation with the web; authentication stays native.
struct PhoneSurface: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.colorScheme) private var scheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.openURL) private var openURL
    let workspace: Installation
    var values: [String: JSONValue]
    var selectAgent: (String) -> Void = { _ in }
    var contentHeight: (Double) -> Void = { _ in }
    /// Shown natively until the web surface has painted, so content never sits blank.
    var placeholder: AnyView? = nil
    @State private var rendered = false
    var body: some View {
        ZStack(alignment: .top) {
            ChatWebView(payload: payload, workspace: workspace, client: model.client,
                        openLink: { openURL($0) }, selectAgent: selectAgent, contentHeight: contentHeight,
                        didRenderSurface: { withAnimation(Motion.settle) { rendered = true } })
                .opacity(rendered || placeholder == nil ? 1 : 0)
            if !rendered {
                if let placeholder { placeholder.transition(.opacity) }
                else { ProgressView("Loading content…").font(.caption).tint(Color.secondary).allowsHitTesting(false).frame(maxHeight: .infinity) }
            }
        }
    }
    private var payload: JSONValue {
        var data: [String: JSONValue] = ["messages": .array([]), "previews": .array([]), "participants": .array([]), "agentNames": .object([:]), "liveRuns": .array([]), "replyRuns": .object([:]), "hasMore": .bool(false), "loaded": .bool(true), "streaming": .bool(false), "title": .string(""), "locale": .string(Locale.current.identifier), "mayWrite": .bool(false), "forceBottom": .number(0), "loadingOlder": .bool(false)]
        data.merge(values) { _, new in new }
        data["dark"] = .bool(scheme == .dark)
        data["reducedMotion"] = .bool(reduceMotion)
        data["textScale"] = .number(Double(UIFont.preferredFont(forTextStyle: .body).pointSize / 17))
        _ = typeSize // Refresh the payload when Dynamic Type changes.
        return .object(data)
    }
}

struct PhoneHome: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.scenePhase) private var scene
    @State private var connections = false
    @State private var directory = false
    @State private var selectedAgent: Agent?
    @State private var fleetHeight = 520.0
    @State private var refreshTick = 0
    @State private var reauth: Installation?
    @State private var enablingAlerts = false
    @AppStorage(PushDelegate.enabledKey) private var enabledAlertsRaw = ""
    @AppStorage("pushCardDismissedIDs") private var dismissedAlerts = ""
    private var enabledAlerts: [String] { enabledAlertsRaw.split(separator: ",").map(String.init) }
    private var dismissedAlertIDs: [String] { dismissedAlerts.split(separator: ",").map(String.init) }
    var body: some View {
        NavigationStack {
            Group {
                if let workspace = model.selected {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 22) {
                            HomeHeader(snapshot: model.snapshots[workspace.id]) { connections = true }
                                .frame(maxWidth: 760, alignment: .leading)
                            if model.expired.contains(workspace.id) {
                                SignInAgainCard(name: workspace.name) { reauth = workspace }
                                    .frame(maxWidth: 760, alignment: .leading)
                            } else if let error = model.errors[workspace.id] {
                                ErrorRow(error: error) { Task { await model.refresh() } }
                            }
                            if !model.expired.contains(workspace.id), !enabledAlerts.contains(workspace.id), !dismissedAlerts.contains(workspace.id) {
                                AlertsCard(name: workspace.name, enabling: enablingAlerts) {
                                    Task { enablingAlerts = true; await PushDelegate.current?.enable(for: workspace); enablingAlerts = false }
                                } dismiss: {
                                    withAnimation(Motion.settle) { dismissedAlerts = (dismissedAlertIDs + [workspace.id]).joined(separator: ",") }
                                }
                                .frame(maxWidth: 760, alignment: .leading)
                                .transition(.move(edge: .top).combined(with: .opacity))
                            }
                            NeedsYouCard(workspace: workspace, refreshKey: refreshTick)
                                .frame(maxWidth: 760, alignment: .leading)
                            if !model.expired.contains(workspace.id) {
                                LibraryShelf(workspace: workspace, refreshKey: refreshTick)
                                    .frame(maxWidth: 760, alignment: .leading)
                                CollectionsShelf(workspace: workspace, refreshKey: refreshTick)
                                    .frame(maxWidth: 760, alignment: .leading)
                            }
                            if let snapshot = model.snapshots[workspace.id] {
                                VStack(alignment: .leading, spacing: 6) {
                                    SectionLabel(text: "Your team", systemImage: "person.3.fill")
                                    if snapshot.agents.isEmpty {
                                        ContentUnavailableView("Your team starts here", systemImage: "person.3", description: Text("Agents added to this company will appear here."))
                                    } else {
                                        PhoneSurface(workspace: workspace, values: ["mode": .string("fleet"), "embedded": .bool(true), "agents": encodedAgents(snapshot.agents), "fresh": .bool(model.errors[workspace.id] == nil && scene == .active)],
                                                     selectAgent: { id in selectedAgent = snapshot.agents.first { $0.id == id } },
                                                     contentHeight: { measured in if abs(fleetHeight - measured) > 1 { fleetHeight = measured } },
                                                     placeholder: AnyView(TeamGrid(agents: snapshot.agents) { selectedAgent = $0 }.padding(.horizontal, 20)))
                                            .frame(minHeight: fleetHeight, alignment: .top).padding(.horizontal, -20)
                                    }
                                }
                            } else { ProgressView("Bringing your team closer…").frame(maxWidth: .infinity).padding(.vertical, 60) }
                        }
                        .padding(.horizontal, 20).padding(.top, 4).padding(.bottom, 32)
                        .frame(maxWidth: 1100).frame(maxWidth: .infinity)
                    }
                    .refreshable { await model.refresh(); refreshTick += 1 }
                } else {
                    ContentUnavailableView {
                        VStack(spacing: 16) {
                            Image("Mascot").resizable().interpolation(.high).scaledToFit().frame(height: 150).accessibilityHidden(true)
                            Text("Your team, wherever you are").font(.title2.bold()).fontDesign(.rounded)
                        }
                    } description: { Text("Connect an EmperorClaw instance to begin. You can add more and switch anytime.") } actions: {
                        Button("Connect EmperorClaw") { connections = true }.buttonStyle(.borderedProminent).controlSize(.large)
                    }
                }
            }
            .background(Color(.systemGroupedBackground))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .principal) { BrandMark(size: 22) }
                ToolbarItem(placement: .topBarLeading) { Button { directory = true } label: { Image(systemName: "person.3") }.accessibilityLabel("Agent directory") }
                ToolbarItem(placement: .topBarTrailing) { Button { Task { await model.refresh(); refreshTick += 1 } } label: { Image(systemName: "arrow.clockwise") }.accessibilityLabel("Refresh team") }
            }
            .sheet(isPresented: $connections) { ConnectionsView() }
            .sheet(isPresented: $directory) { FleetView(agentsOnly: true) }
            .sheet(item: $reauth) { ConnectView(reauth: $0) }
            .sheet(item: $selectedAgent) { agent in
                if let workspace = model.selected { NavigationStack { ChatScreen(workspace: workspace, title: agent.name, agentID: agent.id).toolbar { ToolbarItem(placement: .cancellationAction) { Button("Done") { selectedAgent = nil } } } } }
            }
            .sensoryFeedback(.selection, trigger: selectedAgent?.id)
            .task(id: "\(model.workspaceKey):\(scene)") {
                guard scene == .active else { return }
                await model.refresh()
                while !Task.isCancelled { do { try await Task.sleep(for: .seconds(10)) } catch { break }; guard !Task.isCancelled else { break }; await model.refresh() }
            }
        }
    }
    private func encodedAgents(_ agents: [Agent]) -> JSONValue {
        // Stable order: refreshes must never move a card under the reader's finger.
        let agents = agents.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
        guard let data = try? JSONEncoder().encode(agents), let value = try? JSONDecoder().decode(JSONValue.self, from: data) else { return .array([]) }
        return value
    }
}

struct ViewsRoot: View {
    @EnvironmentObject private var model: AppModel
    @State private var connections = false
    var body: some View {
        NavigationStack {
            Group {
                if let workspace = model.selected { ViewsDirectory(workspace: workspace) }
                else { ContentUnavailableView("Connect an instance", systemImage: "server.rack", description: Text("Use Connections to choose your EmperorClaw server.")) }
            }
            .navigationTitle("Views").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .topBarTrailing) { Button { connections = true } label: { Image(systemName: "server.rack") }.accessibilityLabel("Connections") } }
            .sheet(isPresented: $connections) { ConnectionsView() }
        }.id(model.workspaceKey)
    }
}

private struct ViewsDirectory: View {
    @EnvironmentObject private var model: AppModel
    let workspace: Installation
    @State private var views: [WorkItem] = []
    @State private var query = ""
    @State private var error: String?
    @State private var loading = true
    @State private var requestID = UUID()
    @State private var filter = "All"
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Namespace private var viewTransition
    private var filtered: [WorkItem] {
        views.filter { view in
            let matchesSearch = query.isEmpty || view["title"].text.localizedCaseInsensitiveContains(query) || view["scopeLabel"].text.localizedCaseInsensitiveContains(query)
            return matchesSearch && (filter == "All" || (filter == "Pinned" && view["pinned"].flag) || (filter == "Projects" && view["scopeType"].text == "project"))
        }
    }
    private var featured: WorkItem? { filtered.first(where: { $0["pinned"].flag && $0["access"].text == "full" }) ?? filtered.first(where: { $0["access"].text == "full" }) }
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                galleryHeader
                if let error { ErrorRow(error: error) { Task { await load() } } }
                if loading { ProgressView("Gathering your views…").frame(maxWidth: .infinity).padding(.vertical, 48) }
                if let featured {
                    galleryLabel(filter == "Pinned" || featured["pinned"].flag ? "PINNED PERSPECTIVE" : "IN FOCUS")
                    card(featured, featured: true)
                }
                if filtered.contains(where: { $0.id != featured?.id }) {
                    galleryLabel("YOUR COLLECTION")
                    LazyVGrid(columns: [GridItem(.adaptive(minimum: 250), spacing: 16, alignment: .top)], alignment: .leading, spacing: 16) {
                        ForEach(filtered.filter { $0.id != featured?.id }) { view in card(view).rowTransition() }
                    }
                }
                if !loading && error == nil && views.isEmpty {
                    ContentUnavailableView("A space for perspective", systemImage: "rectangle.3.group", description: Text("Views created by your team bring metrics, progress and context into one place."))
                } else if !loading && filtered.isEmpty && error == nil {
                    ContentUnavailableView("No matching views", systemImage: "line.3.horizontal.decrease", description: Text("Try another filter or search."))
                }
            }.padding(24).frame(maxWidth: 1000).frame(maxWidth: .infinity)
        }.background(Color(.systemGroupedBackground)).searchable(text: $query, prompt: "Search your collection")
            .task { await load() }.refreshable { await load() }
            .animation(Motion.settle, value: filtered.map(\.id))
            .animation(Motion.settle, value: loading)
            .sensoryFeedback(.selection, trigger: filter)
    }
    private var collectionLabel: String {
        #if DEBUG
        if ViewDesignPreview.enabled { return "Design preview · sample data" }
        #endif
        return model.companyName
    }
    private var galleryHeader: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(alignment: .firstTextBaseline) {
                SectionLabel(text: collectionLabel, systemImage: "building.2")
                Spacer()
                if !loading && error == nil { Text("\(views.count) views").font(.footnote.weight(.medium)).foregroundStyle(.secondary).monospacedDigit().rollingNumber(views.count) }
            }
            Text("A clearer perspective.").font(.largeTitle.weight(.bold)).fontDesign(.rounded).tracking(-0.5).fixedSize(horizontal: false, vertical: true)
            ScrollView(.horizontal) {
                HStack(spacing: 8) {
                    ForEach(["All", "Pinned", "Projects"], id: \.self) { value in
                        FilterChip(title: value, count: value == "All" ? nil : views.filter { value == "Pinned" ? $0["pinned"].flag : $0["scopeType"].text == "project" }.count, selected: filter == value, namespace: viewTransition) { withAnimation(Motion.settle) { filter = value } }
                    }
                }.padding(.vertical, 2)
            }.scrollIndicators(.hidden)
        }
    }
    private func galleryLabel(_ text: String) -> some View { SectionLabel(text: text.capitalized, systemImage: text.contains("PINNED") ? "pin.fill" : text.contains("FOCUS") ? "scope" : "square.grid.2x2.fill") }
    @ViewBuilder private func card(_ view: WorkItem, featured: Bool = false) -> some View {
        if #available(iOS 18.0, *), !reduceMotion {
            NavigationLink {
                PhoneViewDetail(workspace: workspace, id: view.id).navigationTransition(.zoom(sourceID: view.id, in: viewTransition))
            } label: {
                ViewCollectionCard(view: view, featured: featured).matchedTransitionSource(id: view.id, in: viewTransition)
            }.buttonStyle(QuietCardPress())
        } else {
            NavigationLink { PhoneViewDetail(workspace: workspace, id: view.id) } label: { ViewCollectionCard(view: view, featured: featured) }.buttonStyle(QuietCardPress())
        }
    }
    private func viewsError(_ error: Error) -> String {
        if let failure = error as? MobileFailure, case .server(404, let message) = failure, message == "Unsupported mobile operation" {
            return "Update this instance to show its Views on iPhone."
        }
        return error.localizedDescription
    }
    private func load() async {
        #if DEBUG
        if ViewDesignPreview.enabled { views = ViewDesignPreview.views; loading = false; return }
        #endif
        let request = UUID(); requestID = request
        do {
            let result = try await model.client.work(workspace, path: "views")
            try Task.checkCancellation(); guard requestID == request else { return }
            views = result["views"].items.map(WorkItem.init); error = nil
        } catch is CancellationError { return }
        catch { guard requestID == request else { return }; self.error = viewsError(error); if (error as? MobileFailure)?.invalidatesContent == true { views = [] } }
        loading = false
    }
}

private struct PhoneViewDetail: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.scenePhase) private var scene
    let workspace: Installation
    let id: String
    @State private var view: JSONValue?
    @State private var requestID = UUID()
    @State private var error: String?
    @State private var asking = false
    var body: some View {
        VStack(spacing: 0) {
            if let error { ErrorRow(error: error) { Task { await load() } }.padding() }
            if let view { PhoneSurface(workspace: workspace, values: ["mode": .string("view"), "view": view]) }
            else if error == nil { ProgressView("Opening view…").frame(maxWidth: .infinity, maxHeight: .infinity) }
        }.background(Color(.systemGroupedBackground)).navigationTitle(view?["title"].text ?? "View").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .topBarTrailing) { refreshControl } }
            .task(id: scene) {
                guard scene == .active else { return }; await load()
                while !Task.isCancelled { do { try await Task.sleep(for: .seconds(30)) } catch { break }; await load() }
            }
    }
    /// Like the web's Refresh: ask the maintaining agent (or one the person picks) to pull
    /// fresh numbers and update every panel, then reload what is already there.
    @ViewBuilder private var refreshControl: some View {
        let maintainer = view?["maintainer"]["id"].text ?? ""
        let agents = model.snapshots[workspace.id]?.agents ?? []
        if asking { ProgressView() }
        else if !model.mayWrite || view == nil { Button { Task { await load() } } label: { Image(systemName: "arrow.clockwise") }.accessibilityLabel("Reload view") }
        else if !maintainer.isEmpty { Button { Task { await ask(maintainer, name: view?["maintainer"]["name"].text) } } label: { Image(systemName: "arrow.clockwise") }.accessibilityLabel("Ask the agent to refresh this view") }
        else {
            Menu {
                Section("Ask an agent to refresh") { ForEach(agents) { agent in Button(agent.name) { Task { await ask(agent.id, name: agent.name) } } } }
                Button("Reload only", systemImage: "arrow.down.circle") { Task { await load() } }
            } label: { Image(systemName: "arrow.clockwise") }.accessibilityLabel("Refresh view")
        }
    }
    private func ask(_ agentID: String, name: String?) async {
        asking = true; defer { asking = false }
        let body: [String: JSONValue] = ["targetAgentId": .string(agentID), "text": .string(Self.directive(id)), "clientMessageId": .string(UUID().uuidString)]
        do {
            _ = try await model.client.work(workspace, path: "chat", method: "POST", body: .object(body), commandID: UUID())
            let who = name.flatMap { $0.isEmpty ? nil : $0 } ?? "The agent"
            model.notice = "Asked \(who) to refresh this view. Panels update as it reports back."
        } catch { model.notice = error.localizedDescription }
        await load()
    }
    /// Same text as the server's viewRefreshDirective (src/lib/view-spec.ts).
    static func directive(_ id: String) -> String {
        let clean = String(id.filter { $0.isHexDigit || $0 == "-" }.prefix(36))
        return "Please refresh the view \(clean) now: call get_view with viewId \(clean), pull fresh numbers from your sources, and call update_panel for each of its panels."
    }
    private func load() async {
        #if DEBUG
        if ViewDesignPreview.enabled { view = ViewDesignPreview.detail(id); return }
        #endif
        let request = UUID(); requestID = request
        do { let result = try await model.client.work(workspace, path: "views/\(id)"); try Task.checkCancellation(); guard requestID == request else { return }; view = result["view"]; error = nil }
        catch is CancellationError { return }
        catch { guard requestID == request else { return }; self.error = error.localizedDescription; if (error as? MobileFailure)?.invalidatesContent == true { view = nil } }
    }
}

/// Shown when the server says this phone's session expired or was revoked.
/// Offers alerts right on Home instead of deep in Connections.
struct AlertsCard: View {
    let name: String
    let enabling: Bool
    let enable: () -> Void
    let dismiss: () -> Void
    var body: some View {
        HStack(spacing: 14) {
            Image(systemName: "bell.badge.fill")
                .font(.title2).symbolRenderingMode(.hierarchical).foregroundStyle(.tint)
            VStack(alignment: .leading, spacing: 2) {
                Text("Turn on notifications").font(.headline)
                Text("Approvals and agent replies from \(name), even when the app is closed.").font(.subheadline).foregroundStyle(.secondary)
            }
            Spacer(minLength: 8)
            VStack(spacing: 4) {
                Button(action: enable) { if enabling { ProgressView() } else { Text("Turn on") } }
                    .buttonStyle(.borderedProminent).buttonBorderShape(.capsule).disabled(enabling)
                    .accessibilityIdentifier("home.enableAlerts")
                Button("Not now", action: dismiss).font(.caption).foregroundStyle(.secondary).buttonStyle(.plain)
            }
        }
        .padding(16)
        .background(Color.cardSurface, in: RoundedRectangle(cornerRadius: DS.Radius.card, style: .continuous))
    }
}

struct SignInAgainCard: View {
    let name: String
    let action: () -> Void
    var body: some View {
        HStack(spacing: 14) {
            Image(systemName: "person.crop.circle.badge.exclamationmark")
                .font(.title2).symbolRenderingMode(.hierarchical).foregroundStyle(.orange)
            VStack(alignment: .leading, spacing: 2) {
                Text("Session expired").font(.headline)
                Text("Sign in to \(name) again to see your team.").font(.subheadline).foregroundStyle(.secondary)
            }
            Spacer(minLength: 8)
            Button("Sign in", action: action).buttonStyle(.borderedProminent).buttonBorderShape(.capsule)
                .accessibilityIdentifier("home.signInAgain")
        }
        .padding(16)
        .background(Color.cardSurface, in: RoundedRectangle(cornerRadius: DS.Radius.card, style: .continuous))
    }
}

/// Native team tiles: the instant view of the team while the office scene
/// loads, and the fallback if it never does.
struct TeamGrid: View {
    let agents: [Agent]
    let select: (Agent) -> Void
    private var sorted: [Agent] { agents.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending } }
    var body: some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 150), spacing: 12)], spacing: 12) {
            ForEach(sorted) { agent in
                Button { select(agent) } label: {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack(spacing: 6) {
                            Circle().fill(agent.statusLabel == "Working" ? Color.green : Color.secondary).frame(width: 7, height: 7)
                            Text(agent.statusLabel).font(.caption.weight(.medium)).foregroundStyle(.secondary)
                        }
                        AgentMonogram(agent: agent, size: 48).frame(maxWidth: .infinity)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(agent.name).font(.headline).fontDesign(.rounded).lineLimit(1)
                            Text(agent.taskTitle ?? agent.activity ?? "Ready").font(.subheadline).foregroundStyle(.secondary).lineLimit(1)
                        }
                    }
                    .padding(14).frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 22, style: .continuous))
                }
                .buttonStyle(PressableStyle()).accessibilityLabel("\(agent.name), \(agent.statusLabel). Open conversation")
            }
        }
    }
}
