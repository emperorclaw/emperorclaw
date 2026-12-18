import SwiftUI
import QuickLook
import EmperorCore

// Collections (typed records) on iPhone: the company's own lists such as
// Deals and Contacts. Browse a collection, open a record, move it to another
// stage and log a note. Building collections stays on the web and with agents.

private extension JSONValue {
    var double: Double? { if case .number(let v) = self, v.isFinite { return v }; return nil }
    var isEmptyValue: Bool {
        switch self {
        case .null: return true
        case .string(let v): return v.isEmpty
        case .array(let v): return v.isEmpty
        default: return false
        }
    }
}

/// How a field's value reads, by type. Mirrors the web's FieldValue.
enum RecordText {
    static func value(_ field: JSONValue, _ value: JSONValue, labels: JSONValue) -> String {
        if value.isEmptyValue { return "—" }
        let options = field["options"].items
        func option(_ v: String) -> String { options.first { $0["value"].text == v }?["label"].text ?? v }
        switch field["type"].text {
        case "select", "stage": return option(value.text)
        case "multiselect": return value.items.map { option($0.text) }.joined(separator: ", ")
        case "currency":
            guard let amount = value["amount"].double else { return "—" }
            return amount.formatted(.currency(code: value["currency"].text.isEmpty ? "EUR" : value["currency"].text).precision(.fractionLength(0)))
        case "number": return value.double.map { $0.formatted() } ?? "—"
        case "percent": return value.double.map { "\($0.formatted())%" } ?? "—"
        case "boolean": return value.flag ? "Yes" : "No"
        case "date":
            guard let date = DateFormatter.recordDay.date(from: value.text) else { return value.text }
            return date.formatted(date: .abbreviated, time: .omitted)
        case "datetime":
            guard let date = LibraryLook.date(value.text) else { return value.text }
            return date.formatted(date: .abbreviated, time: .shortened)
        case "customer", "project", "record":
            let ids = value.items.isEmpty ? [value.text] : value.items.map(\.text)
            return ids.map { labels[$0].text.isEmpty ? "…" : labels[$0].text }.joined(separator: ", ")
        case "person":
            let people = value.items.isEmpty ? [value] : value.items
            return people.map { labels[$0["id"].text].text.isEmpty ? ($0["type"].text == "agent" ? "An agent" : "A teammate") : labels[$0["id"].text].text }.joined(separator: ", ")
        default: return value.text
        }
    }
    static func stageColor(_ name: String) -> Color {
        switch name {
        case "blue": return .blue
        case "violet", "purple": return .purple
        case "amber", "yellow": return .orange
        case "green": return .green
        case "red": return .red
        case "cyan": return .cyan
        default: return .gray
        }
    }
}

extension DateFormatter {
    static let recordDay: DateFormatter = { let f = DateFormatter(); f.calendar = Calendar(identifier: .gregorian); f.locale = Locale(identifier: "en_US_POSIX"); f.timeZone = TimeZone(identifier: "UTC"); f.dateFormat = "yyyy-MM-dd"; return f }()
}

// MARK: - Home shelf

/// The collections this person can see, under the Library on Home. Hidden when
/// there are none, the module is off, or the server predates collections.
struct CollectionsShelf: View {
    @EnvironmentObject private var model: AppModel
    let workspace: Installation
    let refreshKey: Int
    @State private var collections: [WorkItem] = []
    var body: some View {
        Group {
            if !collections.isEmpty {
                VStack(alignment: .leading, spacing: 10) {
                    SectionLabel(text: "Collections", systemImage: "tablecells.fill")
                    VStack(spacing: 0) {
                        ForEach(collections) { collection in
                            NavigationLink { CollectionScreen(workspace: workspace, key: collection["key"].text, title: collection["pluralName"].text) } label: {
                                HStack(spacing: 12) {
                                    LibraryGlyph(symbol: "tablecells.fill", color: .mint, size: 34)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(collection["pluralName"].text).font(.body.weight(.semibold)).foregroundStyle(.primary)
                                        if !collection["description"].text.isEmpty {
                                            Text(collection["description"].text).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                                        }
                                    }
                                    Spacer()
                                    Text("\(collection["recordCount"].count)").font(.subheadline.weight(.semibold)).monospacedDigit().foregroundStyle(.secondary)
                                    Image(systemName: "chevron.right").font(.caption.weight(.bold)).foregroundStyle(.tertiary)
                                }
                                .padding(.horizontal, 16).padding(.vertical, 12).contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            if collection.id != collections.last?.id { Divider().padding(.leading, 62) }
                        }
                    }
                    .background(RoundedRectangle(cornerRadius: 24, style: .continuous).fill(Color(.secondarySystemGroupedBackground)))
                }
                .transition(.opacity)
            }
        }
        .task(id: "\(workspace.id):\(refreshKey)") { await load() }
    }
    private func load() async {
        do {
            let result = try await model.client.work(workspace, path: "collections")
            withAnimation(Motion.settle) { collections = result["collections"].items.map(WorkItem.init) }
        } catch is CancellationError { return }
        catch { if (error as? MobileFailure)?.invalidatesContent == true { collections = [] } }
    }
}

