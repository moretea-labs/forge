import ForgeExtensionHost
import Foundation
import os

/// Lightweight metadata-only index entry for a conversation thread.
/// Stored in `conversations.json` (schemaVersion = 2) so startup, sidebar listing,
/// and search never load full message histories into memory.
struct ThreadIndexEntry: Codable, Identifiable, Sendable {
  let id: String
  var title: String
  var botId: String?
  var repoId: String?
  var checkoutId: String?
  var projectId: String?
  var requirementId: String?
  var planId: String?
  var canonicalTaskBinding: Bool?
  var pendingClientTurn: PendingClientTurn?
  var readOnly: Bool?
  var readOnlyRepoId: String?
  var readOnlyCheckoutId: String?
  var provider: String?
  var model: String?
  var pendingDraft: String?
  var pendingImagePaths: [String]?
  var pendingContextPaths: [String]?
  var selectedSkillIds: [String]?
  var updatedAt: Date
  var isPinned: Bool?
  var isArchived: Bool?
  var messageCount: Int
  var lastMessagePreview: String?

  init(from thread: ChatThread) {
    self.id = thread.id
    self.title = thread.title
    self.botId = thread.botId
    self.repoId = thread.repoId
    self.checkoutId = thread.checkoutId
    self.projectId = thread.projectId
    self.requirementId = thread.requirementId
    self.planId = thread.planId
    self.canonicalTaskBinding = thread.canonicalTaskBinding
    self.pendingClientTurn = thread.pendingClientTurn
    self.readOnly = thread.readOnly
    self.readOnlyRepoId = thread.readOnlyRepoId
    self.readOnlyCheckoutId = thread.readOnlyCheckoutId
    self.provider = thread.provider
    self.model = thread.model
    self.pendingDraft = thread.pendingDraft
    self.pendingImagePaths = thread.pendingImagePaths
    self.pendingContextPaths = thread.pendingContextPaths
    self.selectedSkillIds = thread.selectedSkillIds
    self.updatedAt = thread.updatedAt
    self.isPinned = thread.isPinned
    self.isArchived = thread.isArchived
    if !thread.messages.isEmpty {
      self.messageCount = thread.messages.count
      let raw = thread.messages.last?.text.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      self.lastMessagePreview = raw.isEmpty ? nil : String(raw.prefix(120))
    } else {
      self.messageCount = thread.cachedMessageCount ?? 0
      self.lastMessagePreview = thread.cachedLastMessagePreview
    }
  }

  func makeStubThread() -> ChatThread {
    ChatThread(
      id: id,
      title: title,
      botId: botId,
      repoId: repoId,
      checkoutId: checkoutId,
      projectId: projectId,
      requirementId: requirementId,
      planId: planId,
      canonicalTaskBinding: canonicalTaskBinding,
      pendingClientTurn: pendingClientTurn,
      readOnly: readOnly,
      readOnlyRepoId: readOnlyRepoId,
      readOnlyCheckoutId: readOnlyCheckoutId,
      provider: provider,
      model: model,
      messages: [],
      pendingDraft: pendingDraft,
      pendingImagePaths: pendingImagePaths,
      pendingContextPaths: pendingContextPaths,
      selectedSkillIds: selectedSkillIds,
      updatedAt: updatedAt,
      isPinned: isPinned,
      isArchived: isArchived,
      cachedMessageCount: messageCount,
      cachedLastMessagePreview: lastMessagePreview
    )
  }
}

struct ThreadStorageIndex: Codable, Sendable {
  static let currentSchemaVersion = 2

  let schemaVersion: Int
  let entries: [ThreadIndexEntry]
  let selectedThreadId: String?
  let selectedProjectId: String?
  let repoId: String?
  let checkoutId: String?
  let bots: [ForgeBotProfile]?
  let selectedBotId: String?

