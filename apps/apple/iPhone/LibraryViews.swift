import SwiftUI
import PhotosUI
import UniformTypeIdentifiers
import EmperorCore

// MARK: - Data

/// Knowledge and Storage for one company, shared by the Home shelf and both
/// browsers so opening either is instant and refreshes quietly.
@MainActor
final class LibraryStore: ObservableObject {
    @Published var notes: [WorkItem] = []
    @Published var scopes: [WorkItem] = []
    @Published var files: [WorkItem] = []
    @Published var knowledgeLoaded = false
    @Published var storageLoaded = false
    @Published var unsupported = false
    @Published var error: String?

    var totalBytes: Int { files.reduce(0) { $0 + $1["sizeBytes"].count } }

    func load(_ model: AppModel, _ workspace: Installation) async {
        async let knowledge: Void = loadKnowledge(model, workspace)
        async let storage: Void = loadStorage(model, workspace)
        _ = await (knowledge, storage)
    }
    func loadKnowledge(_ model: AppModel, _ workspace: Installation) async {
        do {
            let result = try await model.client.work(workspace, path: "knowledge")
            withAnimation(Motion.settle) {
                notes = result["notes"].items.map(WorkItem.init); scopes = result["scopes"].items.map(WorkItem.init)
                knowledgeLoaded = true; error = nil
            }
        } catch { handle(error) }
    }
    func loadStorage(_ model: AppModel, _ workspace: Installation) async {
        do {
            let result = try await model.client.work(workspace, path: "storage", query: ["limit": "500"])
            withAnimation(Motion.settle) { files = result["artifacts"].items.map(WorkItem.init); storageLoaded = true; error = nil }
        } catch { handle(error) }
    }
    private func handle(_ error: Error) {
        if error is CancellationError { return }
        if let failure = error as? MobileFailure, case .server(404, let message) = failure, message == "Unsupported mobile operation" { unsupported = true; return }
        self.error = error.localizedDescription
    }
}

/// One place notes live: the company, or a client, project or agent.
struct NoteScope: Hashable {
    let type: String
    let id: String?
    let label: String
    func contains(_ note: WorkItem) -> Bool { note["scopeType"].text == type && (note["scopeId"].text.isEmpty ? nil : note["scopeId"].text) == id }
    var symbol: String {
        switch type { case "customer": return "person.crop.square.fill"; case "project": return "square.stack.3d.up.fill"; case "agent": return "person.fill"; default: return "building.2.fill" }
    }
    var color: Color {
        switch type { case "customer": return .orange; case "project": return .indigo; case "agent": return .pink; default: return .teal }
    }
}

/// Knowledge folders are the notes' paths ("Clients/Harbor Dental"), like a vault.
enum NotePaths {
    static func clean(_ path: String) -> String { path.split(separator: "/").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }.joined(separator: "/") }
    static func name(_ path: String) -> String { path.split(separator: "/").last.map(String.init) ?? path }
    static func join(_ parent: String, _ child: String) -> String { clean(parent.isEmpty ? child : parent + "/" + child) }
    /// Direct subfolders of `path`, each with how many notes it holds (at any depth).
    static func subfolders(of path: String, in notes: [WorkItem], extra: [String] = []) -> [(path: String, count: Int)] {
        let base = clean(path)
        func child(of candidate: String) -> String? {
            guard candidate != base, base.isEmpty || candidate.hasPrefix(base + "/") else { return nil }
            let rest = base.isEmpty ? candidate : String(candidate.dropFirst(base.count + 1))
            return rest.split(separator: "/").first.map { join(base, String($0)) }
        }
        var counts: [String: Int] = [:]
        for folder in extra.map(clean) { if let c = child(of: folder) { counts[c] = counts[c] ?? 0 } }
        for note in notes { if let c = child(of: clean(note["path"].text)) { counts[c, default: 0] += 1 } }
        return counts.map { ($0.key, $0.value) }.sorted { name($0.path).localizedStandardCompare(name($1.path)) == .orderedAscending }
    }
    /// Every folder path in a scope, parents before children, for the Move picker.
    static func all(in notes: [WorkItem]) -> [String] {
        var paths = Set<String>()
        for note in notes {
            var parts: [Substring] = []
            for part in clean(note["path"].text).split(separator: "/") { parts.append(part); paths.insert(parts.joined(separator: "/")) }
        }
        return paths.sorted { $0.localizedStandardCompare($1) == .orderedAscending }
    }
}

/// A share sheet for a downloaded file.
struct ActivitySheet: UIViewControllerRepresentable {
    let items: [Any]
    func makeUIViewController(context: Context) -> UIActivityViewController { UIActivityViewController(activityItems: items, applicationActivities: nil) }
    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}

/// Text prompts (new folder, rename) as one reusable alert.
struct NamePrompt: Identifiable {
    let id = UUID()
    let title: String
    let message: String?
    let action: String
    var initial: String = ""
    let submit: (String) -> Void
}

extension View {
    func namePrompt(_ prompt: Binding<NamePrompt?>) -> some View { modifier(NamePromptModifier(prompt: prompt)) }
}

private struct NamePromptModifier: ViewModifier {
    @Binding var prompt: NamePrompt?
    @State private var text = ""
    func body(content: Content) -> some View {
        content.alert(prompt?.title ?? "", isPresented: Binding(get: { prompt != nil }, set: { if !$0 { prompt = nil } }), presenting: prompt) { current in
            TextField("Name", text: $text).onAppear { text = current.initial }
            Button("Cancel", role: .cancel) { prompt = nil }
            Button(current.action) { let value = text.trimmingCharacters(in: .whitespacesAndNewlines); prompt = nil; if !value.isEmpty { current.submit(value) } }
        } message: { current in if let message = current.message { Text(message) } }
    }
}

// MARK: - Home shelf

/// "Library" on Home: two tiles that open Knowledge and Storage.
struct LibraryShelf: View {
    @EnvironmentObject private var model: AppModel
    let workspace: Installation
    let refreshKey: Int
    @StateObject private var store = LibraryStore()
    var body: some View {
        Group {
            if !store.unsupported {
                VStack(alignment: .leading, spacing: 10) {
                    SectionLabel(text: "Library", systemImage: "books.vertical.fill")
                    HStack(spacing: 12) {
                        NavigationLink { KnowledgeHome(workspace: workspace, store: store) } label: {
                            ShelfTile(title: "Knowledge", symbol: "brain.head.profile", tint: .teal,
                                      value: store.knowledgeLoaded ? store.notes.count : nil, unit: "notes",
                                      detail: store.knowledgeLoaded ? "\(NotePaths.all(in: store.notes).count) folders" : nil)
                        }
                        NavigationLink { StorageFolderScreen(workspace: workspace, store: store, folderID: nil, title: "Storage") } label: {
                            ShelfTile(title: "Storage", symbol: "externaldrive.fill.badge.icloud", tint: .indigo,
                                      value: store.storageLoaded ? store.files.count : nil, unit: "files",
                                      detail: store.storageLoaded ? LibraryLook.bytes(store.totalBytes) : nil)
                        }
                    }
                    .buttonStyle(QuietCardPress())
                }
                .transition(.opacity)
            }
        }
        .task(id: "\(workspace.id):\(refreshKey)") { await store.load(model, workspace) }
    }
}

// MARK: - Knowledge

