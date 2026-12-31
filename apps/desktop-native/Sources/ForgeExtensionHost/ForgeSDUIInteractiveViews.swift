import Foundation
import SwiftUI

// MARK: - Native SwiftUI Interactive SDUI Views (Tabs, Live DataTable, Forms, Charts)

struct ForgeSDUITabsView: View {
  let tabs: [ForgeSDUITabItem]
  let renderNode: (ForgeSDUINode) -> AnyView
  @State private var selectedId: String

  init(tabs: [ForgeSDUITabItem], renderNode: @escaping (ForgeSDUINode) -> AnyView) {
    self.tabs = tabs
    self.renderNode = renderNode
    self._selectedId = State(initialValue: tabs.first?.id ?? "")
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: 6) {
          ForEach(tabs) { tab in
            let isSelected = tab.id == selectedId
            Button {
              selectedId = tab.id
            } label: {
              HStack(spacing: 5) {
                if let icon = tab.icon, !icon.isEmpty {
                  Image(systemName: icon)
                    .font(.system(size: 11))
                }
                Text(tab.label)
                  .font(.system(size: 11.5, weight: isSelected ? .semibold : .medium))
              }
              .foregroundStyle(isSelected ? Color.accentColor : .secondary)
              .padding(.horizontal, 10)
              .padding(.vertical, 5.5)
              .background(
                isSelected ? Color.accentColor.opacity(0.12) : Color.primary.opacity(0.04),
                in: RoundedRectangle(cornerRadius: 7, style: .continuous)
              )
            }
            .buttonStyle(.plain)
          }
        }
      }

      if let active = tabs.first(where: { $0.id == selectedId }) ?? tabs.first {
        VStack(alignment: .leading, spacing: 10) {
          ForEach(Array(active.children.enumerated()), id: \.offset) { _, child in
            renderNode(child)
          }
        }
      }
    }
  }
}

struct ForgeSDUIDataTableView: View {
  let spec: ForgeSDUIDataTableSpec
  let refreshToken: Int
  let onInvoke: ((String, Any?) async throws -> Any?)?

  @State private var rows: [[String: Any]] = []
  @State private var loading = false
  @State private var errorText: String?
  @State private var searchQuery = ""

  private var resolvedColumns: [ForgeSDUIDataColumn] {
    if !spec.columns.isEmpty { return spec.columns }
    guard let first = rows.first else { return [] }
    return first.keys.sorted().map { ForgeSDUIDataColumn(key: $0, label: $0) }
  }

  private var filteredRows: [[String: Any]] {
    let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !q.isEmpty else { return rows }
    return rows.filter { row in
      row.values.contains { val in
        ForgeSDUIDocument.stringify(val).lowercased().contains(q)
      }
    }
  }

  var body: some View {
    let currentRows = filteredRows
    let currentColumns = resolvedColumns
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        if let title = spec.title {
          Text(title)
            .font(.system(size: 12.5, weight: .semibold))
        }
        Text(L10n.t("extension.sdui.itemCount", "\(currentRows.count)"))
          .font(.system(size: 10.5, design: .monospaced))
          .foregroundStyle(.secondary)
          .padding(.horizontal, 6)
          .padding(.vertical, 1.5)
          .background(Color.primary.opacity(0.05), in: Capsule())
        Spacer()
        if spec.searchable {
          TextField(L10n.t("extension.sdui.filterPlaceholder"), text: $searchQuery)
            .textFieldStyle(.roundedBorder)
            .font(.system(size: 11.5))
            .frame(maxWidth: 180)
        }
        Button {
          Task { await reload() }
        } label: {
          Image(systemName: "arrow.clockwise")
            .font(.system(size: 11))
            .foregroundStyle(.secondary)
        }
        .buttonStyle(.plain)
        .help(L10n.t("extension.sdui.refreshData"))
      }

