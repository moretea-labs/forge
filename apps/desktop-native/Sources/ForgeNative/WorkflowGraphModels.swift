import Foundation

struct WorkflowGraphNodeSpec: Identifiable, Equatable, Sendable {
  let nodeId: String
  let kind: String
  let capabilityId: String?
  let workflowId: String?
  let scriptRef: String?
  let approvalPrompt: String?
  let waitSources: [String]
  let joinPolicy: String?

  var id: String { nodeId }

  var isChildWorkflow: Bool {
    kind == "workflow"
      && !(workflowId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
  }

  var displayTitle: String {
    if let workflowId, !workflowId.isEmpty { return workflowId }
    if let capabilityId, !capabilityId.isEmpty { return capabilityId }
    if let scriptRef, !scriptRef.isEmpty { return scriptRef }
    return nodeId
  }

  var kindLabel: String {
    switch kind {
    case "workflow": return L10n.t("workflow.graph.nodeType.subworkflow")
    case "capability": return L10n.t("workflow.graph.nodeType.capability")
    case "script": return L10n.t("workflow.graph.nodeType.script")
    case "approval": return L10n.t("workflow.graph.nodeType.humanApproval")
    case "wait_event": return L10n.t("workflow.graph.nodeType.waitEvent")
    case "branch": return L10n.t("workflow.graph.nodeType.conditionalBranch")
    case "join": return L10n.t("workflow.graph.nodeType.parallelJoin")
    default: return kind
    }
  }
}

struct WorkflowGraphEdgeSpec: Identifiable, Equatable, Sendable {
  let edgeId: String
  let from: String
  let to: String
  let on: String

  var id: String { edgeId }
}

struct WorkflowGraphSpec: Equatable, Sendable {
  let nodes: [WorkflowGraphNodeSpec]
  let edges: [WorkflowGraphEdgeSpec]
}

extension WorkflowCatalogItem {
  var effectiveGraph: WorkflowGraphSpec {
    if let graph, !graph.nodes.isEmpty {
      return graph
    }
    var nodes: [WorkflowGraphNodeSpec] = []
    var edges: [WorkflowGraphEdgeSpec] = []
    for childId in childWorkflowDependencies {
      nodes.append(
        WorkflowGraphNodeSpec(
          nodeId: "wf_\(childId)",
          kind: "workflow",
          capabilityId: nil,
          workflowId: childId,
          scriptRef: nil,
          approvalPrompt: nil,
          waitSources: [],
          joinPolicy: nil
        )
      )
    }
    for capId in capabilityDependencies {
      nodes.append(
        WorkflowGraphNodeSpec(
          nodeId: "cap_\(capId)",
          kind: "capability",
          capabilityId: capId,
          workflowId: nil,
          scriptRef: nil,
          approvalPrompt: nil,
          waitSources: [],
          joinPolicy: nil
        )
      )
    }
    if nodes.count > 1 {
      for idx in 0..<(nodes.count - 1) {
        edges.append(
          WorkflowGraphEdgeSpec(
            edgeId: "synth_\(idx)",
            from: nodes[idx].nodeId,
            to: nodes[idx + 1].nodeId,
            on: "success"
          )
        )
      }
    }
    if nodes.isEmpty {
      nodes.append(
        WorkflowGraphNodeSpec(
          nodeId: workflowId,
          kind: engine == "sequence_v1" ? "script" : "capability",
          capabilityId: displayTitle,
          workflowId: nil,
          scriptRef: engine == "sequence_v1" ? displayTitle : nil,
          approvalPrompt: nil,
          waitSources: [],
          joinPolicy: nil
        )
      )
    }
    return WorkflowGraphSpec(nodes: nodes, edges: edges)
  }
}

extension NativeWorkspace {
  nonisolated static func parseGraphSpec(_ raw: Any?) -> WorkflowGraphSpec? {
    guard let dict = raw as? [String: Any] else { return nil }
    let rawNodes = (dict["nodes"] as? [[String: Any]]) ?? []
    let nodes: [WorkflowGraphNodeSpec] = rawNodes.compactMap { item in
      guard
        let nodeId = (item["nodeId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
        !nodeId.isEmpty
      else { return nil }
      let kind = (item["kind"] as? String) ?? "capability"
      return WorkflowGraphNodeSpec(
        nodeId: nodeId,
        kind: kind,
        capabilityId: item["capabilityId"] as? String,
        workflowId: item["workflowId"] as? String,
        scriptRef: item["scriptRef"] as? String,
        approvalPrompt: item["approvalPrompt"] as? String,
        waitSources: (item["waitSources"] as? [String]) ?? [],
        joinPolicy: item["joinPolicy"] as? String
      )
    }
    let rawEdges = (dict["edges"] as? [[String: Any]]) ?? []
    let edges: [WorkflowGraphEdgeSpec] = rawEdges.enumerated().compactMap { idx, item in
      guard let from = item["from"] as? String,
        let to = item["to"] as? String
      else { return nil }
      let edgeId = (item["edgeId"] as? String) ?? "edge_\(idx)"
      let on = (item["on"] as? String) ?? "success"
      return WorkflowGraphEdgeSpec(edgeId: edgeId, from: from, to: to, on: on)
    }
    guard !nodes.isEmpty else { return nil }
    return WorkflowGraphSpec(nodes: nodes, edges: edges)
  }
}
