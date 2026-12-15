import Foundation

@MainActor
extension NativeWorkspace {
  func makePersistenceSnapshot(includeDirtyMessages: Bool) -> ThreadPersistenceSnapshot {
    let activeDraft = composerState.text.isEmpty ? nil : composerState.text
    let threadRepositoryContext = selectedProjectId == nil && repoId == nil ? thread : nil
    let essential = threads.filter {
      $0.pendingClientTurn != nil || $0.id == selectedThreadId || $0.isPinned == true
    }
    let essentialIDs = Set(essential.map(\.id))
    var retained = Array(
      (essential + threads.filter { !essentialIDs.contains($0.id) }).prefix(100))

    if let currentId = selectedThreadId,
      let idx = retained.firstIndex(where: { $0.id == currentId })
    {
      retained[idx].pendingDraft = activeDraft
    }

    var idsToWrite: Set<String> = []
    var idsToDelete: Set<String> = []
    if includeDirtyMessages {
      idsToWrite = dirtyThreadIds
      for item in retained {
        if item.id == selectedThreadId && loadedThreadIds.contains(item.id) {
          idsToWrite.insert(item.id)
        } else if item.messages.count != (item.cachedMessageCount ?? 0) {
          idsToWrite.insert(item.id)
        }
      }
      idsToDelete = deletedThreadIds
      for idx in threads.indices where idsToWrite.contains(threads[idx].id) {
        threads[idx].cachedMessageCount = threads[idx].messages.count
      }
      dirtyThreadIds.removeAll()
      deletedThreadIds.removeAll()
    }

    Self.persistenceSequenceClock &+= 1
    return ThreadStorageEngine.makeSnapshot(
      threads: retained,
      dirtyThreadIds: idsToWrite,
      deletedThreadIds: idsToDelete,
      selectedThreadId: selectedThreadId,
      selectedProjectId: selectedProjectId,
      repoId: repoId ?? threadRepositoryContext?.repoId,
      checkoutId: checkoutId ?? threadRepositoryContext?.checkoutId,
      bots: bots,
      selectedBotId: selectedBotId,
      sequence: Self.persistenceSequenceClock,
      to: store
    )
  }

  func enqueuePersistenceSnapshot(
    _ snapshot: ThreadPersistenceSnapshot,
    surfaceErrors: Bool
  ) {
    let previousTask = lastPersistenceTask
    lastPersistenceTask = Task.detached(priority: .utility) { [weak self] in
      await previousTask?.value
      do {
        try await ThreadPersistenceActor.shared.persistSnapshot(snapshot)
      } catch {
        if surfaceErrors {
          await MainActor.run { [weak self] in
            self?.error = "无法保存会话：\(error.localizedDescription)"
          }
        }
      }
    }
  }

  @discardableResult
  func persist() -> Bool {
    draftSaveTask?.cancel()
    syncActiveComposerDraftToSelectedThread()
    let snapshot = makePersistenceSnapshot(includeDirtyMessages: true)
    enqueuePersistenceSnapshot(snapshot, surfaceErrors: true)
    return true
  }

  @discardableResult
  func persistDurable() async -> Bool {
    draftSaveTask?.cancel()
    syncActiveComposerDraftToSelectedThread()
    let snapshot = makePersistenceSnapshot(includeDirtyMessages: true)
    let previousTask = lastPersistenceTask
    let durableTask = Task.detached(priority: .userInitiated) { () -> String? in
      await previousTask?.value
      do {
        try await ThreadPersistenceActor.shared.persistSnapshot(snapshot)
        return nil
      } catch {
        return error.localizedDescription
      }
    }
    lastPersistenceTask = Task { _ = await durableTask.value }
    if let message = await durableTask.value {
      self.error = "无法保存会话：\(message)"
      return false
    }
    return true
  }

  func flushPersistence() async {
    draftSaveTask?.cancel()
    if let task = lastPersistenceTask {
      await task.value
    }
  }

  func searchConversationHistory(_ query: String, limit: Int = 20) -> [ThreadSearchHit] {
    ThreadSQLiteIndexStore.searchMessages(query: query, storeURL: store, limit: limit)
  }
}