      if loading && rows.isEmpty {
        ProgressView(L10n.t("extension.sdui.loading"))
          .controlSize(.small)
          .padding(.vertical, 8)
      } else if let errorText {
        Text(L10n.t("extension.sdui.loadFailed", "\(errorText)"))
          .font(.system(size: 11.5))
          .foregroundStyle(.red)
      } else if currentRows.isEmpty {
        Text(spec.emptyText)
          .font(.system(size: 11.5))
          .foregroundStyle(.secondary)
          .padding(.vertical, 6)
      } else {
        let tableContent = Grid(alignment: .topLeading, horizontalSpacing: 14, verticalSpacing: 0) {
          GridRow {
            ForEach(Array(currentColumns.enumerated()), id: \.offset) { _, col in
              Text(col.label)
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(.secondary)
                .lineLimit(1)
                .padding(.vertical, 7)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
          }
          .padding(.horizontal, 10)
          .background(Color.primary.opacity(0.04))

          ForEach(Array(currentRows.enumerated()), id: \.offset) { idx, row in
            GridRow {
              ForEach(Array(currentColumns.enumerated()), id: \.offset) { _, col in
                let cellText = row[col.key].map(ForgeSDUIDocument.stringify) ?? "—"
                Text(cellText)
                  .font(
                    col.monospace ? .system(size: 11, design: .monospaced) : .system(size: 11.5)
                  )
                  .foregroundStyle(.primary)
                  .fixedSize(horizontal: false, vertical: true)
                  .padding(.vertical, 7)
                  .frame(maxWidth: .infinity, alignment: .topLeading)
                  .textSelection(.enabled)
              }
            }
            .padding(.horizontal, 10)
            if idx + 1 < currentRows.count {
              Rectangle()
                .fill(Color.primary.opacity(0.06))
                .frame(height: 0.5)
                .gridCellUnsizedAxes([.horizontal])
            }
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))

        if currentColumns.count > 8 {
          ScrollView(.horizontal, showsIndicators: true) {
            tableContent
              .frame(minWidth: CGFloat(currentColumns.count) * 120)
          }
        } else {
          tableContent
        }
      }
    }
    .padding(10)
    .background(
      Color.primary.opacity(0.025), in: RoundedRectangle(cornerRadius: 9, style: .continuous)
    )
    .task(id: "\(spec.actionName)-\(refreshToken)") {
      await reload()
    }
  }

  private func reload() async {
    guard let onInvoke else { return }
    loading = true
    errorText = nil
    defer { loading = false }
    var params: Any? = []
    if let json = spec.paramsJSON,
      let data = json.data(using: .utf8),
      let parsed = try? JSONSerialization.jsonObject(with: data)
    {
      params = parsed
    }
    do {
      let raw = try await onInvoke(spec.actionName, params)
      rows = ForgeSDUIDocument.extractRows(from: raw)
    } catch {
      errorText = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
    }
  }
}

struct ForgeSDUIFormView: View {
  let spec: ForgeSDUIFormSpec
  let onInvoke: ((String, Any?) async throws -> Any?)?
  let onDidSubmit: () -> Void

  @State private var values: [String: String]
  @State private var submitting = false
  @State private var feedback: String?
  @State private var isError = false