/// Where Knowledge starts: the company's folders, or a list of places when notes
/// also live under clients, projects or agents.
struct KnowledgeHome: View {
    @EnvironmentObject private var model: AppModel
    let workspace: Installation
    @ObservedObject var store: LibraryStore
    var body: some View {
        let scopes = store.scopes.map { NoteScope(type: $0["scopeType"].text, id: $0["scopeId"].text.isEmpty ? nil : $0["scopeId"].text, label: $0["label"].text) }
        Group {
            if store.knowledgeLoaded && scopes.count > 1 {
                List {
                    Section {
                        ForEach(scopes, id: \.self) { scope in
                            NavigationLink { KnowledgeFolderScreen(workspace: workspace, store: store, scope: scope, path: "") } label: {
                                HStack(spacing: 12) {
                                    LibraryGlyph(symbol: scope.symbol, color: scope.color, size: 34)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(scope.label).font(.body.weight(.semibold))
                                        Text(scope.type == "company" ? "Shared across the company" : scope.type.capitalized).font(.caption).foregroundStyle(.secondary)
                                    }
                                    Spacer()
                                    Text("\(store.notes.filter(scope.contains).count)").font(.subheadline).monospacedDigit().foregroundStyle(.secondary)
                                }.padding(.vertical, 4)
                            }
                        }
                    } header: { Text("Places") }
                    Section {
                        ForEach(store.notes.prefix(5)) { note in
                            NavigationLink { NoteScreen(workspace: workspace, store: store, note: note) } label: { NoteRow(note: note, showPath: true) }
                        }
                    } header: { Text("Recently updated") }
                }
                .listStyle(.insetGrouped)
                .navigationTitle("Knowledge")
                .refreshable { await store.loadKnowledge(model, workspace) }
            } else {
                KnowledgeFolderScreen(workspace: workspace, store: store, scope: scopes.first ?? NoteScope(type: "company", id: nil, label: "Company"), path: "", rootTitle: "Knowledge")
            }
        }
        .task { if !store.knowledgeLoaded { await store.loadKnowledge(model, workspace) } }
    }
}

struct KnowledgeFolderScreen: View {
    @EnvironmentObject private var model: AppModel
    let workspace: Installation
    @ObservedObject var store: LibraryStore
    let scope: NoteScope
    let path: String
    var rootTitle: String? = nil
    @State private var search = ""
    @State private var pendingFolders: [String] = []
    @AppStorage("knowledgeSort") private var sort = "updated"
    @State private var prompt: NamePrompt?
    @State private var composing: String?
    @State private var deletingFolder: (path: String, count: Int)?
    @State private var deletingNote: WorkItem?
    @State private var moving: WorkItem?
    @State private var busy = false
    private var scoped: [WorkItem] { store.notes.filter(scope.contains) }
    private var title: String { path.isEmpty ? (rootTitle ?? scope.label) : NotePaths.name(path) }
    private var here: [WorkItem] {
        let notes = scoped.filter { NotePaths.clean($0["path"].text) == NotePaths.clean(path) }
        return sort == "name" ? notes.sorted { $0["title"].text.localizedStandardCompare($1["title"].text) == .orderedAscending } : notes
    }
    private var results: [WorkItem] {
        let base = NotePaths.clean(path)
        return scoped.filter { note in
            let p = NotePaths.clean(note["path"].text)
            return (base.isEmpty || p == base || p.hasPrefix(base + "/"))
                && [note["title"].text, note["summary"].text, p, note["properties"]["tags"].items.map(\.text).joined(separator: " ")].contains { $0.localizedCaseInsensitiveContains(search) }
        }
    }
    var body: some View {
        let folders = NotePaths.subfolders(of: path, in: scoped, extra: pendingFolders)
        List {
            if !path.isEmpty {
                Section { Breadcrumb(parts: [scope.label] + NotePaths.clean(path).split(separator: "/").map(String.init)) }
                    .listRowBackground(Color.clear).listRowInsets(EdgeInsets(top: 0, leading: 4, bottom: 0, trailing: 4))
            }
            if let error = store.error, store.notes.isEmpty { ErrorRow(error: error) { Task { await store.loadKnowledge(model, workspace) } } }
            if !search.isEmpty {
                Section {
                    if results.isEmpty { ContentUnavailableView.search(text: search) }
                    ForEach(results) { note in noteLink(note, showPath: true) }
                } header: { Text("\(results.count) found in \(title)") }
            } else if !store.knowledgeLoaded {
                ForEach(0..<6, id: \.self) { _ in SkeletonLine(width: 0.9).padding(.vertical, 10) }
            } else {
                if !folders.isEmpty {
                    Section {
                        ForEach(folders, id: \.path) { folder in
                            NavigationLink { KnowledgeFolderScreen(workspace: workspace, store: store, scope: scope, path: folder.path) } label: {
                                FolderRow(name: NotePaths.name(folder.path), detail: folder.count == 0 ? "Empty" : "\(folder.count) \(folder.count == 1 ? "note" : "notes")", tint: .teal)
                            }
                            .swipeActions(edge: .trailing) {
                                if model.mayWrite && folder.count > 0 {
                                    Button(role: .destructive) { deletingFolder = (folder.path, folder.count) } label: { Label("Delete", systemImage: "trash") }
                                    Button { renameFolder(folder.path) } label: { Label("Rename", systemImage: "pencil") }.tint(.indigo)
                                }
                            }
                            .contextMenu {
                                if model.mayWrite && folder.count > 0 {
                                    Button { renameFolder(folder.path) } label: { Label("Rename", systemImage: "pencil") }
                                    Button(role: .destructive) { deletingFolder = (folder.path, folder.count) } label: { Label("Delete", systemImage: "trash") }
                                }
                            }
                        }
                    } header: { Text("Folders") }
                }
                Section {
                    if here.isEmpty {
                        VStack(spacing: 8) {
                            Image(systemName: "doc.text.magnifyingglass").font(.title2).foregroundStyle(.tertiary)
                            Text(folders.isEmpty ? "This folder is empty" : "No notes at this level").font(.subheadline).foregroundStyle(.secondary)
                            if model.mayWrite { Button("New note") { composing = path }.font(.subheadline.weight(.semibold)) }
                        }.frame(maxWidth: .infinity).padding(.vertical, 18)
                    }
                    ForEach(here) { note in noteLink(note, showPath: false) }
                } header: { if !here.isEmpty { Text("\(here.count) \(here.count == 1 ? "note" : "notes")") } }
            }
        }
        .listStyle(.insetGrouped)
        .navigationTitle(title)
        .searchable(text: $search, prompt: path.isEmpty ? "Search Knowledge" : "Search in \(title)")
        .refreshable { await store.loadKnowledge(model, workspace) }
        .task { if !store.knowledgeLoaded { await store.loadKnowledge(model, workspace) } }
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                Menu {
                    Picker("Sort", selection: $sort) {
                        Label("Recently updated", systemImage: "clock").tag("updated")
                        Label("Name", systemImage: "textformat").tag("name")
                    }
                } label: { Image(systemName: "arrow.up.arrow.down") }.accessibilityLabel("Sort")
                if model.mayWrite {
                    Menu {
                        Button { composing = path } label: { Label("New note", systemImage: "square.and.pencil") }
                        Button { newFolder() } label: { Label("New folder", systemImage: "folder.badge.plus") }
                    } label: { Image(systemName: "plus") }.accessibilityLabel("Add")
                }
            }
        }
        .namePrompt($prompt)
        .sheet(isPresented: Binding(get: { composing != nil }, set: { if !$0 { composing = nil } })) {
            NoteEditor(workspace: workspace, store: store, folder: composing ?? "", note: nil) { created in
                if let created { pendingFolders.removeAll { NotePaths.clean($0) == NotePaths.clean(created["path"].text) } }
            }
        }
        .sheet(item: Binding(get: { moving.map { MovingNote(note: $0) } }, set: { moving = $0?.note })) { item in
            NoteFolderPicker(scope: scope, notes: scoped, current: item.note["path"].text) { target in Task { await move(item.note, to: target) } }
        }
        .confirmationDialog("Delete this folder?", isPresented: Binding(get: { deletingFolder != nil }, set: { if !$0 { deletingFolder = nil } }), titleVisibility: .visible, presenting: deletingFolder) { folder in
            Button("Delete folder and \(folder.count) \(folder.count == 1 ? "note" : "notes")", role: .destructive) { Task { await deleteFolder(folder.path) } }
        } message: { folder in Text("\"\(NotePaths.name(folder.path))\" and everything inside it will be removed from Knowledge. Agents will no longer see these notes.") }
        .confirmationDialog("Delete this note?", isPresented: Binding(get: { deletingNote != nil }, set: { if !$0 { deletingNote = nil } }), titleVisibility: .visible, presenting: deletingNote) { note in
            Button("Delete note", role: .destructive) { Task { await deleteNote(note) } }
        } message: { note in Text("\"\(note["title"].text)\" will be removed from Knowledge.") }
        .disabled(busy)
        .overlay { if busy { ProgressView().controlSize(.large).padding(24).background(.regularMaterial, in: RoundedRectangle(cornerRadius: 18)) } }
    }
    @ViewBuilder private func noteLink(_ note: WorkItem, showPath: Bool) -> some View {
        NavigationLink { NoteScreen(workspace: workspace, store: store, note: note) } label: { NoteRow(note: note, showPath: showPath) }
            .swipeActions(edge: .trailing) {
                if model.mayWrite {
                    Button(role: .destructive) { deletingNote = note } label: { Label("Delete", systemImage: "trash") }
                    Button { moving = note } label: { Label("Move", systemImage: "folder") }.tint(.indigo)
                }
            }
            .contextMenu {
                if model.mayWrite {
                    Button { moving = note } label: { Label("Move to…", systemImage: "folder") }
                    Button(role: .destructive) { deletingNote = note } label: { Label("Delete", systemImage: "trash") }
                }
            }
    }
    private func newFolder() {
        prompt = NamePrompt(title: "New folder", message: "Add a note to it to keep the folder.", action: "Create") { name in
            let clean = name.replacingOccurrences(of: "/", with: "-")
            withAnimation(Motion.settle) { pendingFolders.append(NotePaths.join(path, clean)) }
        }
    }
    private func renameFolder(_ folder: String) {
        prompt = NamePrompt(title: "Rename folder", message: nil, action: "Rename", initial: NotePaths.name(folder)) { name in
            let parent = folder.split(separator: "/").dropLast().joined(separator: "/")
            let target = NotePaths.join(parent, name.replacingOccurrences(of: "/", with: "-"))
            Task { await run { _ = try await model.client.work(workspace, path: "knowledge/folders/move", method: "POST", body: scopeBody(["fromPath": .string(folder), "toPath": .string(target)])) } }
        }
    }
    private func deleteFolder(_ folder: String) async {
        await run { _ = try await model.client.work(workspace, path: "knowledge/folders", method: "DELETE", body: scopeBody(["path": .string(folder)])) }
    }
    private func deleteNote(_ note: WorkItem) async {
        await run { _ = try await model.client.work(workspace, path: "knowledge/\(note.id)", method: "DELETE") }
    }
    private func move(_ note: WorkItem, to folder: String) async {
        await run { _ = try await model.client.work(workspace, path: "knowledge/\(note.id)", method: "PATCH", body: .object(["folder": .string(folder)])) }
    }
    private func scopeBody(_ fields: [String: JSONValue]) -> JSONValue {
        var body = fields; body["scopeType"] = .string(scope.type); if let id = scope.id { body["scopeId"] = .string(id) }
        return .object(body)
    }
    private func run(_ action: () async throws -> Void) async {
        busy = true; defer { busy = false }
        do { try await action(); await store.loadKnowledge(model, workspace) }
        catch { model.notice = error.localizedDescription }
    }
}

