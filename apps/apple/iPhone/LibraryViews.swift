import SwiftUI
import EmperorCore

// MARK: - Data

/// Knowledge and Storage for one company, loaded once and shared by the Home
/// shelf and both screens, so opening either is instant and refreshes quietly.
@MainActor
final class LibraryStore: ObservableObject {
    @Published var notes: [WorkItem] = []
    @Published var folders: [WorkItem] = []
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
                notes = result["notes"].items.map(WorkItem.init); folders = result["folders"].items.map(WorkItem.init)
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

/// Horizontal filter capsules shared by both screens.
struct LibraryChips: View {
    let options: [(id: String, label: String, count: Int?)]
    @Binding var selection: String
    var tint: Color = .teal
    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(options, id: \.id) { option in
                    let on = selection == option.id
                    Button { withAnimation(Motion.snap) { selection = option.id } } label: {
                        HStack(spacing: 5) {
                            Text(option.label).lineLimit(1)
                            if let count = option.count { Text("\(count)").monospacedDigit().opacity(on ? 0.85 : 0.5) }
                        }
                        .font(.subheadline.weight(.semibold))
                        .padding(.horizontal, 14).padding(.vertical, 8)
                        .foregroundStyle(on ? Color.white : .primary)
                        .background(on ? AnyShapeStyle(tint.gradient) : AnyShapeStyle(Color(.secondarySystemGroupedBackground)), in: Capsule())
                        .overlay(Capsule().strokeBorder(Color.primary.opacity(on ? 0 : 0.07)))
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(on ? .isSelected : [])
                }
            }
            .padding(.horizontal, 20).padding(.vertical, 2)
        }
        .sensoryFeedback(.selection, trigger: selection)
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
                        NavigationLink { KnowledgeScreen(workspace: workspace, store: store) } label: {
                            ShelfTile(title: "Knowledge", symbol: "brain.head.profile", tint: .teal,
                                      value: store.knowledgeLoaded ? store.notes.count : nil, unit: "notes",
                                      detail: store.notes.first.map { $0["title"].text })
                        }
                        NavigationLink { StorageScreen(workspace: workspace, store: store) } label: {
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

// MARK: - Knowledge

struct KnowledgeScreen: View {
    @EnvironmentObject private var model: AppModel
    let workspace: Installation
    @ObservedObject var store: LibraryStore
    @State private var search = ""
    @State private var folder = "all"
    private var shown: [WorkItem] {
        store.notes.filter { note in
            (folder == "all" || note["path"].text == folder || note["path"].text.hasPrefix(folder + "/"))
            && (search.isEmpty || [note["title"].text, note["summary"].text, note["path"].text].contains { $0.localizedCaseInsensitiveContains(search) })
        }
    }
    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 14, pinnedViews: []) {
                if !store.folders.isEmpty {
                    LibraryChips(options: [("all", "All", store.notes.count)] + store.folders.map { ($0["name"].text, $0["name"].text, $0["count"].count) }, selection: $folder, tint: .teal)
                        .padding(.horizontal, -20)
                }
                if let error = store.error, store.notes.isEmpty { ErrorRow(error: error) { Task { await store.loadKnowledge(model, workspace) } } }
                if !store.knowledgeLoaded { ForEach(0..<4, id: \.self) { _ in SkeletonCard() } }
                else if shown.isEmpty {
                    if search.isEmpty { ContentUnavailableView("No notes yet", systemImage: "brain.head.profile", description: Text("Notes, rules and references your agents learn from will appear here.")) }
                    else { ContentUnavailableView.search(text: search) }
                }
                ForEach(shown) { note in
                    NavigationLink { NoteScreen(workspace: workspace, note: note) } label: { NoteCard(note: note) }
                        .buttonStyle(QuietCardPress())
                        .transition(.opacity.combined(with: .scale(scale: 0.98)))
                }
            }
            .padding(.horizontal, 20).padding(.vertical, 8)
            .animation(Motion.settle, value: shown.map(\.id))
        }
        .background(Color(.systemGroupedBackground))
        .navigationTitle("Knowledge")
        .searchable(text: $search, prompt: "Search notes")
        .refreshable { await store.loadKnowledge(model, workspace) }
        .task { if !store.knowledgeLoaded { await store.loadKnowledge(model, workspace) } }
    }
}

