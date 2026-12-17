import Foundation

struct KnowledgeScopeDetail: Codable {
  let kind: String
  let id: String
}

struct KnowledgeProvenanceDetail: Codable {
  let sourceKind: String?
  let recordedAt: String?
}

struct KnowledgeMemoryDetail: Codable, Identifiable {
  let id: String
  let revision: Int?
  let canonicalText: String
  let concepts: [String]
  let facets: [String]
  let confidence: Double?
  let scope: KnowledgeScopeDetail
  let provenance: KnowledgeProvenanceDetail?
}

struct KnowledgeItemDetail: Codable {
  let memory: KnowledgeMemoryDetail
  let recentUsage: KnowledgeRecallUsageDetail?
}

struct KnowledgeAuditDetail: Codable {
  let readonly: Bool
  let advisoryOnly: Bool
  let scopes: [KnowledgeScopeDetail]
  let items: [KnowledgeItemDetail]
  let inspected: Int
  let truncated: Bool
  let gaps: [String]
}

struct KnowledgeRecallItemDetail: Codable {
  let memoryId: String
  let layer: String?
  let text: String
  let revision: Int?
  let scope: KnowledgeScopeDetail?
  let concepts: [String]?
  let facets: [String]?
  let provenance: KnowledgeProvenanceDetail?
  let recentUsage: KnowledgeRecallUsageDetail?

  init(
    memoryId: String,
    layer: String? = nil,
    text: String,
    provenance: KnowledgeProvenanceDetail?,
    recentUsage: KnowledgeRecallUsageDetail?,
    revision: Int? = nil,
    scope: KnowledgeScopeDetail? = nil,
    concepts: [String]? = nil,
    facets: [String]? = nil
  ) {
    self.memoryId = memoryId
    self.layer = layer
    self.text = text
    self.revision = revision
    self.scope = scope
    self.concepts = concepts
    self.facets = facets
    self.provenance = provenance
    self.recentUsage = recentUsage
  }
}

struct KnowledgeResolvedEntityDetail: Codable {
  let projectId: String
  let displayName: String?
  let repositoryId: String?
}

struct KnowledgeEntityResolutionDetail: Codable {
  let mode: String
  let ambiguous: Bool
  let resolved: KnowledgeResolvedEntityDetail?
}

struct KnowledgeRecallUsageDetail: Codable {
  let rejectedCount: Int
  let staleCount: Int
}

struct KnowledgeRepositoryGuidanceDetail: Codable {
  let path: String
  let content: String
  let truncated: Bool
}

struct ContextualKnowledgeDetail: Codable {
  let advisoryOnly: Bool
  let items: [KnowledgeRecallItemDetail]
  let gaps: [String]
}

struct KnowledgeRecallDetail: Codable {
  let advisoryOnly: Bool
  let scopePolicy: String?
  let entityResolution: KnowledgeEntityResolutionDetail?
  let items: [KnowledgeRecallItemDetail]
  let gaps: [String]
  let repositoryGuidance: [KnowledgeRepositoryGuidanceDetail]?
  let contextualKnowledge: ContextualKnowledgeDetail?

  init(
    advisoryOnly: Bool,
    items: [KnowledgeRecallItemDetail],
    gaps: [String],
    repositoryGuidance: [KnowledgeRepositoryGuidanceDetail]? = nil,
    scopePolicy: String? = nil,
    entityResolution: KnowledgeEntityResolutionDetail? = nil,
    contextualKnowledge: ContextualKnowledgeDetail? = nil
  ) {
    self.advisoryOnly = advisoryOnly
    self.scopePolicy = scopePolicy
    self.entityResolution = entityResolution
    self.items = items
    self.gaps = gaps
    self.repositoryGuidance = repositoryGuidance
    self.contextualKnowledge = contextualKnowledge
  }
}