private struct MovingNote: Identifiable { let note: WorkItem; var id: String { note.id } }

/// "Company › Clients › Harbor Dental": where you are.
struct Breadcrumb: View {
    let parts: [String]
    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 4) {
                ForEach(Array(parts.enumerated()), id: \.offset) { index, part in
                    if index > 0 { Image(systemName: "chevron.right").font(.caption2.weight(.bold)).foregroundStyle(.tertiary) }
                    Text(part).font(.caption.weight(index == parts.count - 1 ? .semibold : .regular))
                        .foregroundStyle(index == parts.count - 1 ? Color.primary : .secondary).lineLimit(1)
                }
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Location: " + parts.joined(separator: ", "))
    }
}

struct FolderRow: View {
    let name: String
    let detail: String
    var tint: Color = .teal
    var locked = false
    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: "folder.fill").font(.title2).foregroundStyle(tint.gradient).frame(width: 34)
                .overlay(alignment: .bottomTrailing) { if locked { Image(systemName: "lock.fill").font(.system(size: 9, weight: .bold)).foregroundStyle(.white).padding(2).background(Circle().fill(Color.secondary)).offset(x: 2, y: 2) } }
            VStack(alignment: .leading, spacing: 1) {
                Text(name).font(.body.weight(.medium)).lineLimit(1)
                Text(detail).font(.caption).foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
    }
}

/// A note in a folder: what it is (its own type and status), what it says, how fresh it is.
struct NoteRow: View {
    let note: WorkItem
    var showPath = false
    var body: some View {
        let look = NoteLook(note)
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: look.symbol).font(.body.weight(.semibold)).foregroundStyle(look.color)
                .frame(width: 34, height: 34).background(look.color.opacity(0.13), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            VStack(alignment: .leading, spacing: 4) {
                Text(note["title"].text).font(.body.weight(.semibold)).lineLimit(2)
                if !note["summary"].text.isEmpty { Text(note["summary"].text).font(.subheadline).foregroundStyle(.secondary).lineLimit(2) }
                NoteMeta(note: note, showPath: showPath)
            }
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .combine)
    }
}

/// The badges that tell notes apart: kind when it is not a plain note, status, tags, path, age.
struct NoteMeta: View {
    let note: WorkItem
    var showPath = false
    var body: some View {
        let look = NoteLook(note)
        let status = note["properties"]["status"].text
        let tags = note["properties"]["tags"].items.map(\.text).filter { $0.lowercased() != "knowledge" }
        HStack(spacing: 6) {
            if let label = look.label { Text(label).font(.caption2.weight(.semibold)).foregroundStyle(look.color).padding(.horizontal, 6).padding(.vertical, 2).background(look.color.opacity(0.12), in: Capsule()) }
            if !status.isEmpty { StatusDot(status: status) }
            if note["inject"].text == "always" { Label("Always on", systemImage: "sparkles").labelStyle(.iconOnly).font(.caption2).foregroundStyle(.teal).accessibilityLabel("Always given to agents") }
            if showPath, !note["path"].text.isEmpty { Label(NotePaths.clean(note["path"].text), systemImage: "folder").font(.caption2).foregroundStyle(.secondary).lineLimit(1) }
            ForEach(tags.prefix(2), id: \.self) { tag in Text("#\(tag)").font(.caption2).foregroundStyle(.secondary) }
            Spacer(minLength: 0)
            if let age = LibraryLook.age(note["updatedAt"].text) { Text(age).font(.caption2).foregroundStyle(.tertiary).fixedSize() }
        }
        .lineLimit(1)
    }
}

private struct StatusDot: View {
    let status: String
    var body: some View {
        let color: Color = ["active", "published", "approved", "live"].contains(status.lowercased()) ? .green : ["draft", "proposed", "review"].contains(status.lowercased()) ? .orange : ["archived", "deprecated"].contains(status.lowercased()) ? .secondary : .blue
        HStack(spacing: 3) { Circle().fill(color).frame(width: 6, height: 6); Text(status.capitalized) }.font(.caption2.weight(.medium)).foregroundStyle(.secondary)
    }
}

/// A note's face comes from its own front matter `type` (sop, playbook, brief…) and
/// only falls back to the vault's resource type; a plain note shows no label at all.
struct NoteLook {
    let label: String?
    let symbol: String
    let color: Color
    init(_ note: WorkItem) {
        let kind = note["properties"]["kind"].text.lowercased()
        let resource = note["type"].text
        switch kind.isEmpty ? resource : kind {
        case "sop", "procedure", "process": (label, symbol, color) = ("SOP", "list.number", .blue)
        case "playbook": (label, symbol, color) = ("Playbook", "book.pages.fill", .pink)
        case "rule", "rules", "business-rules", "policy": (label, symbol, color) = ("Rule", "checkmark.shield.fill", .orange)
        case "brief", "client-brief", "context": (label, symbol, color) = ("Brief", "person.text.rectangle.fill", .purple)
        case "reference", "reference_doc", "doc": (label, symbol, color) = ("Reference", "doc.text.fill", .indigo)
        case "pricing": (label, symbol, color) = ("Pricing", "tag.fill", .green)
        case "template": (label, symbol, color) = ("Template", "doc.on.doc.fill", .cyan)
        case "decision", "adr": (label, symbol, color) = ("Decision", "signpost.right.fill", .brown)
        case "knowledge_base", "knowledge", "knowledge-note", "note", "": (label, symbol, color) = (nil, "doc.text", .teal)
        default: (label, symbol, color) = (kind.isEmpty ? nil : kind.replacingOccurrences(of: "-", with: " ").replacingOccurrences(of: "_", with: " ").capitalized, "doc.text", .teal)
        }
    }
}