  init(
    spec: ForgeSDUIFormSpec,
    onInvoke: ((String, Any?) async throws -> Any?)?,
    onDidSubmit: @escaping () -> Void
  ) {
    self.spec = spec
    self.onInvoke = onInvoke
    self.onDidSubmit = onDidSubmit
    var initial: [String: String] = [:]
    for f in spec.fields {
      if f.kind == "select", f.defaultValue.isEmpty, let firstOpt = f.options.first {
        initial[f.name] = firstOpt.value
      } else {
        initial[f.name] = f.defaultValue
      }
    }
    self._values = State(initialValue: initial)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      if let title = spec.title {
        Text(title)
          .font(.system(size: 12.5, weight: .semibold))
      }

      let visibleFields = spec.fields.filter { $0.kind != "timestamp" }
      let cols = Array(
        repeating: GridItem(.flexible(minimum: 140), spacing: 8, alignment: .top), count: 2)
      LazyVGrid(columns: cols, alignment: .leading, spacing: 8) {
        ForEach(Array(visibleFields.enumerated()), id: \.offset) { _, field in
          VStack(alignment: .leading, spacing: 3) {
            Text(field.required ? "\(field.label) *" : field.label)
              .font(.system(size: 10.5, weight: .medium))
              .foregroundStyle(.secondary)
            fieldControl(field)
          }
        }
      }

      HStack(spacing: 8) {
        Button {
          Task { await submit() }
        } label: {
          Text(submitting ? L10n.t("extension.sdui.submitting") : spec.submitLabel)
            .font(.system(size: 11.5, weight: .semibold))
            .foregroundStyle(.white)
            .padding(.horizontal, 12)
            .padding(.vertical, 5.5)
            .background(
              Color.accentColor, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
        }
        .buttonStyle(.plain)
        .disabled(submitting)

        if let feedback {
          Text(feedback)
            .font(.system(size: 11))
            .foregroundStyle(isError ? .red : .green)
        }
      }
      .padding(.top, 2)
    }
    .padding(10)
    .background(
      Color.primary.opacity(0.025), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
  }

  @ViewBuilder
  private func fieldControl(_ field: ForgeSDUIFormFieldSpec) -> some View {
    let binding = Binding<String>(
      get: { values[field.name] ?? field.defaultValue },
      set: { values[field.name] = $0 }
    )
    if field.kind == "select", !field.options.isEmpty {
      Picker("", selection: binding) {
        ForEach(Array(field.options.enumerated()), id: \.offset) { _, opt in
          Text(opt.label).tag(opt.value)
        }
      }
      .labelsHidden()
      .frame(maxWidth: .infinity, alignment: .leading)
    } else if field.kind == "multiline" {
      TextEditor(text: binding)
        .font(.system(size: 11.5))
        .frame(minHeight: 54, maxHeight: 84)
        .overlay(
          RoundedRectangle(cornerRadius: 6, style: .continuous)
            .stroke(Color.primary.opacity(0.12), lineWidth: 0.75)
        )
    } else {
      TextField(field.placeholder, text: binding)
        .textFieldStyle(.roundedBorder)
        .font(.system(size: 11.5))
    }
  }

  private static let isoFormatterLock = NSLock()
  private static let isoFormatter = ISO8601DateFormatter()

  private func submit() async {
    guard let onInvoke else {
      isError = true
      feedback = L10n.t("extension.sdui.subsystemActionUnsupported")
      return
    }
    var params: [Any] = []
    let isoNow = Self.isoFormatterLock.withLock { Self.isoFormatter.string(from: Date()) }
    for field in spec.fields {
      if field.kind == "timestamp" {
        params.append(isoNow)
        continue
      }
      let raw = (values[field.name] ?? field.defaultValue).trimmingCharacters(
        in: .whitespacesAndNewlines)
      if field.required && raw.isEmpty {
        isError = true
        feedback = L10n.t("extension.sdui.requiredField", "\(field.label)")
        return
      }
      if field.kind == "number" {
        if raw.isEmpty {
          params.append(NSNull())
        } else if let n = Double(raw), n.isFinite {
          params.append(n)
        } else {
          isError = true
          feedback = L10n.t("extension.sdui.invalidNumber", "\(field.label)")
          return
        }
      } else {
        params.append(raw)
      }
    }

    submitting = true
    feedback = nil
    isError = false
    defer { submitting = false }

    do {
      _ = try await onInvoke(spec.actionName, params)
      feedback = L10n.t("extension.renderer.saved")
      for field in spec.fields where field.kind != "select" && field.kind != "timestamp" {
        values[field.name] = field.defaultValue
      }
      onDidSubmit()
    } catch {
      isError = true
      feedback = L10n.t("extension.sdui.submitFailed", ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message)
    }
  }
}

struct ForgeSDUIChartView: View {
  let spec: ForgeSDUIChartSpec
  let refreshToken: Int
  let onInvoke: ((String, Any?) async throws -> Any?)?
  var onAskBot: ((String) -> Void)? = nil

