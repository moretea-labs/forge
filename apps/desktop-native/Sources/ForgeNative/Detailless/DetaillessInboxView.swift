import SwiftUI

enum DetaillessInboxFilter: String, CaseIterable, Identifiable {
  case all = "全部"
  case decision = "待决策"
  case delivery = "交付结果"
  case failure = "异常失败"

  var id: String { rawValue }

  func matches(_ item: DetaillessInboxDedupeItem) -> Bool {
    switch self {
    case .all: return true
    case .decision: return item.category.taskStatus == .waitingDecision || item.category.taskStatus == .blocked
    case .delivery: return item.category.taskStatus == .delivered
    case .failure: return item.category.taskStatus == .failed
    }
  }
}

/// First-class Scheme 1 Precision Graphite Inbox view (#743 / #649 item 4).
/// Surfaces only deduped deliveries, human decisions, and real failures;
/// routine tool logs and retries never become Inbox notifications.
struct DetaillessInboxView: View {
  @ObservedObject var model: NativeWorkspace
  @State private var decisionsByRequestId: [String: String] = [:]
  @State private var filter: DetaillessInboxFilter = .all
  @State private var resolvingRequestId: String? = nil
  @Environment(\.forgeTheme) private var theme

  private var dedupedItems: [DetaillessInboxDedupeItem] {
    DetaillessInboxProjectionEngine.build(from: model.relevantUserRequests)
  }

  private var filteredItems: [DetaillessInboxDedupeItem] {
    dedupedItems.filter { filter.matches($0) }
  }

  private var statusPill: (status: ForgeTaskStatus, detail: String?)? {
    guard !dedupedItems.isEmpty else { return nil }
    return (.waitingDecision, "\(dedupedItems.count) 项待处理")
  }

  var body: some View {
    ForgeUnifiedPageChrome(
      breadcrumb: "Workspace / Inbox",
      title: "Inbox",
      statusPill: statusPill
    ) {
      HStack(spacing: 10) {
        if !dedupedItems.isEmpty {
          ForgeSegmentedControl(
            options: DetaillessInboxFilter.allCases,
            selection: $filter,
            title: { option in
              let count = dedupedItems.filter { option.matches($0) }.count
              return option == .all ? "\(option.rawValue) (\(count))" : (count > 0 ? "\(option.rawValue) \(count)" : option.rawValue)
            }
          )
        }
        Button {
          Task { await model.loadUserRequests() }
        } label: {
          if model.userRequestsLoading {
            ProgressView().controlSize(.small)
          } else {
            Image(systemName: "arrow.clockwise")
              .font(.system(size: 11.5, weight: .medium))
              .foregroundStyle(theme.ink.secondary.color)
              .frame(width: 28, height: 28)
              .forgeHoverFill(cornerRadius: 7)
          }
        }
        .buttonStyle(.plain)
        .disabled(model.userRequestsLoading)
        .help("刷新收件箱")
        .accessibilityLabel("刷新收件箱")
      }
    } content: {
      ScrollView {
        VStack(alignment: .leading, spacing: theme.metrics.sectionGap) {
          if let error = model.userRequestsError {
            ForgeSurfaceCard(padding: 12) {
              Text(error)
                .font(.system(size: 11.5))
                .foregroundStyle(theme.semantic.failed.color)
            }
          }
          if dedupedItems.isEmpty {
            emptyInboxCard
          } else if filteredItems.isEmpty {
            filteredEmptyCard
          } else {
            ForEach(filteredItems) { item in
              inboxCard(for: item)
            }
          }
        }
        .padding(theme.metrics.canvasPadding)
        .frame(maxWidth: 820, alignment: .leading)
        .frame(maxWidth: .infinity, alignment: .center)
      }
    }
    .task {
      await model.loadUserRequests()
    }
    .accessibilityIdentifier("forge.detailless.inbox.pane")
  }