struct NoteScreen: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss
    let workspace: Installation
    @ObservedObject var store: LibraryStore
    let note: WorkItem
    @State private var detail: JSONValue?
    @State private var error: String?
    @State private var editing = false
    @State private var moving = false
    @State private var deleting = false
    private var current: WorkItem { detail.map(WorkItem.init) ?? note }
    var body: some View {
        let look = NoteLook(current)
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                VStack(alignment: .leading, spacing: 10) {
                    if !current["path"].text.isEmpty { Breadcrumb(parts: NotePaths.clean(current["path"].text).split(separator: "/").map(String.init)) }
                    Text(current["title"].text).font(.largeTitle.bold()).fontDesign(.rounded).tracking(-0.4).fixedSize(horizontal: false, vertical: true)
                    FlowPills(note: current, look: look)
                }
                Rectangle().fill(Color.primary.opacity(0.08)).frame(height: 1)
                if let error { ErrorRow(error: error) { Task { await load() } } }
                if let text = detail?["body"].text {
                    if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { Text("This note is empty.").foregroundStyle(.secondary) }
                    else { RichTextBlock(text: text, workspace: workspace).transition(.opacity) }
                } else if error == nil {
                    VStack(alignment: .leading, spacing: 10) { ForEach([1.0, 0.92, 0.97, 0.6], id: \.self) { width in SkeletonLine(width: width) } }
                }
            }
            .padding(20)
            .animation(Motion.settle, value: detail != nil)
        }
        .background(Color(.systemGroupedBackground))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                if model.mayWrite, detail != nil { Button { editing = true } label: { Image(systemName: "pencil") }.accessibilityLabel("Edit note") }
                Menu {
                    if let text = detail?["body"].text { ShareLink(item: text, subject: Text(current["title"].text)) { Label("Share", systemImage: "square.and.arrow.up") } }
                    if model.mayWrite {
                        Button { moving = true } label: { Label("Move to…", systemImage: "folder") }
                        Button(role: .destructive) { deleting = true } label: { Label("Delete", systemImage: "trash") }
                    }
                } label: { Image(systemName: "ellipsis.circle") }
            }
        }
        .sheet(isPresented: $editing) {
            NoteEditor(workspace: workspace, store: store, folder: current["path"].text, note: detail.map(WorkItem.init)) { _ in Task { await load() } }
        }
        .sheet(isPresented: $moving) {
            let scope = NoteScope(type: current["scopeType"].text, id: current["scopeId"].text.isEmpty ? nil : current["scopeId"].text, label: "")
            NoteFolderPicker(scope: scope, notes: store.notes.filter(scope.contains), current: current["path"].text) { target in
                Task {
                    do { _ = try await model.client.work(workspace, path: "knowledge/\(note.id)", method: "PATCH", body: .object(["folder": .string(target)])); await load(); await store.loadKnowledge(model, workspace) }
                    catch { model.notice = error.localizedDescription }
                }
            }
        }
        .confirmationDialog("Delete this note?", isPresented: $deleting, titleVisibility: .visible) {
            Button("Delete note", role: .destructive) {
                Task {
                    do { _ = try await model.client.work(workspace, path: "knowledge/\(note.id)", method: "DELETE"); await store.loadKnowledge(model, workspace); dismiss() }
                    catch { model.notice = error.localizedDescription }
                }
            }
        } message: { Text("\"\(current["title"].text)\" will be removed from Knowledge.") }
        .task { await load() }
    }
    private func load() async {
        do { detail = try await model.client.work(workspace, path: "knowledge/\(note.id)")["note"]; error = nil }
        catch is CancellationError {}
        catch { self.error = error.localizedDescription }
    }
}

/// The note's properties as a row of pills under its title.
private struct FlowPills: View {
    let note: WorkItem
    let look: NoteLook
    var body: some View {
        let tags = note["properties"]["tags"].items.map(\.text).filter { $0.lowercased() != "knowledge" }
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                if let label = look.label { pill(label, look.symbol, look.color) }
                if !note["properties"]["status"].text.isEmpty { pill(note["properties"]["status"].text.capitalized, "circle.fill", .orange) }
                switch note["inject"].text {
                case "always": pill("Always given to agents", "sparkles", .teal)
                case "index": pill("Listed for agents", "list.bullet.indent", .indigo)
                default: pill("Agents read on request", "hand.raised", .secondary)
                }
                ForEach(tags, id: \.self) { tag in pill("#\(tag)", nil, .secondary) }
                if let age = LibraryLook.age(note["updatedAt"].text) { pill("Updated \(age)", "clock", .secondary) }
                if note["words"].count > 0 { pill("\(max(1, note["words"].count / 220)) min read", "book", .secondary) }
            }
        }
    }
    private func pill(_ text: String, _ symbol: String?, _ color: Color) -> some View {
        HStack(spacing: 4) {
            if let symbol { Image(systemName: symbol).font(.caption2) }
            Text(text)
        }
        .font(.caption.weight(.medium)).foregroundStyle(color == .secondary ? Color.secondary : color)
        .padding(.horizontal, 9).padding(.vertical, 5)
        .background((color == .secondary ? Color.primary.opacity(0.06) : color.opacity(0.12)), in: Capsule())
    }
}

/// Write or edit a note: a title and Markdown, saved to its folder.
struct NoteEditor: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss
    let workspace: Installation
    @ObservedObject var store: LibraryStore
    let folder: String
    let note: WorkItem?
    let done: (WorkItem?) -> Void
    @State private var title = ""
    @State private var text = ""
    @State private var saving = false
    @State private var error: String?
    @FocusState private var bodyFocused: Bool
    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 0) {
                if !NotePaths.clean(folder).isEmpty {
                    Label(NotePaths.clean(folder), systemImage: "folder").font(.caption).foregroundStyle(.secondary).padding(.horizontal, 20).padding(.top, 8)
                }
                TextField("Title", text: $title, axis: .vertical)
                    .font(.title.bold()).fontDesign(.rounded).padding(.horizontal, 20).padding(.vertical, 12)
                    .submitLabel(.next).onSubmit { bodyFocused = true }
                Divider().padding(.horizontal, 20)
                TextEditor(text: $text)
                    .font(.body.monospaced()).scrollContentBackground(.hidden)
                    .padding(.horizontal, 15).focused($bodyFocused)
                    .overlay(alignment: .topLeading) {
                        if text.isEmpty { Text("Write in Markdown: # headings, - lists, **bold**").font(.body.monospaced()).foregroundStyle(.tertiary).padding(.horizontal, 20).padding(.top, 8).allowsHitTesting(false) }
                    }
                if let error { Text(error).font(.footnote).foregroundStyle(.orange).padding(20) }
            }
            .navigationTitle(note == nil ? "New note" : "Edit note").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    if saving { ProgressView() } else { Button("Save") { Task { await save() } }.bold().disabled(title.trimmingCharacters(in: .whitespaces).isEmpty) }
                }
            }
            .onAppear {
                title = note?["title"].text ?? ""; text = note?["body"].text ?? ""
                if note == nil { bodyFocused = false }
            }
            .interactiveDismissDisabled(saving)
        }
    }
    private func save() async {
        saving = true; defer { saving = false }
        do {
            let result: JSONValue
            if let note {
                result = try await model.client.work(workspace, path: "knowledge/\(note.id)", method: "PATCH", body: .object(["title": .string(title), "body": .string(text)]))
            } else {
                let body = text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "# \(title)\n" : text
                result = try await model.client.work(workspace, path: "knowledge", method: "POST", body: .object(["title": .string(title), "body": .string(body), "folder": .string(NotePaths.clean(folder))]))
            }
            await store.loadKnowledge(model, workspace)
            done(WorkItem(result["resource"])); dismiss()
        } catch { self.error = error.localizedDescription }
    }
}