  init(
    entries: [ThreadIndexEntry],
    selectedThreadId: String? = nil,
    selectedProjectId: String?,
    repoId: String?,
    checkoutId: String?,
    bots: [ForgeBotProfile]? = nil,
    selectedBotId: String? = nil
  ) {
    self.schemaVersion = Self.currentSchemaVersion
    self.entries = entries
    self.selectedThreadId = selectedThreadId
    self.selectedProjectId = selectedProjectId
    self.repoId = repoId
    self.checkoutId = checkoutId
    self.bots = bots
    self.selectedBotId = selectedBotId
  }
}

struct ThreadPayloadRecord: Codable, Sendable {
  let threadId: String
  let messages: [ChatMessage]
}

/// Immutable value snapshot handed off from `@MainActor` to `ThreadPersistenceActor`.
/// All writes to `conversations.json` and `.threads/*.json` are serialized through
/// `ThreadPersistenceActor` with monotonic sequence protection to eliminate write races.
struct ThreadPersistenceSnapshot: Sendable {
  let storeURL: URL
  let sequence: UInt64
  let index: ThreadStorageIndex
  let dirtyPayloads: [ThreadPayloadRecord]
  let deletedThreadIds: Set<String>
}

struct ExtensionCatalogDiskSnapshot: Codable, Sendable {
  let entries: [ForgeExtensionRegistryEntry]
  let components: [ForgeComponentManifest]
  let subsystems: [ForgeSubsystemManifest]
}

actor ThreadPersistenceActor {
  static let shared = ThreadPersistenceActor()
  private static let logger = Logger(subsystem: "com.forge.desktop", category: "ThreadPersistence")

  private var latestAppliedSequenceByStore: [URL: UInt64] = [:]
  private(set) var lastExtensionCatalogPersistError: String?

  /// Applies an immutable snapshot off the main actor.
  /// Out-of-order stale snapshots (with a lower sequence than already persisted for `storeURL`)
  /// are discarded so debounced draft writes can never overwrite newer message commits.
  func persistSnapshot(_ snapshot: ThreadPersistenceSnapshot) throws {
    let storeKey = snapshot.storeURL.standardizedFileURL
    if let latest = latestAppliedSequenceByStore[storeKey], snapshot.sequence < latest {
      return
    }

    let fm = FileManager.default
    try fm.createDirectory(
      at: snapshot.storeURL.deletingLastPathComponent(),
      withIntermediateDirectories: true
    )
    let threadsDir = ThreadStorageEngine.threadsDirectory(for: snapshot.storeURL)
    try fm.createDirectory(at: threadsDir, withIntermediateDirectories: true)

    let encoder = JSONEncoder()
    for id in snapshot.deletedThreadIds {
      let fileURL = ThreadStorageEngine.threadFileURL(id: id, storeURL: snapshot.storeURL)
      if fm.fileExists(atPath: fileURL.path) {
        try? fm.removeItem(at: fileURL)
      }
    }

    for record in snapshot.dirtyPayloads {
      let payload = try encoder.encode(record)
      try payload.write(
        to: ThreadStorageEngine.threadFileURL(id: record.threadId, storeURL: snapshot.storeURL),
        options: .atomic
      )
    }

    let indexData = try encoder.encode(snapshot.index)
    try indexData.write(to: snapshot.storeURL, options: .atomic)
    ThreadSQLiteIndexStore.applySnapshot(snapshot)
    latestAppliedSequenceByStore[storeKey] = snapshot.sequence
  }

  /// Throwing disk writer for extension catalog snapshots; creates parent directories if needed.
  static func writeExtensionCatalog(
    _ snapshot: ExtensionCatalogDiskSnapshot,
    to url: URL,
    fileManager: FileManager = .default
  ) throws {
    try fileManager.createDirectory(
      at: url.deletingLastPathComponent(),
      withIntermediateDirectories: true
    )
    let encoded = try JSONEncoder().encode(snapshot)
    try encoded.write(to: url, options: .atomic)
  }

  /// Persists the latest extension catalog snapshot off the main actor for instant cold-start hydration.
  func persistExtensionCatalog(_ snapshot: ExtensionCatalogDiskSnapshot, to url: URL) {
    do {
      try Self.writeExtensionCatalog(snapshot, to: url)
      lastExtensionCatalogPersistError = nil
    } catch {
      let message = error.localizedDescription
      lastExtensionCatalogPersistError = message
      Self.logger.error(
        "persistExtensionCatalog failed for \(url.path, privacy: .public): \(message, privacy: .public)"
      )
    }
  }

  /// Resets sequence tracking for a given store URL (used by tests reusing temp paths).
  func resetSequence(for storeURL: URL) {
    latestAppliedSequenceByStore.removeValue(forKey: storeURL.standardizedFileURL)
  }
}

