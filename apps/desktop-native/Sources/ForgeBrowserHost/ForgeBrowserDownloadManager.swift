import Foundation
import WebKit
import os

public enum ForgeBrowserDownloadStatus: String, Codable, Equatable, Sendable {
  case inProgress = "in_progress"
  case completed
  case failed
}

public struct ForgeBrowserDownloadRecord: Identifiable, Codable, Equatable, Sendable {
  public let id: String
  public let tabId: String
  public let profile: String
  public var sourceURL: String
  public var suggestedFilename: String
  public var localPath: String?
  public var mimeType: String?
  public var bytesWritten: Int64
  public var status: ForgeBrowserDownloadStatus
  public var errorMessage: String?
  public let startedAt: String
  public var finishedAt: String?

  public init(
    id: String,
    tabId: String,
    profile: String,
    sourceURL: String,
    suggestedFilename: String,
    localPath: String? = nil,
    mimeType: String? = nil,
    bytesWritten: Int64 = 0,
    status: ForgeBrowserDownloadStatus = .inProgress,
    errorMessage: String? = nil,
    startedAt: String,
    finishedAt: String? = nil
  ) {
    self.id = id
    self.tabId = tabId
    self.profile = profile
    self.sourceURL = sourceURL
    self.suggestedFilename = suggestedFilename
    self.localPath = localPath
    self.mimeType = mimeType
    self.bytesWritten = bytesWritten
    self.status = status
    self.errorMessage = errorMessage
    self.startedAt = startedAt
    self.finishedAt = finishedAt
  }
}

@MainActor
public final class ForgeBrowserDownloadManager: NSObject, ObservableObject, WKDownloadDelegate {
  private static let logger = Logger(
    subsystem: "com.forge.desktop", category: "ForgeBrowserDownloadManager")

  @Published public private(set) var downloads: [ForgeBrowserDownloadRecord] = []

  private struct DownloadWaiter {
    let id: UUID
    let tabId: String?
    let since: Date?
    let continuation: CheckedContinuation<ForgeBrowserDownloadRecord, Error>
    let timeoutTask: Task<Void, Never>
  }

  public let baseDirectory: URL
  private var activeDownloads: [ObjectIdentifier: String] = [:]
  private var waiters: [DownloadWaiter] = []

  public init(baseDirectory: URL? = nil) {
    self.baseDirectory = baseDirectory ?? Self.defaultBaseDirectory()
    super.init()
  }

  public nonisolated static func defaultBaseDirectory() -> URL {
    FileManager.default.homeDirectoryForCurrentUser
      .appendingPathComponent(".forge", isDirectory: true)
      .appendingPathComponent("runtime", isDirectory: true)
      .appendingPathComponent("browser-downloads", isDirectory: true)
  }

  private nonisolated static let unsafeFilenameCharsRegex = try? NSRegularExpression(
    pattern: "[/:\\\0]"
  )

  public nonisolated static func sanitizeFilename(_ raw: String, fallbackId: String) -> String {
    let trimmed = (raw as NSString).lastPathComponent
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let base: String
    if let regex = unsafeFilenameCharsRegex {
      let range = NSRange(trimmed.startIndex..<trimmed.endIndex, in: trimmed)
      base = regex.stringByReplacingMatches(
        in: trimmed, options: [], range: range, withTemplate: "_")
    } else {
      base = trimmed
    }
    if base.isEmpty || base == "." || base == ".." {
      return "download-\(fallbackId.prefix(8))"
    }
    return String(base.prefix(160))
  }

  public func attach(_ download: WKDownload, tabId: String, profile: String) {
    let id = "dl_" + UUID().uuidString.prefix(10).lowercased()
    let sourceURL = download.originalRequest?.url?.absoluteString ?? ""
    let record = ForgeBrowserDownloadRecord(
      id: id,
      tabId: tabId,
      profile: ForgeBrowserProfileStore.normalizeProfileId(profile),
      sourceURL: sourceURL,
      suggestedFilename: Self.sanitizeFilename(
        download.originalRequest?.url?.lastPathComponent ?? "", fallbackId: id),
      startedAt: ForgeBrowserISO8601.nowString()
    )
    activeDownloads[ObjectIdentifier(download)] = id
    downloads.insert(record, at: 0)
    while downloads.count > 50,
      let staleIdx = downloads.lastIndex(where: { $0.status != .inProgress })
    {
      downloads.remove(at: staleIdx)
    }
    download.delegate = self
  }

  public func list(tabId: String? = nil, profile: String? = nil) -> [ForgeBrowserDownloadRecord] {
    downloads.filter { rec in
      if let tabId, !tabId.isEmpty, rec.tabId != tabId { return false }
      if let profile, !profile.isEmpty,
        rec.profile != ForgeBrowserProfileStore.normalizeProfileId(profile)
      {
        return false
      }
      return true
    }
  }

  public func clearHistory() {
    downloads.removeAll { $0.status != .inProgress }
  }