/// Pick a Knowledge folder in the same place (company, client…) to move a note to.
struct NoteFolderPicker: View {
    @Environment(\.dismiss) private var dismiss
    let scope: NoteScope
    let notes: [WorkItem]
    let current: String
    let choose: (String) -> Void
    @State private var newName = ""
    var body: some View {
        NavigationStack {
            List {
                Section {
                    row("", label: "Top level", depth: 0)
                    ForEach(NotePaths.all(in: notes), id: \.self) { path in row(path, label: NotePaths.name(path), depth: path.split(separator: "/").count) }
                }
                Section {
                    HStack {
                        TextField("New folder at top level", text: $newName)
                        Button("Move") { choose(NotePaths.clean(newName.replacingOccurrences(of: "/", with: "-"))); dismiss() }
                            .disabled(newName.trimmingCharacters(in: .whitespaces).isEmpty)
                    }
                } header: { Text("Or a new folder") }
            }
            .navigationTitle("Move to").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
        }
        .presentationDetents([.medium, .large])
    }
    private func row(_ path: String, label: String, depth: Int) -> some View {
        let here = NotePaths.clean(current) == path
        return Button { choose(path); dismiss() } label: {
            HStack(spacing: 10) {
                Image(systemName: path.isEmpty ? "tray.full.fill" : "folder.fill").foregroundStyle(.teal)
                Text(label).foregroundStyle(here ? Color.secondary : .primary)
                Spacer()
                if here { Text("Current").font(.caption).foregroundStyle(.secondary) }
            }
            .padding(.leading, CGFloat(max(0, depth - 1)) * 18)
        }
        .disabled(here)
    }
}

// MARK: - Storage

private struct UploadJob: Identifiable, Equatable { let id = UUID(); let name: String; var failed: String? }
private struct SharedFile: Identifiable { let id = UUID(); let url: URL }
private struct MovingFile: Identifiable { let file: WorkItem; var id: String { file.id } }

/// One Storage folder, like the Files app: its subfolders, its files, and the
/// actions to add more (upload from Files or Photos, new folder) or reorganise.
struct StorageFolderScreen: View {
    @EnvironmentObject private var model: AppModel
    let workspace: Installation
    @ObservedObject var store: LibraryStore
    let folderID: String?
    let title: String
    @State private var contents: JSONValue?
    @State private var error: String?
    @State private var search = ""
    @State private var results: [WorkItem]?
    @AppStorage("storageLayout") private var layout = "grid"
    @AppStorage("storageSort") private var sort = "date"
    @State private var prompt: NamePrompt?
    @State private var importing = false
    @State private var showPhotos = false
    @State private var photoItems: [PhotosPickerItem] = []
    @State private var uploads: [UploadJob] = []
    @State private var opening: String?
    @State private var previewURL: URL?
    @State private var sharing: SharedFile?
    @State private var deletingFile: WorkItem?
    @State private var deletingFolder: WorkItem?
    @State private var moving: MovingFile?
    @State private var busy = false
    private let columns = [GridItem(.adaptive(minimum: 158), spacing: 12)]

