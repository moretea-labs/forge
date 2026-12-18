import Foundation

struct KnowledgeScopeDetail: Codable {
  let kind: String
  let id: String
}

struct KnowledgeProvenanceDetail: Codable {
  let sourceKind: String?
  let recordedAt: String?
}

struct KnowledgeRelationDetail: Codable, Identifiable {
  let id: String
  let fromId: String
  let toId: String
  let relation: String
  let weight: Double?
  let recordedAt: String?
}

struct KnowledgeMemoryDetail: Codable, Identifiable {
  let id: String
  let revision: Int?
  let canonicalText: String
  let concepts: [String]
  let facets: [String]
  let confidence: Double?
  let utility: Double?
  let tier: String?
  let scope: KnowledgeScopeDetail
  let provenance: KnowledgeProvenanceDetail?

  init(
    id: String,
    revision: Int?,
    canonicalText: String,
    concepts: [String],
    facets: [String],
    confidence: Double?,
    scope: KnowledgeScopeDetail,
    provenance: KnowledgeProvenanceDetail?,
    utility: Double? = nil,
    tier: String? = nil
  ) {
    self.id = id
    self.revision = revision
    self.canonicalText = canonicalText
    self.concepts = concepts
    self.facets = facets
    self.confidence = confidence
    self.utility = utility
    self.tier = tier
    self.scope = scope
    self.provenance = provenance
  }
}

struct KnowledgeItemDetail: Codable {
  let memory: KnowledgeMemoryDetail
  let layer: String?
  let relations: [KnowledgeRelationDetail]?
  let recentUsage: KnowledgeRecallUsageDetail?
  let derivedCount: Int?
  let derivedIds: [String]?

  init(
    memory: KnowledgeMemoryDetail,
    recentUsage: KnowledgeRecallUsageDetail?,
    layer: String? = nil,
    relations: [KnowledgeRelationDetail]? = nil,
    derivedCount: Int? = nil,
    derivedIds: [String]? = nil
  ) {
    self.memory = memory
    self.layer = layer
    self.relations = relations
    self.recentUsage = recentUsage
    self.derivedCount = derivedCount
    self.derivedIds = derivedIds
  }
}

struct KnowledgeAuditDetail: Codable {
  let readonly: Bool
  let advisoryOnly: Bool
  let scopes: [KnowledgeScopeDetail]
  let items: [KnowledgeItemDetail]
  let inspected: Int
  let totalCount: Int?
  let offset: Int?
  let hasMore: Bool?
  let truncated: Bool
  let gaps: [String]

  init(
    readonly: Bool,
    advisoryOnly: Bool,
    scopes: [KnowledgeScopeDetail],
    items: [KnowledgeItemDetail],
    inspected: Int,
    truncated: Bool,
    gaps: [String],
    totalCount: Int? = nil,
    offset: Int? = nil,
    hasMore: Bool? = nil
  ) {
    self.readonly = readonly
    self.advisoryOnly = advisoryOnly
    self.scopes = scopes
    self.items = items
    self.inspected = inspected
    self.totalCount = totalCount
    self.offset = offset
    self.hasMore = hasMore
    self.truncated = truncated
    self.gaps = gaps
  }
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

struct MemoryOverviewLayerMix: Codable {
  let memory: Int
  let knowledge: Int
}

struct MemoryOverviewThemeDetail: Codable, Identifiable {
  let themeId: String
  let title: String
  let summary: String
  let sourceMemoryIds: [String]
  let layerMix: MemoryOverviewLayerMix
  let latestRecordedAt: String?

  var id: String { themeId }
}

struct MemoryOverviewSnapshotDetail: Codable {
  let scopeKey: String
  let sourceDigest: String
  let synthesizedBy: String
  let summary: String
  let themes: [MemoryOverviewThemeDetail]
  let attentionNotes: [String]
  let memoryCount: Int
  let consolidatedCount: Int
  let updatedAt: String
  let cached: Bool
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