// MARK: - One collection

struct CollectionScreen: View {
    @EnvironmentObject private var model: AppModel
    let workspace: Installation
    let key: String
    let title: String
    @State private var collection: JSONValue = .null
    @State private var records: [WorkItem] = []
    @State private var total = 0
    @State private var query = ""
    @State private var stage: String? = nil
    @State private var error: String?
    @State private var loading = true
    @State private var requestID = UUID()
    @Namespace private var chips
    private var stageField: JSONValue? {
        let key = collection["stageField"].text
        return key.isEmpty ? nil : collection["fields"].items.first { $0["key"].text == key }
    }
    private var summaryFields: [JSONValue] {
        collection["fields"].items.filter { f in
            !f["hidden"].flag && f["key"].text != collection["titleField"].text && f["key"].text != collection["stageField"].text
                && ["currency", "date", "select", "customer"].contains(f["type"].text)
        }.prefix(2).map { $0 }
    }
    var body: some View {
        List {
            if let error { ErrorRow(error: error) { Task { await load() } } }
            if let stageField {
                ScrollView(.horizontal) {
                    HStack(spacing: 8) {
                        FilterChip(title: "All", selected: stage == nil, namespace: chips) { withAnimation(Motion.settle) { stage = nil } }
                        ForEach(stageField["options"].items, id: \.self["value"].text) { option in
                            FilterChip(title: option["label"].text, selected: stage == option["value"].text, namespace: chips) { withAnimation(Motion.settle) { stage = option["value"].text } }
                        }
                    }.padding(.vertical, 2)
                }
                .scrollIndicators(.hidden).listRowBackground(Color.clear).listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 4, trailing: 16))
            }
            ForEach(records) { record in
                NavigationLink { RecordScreen(workspace: workspace, id: record.id) } label: { row(record) }
            }
            if total > records.count { Text("Showing \(records.count) of \(total)").font(.caption).foregroundStyle(.secondary) }
            if !loading && error == nil && records.isEmpty {
                ContentUnavailableView(query.isEmpty && stage == nil ? "Nothing here yet" : "No matches", systemImage: "tablecells",
                                       description: Text(query.isEmpty && stage == nil ? "Agents and your team add records here." : "Try another search or stage."))
                    .listRowBackground(Color.clear)
            }
        }
        .overlay { if loading && records.isEmpty { ProgressView() } }
        .navigationTitle(collection["pluralName"].text.isEmpty ? title : collection["pluralName"].text)
        .searchable(text: $query, prompt: "Search")
        .task(id: "\(query)|\(stage ?? "")") {
            if !query.isEmpty { do { try await Task.sleep(for: .milliseconds(300)) } catch { return } }
            await load()
        }
        .refreshable { await load() }
    }
    private func row(_ record: WorkItem) -> some View {
        let option = stageField?["options"].items.first { $0["value"].text == record["stage"].text }
        return VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline) {
                Text(record["title"].text.isEmpty ? "Untitled" : record["title"].text).font(.body.weight(.semibold)).lineLimit(1)
                Spacer()
                if let option {
                    Text(option["label"].text).font(.caption.weight(.semibold))
                        .padding(.horizontal, 8).padding(.vertical, 3)
                        .background(RecordText.stageColor(option["color"].text).opacity(0.18), in: Capsule())
                        .foregroundStyle(RecordText.stageColor(option["color"].text))
                }
            }
            let details = summaryFields.map { RecordText.value($0, record["data"][$0["key"].text], labels: .null) }.filter { $0 != "—" && $0 != "…" }
            if !details.isEmpty { Text(details.joined(separator: " · ")).font(.caption).foregroundStyle(.secondary).lineLimit(1) }
            HStack(spacing: 6) {
                if !record["owner"]["name"].text.isEmpty { Text(record["owner"]["name"].text) }
                if let age = LibraryLook.age(record["updatedAt"].text) { Text("· \(age)") }
            }.font(.caption2).foregroundStyle(.tertiary)
        }.padding(.vertical, 2)
    }
    private func load() async {
        let request = UUID(); requestID = request
        do {
            if collection == .null { collection = try await model.client.work(workspace, path: "collections/\(key)")["collection"] }
            var params: [String: String] = ["limit": "100"]
            if !query.isEmpty { params["search"] = query }
            if let stage, let field = stageField?["key"].text,
               let data = try? JSONEncoder().encode(JSONValue.array([.object(["field": .string(field), "op": .string("eq"), "value": .string(stage)])])) {
                params["where"] = String(decoding: data, as: UTF8.self)
            }
            let result = try await model.client.work(workspace, path: "collections/\(key)/records", query: params)
            try Task.checkCancellation(); guard requestID == request else { return }
            withAnimation(Motion.settle) { records = result["records"].items.map(WorkItem.init) }
            total = result["total"].count; error = nil
        } catch is CancellationError { return }
        catch { guard requestID == request else { return }; self.error = error.localizedDescription; if (error as? MobileFailure)?.invalidatesContent == true { records = [] } }
        loading = false
    }
}