    private var folders: [WorkItem] { contents?["folders"].items.map(WorkItem.init).sorted { $0["name"].text.localizedStandardCompare($1["name"].text) == .orderedAscending } ?? [] }
    private var files: [WorkItem] {
        let items = contents?["artifacts"].items.map(WorkItem.init) ?? []
        switch sort {
        case "name": return items.sorted { displayName($0).localizedStandardCompare(displayName($1)) == .orderedAscending }
        case "size": return items.sorted { $0["sizeBytes"].count > $1["sizeBytes"].count }
        default: return items.sorted { $0["createdAt"].text > $1["createdAt"].text }
        }
    }
    private var ancestors: [String] { contents?["ancestors"].items.map { $0["name"].text } ?? [] }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                if folderID == nil, store.storageLoaded, search.isEmpty { StorageSummary(files: store.files, bytes: store.totalBytes) }
                if folderID != nil { Breadcrumb(parts: ["Storage"] + ancestors + [title]) }
                if let error { ErrorRow(error: error) { Task { await load() } } }
                if !search.isEmpty { searchResults }
                else if contents == nil && error == nil {
                    LazyVGrid(columns: columns, spacing: 12) { ForEach(0..<6, id: \.self) { _ in SkeletonCard(height: 150) } }
                } else {
                    if !folders.isEmpty { folderSection }
                    if !uploads.isEmpty { uploadSection }
                    fileSection
                }
            }
            .padding(.horizontal, 20).padding(.vertical, 8)
            .animation(Motion.settle, value: files.map(\.id) + folders.map(\.id))
            .animation(Motion.settle, value: uploads)
        }
        .background(Color(.systemGroupedBackground))
        .navigationTitle(title)
        .searchable(text: $search, prompt: "Search all files")
        .refreshable { await load(); await store.loadStorage(model, workspace) }
        .task(id: folderID) { await load() }
        .task(id: search) { await runSearch() }
        .toolbar { toolbar }
        .namePrompt($prompt)
        .fileImporter(isPresented: $importing, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            guard let urls = try? result.get() else { return }
            for url in urls.prefix(10) {
                let access = url.startAccessingSecurityScopedResource(); defer { if access { url.stopAccessingSecurityScopedResource() } }
                guard let data = try? Data(contentsOf: url) else { model.notice = "Couldn't read \(url.lastPathComponent)."; continue }
                let mime = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
                upload(data, name: url.lastPathComponent, mime: mime)
            }
        }
        .photosPicker(isPresented: $showPhotos, selection: $photoItems, maxSelectionCount: 10, matching: .any(of: [.images, .videos]))
        .onChange(of: photoItems) { _, items in
            guard !items.isEmpty else { return }
            photoItems = []
            for (index, item) in items.enumerated() {
                Task {
                    guard let data = try? await item.loadTransferable(type: Data.self) else { model.notice = "Couldn't read that photo."; return }
                    let type = item.supportedContentTypes.first ?? .jpeg
                    let ext = type.preferredFilenameExtension ?? "jpg"
                    let stamp = Date().formatted(.dateTime.year().month(.twoDigits).day(.twoDigits).hour(.twoDigits(amPM: .omitted)).minute(.twoDigits))
                    upload(data, name: "Photo \(stamp)\(items.count > 1 ? " \(index + 1)" : "").\(ext)".replacingOccurrences(of: "/", with: "-").replacingOccurrences(of: ":", with: "."), mime: type.preferredMIMEType ?? "image/jpeg")
                }
            }
        }
        .quickLookPreview($previewURL)
        .sheet(item: $sharing) { shared in ActivitySheet(items: [shared.url]).presentationDetents([.medium, .large]) }
        .sheet(item: $moving) { item in
            StorageFolderPicker(workspace: workspace, current: item.file["folderId"].text) { target in Task { await moveFile(item.file, to: target) } }
        }
        .confirmationDialog("Delete this file?", isPresented: Binding(get: { deletingFile != nil }, set: { if !$0 { deletingFile = nil } }), titleVisibility: .visible, presenting: deletingFile) { file in
            Button("Delete file", role: .destructive) { Task { await run { _ = try await model.client.work(workspace, path: "storage/files/\(file.id)", method: "DELETE") } } }
        } message: { file in Text("\"\(displayName(file))\" will be deleted from Storage. This can't be undone.") }
        .confirmationDialog("Delete this folder?", isPresented: Binding(get: { deletingFolder != nil }, set: { if !$0 { deletingFolder = nil } }), titleVisibility: .visible, presenting: deletingFolder) { folder in
            Button("Delete folder and its contents", role: .destructive) { Task { await run { _ = try await model.client.work(workspace, path: "storage/folders/\(folder.id)", method: "DELETE") } } }
        } message: { folder in Text("\"\(folder["name"].text)\" and every file and folder inside it will be deleted.") }
        .disabled(busy)
        .overlay { if busy { ProgressView().controlSize(.large).padding(24).background(.regularMaterial, in: RoundedRectangle(cornerRadius: 18)) } }
        .sensoryFeedback(.success, trigger: uploads.isEmpty)
    }

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        ToolbarItemGroup(placement: .topBarTrailing) {
            Menu {
                Picker("View", selection: $layout) {
                    Label("Icons", systemImage: "square.grid.2x2").tag("grid")
                    Label("List", systemImage: "list.bullet").tag("list")
                }
                Picker("Sort by", selection: $sort) {
                    Label("Date", systemImage: "calendar").tag("date")
                    Label("Name", systemImage: "textformat").tag("name")
                    Label("Size", systemImage: "internaldrive").tag("size")
                }
            } label: { Image(systemName: layout == "grid" ? "square.grid.2x2" : "list.bullet") }.accessibilityLabel("View options")
            if model.mayWrite {
                Menu {
                    Button { importing = true } label: { Label("Upload from Files", systemImage: "folder") }
                    Button { showPhotos = true } label: { Label("Upload photos or videos", systemImage: "photo.on.rectangle") }
                    Divider()
                    Button { newFolder() } label: { Label("New folder", systemImage: "folder.badge.plus") }
                } label: { Image(systemName: "plus") }.accessibilityLabel("Add")
            }
        }
    }

    private var folderSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            SectionLabel(text: "Folders", systemImage: "folder.fill")
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 150), spacing: 12)], spacing: 12) {
                ForEach(folders) { folder in
                    let managed = !["folder", ""].contains(folder["kind"].text)
                    NavigationLink { StorageFolderScreen(workspace: workspace, store: store, folderID: folder.id, title: folder["name"].text) } label: { FolderTile(name: folder["name"].text, managed: managed) }
                        .buttonStyle(QuietCardPress())
                        .contextMenu {
                            if model.mayWrite && !managed {
                                Button { renameFolder(folder) } label: { Label("Rename", systemImage: "pencil") }
                                Button(role: .destructive) { deletingFolder = folder } label: { Label("Delete", systemImage: "trash") }
                            }
                        }
                }
            }
        }
    }

    private var uploadSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            SectionLabel(text: "Uploading", systemImage: "arrow.up.circle.fill", tint: .indigo)
            ForEach(uploads) { job in
                HStack(spacing: 10) {
                    if job.failed == nil { ProgressView() } else { Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange) }
                    VStack(alignment: .leading, spacing: 1) {
                        Text(job.name).font(.subheadline.weight(.medium)).lineLimit(1)
                        if let failed = job.failed { Text(failed).font(.caption).foregroundStyle(.orange).lineLimit(2) }
                    }
                    Spacer()
                    if job.failed != nil { Button { uploads.removeAll { $0.id == job.id } } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary) } }
                }
                .padding(12).background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                .transition(.move(edge: .top).combined(with: .opacity))
            }
        }
    }

    @ViewBuilder private var fileSection: some View {
        if files.isEmpty && folders.isEmpty && uploads.isEmpty {
            VStack(spacing: 12) {
                Image(systemName: "tray").font(.system(size: 40)).foregroundStyle(.tertiary)
                Text(folderID == nil ? "Nothing stored yet" : "This folder is empty").font(.headline)
                Text("Files your agents create land here. You can add your own too.").font(.subheadline).foregroundStyle(.secondary).multilineTextAlignment(.center)
                if model.mayWrite {
                    HStack(spacing: 10) {
                        Button { importing = true } label: { Label("Upload", systemImage: "arrow.up.doc") }.buttonStyle(.borderedProminent)
                        Button { newFolder() } label: { Label("New folder", systemImage: "folder.badge.plus") }.buttonStyle(.bordered)
                    }.padding(.top, 4)
                }
            }
            .frame(maxWidth: .infinity).padding(.vertical, 40)
        } else if !files.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                SectionLabel(text: "\(files.count) \(files.count == 1 ? "file" : "files")", systemImage: "doc.fill")
                fileCollection(files)
            }
        }
    }

    @ViewBuilder private var searchResults: some View {
        if let results {
            if results.isEmpty { ContentUnavailableView.search(text: search) }
            else {
                SectionLabel(text: "\(results.count) found in Storage", systemImage: "magnifyingglass")
                fileCollection(results, showFolder: true)
            }
        } else { ProgressView().frame(maxWidth: .infinity).padding(.vertical, 30) }
    }

    @ViewBuilder private func fileCollection(_ items: [WorkItem], showFolder: Bool = false) -> some View {
        if layout == "list" {
            VStack(spacing: 0) {
                ForEach(Array(items.enumerated()), id: \.element.id) { index, file in
                    Button { Task { await open(file) } } label: { FileRow(file: file, agent: agent(file), opening: opening == file.id, showFolder: showFolder) }
                        .buttonStyle(.plain).contextMenu { fileMenu(file) }
                    if index < items.count - 1 { Divider().padding(.leading, 62) }
                }
            }
            .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        } else {
            LazyVGrid(columns: columns, spacing: 12) {
                ForEach(items) { file in
                    Button { Task { await open(file) } } label: { FileTile(file: file, agent: agent(file), opening: opening == file.id) }
                        .buttonStyle(QuietCardPress()).contextMenu { fileMenu(file) }
                        .transition(.opacity.combined(with: .scale(scale: 0.96)))
                }
            }
        }
    }

    @ViewBuilder private func fileMenu(_ file: WorkItem) -> some View {
        Button { Task { await open(file) } } label: { Label("Open", systemImage: "eye") }
        Button { Task { await share(file) } } label: { Label("Share…", systemImage: "square.and.arrow.up") }
        if model.mayWrite {
            Button { renameFile(file) } label: { Label("Rename", systemImage: "pencil") }
            Button { moving = MovingFile(file: file) } label: { Label("Move to…", systemImage: "folder") }
            Divider()
            Button(role: .destructive) { deletingFile = file } label: { Label("Delete", systemImage: "trash") }
        }
    }

    private func agent(_ file: WorkItem) -> Agent? { model.snapshots[workspace.id]?.agents.first { $0.id == file["agentId"].text } }
    private func displayName(_ file: WorkItem) -> String { file["title"].text.isEmpty ? LibraryLook.fileName(file) : file["title"].text }

    private func load() async {
        do {
            var query: [String: String] = ["limit": "500"]
            if let folderID { query["folderId"] = folderID }
            let result = try await model.client.work(workspace, path: "storage/folder", query: query)
            withAnimation(Motion.settle) { contents = result; error = nil }
        } catch is CancellationError {}
        catch {
            if let failure = error as? MobileFailure, case .server(404, let message) = failure, message == "Unsupported mobile operation" { self.error = "Update this instance to browse Storage folders on iPhone." }
            else { self.error = error.localizedDescription }
        }
    }
    private func runSearch() async {
        let query = search.trimmingCharacters(in: .whitespaces)
        guard !query.isEmpty else { results = nil; return }
        try? await Task.sleep(for: .milliseconds(300))
        guard !Task.isCancelled else { return }
        results = nil
        do { results = try await model.client.work(workspace, path: "storage", query: ["search": query, "limit": "200"])["artifacts"].items.map(WorkItem.init) }
        catch is CancellationError {}
        catch { results = []; self.error = error.localizedDescription }
    }
    private func open(_ file: WorkItem) async {
        withAnimation(Motion.snap) { opening = file.id }
        defer { withAnimation(Motion.snap) { opening = nil } }
        do { previewURL = try await model.client.download(workspace, id: file.id, name: LibraryLook.fileName(file)) }
        catch is CancellationError {}
        catch { model.notice = error.localizedDescription }
    }
    private func share(_ file: WorkItem) async {
        withAnimation(Motion.snap) { opening = file.id }
        defer { withAnimation(Motion.snap) { opening = nil } }
        do { sharing = SharedFile(url: try await model.client.download(workspace, id: file.id, name: LibraryLook.fileName(file))) }
        catch { model.notice = error.localizedDescription }
    }
    private func upload(_ data: Data, name: String, mime: String) {
        let job = UploadJob(name: name)
        withAnimation(Motion.settle) { uploads.append(job) }
        Task {
            do {
                var fields = ["kind": "file"]
                if let folderID { fields["folderId"] = folderID }
                _ = try await model.client.upload(workspace, data: data, name: name, mime: mime, commandID: UUID(), path: "storage/upload", fields: fields)
                withAnimation(Motion.settle) { uploads.removeAll { $0.id == job.id } }
                await load(); await store.loadStorage(model, workspace)
            } catch {
                withAnimation(Motion.settle) { if let index = uploads.firstIndex(where: { $0.id == job.id }) { uploads[index].failed = error.localizedDescription } }
            }
        }
    }
    private func newFolder() {
        prompt = NamePrompt(title: "New folder", message: nil, action: "Create") { name in
            Task {
                var body: [String: JSONValue] = ["name": .string(name)]
                if let folderID { body["parentFolderId"] = .string(folderID) }
                await run { _ = try await model.client.work(workspace, path: "storage/folders", method: "POST", body: .object(body)) }
            }
        }
    }
    private func renameFolder(_ folder: WorkItem) {
        prompt = NamePrompt(title: "Rename folder", message: nil, action: "Rename", initial: folder["name"].text) { name in
            Task { await run { _ = try await model.client.work(workspace, path: "storage/folders/\(folder.id)", method: "PATCH", body: .object(["name": .string(name)])) } }
        }
    }
    private func renameFile(_ file: WorkItem) {
        prompt = NamePrompt(title: "Rename file", message: nil, action: "Rename", initial: LibraryLook.fileName(file)) { name in
            var body: [String: JSONValue] = ["name": .string(name)]
            body["folderId"] = file["folderId"].text.isEmpty ? .null : .string(file["folderId"].text)
            Task { await run { _ = try await model.client.work(workspace, path: "storage/files/\(file.id)/move", method: "PATCH", body: .object(body)) } }
        }
    }
    private func moveFile(_ file: WorkItem, to target: String?) async {
        await run { _ = try await model.client.work(workspace, path: "storage/files/\(file.id)/move", method: "PATCH", body: .object(["folderId": target.map(JSONValue.string) ?? .null])) }
    }
    private func run(_ action: () async throws -> Void) async {
        busy = true; defer { busy = false }
        do { try await action(); await load(); await store.loadStorage(model, workspace) }
        catch { model.notice = error.localizedDescription }
    }
}