private struct NoteCard: View {
    let note: WorkItem
    var body: some View {
        let look = LibraryLook.note(note["type"].text)
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
                LibraryGlyph(symbol: look.symbol, color: look.color, size: 32)
                VStack(alignment: .leading, spacing: 1) {
                    Text(look.label).font(.caption.weight(.semibold).smallCaps()).tracking(0.4).foregroundStyle(look.color)
                    if !note["path"].text.isEmpty {
                        Label(note["path"].text, systemImage: "folder").font(.caption2).foregroundStyle(.secondary).lineLimit(1).labelStyle(.titleAndIcon)
                    }
                }
                Spacer(minLength: 4)
                InjectBadge(inject: note["inject"].text)
            }
            Text(note["title"].text).font(.headline).fontDesign(.rounded).foregroundStyle(.primary).multilineTextAlignment(.leading).lineLimit(2)
            if !note["summary"].text.isEmpty {
                Text(note["summary"].text).font(.subheadline).foregroundStyle(.secondary).multilineTextAlignment(.leading).lineLimit(3)
            }
            HStack(spacing: 6) {
                if let age = LibraryLook.age(note["updatedAt"].text) { Text("Updated \(age)") }
                if note["words"].count > 0 { Text("·"); Text("\(max(1, note["words"].count / 220)) min read") }
            }
            .font(.caption).foregroundStyle(.tertiary)
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 22, style: .continuous).strokeBorder(Color.primary.opacity(0.06), lineWidth: 0.5))
        .contentShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
        .accessibilityElement(children: .combine)
    }
}

/// How the note reaches agents: always in context, listed in the index, or only when asked.
private struct InjectBadge: View {
    let inject: String
    var body: some View {
        switch inject {
        case "always": badge("Always on", "sparkles", .teal)
        case "index": badge("Indexed", "list.bullet.indent", .indigo)
        default: EmptyView()
        }
    }
    private func badge(_ text: String, _ symbol: String, _ color: Color) -> some View {
        Label(text, systemImage: symbol).font(.caption2.weight(.semibold)).foregroundStyle(color)
            .padding(.horizontal, 8).padding(.vertical, 4).background(color.opacity(0.12), in: Capsule())
    }
}

struct NoteScreen: View {
    @EnvironmentObject private var model: AppModel
    let workspace: Installation
    let note: WorkItem
    @State private var body_: String?
    @State private var error: String?
    var body: some View {
        let look = LibraryLook.note(note["type"].text)
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                VStack(alignment: .leading, spacing: 12) {
                    HStack(spacing: 8) {
                        LibraryGlyph(symbol: look.symbol, color: look.color, size: 44)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(look.label).font(.caption.weight(.semibold).smallCaps()).tracking(0.4).foregroundStyle(look.color)
                            if !note["path"].text.isEmpty {
                                Text(note["path"].text.split(separator: "/").joined(separator: "  ›  ")).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                            }
                        }
                        Spacer()
                        InjectBadge(inject: note["inject"].text)
                    }
                    Text(note["title"].text).font(.largeTitle.bold()).fontDesign(.rounded).tracking(-0.4).fixedSize(horizontal: false, vertical: true)
                    HStack(spacing: 6) {
                        if let age = LibraryLook.age(note["updatedAt"].text) { Label("Updated \(age)", systemImage: "clock") }
                        if note["words"].count > 0 { Text("·"); Text("\(max(1, note["words"].count / 220)) min read") }
                    }.font(.footnote).foregroundStyle(.secondary)
                }
                Rectangle().fill(Color.primary.opacity(0.08)).frame(height: 1)
                if let error { ErrorRow(error: error) { Task { await load() } } }
                if let text = body_ {
                    if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { Text("This note is empty.").foregroundStyle(.secondary) }
                    else { RichTextBlock(text: text, workspace: workspace).transition(.opacity) }
                } else if error == nil {
                    VStack(alignment: .leading, spacing: 10) { ForEach([1.0, 0.92, 0.97, 0.6], id: \.self) { width in SkeletonLine(width: width) } }
                }
            }
            .padding(20)
            .animation(Motion.settle, value: body_ != nil)
        }
        .background(Color(.systemGroupedBackground))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { if let text = body_, !text.isEmpty { ToolbarItem(placement: .topBarTrailing) { ShareLink(item: text, subject: Text(note["title"].text)) } } }
        .task { await load() }
    }
    private func load() async {
        do { body_ = try await model.client.work(workspace, path: "knowledge/\(note.id)")["note"]["body"].text; error = nil }
        catch is CancellationError {}
        catch { self.error = error.localizedDescription }
    }
}

