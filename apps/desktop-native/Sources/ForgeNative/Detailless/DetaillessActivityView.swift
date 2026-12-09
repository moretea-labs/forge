import SwiftUI

enum DetaillessActivityFilter: String, CaseIterable, Identifiable {
  case all = "全部"
  case running = "运行中"
  case decision = "待决策"
  case idle = "待办需求"
  case delivered = "已交付"

  var id: String { rawValue }

  func matches(_ item: DetaillessActivityItem) -> Bool {
    switch self {
    case .all: return true
    case .running: return item.actuallyRunning
    case .decision: return item.status == .waitingDecision || item.status == .blocked || item.status == .failed
    case .idle: return item.status == .idleRequirement
    case .delivered: return item.status == .delivered
    }
  }
}

/// First-class Scheme 1 Precision Graphite Activity view (#743 / #649 item 3 & 6).
/// Built entirely on reusable `ForgeTheme` + `ForgeSurfaceCard` + `ForgeDisclosureCard` primitives.
struct DetaillessActivityView: View {
  @ObservedObject var model: NativeWorkspace
  let onOpenProjectRequirement: (String) -> Void
  let onContinueInBot: (DetaillessActivityItem) -> Void

  @State private var filter: DetaillessActivityFilter = .all
  @Environment(\.forgeTheme) private var theme

  private var allItems: [DetaillessActivityItem] {
    DetaillessActivityProjectionEngine.build(
      records: model.records,
      autopilotStatuses: model.planningAutopilotStatuses,
      projectName: model.semanticProject?.displayName
    )
  }

  private var filteredItems: [DetaillessActivityItem] {
    allItems.filter { filter.matches($0) }
  }

  private var runningCount: Int { allItems.filter(\.actuallyRunning).count }
  private var decisionCount: Int {
    allItems.filter { $0.status == .waitingDecision || $0.status == .blocked || $0.status == .failed }.count
  }
  private var idleRequirementCount: Int { allItems.filter { $0.status == .idleRequirement }.count }
  private var deliveredCount: Int { allItems.filter { $0.status == .delivered }.count }

  var body: some View {
    VStack(spacing: 0) {
      headerBar
      Rectangle()
        .fill(theme.strokes.hairline.color)
        .frame(height: 0.75)
      ScrollView {
        VStack(alignment: .leading, spacing: theme.metrics.sectionGap) {
          summaryStrip
          if filteredItems.isEmpty {
            emptyStateCard
          } else {
            ForEach(filteredItems) { item in
              activityCard(for: item)
            }
          }
        }
        .padding(theme.metrics.canvasPadding)
        .frame(maxWidth: 860, alignment: .leading)
        .frame(maxWidth: .infinity, alignment: .center)
      }
    }
    .accessibilityIdentifier("forge.detailless.activity.pane")
  }