private struct FolderTile: View {
    let name: String
    let managed: Bool
    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: managed ? "folder.fill.badge.gearshape" : "folder.fill")
                .font(.system(size: 26)).foregroundStyle(Color.indigo.gradient)
                .frame(width: 44, height: 44).background(Color.indigo.opacity(0.12), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            Text(name).font(.subheadline.weight(.semibold)).foregroundStyle(.primary).multilineTextAlignment(.leading).lineLimit(2)
            Spacer(minLength: 0)
        }
        .padding(12)
        .frame(maxWidth: .infinity, minHeight: 68, alignment: .leading)
        .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(Color.primary.opacity(0.06), lineWidth: 0.5))
        .contentShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
        .accessibilityElement(children: .combine)
        .accessibilityHint(managed ? "Folder managed by EmperorClaw" : "Folder")
    }
}

private struct FileRow: View {
    let file: WorkItem
    let agent: Agent?
    let opening: Bool
    var showFolder = false
    var body: some View {
        let look = LibraryLook.file(file)
        HStack(spacing: 12) {
            ZStack {
                LibraryGlyph(symbol: look.symbol, color: look.color, size: 38).opacity(opening ? 0.35 : 1)
                if opening { ProgressView() }
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(file["title"].text.isEmpty ? LibraryLook.fileName(file) : file["title"].text).font(.subheadline.weight(.semibold)).foregroundStyle(.primary).lineLimit(1)
                Text([look.label, file["sizeBytes"].count > 0 ? LibraryLook.bytes(file["sizeBytes"].count) : nil, LibraryLook.age(file["createdAt"].text), showFolder ? folderOf(file) : nil].compactMap { $0 }.joined(separator: " · "))
                    .font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            Spacer(minLength: 4)
            if file["isCanonical"].flag { Image(systemName: "checkmark.seal.fill").foregroundStyle(.teal).font(.footnote) }
            if let agent { AgentMonogram(agent: agent, size: 22) }
        }
        .padding(.horizontal, 12).padding(.vertical, 10)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
    private func folderOf(_ file: WorkItem) -> String? {
        let parts = file["path"].text.split(separator: "/").dropLast()
        return parts.last.map(String.init)
    }
}

/// Choose a Storage folder: browse down, then "Move here".
private struct StorageFolderPicker: View {
    let workspace: Installation
    let current: String
    let choose: (String?) -> Void
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        NavigationStack {
            StoragePickerLevel(workspace: workspace, folderID: nil, title: "Storage", current: current) { target in choose(target); dismiss() }
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
        }
        .presentationDetents([.medium, .large])
    }
}

private struct StoragePickerLevel: View {
    @EnvironmentObject private var model: AppModel
    let workspace: Installation
    let folderID: String?
    let title: String
    let current: String
    let choose: (String?) -> Void
    @State private var folders: [WorkItem]?
    var body: some View {
        List {
            if let folders {
                if folders.isEmpty { Text("No folders inside").foregroundStyle(.secondary) }
                ForEach(folders) { folder in
                    NavigationLink { StoragePickerLevel(workspace: workspace, folderID: folder.id, title: folder["name"].text, current: current, choose: choose) } label: {
                        FolderRow(name: folder["name"].text, detail: folder.id == current ? "Current folder" : " ", tint: .indigo)
                    }
                }
            } else { ProgressView().frame(maxWidth: .infinity) }
        }
        .navigationTitle(title).navigationBarTitleDisplayMode(.inline)
        .safeAreaInset(edge: .bottom) {
            Button { choose(folderID) } label: { Text(folderID == (current.isEmpty ? nil : current) ? "Already here" : "Move here").bold().frame(maxWidth: .infinity) }
                .buttonStyle(.borderedProminent).controlSize(.large).padding()
                .disabled(folderID == (current.isEmpty ? nil : current))
                .background(.bar)
        }
        .task {
            var query: [String: String] = ["limit": "1"]
            if let folderID { query["folderId"] = folderID }
            folders = (try? await model.client.work(workspace, path: "storage/folder", query: query))?["folders"].items.map(WorkItem.init) ?? []
        }
    }
}

// MARK: - Look

enum LibraryLook {
    static func note(_ type: String) -> (label: String, symbol: String, color: Color) {
        switch type {
        case "knowledge_base", "knowledge": return ("Knowledge", "book.closed.fill", .teal)
        case "business-rules", "rules", "rule": return ("Rule", "checkmark.shield.fill", .orange)
        case "reference_doc", "reference": return ("Reference", "doc.text.fill", .indigo)
        case "pricing": return ("Pricing", "tag.fill", .green)
        case "context": return ("Context", "text.alignleft", .purple)
        case "playbook": return ("Playbook", "list.bullet.rectangle.fill", .pink)
        default: return (type.replacingOccurrences(of: "_", with: " ").replacingOccurrences(of: "-", with: " ").capitalized, "doc.fill", .gray)
        }
    }
    static func file(_ item: WorkItem) -> (label: String, symbol: String, color: Color) {
        let type = item["contentType"].text.lowercased()
        let ext = fileExtension(item)
        if type.contains("pdf") || ext == "pdf" { return ("PDF", "doc.richtext.fill", .red) }
        if type.hasPrefix("image/") || ["png", "jpg", "jpeg", "gif", "webp", "heic", "svg"].contains(ext) { return (ext.isEmpty ? "Image" : ext.uppercased(), "photo.fill", .pink) }
        if type.hasPrefix("audio/") || ["mp3", "m4a", "wav", "ogg"].contains(ext) { return ("Audio", "waveform", .orange) }
        if type.hasPrefix("video/") || ["mp4", "mov", "webm"].contains(ext) { return ("Video", "film.fill", .purple) }
        if type.contains("csv") || type.contains("spreadsheet") || type.contains("excel") || ["csv", "xlsx", "xls", "numbers"].contains(ext) { return (ext.isEmpty ? "Sheet" : ext.uppercased(), "tablecells.fill", .green) }
        if type.contains("presentation") || ["pptx", "key"].contains(ext) { return ("Slides", "rectangle.on.rectangle.angled.fill", .orange) }
        if type.contains("zip") || ["zip", "tar", "gz"].contains(ext) { return ("Archive", "archivebox.fill", .brown) }
        if type.contains("json") || type.contains("javascript") || type.contains("x-") || ["json", "js", "ts", "py", "sh", "swift", "html", "css", "sql", "yaml", "yml"].contains(ext) { return (ext.isEmpty ? "Code" : ext.uppercased(), "chevron.left.forwardslash.chevron.right", .blue) }
        if type.contains("markdown") || type.hasPrefix("text/") || ["md", "txt"].contains(ext) { return (ext.isEmpty ? "Text" : ext.uppercased(), "doc.plaintext.fill", .indigo) }
        if type.contains("word") || ["doc", "docx", "pages"].contains(ext) { return ("Doc", "doc.text.fill", .blue) }
        return (ext.isEmpty ? "File" : ext.uppercased(), "doc.fill", .gray)
    }
    static func fileExtension(_ item: WorkItem) -> String {
        for candidate in [item["path"].text, item["title"].text] {
            let ext = URL(fileURLWithPath: candidate).pathExtension.lowercased()
            if !ext.isEmpty, ext.count <= 5 { return ext }
        }
        return ""
    }
    static func fileName(_ item: WorkItem) -> String {
        let fromPath = URL(fileURLWithPath: item["path"].text).lastPathComponent
        if !URL(fileURLWithPath: fromPath).pathExtension.isEmpty { return fromPath }
        let title = item["title"].text.isEmpty ? "File" : item["title"].text
        return title
    }
    static func date(_ text: String) -> Date? { ISO8601DateFormatter.fractional.date(from: text) ?? ISO8601DateFormatter().date(from: text) }
    static func age(_ text: String) -> String? {
        guard let date = date(text) else { return nil }
        let formatter = RelativeDateTimeFormatter(); formatter.unitsStyle = .short
        return formatter.localizedString(for: date, relativeTo: .now)
    }
    static func bytes(_ count: Int) -> String { ByteCountFormatter.string(fromByteCount: Int64(count), countStyle: .file) }
}

/// A rounded square with a soft gradient and a symbol: the face of a note or file.
struct LibraryGlyph: View {
    let symbol: String
    let color: Color
    var size: CGFloat = 40
    var body: some View {
        Image(systemName: symbol)
            .font(.system(size: size * 0.42, weight: .semibold))
            .foregroundStyle(.white)
            .frame(width: size, height: size)
            .background(LinearGradient(colors: [color.opacity(0.95), color.opacity(0.7)], startPoint: .topLeading, endPoint: .bottomTrailing),
                        in: RoundedRectangle(cornerRadius: size * 0.3, style: .continuous))
            .shadow(color: color.opacity(0.35), radius: size * 0.18, y: size * 0.08)
            .accessibilityHidden(true)
    }
}


private struct ShelfTile: View {
    let title: String
    let symbol: String
    let tint: Color
    let value: Int?
    let unit: String
    let detail: String?
    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                LibraryGlyph(symbol: symbol, color: tint, size: 38)
                Spacer()
                Image(systemName: "arrow.up.right").font(.caption.weight(.bold)).foregroundStyle(.tertiary)
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.headline).fontDesign(.rounded).foregroundStyle(.primary)
                HStack(alignment: .firstTextBaseline, spacing: 4) {
                    if let value {
                        Text("\(value)").font(.title2.weight(.bold)).fontDesign(.rounded).monospacedDigit()
                            .contentTransition(.numericText(value: Double(value)))
                    } else {
                        RoundedRectangle(cornerRadius: 5).fill(Color.primary.opacity(0.08)).frame(width: 40, height: 22)
                    }
                    Text(unit).font(.caption).foregroundStyle(.secondary)
                }
                .foregroundStyle(.primary)
                Text(detail ?? " ").font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background {
            RoundedRectangle(cornerRadius: 24, style: .continuous).fill(Color(.secondarySystemGroupedBackground))
                .overlay(RoundedRectangle(cornerRadius: 24, style: .continuous)
                    .fill(LinearGradient(colors: [tint.opacity(0.16), .clear], startPoint: .topLeading, endPoint: .center)))
        }
        .overlay(RoundedRectangle(cornerRadius: 24, style: .continuous).strokeBorder(Color.primary.opacity(0.06), lineWidth: 0.5))
        .shadow(color: .black.opacity(0.03), radius: 10, y: 4)
        .contentShape(RoundedRectangle(cornerRadius: 24, style: .continuous))
        .accessibilityElement(children: .combine)
    }
}


