import SwiftUI

/// First-class Scheme 1 Precision Graphite Inbox view (#743 / #649 item 4).
/// Surfaces only deduped deliveries, human decisions, and real failures;
/// routine tool logs and retries never become Inbox notifications.
struct DetaillessInboxView: View {
  @ObservedObject var model: NativeWorkspace
  @State private var decisionsByRequestId: [String: String] = [:]
  @Environment(\.forgeTheme) private var theme

  private var dedupedItems: [DetaillessInboxDedupeItem] {
    DetaillessInboxProjectionEngine.build(from: model.relevantUserRequests)
  }

  var body: some View {
    VStack(spacing: 0) {
      headerBar
      Rectangle()
        .fill(theme.strokes.hairline.color)
        .frame(height: 0.75)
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
          } else {
            ForEach(dedupedItems) { item in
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

  private var headerBar: some View {
    HStack(spacing: 12) {
      VStack(alignment: .leading, spacing: 2) {
        Text("Workspace / Inbox")
          .font(.system(size: 10.5, weight: .medium))
          .foregroundStyle(theme.ink.tertiary.color)
        HStack(spacing: 8) {
          Text("Inbox")
            .font(.system(size: 14, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          if !dedupedItems.isEmpty {
            ForgeStatusPill(status: .waitingDecision, detail: "\(dedupedItems.count) 项待处理")
          }
        }
      }
      Spacer(minLength: 12)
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
    .padding(.horizontal, theme.metrics.canvasPadding)
    .frame(height: 52)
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

  private func inboxCard(for item: DetaillessInboxDedupeItem) -> some View {
    let request = item.primaryRequest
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
        TextField("输入你的决定或处理说明…", text: binding)
          .forgeInputSurface(cornerRadius: theme.radii.control)
        Button("提交决定") {
          let text = decisionsByRequestId[request.requestId] ?? ""
          Task {
            await model.resolveUserRequest(request, decision: text, dismiss: false)
            decisionsByRequestId[request.requestId] = nil
          }
        }
        .buttonStyle(.borderedProminent)
        .controlSize(.small)
        .disabled(model.userRequestsLoading || binding.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

        Button("忽略") {
          Task {
            await model.resolveUserRequest(request, decision: "dismissed", dismiss: true)
            decisionsByRequestId[request.requestId] = nil
          }
        }
        .buttonStyle(.forgeText)
        .disabled(model.userRequestsLoading)
      }
    }
  }
}