  private var headerBar: some View {
    HStack(spacing: 12) {
      VStack(alignment: .leading, spacing: 2) {
        Text("Workspace / Activity")
          .font(.system(size: 10.5, weight: .medium))
          .foregroundStyle(theme.ink.tertiary.color)
        HStack(spacing: 8) {
          Text("Activity")
            .font(.system(size: 14, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          if runningCount > 0 {
            ForgeStatusPill(status: .running, detail: "\(runningCount) 项执行中")
          }
        }
      }
      Spacer(minLength: 12)
      Picker("筛选", selection: $filter) {
        ForEach(DetaillessActivityFilter.allCases) { item in
          Text(item.rawValue).tag(item)
        }
      }
      .pickerStyle(.segmented)
      .labelsHidden()
      .frame(maxWidth: 320)
      Button {
        Task { await model.loadPage() }
      } label: {
        Image(systemName: "arrow.clockwise")
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
          .frame(width: 28, height: 28)
          .forgeHoverFill(cornerRadius: 7)
      }
      .buttonStyle(.plain)
      .help("刷新活动状态")
      .accessibilityLabel("刷新活动状态")
    }
    .padding(.horizontal, theme.metrics.canvasPadding)
    .frame(height: 52)
  }

  private var summaryStrip: some View {
    HStack(spacing: 10) {
      metricPill(label: "运行中", count: runningCount, status: .running)
      metricPill(label: "待决策 / 异常", count: decisionCount, status: .waitingDecision)
      metricPill(label: "活跃需求（未运行）", count: idleRequirementCount, status: .idleRequirement)
      metricPill(label: "已交付", count: deliveredCount, status: .delivered)
    }
  }

  private func metricPill(label: String, count: Int, status: ForgeTaskStatus) -> some View {
    ForgeSurfaceCard(padding: 12) {
      HStack(spacing: 6) {
        ForgeStatusDot(status: status, size: 7)
        Text(label)
          .font(.system(size: 11, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
          .lineLimit(1)
      }
      Text("\(count)")
        .font(.system(size: 18, weight: .semibold).monospacedDigit())
        .foregroundStyle(theme.ink.primary.color)
    }
  }

  private var emptyStateCard: some View {
    ForgeSurfaceCard {
      HStack(spacing: 10) {
        Image(systemName: "waveform.path.ecg")
          .font(.system(size: 15, weight: .medium))
          .foregroundStyle(theme.ink.tertiary.color)
        VStack(alignment: .leading, spacing: 3) {
          Text("当前筛选下暂无任务记录")
            .font(.system(size: 12.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          Text("可在 Bot 直接委派任务，或切换到 Project 选择已有项目查看活跃需求。")
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.secondary.color)
        }
      }
    }
  }

  private func activityCard(for item: DetaillessActivityItem) -> some View {
    ForgeDisclosureCard(expandLabel: "展开规划与运行明细 (L2–L4)", collapseLabel: "收起明细") {
      // L0 / L1 default summary
      HStack(alignment: .top, spacing: 10) {
        VStack(alignment: .leading, spacing: 5) {
          HStack(spacing: 8) {
            Text(item.title)
              .font(.system(size: 13, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)
              .lineLimit(2)
            ForgeStatusPill(status: item.status)
          }
          Text(item.stageSummary)
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.secondary.color)
            .fixedSize(horizontal: false, vertical: true)
          if let blocker = item.blocker, !blocker.isEmpty {
            Text("阻塞原因：\(blocker)")
              .font(.system(size: 11.5, weight: .medium))
              .foregroundStyle(theme.semantic.decision.color)
          }
          HStack(spacing: 10) {
            if let projectName = item.projectName, !projectName.isEmpty {
              Label(projectName, systemImage: "folder")
                .font(.system(size: 10.5))
                .foregroundStyle(theme.ink.tertiary.color)
            }
            Text(item.taskRef)
              .font(.system(size: 10.5, design: .monospaced))
              .foregroundStyle(theme.ink.tertiary.color)
          }
        }
        Spacer(minLength: 8)
        HStack(spacing: 6) {
          Button("打开项目") {
            onOpenProjectRequirement(item.requirementId)
          }
          .buttonStyle(.forgeText)
          Button("在 Bot 中继续") {
            onContinueInBot(item)
          }
          .buttonStyle(.forgeText)
        }
      }
    } detail: {
      // On-demand L2-L4 metadata
      VStack(alignment: .leading, spacing: 6) {
        if let planId = item.currentPlanId {
          ForgeClientMetadataRow(label: "当前 Plan", value: planId)
        }
        if let runId = item.runId {
          ForgeClientMetadataRow(label: "Run ID", value: runId)
        }
        if let model = item.model {
          ForgeClientMetadataRow(label: "执行模型", value: model)
        }
        ForgeClientMetadataRow(label: "已验证证据", value: "\(item.evidenceCount) 项 · \(item.turns) 轮")
        if let updatedAt = item.updatedAt {
          ForgeClientMetadataRow(label: "更新时间", value: updatedAt)
        }
      }
    }
  }
}