enum ThreadStorageEngine {
  private static let logger = Logger(subsystem: "com.forge.desktop", category: "ThreadStorageEngine")
  static let maxRetainedThreads = 200

  static func threadsDirectory(for storeURL: URL) -> URL {
    let base = storeURL.deletingPathExtension().lastPathComponent
    return storeURL.deletingLastPathComponent().appendingPathComponent(
      "\(base).threads", isDirectory: true)
  }

  static func sanitizedThreadFilenameComponent(_ id: String) -> String {
    var sanitized = id
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "\\", with: "_")
      .replacingOccurrences(of: "\0", with: "_")
    while sanitized.contains("..") {
      sanitized = sanitized.replacingOccurrences(of: "..", with: "_")
    }
    sanitized = sanitized.trimmingCharacters(in: CharacterSet(charactersIn: "."))
    return sanitized.isEmpty ? "thread-invalid" : sanitized
  }

  static func threadFileURL(id: String, storeURL: URL) -> URL {
    let safeId = sanitizedThreadFilenameComponent(id)
    return threadsDirectory(for: storeURL).appendingPathComponent(
      "\(safeId).json", isDirectory: false)
  }

  private static func quarantineCorruptStore(at storeURL: URL) -> URL? {
    let fm = FileManager.default
    guard fm.fileExists(atPath: storeURL.path) else { return nil }
    let dir = storeURL.deletingLastPathComponent()
    let base = storeURL.deletingPathExtension().lastPathComponent
    let ext = storeURL.pathExtension.isEmpty ? "json" : storeURL.pathExtension
    let stamp = Int64((Date().timeIntervalSince1970 * 1000.0).rounded())
    var candidate = dir.appendingPathComponent("\(base).corrupt-\(stamp).\(ext)")
    var suffix = 1
    while fm.fileExists(atPath: candidate.path) {
      candidate = dir.appendingPathComponent("\(base).corrupt-\(stamp)-\(suffix).\(ext)")
      suffix += 1
    }
    do {
      try fm.moveItem(at: storeURL, to: candidate)
      return candidate
    } catch {
      do {
        try fm.copyItem(at: storeURL, to: candidate)
        return candidate
      } catch {
        return nil
      }
    }
  }

  struct LoadResult {
    var threads: [ChatThread]
    var loadedThreadIds: Set<String>
    var selectedThreadId: String?
    var selectedProjectId: String?
    var repoId: String?
    var checkoutId: String?
    var bots: [ForgeBotProfile] = []
    var selectedBotId: String? = nil
    var migratedFromLegacy: Bool
    var prunedOverflowThreadIds: Set<String> = []
    var quarantinedCorruptStoreURL: URL? = nil
    var recoveryErrorMessage: String? = nil
  }

  static func loadInitial(from storeURL: URL) -> LoadResult? {
    let fm = FileManager.default
    guard fm.fileExists(atPath: storeURL.path) else { return nil }
    guard let data = try? Data(contentsOf: storeURL) else {
      let quarantined = quarantineCorruptStore(at: storeURL)
      let note: String
      if let quarantined {
        note = L10n.t("threadStorage.indexQuarantined", "\(quarantined.lastPathComponent)")
      } else {
        note = L10n.t("threadStorage.indexUnreadable")
      }
      return LoadResult(
        threads: [],
        loadedThreadIds: [],
        selectedThreadId: nil,
        selectedProjectId: nil,
        repoId: nil,
        checkoutId: nil,
        bots: [],
        selectedBotId: nil,
        migratedFromLegacy: false,
        quarantinedCorruptStoreURL: quarantined,
        recoveryErrorMessage: note
      )
    }
    let decoder = JSONDecoder()

    // 1. Try v2 indexed storage
    if let index = try? decoder.decode(ThreadStorageIndex.self, from: data),
      index.schemaVersion == ThreadStorageIndex.currentSchemaVersion
    {
      let entries = Array(index.entries.prefix(maxRetainedThreads))
      let overflowIds = Set(index.entries.dropFirst(maxRetainedThreads).map(\.id))
      var threads = entries.map { $0.makeStubThread() }
      let resolvedSelectedId = resolveSelectedThreadId(
        savedThreadId: index.selectedThreadId,
        repoId: index.repoId,
        threads: threads
      )
      var loadedIds = Set<String>()
      if let targetId = resolvedSelectedId,
        let idx = threads.firstIndex(where: { $0.id == targetId }),
        let messages = loadMessages(threadId: targetId, storeURL: storeURL)
      {
        threads[idx].messages = messages
        threads[idx].cachedMessageCount = messages.count
        loadedIds.insert(targetId)
      }
      // Load any background threads with an interrupted pending client turn before
      // recovery runs, so recovery appends to full history instead of an empty stub.
      for idx in threads.indices where threads[idx].pendingClientTurn != nil {
        let tid = threads[idx].id
        guard !loadedIds.contains(tid) else { continue }
        if let messages = loadMessages(threadId: tid, storeURL: storeURL) {
          threads[idx].messages = messages
          threads[idx].cachedMessageCount = messages.count
          loadedIds.insert(tid)
        }
      }
      return LoadResult(
        threads: threads,
        loadedThreadIds: loadedIds,
        selectedThreadId: resolvedSelectedId,
        selectedProjectId: index.selectedProjectId,
        repoId: index.repoId,
        checkoutId: index.checkoutId,
        bots: index.bots ?? [],
        selectedBotId: index.selectedBotId,
        migratedFromLegacy: false,
        prunedOverflowThreadIds: overflowIds
      )
    }

    // 2. Fallback: migrate v1 monolithic NativeWorkspaceStore or legacy [ChatThread]
    if let legacy = try? NativeWorkspaceStore.decode(data) {
      let savedThreads = Array(legacy.threads.prefix(maxRetainedThreads))
      let overflowIds = Set(legacy.threads.dropFirst(maxRetainedThreads).map(\.id))
      let resolvedSelectedId = resolveSelectedThreadId(
        savedThreadId: legacy.selectedThreadId,
        repoId: legacy.repoId,
        threads: savedThreads
      )
      let loadedIds = Set(savedThreads.map(\.id))
      return LoadResult(
        threads: savedThreads,
        loadedThreadIds: loadedIds,
        selectedThreadId: resolvedSelectedId,
        selectedProjectId: legacy.selectedProjectId,
        repoId: legacy.repoId,
        checkoutId: legacy.checkoutId,
        migratedFromLegacy: true,
        prunedOverflowThreadIds: overflowIds
      )
    }

    // 3. Corrupt file exists on disk: quarantine instead of silently overwriting
    let quarantined = quarantineCorruptStore(at: storeURL)
    let note: String
    if let quarantined {
      note = L10n.t("threadStorage.corruptIndexQuarantined", "\(quarantined.lastPathComponent)")
    } else {
      note = L10n.t("threadStorage.corruptIndexUnrecoverable")
    }
    return LoadResult(
      threads: [],
      loadedThreadIds: [],
      selectedThreadId: nil,
      selectedProjectId: nil,
      repoId: nil,
      checkoutId: nil,
      bots: [],
      selectedBotId: nil,
      migratedFromLegacy: false,
      quarantinedCorruptStoreURL: quarantined,
      recoveryErrorMessage: note
    )
  }

  /// Loads an extension catalog snapshot, returning nil only when missing and throwing on read/decode errors.
  static func loadExtensionCatalogOrThrow(
    from url: URL,
    fileManager: FileManager = .default
  ) throws -> ExtensionCatalogDiskSnapshot? {
    guard fileManager.fileExists(atPath: url.path) else { return nil }
    let data = try Data(contentsOf: url)
    return try JSONDecoder().decode(ExtensionCatalogDiskSnapshot.self, from: data)
  }

  static func loadExtensionCatalog(from url: URL) -> ExtensionCatalogDiskSnapshot? {
    do {
      return try loadExtensionCatalogOrThrow(from: url)
    } catch {
      logger.error(
        "loadExtensionCatalog failed for \(url.path, privacy: .public): \(error.localizedDescription, privacy: .public)"
      )
      return nil
    }
  }

  /// Loads persisted messages for a thread, returning nil only when missing and throwing on read/decode errors.
  static func loadMessagesOrThrow(
    threadId: String,
    storeURL: URL,
    fileManager: FileManager = .default
  ) throws -> [ChatMessage]? {
    let fileURL = threadFileURL(id: threadId, storeURL: storeURL)
    guard fileManager.fileExists(atPath: fileURL.path) else { return nil }
    let data = try Data(contentsOf: fileURL)
    let record = try JSONDecoder().decode(ThreadPayloadRecord.self, from: data)
    return record.messages
  }

  static func loadMessages(threadId: String, storeURL: URL) -> [ChatMessage]? {
    do {
      return try loadMessagesOrThrow(threadId: threadId, storeURL: storeURL)
    } catch {
      let fileURL = threadFileURL(id: threadId, storeURL: storeURL)
      logger.error(
        "loadMessages failed for thread \(threadId, privacy: .public) at \(fileURL.path, privacy: .public): \(error.localizedDescription, privacy: .public)"
      )
      return nil
    }
  }

  static func resolveSelectedThreadId(
    savedThreadId: String?,
    repoId: String?,
    threads: [ChatThread]
  ) -> String? {
    if let savedThreadId, threads.contains(where: { $0.id == savedThreadId }) {
      return savedThreadId
    }
    if repoId == nil,
      let assistantMain =
        threads.first(where: { $0.repoId == nil && $0.hasMessages })
        ?? threads.first(where: { $0.repoId == nil })
    {
      return assistantMain.id
    }
    return threads.first?.id
  }

  static func makeSnapshot(
    threads: [ChatThread],
    dirtyThreadIds: Set<String>,
    deletedThreadIds: Set<String>,
    selectedThreadId: String?,
    selectedProjectId: String?,
    repoId: String?,
    checkoutId: String?,
    bots: [ForgeBotProfile]? = nil,
    selectedBotId: String? = nil,
    sequence: UInt64,
    to storeURL: URL
  ) -> ThreadPersistenceSnapshot {
    let dirtyPayloads =
      threads
      .filter { dirtyThreadIds.contains($0.id) }
      .map { ThreadPayloadRecord(threadId: $0.id, messages: $0.messages) }
    let entries = threads.map { ThreadIndexEntry(from: $0) }
    let index = ThreadStorageIndex(
      entries: entries,
      selectedThreadId: selectedThreadId,
      selectedProjectId: selectedProjectId,
      repoId: repoId,
      checkoutId: checkoutId,
      bots: bots,
      selectedBotId: selectedBotId
    )
    return ThreadPersistenceSnapshot(
      storeURL: storeURL,
      sequence: sequence,
      index: index,
      dirtyPayloads: dirtyPayloads,
      deletedThreadIds: deletedThreadIds
    )
  }
}