  @State private var dynamicPoints: [ForgeSDUIChartPoint] = []
  @State private var loadError: String?
  @State private var localRetryToken = 0

  private var points: [ForgeSDUIChartPoint] {
    spec.actionName != nil ? dynamicPoints : spec.points
  }

  var body: some View {
    let maxVal = max(points.map(\.value).max() ?? 1, 0.0001)
    VStack(alignment: .leading, spacing: 8) {
      if let title = spec.title {
        Text(title)
          .font(.system(size: 12.5, weight: .semibold))
      }
      if let loadError {
        HStack(spacing: 8) {
          Image(systemName: "exclamationmark.triangle.fill")
            .font(.system(size: 10.5))
            .foregroundStyle(.orange)
          Text(loadError)
            .font(.system(size: 10.5))
            .foregroundStyle(.secondary)
            .lineLimit(2)
          Spacer(minLength: 4)
          Button(L10n.t("task.action.retry")) {
            self.loadError = nil
            localRetryToken &+= 1
          }
          .font(.system(size: 10.5, weight: .medium))
          .buttonStyle(.plain)
          .foregroundStyle(Color.accentColor)
          if let onAskBot {
            Button(L10n.t("extension.component.askBotToFix")) {
              onAskBot("Diagnose and fix SDUI chart action failure for \(spec.actionName ?? "chart"): \(loadError)")
            }
            .font(.system(size: 10.5, weight: .medium))
            .buttonStyle(.plain)
            .foregroundStyle(Color.accentColor)
          }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
        .background(Color.orange.opacity(0.08), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
      } else if points.isEmpty {
        Text(L10n.t("extension.sdui.noChartData"))
          .font(.system(size: 11.5))
          .foregroundStyle(.secondary)
      } else {
        VStack(alignment: .leading, spacing: 6) {
          ForEach(Array(points.enumerated()), id: \.offset) { _, pt in
            let ratio = min(max(pt.value / maxVal, 0), 1)
            HStack(spacing: 8) {
              Text(pt.label)
                .font(.system(size: 11))
                .foregroundStyle(.secondary)
                .frame(width: 96, alignment: .leading)
                .lineLimit(1)
              GeometryReader { proxy in
                ZStack(alignment: .leading) {
                  Capsule().fill(Color.primary.opacity(0.07))
                  Capsule()
                    .fill(pt.tone.foregroundColor)
                    .frame(width: max(4, proxy.size.width * ratio))
                }
              }
              .frame(height: 8)
              Text(pt.displayValue ?? String(format: "%g", pt.value))
                .font(.system(size: 11, design: .monospaced))
                .foregroundStyle(.primary)
                .frame(minWidth: 40, alignment: .trailing)
            }
          }
        }
      }
    }
    .padding(10)
    .background(
      Color.primary.opacity(0.025), in: RoundedRectangle(cornerRadius: 9, style: .continuous)
    )
    .task(id: "\(spec.actionName ?? "static")-\(refreshToken)-\(localRetryToken)") {
      guard let actionName = spec.actionName, let onInvoke else { return }
      let raw: Any?
      do {
        raw = try await onInvoke(actionName, [])
        loadError = nil
      } catch {
        loadError = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
        return
      }
      guard let raw else {
        dynamicPoints = []
        return
      }
      let rows = ForgeSDUIDocument.extractRows(from: raw)
      let lKey = spec.labelKey ?? "label"
      let vKey = spec.valueKey ?? "value"
      dynamicPoints = rows.compactMap { row in
        guard let lRaw = row[lKey] else { return nil }
        let val: Double
        if let n = row[vKey] as? NSNumber {
          val = n.doubleValue
        } else if let s = row[vKey] as? String, let parsed = Double(s) {
          val = parsed
        } else {
          return nil
        }
        return ForgeSDUIChartPoint(label: ForgeSDUIDocument.stringify(lRaw), value: val)
      }
    }
  }
}
