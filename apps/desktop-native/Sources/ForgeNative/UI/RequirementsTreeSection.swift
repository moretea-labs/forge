import SwiftUI

struct RequirementTreeNode: Identifiable {
  let id: String
  let record: ForgeRecord
  let activity: DetaillessActivityItem?
  let childRequirements: [RequirementTreeNode]
  let linkedPlans: [ForgeRecord]

  var totalDescendants: Int {
    childRequirements.count + linkedPlans.count
  }
}

struct RequirementsProjectTreeView: View {
  let records: [ForgeRecord]
  let scopedActivities: [DetaillessActivityItem]
  let matchingIds: Set<String>
  @Binding var collapsedNodeIds: Set<String>
  let statusResolver: (ForgeRecord) -> ForgeTaskStatus
  let onInspect: (RequirementDisplayItem) -> Void
  let onContinueInBot: (String) -> Void

  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    let roots = buildFilteredTreeRoots()
    LazyVStack(alignment: .leading, spacing: 4) {
      ForEach(roots) { root in
        requirementTreeBranch(node: root, depth: 0)
      }
    }
  }

  private func buildFilteredTreeRoots() -> [RequirementTreeNode] {
    var requirements: [ForgeRecord] = []
    var plans: [ForgeRecord] = []
    for rec in records {
      if rec.kind == .requirement {
        requirements.append(rec)
      } else if rec.kind == .plan {
        plans.append(rec)
      }
    }
    let activityMap = Dictionary(
      scopedActivities.map { ($0.requirementId, $0) },
      uniquingKeysWith: { first, _ in first }
    )
    let reqById = Dictionary(
      requirements.map { ($0.recordId, $0) }, uniquingKeysWith: { first, _ in first })
    let childrenByParent = Dictionary(grouping: requirements) { $0.parentRequirementId ?? "" }
    let plansByReq = Dictionary(grouping: plans) { $0.requirementId ?? "" }

    func buildNode(_ rec: ForgeRecord, visited: Set<String>) -> RequirementTreeNode? {
      let nextVisited = visited.union([rec.recordId])
      let children = (childrenByParent[rec.recordId] ?? [])
        .filter { !nextVisited.contains($0.recordId) }
        .compactMap { buildNode($0, visited: nextVisited) }
      guard matchingIds.contains(rec.recordId) || !children.isEmpty else { return nil }
      return RequirementTreeNode(
        id: rec.recordId,
        record: rec,
        activity: activityMap[rec.recordId],
        childRequirements: children,
        linkedPlans: plansByReq[rec.recordId] ?? []
      )
    }

    let roots = requirements.filter { rec in
      guard let parentId = rec.parentRequirementId, !parentId.isEmpty else { return true }
      return reqById[parentId] == nil
    }
    return roots.compactMap { buildNode($0, visited: []) }
  }

  private func requirementTreeBranch(node: RequirementTreeNode, depth: Int) -> AnyView {
    let status = node.activity?.status ?? statusResolver(node.record)
    let hasChildren = node.totalDescendants > 0
    let isExpanded = !collapsedNodeIds.contains(node.id)
    let summary =
      node.activity?.blocker ?? node.activity?.stageSummary ?? node.record.progressSummary ?? ""
    let displayItem = RequirementDisplayItem(
      id: node.record.recordId,
      record: node.record,
      activity: node.activity,
      status: status,
      childCount: node.childRequirements.count,
      planCount: node.linkedPlans.count
    )

    return AnyView(
      VStack(alignment: .leading, spacing: 2) {
        HStack(alignment: .center, spacing: 0) {
          if depth > 0 { treeConnectorRail(depth: depth) }
          HStack(spacing: 10) {
            if hasChildren {
              Button {
                withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
                  if collapsedNodeIds.contains(node.id) {
                    collapsedNodeIds.remove(node.id)
                  } else {
                    collapsedNodeIds.insert(node.id)
                  }
                }
              } label: {
                ForgeIcon(isExpanded ? .chevronDown : .chevronRight, size: ForgeRhythm.chevronSize)
                  .foregroundStyle(theme.ink.tertiary.color)
                  .frame(width: 20, height: 20)
                  .forgeHoverFill(cornerRadius: 10)
              }
              .buttonStyle(.plain)
              .accessibilityLabel(
                L10n.t(
                  isExpanded
                    ? "browser.authHints.a11y.collapse"
                    : "browser.authHints.a11y.expand"
                )
              )
            } else {
              ForgeStatusDot(status: status, size: 7)
                .frame(width: 20, height: 20)
            }

            Button {
              onInspect(displayItem)
            } label: {
              HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                  HStack(spacing: 6) {
                    Text(node.record.title)
                      .font(
                        .system(
                          size: depth == 0 ? 13.5 : 12.5, weight: depth == 0 ? .semibold : .medium)
                      )
                      .foregroundStyle(theme.ink.primary.color)
                      .lineLimit(1)
                    if !node.childRequirements.isEmpty {
                      Text("\(node.childRequirements.count)")
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(theme.ink.tertiary.color)
                    }
                  }
                  if !summary.isEmpty {
                    Text(summary)
                      .font(.system(size: 11.5))
                      .foregroundStyle(
                        node.activity?.blocker != nil
                          ? theme.semantic.decision.color : theme.ink.secondary.color
                      )
                      .lineLimit(1)
                  }
                }
                Spacer(minLength: 8)
              }
              .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if node.record.reconcileRequired {
              ForgeMetaBadge(text: L10n.t("requirementDetail.reconcileBadge"), tone: .caution)
            }
            ForgeStatusPill(status: status)

            ForgeFlatIconButton(systemName: "waveform.path.ecg", helpText: L10n.t("agentActivityStrip.viewActivity")) {
              ForgeWindowRouter.shared.openActivityPanel(
                itemId: node.activity?.id ?? node.record.recordId)
            }
            ForgeFlatIconButton(systemName: "arrow.up.right", helpText: L10n.t("requirementsTree.advanceInChat")) {
              onContinueInBot(
                L10n.t("requirementsTree.continueRequirement", "\(node.record.title)", "\(node.activity?.taskRef ?? node.record.recordId)")
              )
            }
          }
          .padding(.horizontal, 10)
          .padding(.vertical, 9)
          .forgeHoverFill(cornerRadius: 12)
        }

        if hasChildren && isExpanded {
          ForEach(node.childRequirements) { child in
            requirementTreeBranch(node: child, depth: depth + 1)
          }
          ForEach(node.linkedPlans) { plan in
            HStack(spacing: 0) {
              treeConnectorRail(depth: depth + 1)
              HStack(alignment: .center, spacing: 8) {
                ForgeIcon(.fileText, size: ForgeRhythm.compactIconSize)
                  .foregroundStyle(theme.ink.tertiary.color)
                Text(plan.title)
                  .font(.system(size: 12.5))
                  .foregroundStyle(theme.ink.secondary.color)
                  .lineLimit(1)
                Spacer(minLength: 8)
                if let basis = plan.requirementBasisSpecRevision,
                  let reqSpec = node.record.specRevision,
                  basis < reqSpec
                {
                  ForgeMetaBadge(
                    text: L10n.t("requirementDetail.planDriftBadge", "\(basis)", "\(reqSpec)"),
                    tone: .caution
                  )
                }
              }
              .padding(.horizontal, 10)
              .padding(.vertical, 6)
            }
          }
        }
      }
    )
  }

  private func treeConnectorRail(depth: Int) -> some View {
    HStack(spacing: 0) {
      Spacer().frame(width: CGFloat(max(0, depth - 1)) * 22 + 9)
      VStack(spacing: 0) {
        Rectangle().fill(theme.strokes.hairline.color).frame(width: 1, height: 14)
        Rectangle().fill(theme.strokes.hairline.color).frame(width: 12, height: 1)
      }
      .frame(width: 14, alignment: .leading)
      Spacer().frame(width: 4)
    }
  }
}