// MARK: - Storage

struct StorageScreen: View {
    @EnvironmentObject private var model: AppModel
    let workspace: Installation
    @ObservedObject var store: LibraryStore
    @State private var search = ""
    @State private var filter = "all"
    @State private var opening: String?
    @State private var previewURL: URL?
    @State private var error: String?
    private let columns = [GridItem(.adaptive(minimum: 158), spacing: 12)]
    private var filters: [(id: String, label: String, count: Int?)] {
        var counts: [String: Int] = [:]
        for file in store.files { counts[file["kind"].text.isEmpty ? "file" : file["kind"].text, default: 0] += 1 }
        let deliverables = store.files.filter { $0["artifactClass"].text == "deliverable" }.count
        var options: [(id: String, label: String, count: Int?)] = [("all", "All", store.files.count)]
        if deliverables > 0 { options.append(("class:deliverable", "Deliverables", deliverables)) }
        options += counts.sorted { $0.value > $1.value }.prefix(6).map { (id: "kind:\($0.key)", label: $0.key.replacingOccurrences(of: "-", with: " ").capitalized + "s", count: Optional($0.value)) }
        return options
    }
    private var shown: [WorkItem] {
        store.files.filter { file in
            let passes: Bool
            if filter == "all" { passes = true }
            else if filter.hasPrefix("class:") { passes = file["artifactClass"].text == filter.dropFirst(6) }
            else { passes = (file["kind"].text.isEmpty ? "file" : file["kind"].text) == filter.dropFirst(5) }
            return passes && (search.isEmpty || [file["title"].text, file["path"].text, file["previewText"].text, file["customerName"].text].contains { $0.localizedCaseInsensitiveContains(search) })
        }
    }
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if store.storageLoaded { StorageSummary(files: store.files, bytes: store.totalBytes) }
                if !store.files.isEmpty { LibraryChips(options: filters, selection: $filter, tint: .indigo).padding(.horizontal, -20) }
                if let message = error ?? (store.files.isEmpty ? store.error : nil) { ErrorRow(error: message) { error = nil; Task { await store.loadStorage(model, workspace) } } }
                if !store.storageLoaded {
                    LazyVGrid(columns: columns, spacing: 12) { ForEach(0..<6, id: \.self) { _ in SkeletonCard(height: 190) } }
                } else if shown.isEmpty {
                    if search.isEmpty { ContentUnavailableView("Nothing stored yet", systemImage: "externaldrive", description: Text("Reports, deliverables and files your agents create will appear here.")) }
                    else { ContentUnavailableView.search(text: search) }
                } else {
                    LazyVGrid(columns: columns, spacing: 12) {
                        ForEach(shown) { file in
                            Button { Task { await open(file) } } label: {
                                FileTile(file: file, agent: model.snapshots[workspace.id]?.agents.first { $0.id == file["agentId"].text }, opening: opening == file.id)
                            }
                            .buttonStyle(QuietCardPress())
                            .disabled(opening != nil)
                            .transition(.opacity.combined(with: .scale(scale: 0.96)))
                        }
                    }
                    .animation(Motion.settle, value: shown.map(\.id))
                }
            }
            .padding(.horizontal, 20).padding(.vertical, 8)
        }
        .background(Color(.systemGroupedBackground))
        .navigationTitle("Storage")
        .searchable(text: $search, prompt: "Search files")
        .refreshable { await store.loadStorage(model, workspace) }
        .task { if !store.storageLoaded { await store.loadStorage(model, workspace) } }
        .quickLookPreview($previewURL)
        .sensoryFeedback(.impact(weight: .light), trigger: previewURL)
    }
    private func open(_ file: WorkItem) async {
        withAnimation(Motion.snap) { opening = file.id }
        defer { withAnimation(Motion.snap) { opening = nil } }
        do { previewURL = try await model.client.download(workspace, id: file.id, name: LibraryLook.fileName(file)) }
        catch is CancellationError {}
        catch { self.error = error.localizedDescription }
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