  public func waitForDownload(
    tabId: String? = nil,
    since: Date? = nil,
    timeoutMs: Int = 30_000
  ) async throws -> ForgeBrowserDownloadRecord {
    if let existing = downloads.first(where: { rec in
      guard rec.status == .completed else { return false }
      if let tabId, !tabId.isEmpty, rec.tabId != tabId { return false }
      if let since, let finished = rec.finishedAt.flatMap({ ForgeBrowserISO8601.date(from: $0) }),
        finished < since
      {
        return false
      }
      return true
    }) {
      return existing
    }

    try Task.checkCancellation()
    let waiterId = UUID()
    let timeoutNs = UInt64(min(max(timeoutMs, 200), 600_000)) * 1_000_000
    return try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { cont in
        if Task.isCancelled {
          cont.resume(throwing: CancellationError())
          return
        }
        let timeoutTask = Task { @MainActor [weak self] in
          try? await Task.sleep(nanoseconds: timeoutNs)
          guard !Task.isCancelled else { return }
          self?.resolveWaiter(
            id: waiterId,
            with: .failure(
              ForgeBrowserError.navigationTimeout(
                "Download did not complete within \(timeoutMs)ms"))
          )
        }
        waiters.append(
          DownloadWaiter(
            id: waiterId, tabId: tabId, since: since,
            continuation: cont, timeoutTask: timeoutTask
          ))
      }
    } onCancel: {
      Task { @MainActor [weak self] in
        self?.resolveWaiter(id: waiterId, with: .failure(CancellationError()))
      }
    }
  }

  private func resolveWaiter(
    id: UUID, with result: Result<ForgeBrowserDownloadRecord, Error>
  ) {
    guard let idx = waiters.firstIndex(where: { $0.id == id }) else { return }
    let entry = waiters.remove(at: idx)
    entry.timeoutTask.cancel()
    entry.continuation.resume(with: result)
  }

  func resolveDestinationURL(profile: String, filename: String) throws -> URL {
    let dir = baseDirectory.appendingPathComponent(
      ForgeBrowserProfileStore.normalizeProfileId(profile), isDirectory: true)
    do {
      try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    } catch {
      Self.logger.error(
        "Failed to create download directory \(dir.path, privacy: .public): \(error.localizedDescription, privacy: .public)"
      )
      throw error
    }
    var candidate = dir.appendingPathComponent(filename)
    let stem = candidate.deletingPathExtension().lastPathComponent
    let ext = candidate.pathExtension
    var index = 2
    while FileManager.default.fileExists(atPath: candidate.path) {
      let nextName = ext.isEmpty ? "\(stem)-\(index)" : "\(stem)-\(index).\(ext)"
      candidate = dir.appendingPathComponent(nextName)
      index += 1
    }
    return candidate
  }

  public nonisolated func download(
    _ download: WKDownload,
    decideDestinationUsing response: URLResponse,
    suggestedFilename: String,
    completionHandler: @escaping (URL?) -> Void
  ) {
    Task { @MainActor [weak self] in
      guard let self, let id = self.activeDownloads[ObjectIdentifier(download)],
        let idx = self.downloads.firstIndex(where: { $0.id == id })
      else {
        completionHandler(nil)
        return
      }
      let safeName = Self.sanitizeFilename(suggestedFilename, fallbackId: id)
      self.downloads[idx].suggestedFilename = safeName
      self.downloads[idx].mimeType = response.mimeType
      if let url = response.url?.absoluteString, !url.isEmpty {
        self.downloads[idx].sourceURL = url
      }
      do {
        let dest = try self.resolveDestinationURL(
          profile: self.downloads[idx].profile, filename: safeName)
        self.downloads[idx].localPath = dest.path
        completionHandler(dest)
      } catch {
        self.activeDownloads.removeValue(forKey: ObjectIdentifier(download))
        self.downloads[idx].status = .failed
        self.downloads[idx].errorMessage = ForgeBridgeErrorLocalizer.presentableNotice(
          error.localizedDescription
        ).message
        self.downloads[idx].finishedAt = ForgeBrowserISO8601.nowString()
        let failedTabId = self.downloads[idx].tabId
        self.resolveMatchingWaiters(with: .failure(error), tabId: failedTabId)
        completionHandler(nil)
      }
    }
  }

  public nonisolated func downloadDidFinish(_ download: WKDownload) {
    Task { @MainActor [weak self] in
      guard let self, let id = self.activeDownloads.removeValue(forKey: ObjectIdentifier(download)),
        let idx = self.downloads.firstIndex(where: { $0.id == id })
      else { return }
      if let path = self.downloads[idx].localPath,
        let attrs = try? FileManager.default.attributesOfItem(atPath: path),
        let size = attrs[.size] as? NSNumber
      {
        self.downloads[idx].bytesWritten = size.int64Value
      }
      self.downloads[idx].status = .completed
      self.downloads[idx].finishedAt = ForgeBrowserISO8601.nowString()
      let finished = self.downloads[idx]
      self.resolveMatchingWaiters(with: .success(finished), tabId: finished.tabId)
    }
  }

  public nonisolated func download(
    _ download: WKDownload,
    didFailWithError error: Error,
    resumeData: Data?
  ) {
    Task { @MainActor [weak self] in
      guard let self, let id = self.activeDownloads.removeValue(forKey: ObjectIdentifier(download)),
        let idx = self.downloads.firstIndex(where: { $0.id == id })
      else { return }
      self.downloads[idx].status = .failed
      self.downloads[idx].errorMessage = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      self.downloads[idx].finishedAt = ForgeBrowserISO8601.nowString()
      let failedTabId = self.downloads[idx].tabId
      self.resolveMatchingWaiters(with: .failure(error), tabId: failedTabId)
    }
  }

  private func resolveMatchingWaiters(
    with result: Result<ForgeBrowserDownloadRecord, Error>, tabId: String
  ) {
    var remaining: [DownloadWaiter] = []
    for waiter in waiters {
      if waiter.tabId == nil || waiter.tabId?.isEmpty == true || waiter.tabId == tabId {
        waiter.timeoutTask.cancel()
        waiter.continuation.resume(with: result)
      } else {
        remaining.append(waiter)
      }
    }
    waiters = remaining
  }
}