private struct StorageSummary: View {
    let files: [WorkItem]
    let bytes: Int
    var body: some View {
        let deliverables = files.filter { $0["artifactClass"].text == "deliverable" }.count
        let week = files.filter { (LibraryLook.date($0["createdAt"].text) ?? .distantPast) > Date().addingTimeInterval(-7 * 86_400) }.count
        HStack(spacing: 0) {
            stat("\(files.count)", "files", "doc.on.doc.fill", .indigo)
            divider
            stat(LibraryLook.bytes(bytes), "stored", "externaldrive.fill", .teal)
            divider
            stat("\(week)", "this week", "sparkles", .orange)
            if deliverables > 0 { divider; stat("\(deliverables)", "deliverables", "shippingbox.fill", .green) }
        }
        .padding(.vertical, 14)
        .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 22, style: .continuous).strokeBorder(Color.primary.opacity(0.06), lineWidth: 0.5))
    }
    private var divider: some View { Rectangle().fill(Color.primary.opacity(0.08)).frame(width: 1, height: 34) }
    private func stat(_ value: String, _ label: String, _ symbol: String, _ color: Color) -> some View {
        VStack(spacing: 4) {
            Image(systemName: symbol).font(.caption).foregroundStyle(color)
            Text(value).font(.headline).fontDesign(.rounded).monospacedDigit().lineLimit(1).minimumScaleFactor(0.7)
            Text(label).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
        }
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .combine)
    }
}


private struct FileTile: View {
    let file: WorkItem
    let agent: Agent?
    let opening: Bool
    var body: some View {
        let look = LibraryLook.file(file)
        VStack(alignment: .leading, spacing: 0) {
            ZStack {
                LinearGradient(colors: [look.color.opacity(0.22), look.color.opacity(0.08)], startPoint: .topLeading, endPoint: .bottomTrailing)
                Image(systemName: look.symbol).font(.system(size: 34, weight: .semibold)).foregroundStyle(look.color.gradient)
                    .scaleEffect(opening ? 0.85 : 1).opacity(opening ? 0.4 : 1)
                if opening { ProgressView().controlSize(.regular) }
            }
            .frame(height: 92)
            .overlay(alignment: .topLeading) {
                Text(look.label).font(.caption2.weight(.bold)).foregroundStyle(look.color)
                    .padding(.horizontal, 7).padding(.vertical, 3).background(.thinMaterial, in: Capsule()).padding(8)
            }
            .overlay(alignment: .topTrailing) {
                if file["isCanonical"].flag {
                    Image(systemName: "checkmark.seal.fill").font(.footnote).foregroundStyle(.teal).padding(8).accessibilityLabel("Canonical")
                }
            }
            VStack(alignment: .leading, spacing: 6) {
                Text(file["title"].text.isEmpty ? LibraryLook.fileName(file) : file["title"].text)
                    .font(.subheadline.weight(.semibold)).foregroundStyle(.primary).multilineTextAlignment(.leading).lineLimit(2)
                    .frame(maxWidth: .infinity, minHeight: 38, alignment: .topLeading)
                HStack(spacing: 6) {
                    if let agent { AgentMonogram(agent: agent, size: 18) }
                    Text([file["sizeBytes"].count > 0 ? LibraryLook.bytes(file["sizeBytes"].count) : nil, LibraryLook.age(file["createdAt"].text)].compactMap { $0 }.joined(separator: " · "))
                        .font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                }
            }
            .padding(12)
        }
        .background(Color(.secondarySystemGroupedBackground))
        .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 20, style: .continuous).strokeBorder(Color.primary.opacity(0.06), lineWidth: 0.5))
        .shadow(color: .black.opacity(0.03), radius: 8, y: 3)
        .contentShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
        .accessibilityElement(children: .combine)
        .accessibilityHint("Opens a preview")
    }
}


// MARK: - Loading placeholders

private struct SkeletonCard: View {
    var height: CGFloat = 120
    @State private var glow = false
    var body: some View {
        RoundedRectangle(cornerRadius: 22, style: .continuous).fill(Color(.secondarySystemGroupedBackground))
            .frame(height: height)
            .overlay(RoundedRectangle(cornerRadius: 22, style: .continuous).fill(Color.primary.opacity(glow ? 0.05 : 0.0)))
            .onAppear { withAnimation(.easeInOut(duration: 0.9).repeatForever()) { glow = true } }
            .accessibilityHidden(true)
    }
}

private struct SkeletonLine: View {
    let width: Double
    var body: some View {
        GeometryReader { proxy in
            RoundedRectangle(cornerRadius: 5).fill(Color.primary.opacity(0.08)).frame(width: proxy.size.width * width, height: 14)
        }.frame(height: 14).accessibilityHidden(true)
    }
}