struct RequirementsCanvasProjectPickerView: View {
  let projects: [ForgeProject]
  let onSelectProject: (String) -> Void
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    ForgeSpatialTile(recessed: true, cornerRadius: 16, horizontalPadding: 20, verticalPadding: 18) {
      VStack(alignment: .leading, spacing: 12) {
        HStack(spacing: 8) {
          ForgeIcon(.folder, size: 15)
            .foregroundStyle(theme.ink.secondary.color)
          Text(L10n.t("requirementsTree.selectProjectForCanvas"))
            .font(.system(size: 14, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
        }
        Text(L10n.t("requirementsTree.spatialCanvasIntro"))
          .font(.system(size: 12.5))
          .foregroundStyle(theme.ink.secondary.color)
        if projects.isEmpty {
          Button(L10n.t("requirementsTree.goToWorkspaceAddProject")) {
            ForgeWindowRouter.shared.navigate(to: .project)
          }
          .buttonStyle(.forgeSecondary)
        } else {
          LazyVGrid(
            columns: [GridItem(.adaptive(minimum: 150), spacing: 8)],
            alignment: .leading,
            spacing: 8
          ) {
            ForEach(projects) { project in
              Button {
                onSelectProject(project.repoId)
              } label: {
                HStack(spacing: 6) {
                  ForgeIcon(.folder, size: 12).foregroundStyle(theme.ink.tertiary.color)
                  Text(project.displayName)
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(theme.ink.primary.color)
                    .lineLimit(1)
                  Spacer(minLength: 4)
                  ForgeIcon(.chevronRight, size: 10).foregroundStyle(theme.ink.tertiary.color)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(
                  theme.surfaces.controlSecondary.color,
                  in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                )
              }
              .buttonStyle(.plain)
            }
          }
        }
      }
    }
  }
}