// MARK: - One record

struct RecordScreen: View {
    @EnvironmentObject private var model: AppModel
    let workspace: Installation
    let id: String
    @State private var detail: JSONValue = .null
    @State private var note = ""
    @State private var saving = false
    @State private var error: String?
    @State private var fileURL: URL?
    @FocusState private var noteFocused: Bool
    private var record: JSONValue { detail["record"] }
    private var collection: JSONValue { detail["collection"] }
    private var fields: [JSONValue] { collection["fields"].items.filter { !$0["hidden"].flag } }
    private var stageField: JSONValue? {
        let key = collection["stageField"].text
        return key.isEmpty ? nil : fields.first { $0["key"].text == key }
    }
    var body: some View {
        List {
            if let error { ErrorRow(error: error) { Task { await load() } } }
            if detail != .null {
                if let stageField { stageSection(stageField) }
                Section("Details") {
                    ForEach(fields.filter { $0["key"].text != stageField?["key"].text }, id: \.self["key"].text) { field in
                        LabeledContent(field["label"].text) { fieldValue(field) }
                    }
                    LabeledContent("Owner", value: record["owner"]["name"].text.isEmpty ? "—" : record["owner"]["name"].text)
                }
                if model.mayWrite && !record["archived"].flag {
                    Section("Add a note") {
                        TextField("A call, a decision, what happens next…", text: $note, axis: .vertical).lineLimit(2...6).focused($noteFocused)
                        Button { Task { await save(["note": .string(note.trimmingCharacters(in: .whitespacesAndNewlines))]) } } label: {
                            Label("Save note", systemImage: "square.and.pencil")
                        }.disabled(saving || note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
                if !detail["events"].items.isEmpty {
                    Section("History") {
                        ForEach(detail["events"].items, id: \.self["id"].text) { event in
                            VStack(alignment: .leading, spacing: 3) {
                                HStack {
                                    Text(event["actor"]["name"].text.isEmpty ? (event["actor"]["type"].text == "system" ? "Emperor" : "Someone") : event["actor"]["name"].text).font(.subheadline.weight(.semibold))
                                    Text(eventText(event)).font(.subheadline).foregroundStyle(.secondary)
                                    Spacer()
                                    if let age = LibraryLook.age(event["createdAt"].text) { Text(age).font(.caption2).foregroundStyle(.tertiary) }
                                }
                                if !event["note"].text.isEmpty { Text(event["note"].text).font(.callout) }
                            }
                        }
                    }
                }
            } else if error == nil {
                ProgressView().frame(maxWidth: .infinity).listRowBackground(Color.clear)
            }
        }
        .navigationTitle(record["title"].text.isEmpty ? "Record" : record["title"].text).navigationBarTitleDisplayMode(.inline)
        .task { await load() }.refreshable { await load() }
        .quickLookPreview($fileURL)
        .sensoryFeedback(.success, trigger: record["version"].count)
    }
    /// A Storage file opens in place (Quick Look), a web link in Safari; everything else reads as text.
    @ViewBuilder private func fieldValue(_ field: JSONValue) -> some View {
        let value = record["data"][field["key"].text]
        if field["type"].text == "url", let fileID = Self.storageFileID(value.text) {
            Button { Task { await openFile(fileID) } } label: { Label("Open file", systemImage: "doc") }
        } else if field["type"].text == "url", let url = URL(string: value.text), ["http", "https"].contains(url.scheme?.lowercased() ?? "") {
            Link(url.host() ?? value.text, destination: url)
        } else {
            Text(RecordText.value(field, value, labels: detail["labels"]))
                .multilineTextAlignment(.trailing).textSelection(.enabled)
        }
    }
    static func storageFileID(_ text: String) -> String? {
        let prefix = "emperor://artifact/"
        guard text.lowercased().hasPrefix(prefix) else { return nil }
        let id = String(text.dropFirst(prefix.count))
        return UUID(uuidString: id) == nil ? nil : id
    }
    private func openFile(_ fileID: String) async {
        do { fileURL = try await model.client.download(workspace, id: fileID, name: "") } catch { model.notice = error.localizedDescription }
    }
    @ViewBuilder private func stageSection(_ field: JSONValue) -> some View {
        let current = record["data"][field["key"].text].text
        // A record in a locked stage (approved timesheet, accepted deliverable) is read-only;
        // only an owner or admin can move it back to reopen it.
        let locked = field["options"].items.first { $0["value"].text == current }?["locked"].flag ?? false
        Section {
            ForEach(field["options"].items, id: \.self["value"].text) { option in
                let value = option["value"].text
                Button {
                    Task { await save(["data": .object([field["key"].text: .string(value)]), "version": .number(Double(record["version"].count))]) }
                } label: {
                    HStack {
                        Circle().fill(RecordText.stageColor(option["color"].text)).frame(width: 10, height: 10)
                        Text(option["label"].text).foregroundStyle(.primary)
                        if option["requiresApproval"].flag { Image(systemName: "lock.fill").font(.caption).foregroundStyle(.orange).accessibilityLabel("Agents need approval to move here") }
                        Spacer()
                        if value == current { Image(systemName: "checkmark").foregroundStyle(.tint) }
                    }
                }
                .disabled(!model.mayWrite || saving || value == current || record["archived"].flag || (locked && !model.mayAdmin))
            }
        } header: { Text(field["label"].text) } footer: {
            if locked {
                Label(model.mayAdmin ? "Locked. Move it back to an earlier stage to reopen it, then edit it." : "Locked: it can't be changed. Add a note, or ask an owner or admin to reopen it.", systemImage: "lock.fill")
            } else if field["options"].items.contains(where: { $0["requiresApproval"].flag }) {
                Text("Stages with a lock need a person's approval when an agent moves a record there. Your own changes apply directly.")
            }
        }
    }
    private func eventText(_ event: JSONValue) -> String {
        switch event["kind"].text {
        case "created": return "created it"
        case "note": return "added a note"
        case "linked": return "linked it"
        case "unlinked": return "removed a link"
        case "approval": return "asked for approval"
        case "approval_outcome": return "approval update"
        case "archived": return "archived it"
        case "restored": return "restored it"
        case "stage_changed": return "moved the stage"
        default:
            if case .object(let changes) = event["diff"]["changes"], !changes.isEmpty {
                let labels = changes.keys.map { key in fields.first { $0["key"].text == key }?["label"].text ?? key }
                return "changed \(labels.sorted().joined(separator: ", "))"
            }
            return "updated it"
        }
    }
    private func save(_ body: [String: JSONValue]) async {
        saving = true; defer { saving = false }
        do {
            let result = try await model.client.work(workspace, path: "records/\(id)", method: "PATCH", body: .object(body), commandID: UUID())
            if result["pendingStage"] != .null { model.notice = result["pendingStage"]["message"].text }
            if body["note"] != nil { note = ""; noteFocused = false }
            await load()
        } catch { model.notice = error.localizedDescription }
    }
    private func load() async {
        do { detail = try await model.client.work(workspace, path: "records/\(id)"); error = nil }
        catch is CancellationError { return }
        catch { self.error = error.localizedDescription; if (error as? MobileFailure)?.invalidatesContent == true { detail = .null } }
    }
}