  private var emptyInboxCard: some View {
    ForgeSurfaceCard {
      HStack(spacing: 10) {
        Image(systemName: "tray")
          .font(.system(size: 15, weight: .medium))
          .foregroundStyle(theme.semantic.delivered.color)
        VStack(alignment: .leading, spacing: 3) {
          Text("收件箱已清空")
            .font(.system(size: 12.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          Text("仅当有交付结果、需要人工拍板或发生真实失败时才会出现在这里。")
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.secondary.color)
        }
      }
    }
  }

  private var filteredEmptyCard: some View {
    ForgeSurfaceCard {
      HStack(spacing: 10) {
        Image(systemName: "line.3.horizontal.decrease.circle")
          .font(.system(size: 15, weight: .medium))
          .foregroundStyle(theme.ink.tertiary.color)
        VStack(alignment: .leading, spacing: 3) {
          Text("「\(filter.rawValue)」分类下暂无待处理项")
            .font(.system(size: 12.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          Text("可以切回「全部」查看其余 \(dedupedItems.count) 项请求。")
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.secondary.color)
        }
        Spacer(minLength: 8)
        Button("查看全部") { filter = .all }
          .buttonStyle(.forgeSecondary)
      }
    }
  }

  private func inboxCard(for item: DetaillessInboxDedupeItem) -> some View {
    let request = item.primaryRequest
    let isResolving = resolvingRequestId == request.requestId
    let binding = Binding<String>(
      get: { decisionsByRequestId[request.requestId] ?? "" },
      set: { decisionsByRequestId[request.requestId] = $0 }
    )
    return ForgeSurfaceCard {
      HStack(alignment: .top, spacing: 10) {
        VStack(alignment: .leading, spacing: 5) {
          HStack(spacing: 8) {
            Text(request.title)
              .font(.system(size: 13, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)
            ForgeStatusPill(status: item.category.taskStatus, detail: item.category.label)
            if item.occurrenceCount > 1 {
              Text("已合并 ×\(item.occurrenceCount)")
                .font(.system(size: 10, weight: .medium).monospacedDigit())
                .foregroundStyle(theme.ink.secondary.color)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(theme.surfaces.cardElevated.color, in: Capsule())
            }
          }
          Text(request.summary)
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.secondary.color)
            .fixedSize(horizontal: false, vertical: true)
        }
        Spacer(minLength: 8)
        if let updatedAt = request.updatedAt {
          Text(updatedAt)
            .font(.system(size: 10, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
        }
      }

      HStack(spacing: 8) {
        TextField("输入你的决定或处理说明（回车直接提交）…", text: binding)
          .forgeInputSurface(cornerRadius: theme.radii.control)
          .disabled(isResolving || model.userRequestsLoading)
          .onSubmit {
            let trimmed = binding.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return }
            submitResolution(request: request, decision: trimmed, dismiss: false)
          }

        if isResolving {
          ProgressView().controlSize(.small)
        } else {
          Button("批准") {
            let note = binding.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines)
            let decision = note.isEmpty ? "已批准" : "已批准：\(note)"
            submitResolution(request: request, decision: decision, dismiss: false)
          }
          .buttonStyle(.forgePrimary)
          .disabled(model.userRequestsLoading)

          Button("拒绝") {
            let note = binding.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines)
            let decision = note.isEmpty ? "已拒绝" : "已拒绝：\(note)"
            submitResolution(request: request, decision: decision, dismiss: false)
          }
          .buttonStyle(.forgeSecondary)
          .disabled(model.userRequestsLoading)

          if !binding.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            Button("提交决定") {
              submitResolution(request: request, decision: binding.wrappedValue, dismiss: false)
            }
            .buttonStyle(.forgeSecondary)
            .disabled(model.userRequestsLoading)
          }

          if let targetRepoId = request.targetRepoId, !targetRepoId.isEmpty {
            Button("打开项目") {
              model.selectProject(targetRepoId)
              NotificationCenter.default.post(name: .forgeNavigateDestination, object: DetaillessDestination.project)
            }
            .buttonStyle(.forgeGhost)
          }

          Button("忽略") {
            submitResolution(request: request, decision: "dismissed", dismiss: true)
          }
          .buttonStyle(.forgeGhost)
          .disabled(model.userRequestsLoading)
        }
      }
    }
  }

  private func submitResolution(request: UserRequestDetail, decision: String, dismiss: Bool) {
    resolvingRequestId = request.requestId
    Task {
      await model.resolveUserRequest(request, decision: decision, dismiss: dismiss)
      decisionsByRequestId[request.requestId] = nil
      if resolvingRequestId == request.requestId {
        resolvingRequestId = nil
      }
    }
  }
}
