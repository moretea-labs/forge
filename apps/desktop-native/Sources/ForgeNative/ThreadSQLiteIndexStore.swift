import Foundation
import SQLite3

private let forgeSQLiteTransient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

struct ThreadSearchHit: Equatable, Sendable, Identifiable {
  let threadId: String
  let messageId: String?
  let title: String
  let snippet: String

  var id: String { "\(threadId):\(messageId ?? "title")" }
}

/// Off-main-thread SQLite + FTS5 index store for conversation threads and messages (P2-1).
/// Mirrors `ThreadPersistenceSnapshot` writes from `ThreadPersistenceActor` and enables
/// full-text search across all persisted threads without loading `.threads/*.json` into RAM.
enum ThreadSQLiteIndexStore {
  static func sqliteURL(for storeURL: URL) -> URL {
    let base = storeURL.deletingPathExtension().lastPathComponent
    return storeURL.deletingLastPathComponent().appendingPathComponent("\(base).sqlite")
  }

  static func applySnapshot(_ snapshot: ThreadPersistenceSnapshot) {
    let dbURL = sqliteURL(for: snapshot.storeURL)
    var db: OpaquePointer?
    guard
      sqlite3_open_v2(
        dbURL.path,
        &db,
        SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX,
        nil
      ) == SQLITE_OK, let db
    else {
      if let db { sqlite3_close(db) }
      return
    }
    defer { sqlite3_close(db) }

    guard ensureSchema(db) else { return }

    let titleById = Dictionary(
      snapshot.index.entries.map { ($0.id, $0.title) }, uniquingKeysWith: { first, _ in first }
    )

    guard exec(db, "BEGIN IMMEDIATE;") else { return }
    var committed = false
    defer {
      if !committed { _ = exec(db, "ROLLBACK;") }
    }

    for deletedId in snapshot.deletedThreadIds {
      deleteThread(db, threadId: deletedId)
    }

    for entry in snapshot.index.entries {
      upsertThreadMetadata(db, entry: entry)
    }

    if !snapshot.dirtyPayloads.isEmpty {
      for record in snapshot.dirtyPayloads {
        let title = titleById[record.threadId] ?? ""
        replaceThreadMessages(
          db, threadId: record.threadId, title: title, messages: record.messages)
      }
    }

    if exec(db, "COMMIT;") {
      committed = true
    }
  }

  static func searchMessages(
    query: String,
    storeURL: URL,
    limit: Int = 20
  ) -> [ThreadSearchHit] {
    let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return [] }

    let dbURL = sqliteURL(for: storeURL)
    guard FileManager.default.fileExists(atPath: dbURL.path) else { return [] }

    var db: OpaquePointer?
    guard
      sqlite3_open_v2(
        dbURL.path,
        &db,
        SQLITE_OPEN_READONLY | SQLITE_OPEN_FULLMUTEX,
        nil
      ) == SQLITE_OK, let db
    else {
      if let db { sqlite3_close(db) }
      return []
    }
    defer { sqlite3_close(db) }
    _ = exec(db, "PRAGMA busy_timeout=2000;")

    let cappedLimit = max(1, min(limit, 100))
    if let ftsQuery = buildFTSQuery(trimmed) {
      let ftsHits = queryFTS(db, ftsQuery: ftsQuery, limit: cappedLimit)
      if !ftsHits.isEmpty {
        return ftsHits
      }
    }
    return queryFallbackLike(db, query: trimmed, limit: cappedLimit)
  }

  // MARK: - Private SQLite Helpers

  private static func ensureSchema(_ db: OpaquePointer) -> Bool {
    let pragmas = """
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      PRAGMA busy_timeout=2000;
      """
    _ = exec(db, pragmas)

    let tables = """
      CREATE TABLE IF NOT EXISTS threads (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        bot_id TEXT,
        repo_id TEXT,
        project_id TEXT,
        updated_at REAL NOT NULL,
        message_count INTEGER NOT NULL,
        last_preview TEXT
      );
      CREATE TABLE IF NOT EXISTS thread_messages (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        role TEXT NOT NULL,
        text TEXT NOT NULL,
        created_at REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_thread_messages_thread_id ON thread_messages(thread_id);
      """
    guard exec(db, tables) else { return false }

    _ = exec(
      db,
      """
      CREATE VIRTUAL TABLE IF NOT EXISTS thread_messages_fts
      USING fts5(thread_id UNINDEXED, message_id UNINDEXED, title, text, tokenize='unicode61');
      """
    )
    return true
  }

  private static func deleteThread(_ db: OpaquePointer, threadId: String) {
    runPrepared(db, "DELETE FROM thread_messages WHERE thread_id = ?;") { stmt in
      bindText(stmt, 1, threadId)
    }
    runPrepared(db, "DELETE FROM thread_messages_fts WHERE thread_id = ?;") { stmt in
      bindText(stmt, 1, threadId)
    }
    runPrepared(db, "DELETE FROM threads WHERE id = ?;") { stmt in
      bindText(stmt, 1, threadId)
    }
  }

  private static func upsertThreadMetadata(_ db: OpaquePointer, entry: ThreadIndexEntry) {
    let sql = """
      INSERT INTO threads (id, title, bot_id, repo_id, project_id, updated_at, message_count, last_preview)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        bot_id = excluded.bot_id,
        repo_id = excluded.repo_id,
        project_id = excluded.project_id,
        updated_at = excluded.updated_at,
        message_count = excluded.message_count,
        last_preview = excluded.last_preview;
      """
    runPrepared(db, sql) { stmt in
      bindText(stmt, 1, entry.id)
      bindText(stmt, 2, entry.title)
      bindOptionalText(stmt, 3, entry.botId)
      bindOptionalText(stmt, 4, entry.repoId)
      bindOptionalText(stmt, 5, entry.projectId)
      sqlite3_bind_double(stmt, 6, entry.updatedAt.timeIntervalSince1970)
      sqlite3_bind_int64(stmt, 7, Int64(entry.messageCount))
      bindOptionalText(stmt, 8, entry.lastMessagePreview)
    }
  }

  private static func replaceThreadMessages(
    _ db: OpaquePointer,
    threadId: String,
    title: String,
    messages: [ChatMessage]
  ) {
    runPrepared(db, "DELETE FROM thread_messages WHERE thread_id = ?;") { stmt in
      bindText(stmt, 1, threadId)
    }
    runPrepared(db, "DELETE FROM thread_messages_fts WHERE thread_id = ?;") { stmt in
      bindText(stmt, 1, threadId)
    }

    let insertMsg = """
      INSERT OR REPLACE INTO thread_messages (id, thread_id, role, text, created_at)
      VALUES (?, ?, ?, ?, ?);
      """
    let insertFts = """
      INSERT INTO thread_messages_fts (thread_id, message_id, title, text)
      VALUES (?, ?, ?, ?);
      """
    var msgStmt: OpaquePointer?
    var ftsStmt: OpaquePointer?
    let hasMsgStmt = sqlite3_prepare_v2(db, insertMsg, -1, &msgStmt, nil) == SQLITE_OK
    let hasFtsStmt = sqlite3_prepare_v2(db, insertFts, -1, &ftsStmt, nil) == SQLITE_OK
    defer {
      if let msgStmt { sqlite3_finalize(msgStmt) }
      if let ftsStmt { sqlite3_finalize(ftsStmt) }
    }
    for msg in messages {
      if hasMsgStmt, let stmt = msgStmt {
        sqlite3_reset(stmt)
        sqlite3_clear_bindings(stmt)
        bindText(stmt, 1, msg.id)
        bindText(stmt, 2, threadId)
        bindText(stmt, 3, msg.role)
        bindText(stmt, 4, msg.text)
        sqlite3_bind_double(stmt, 5, msg.createdAt.timeIntervalSince1970)
        _ = sqlite3_step(stmt)
      }
      if hasFtsStmt, let stmt = ftsStmt {
        sqlite3_reset(stmt)
        sqlite3_clear_bindings(stmt)
        bindText(stmt, 1, threadId)
        bindText(stmt, 2, msg.id)
        bindText(stmt, 3, title)
        bindText(stmt, 4, msg.text)
        _ = sqlite3_step(stmt)
      }
    }
  }

  private static func buildFTSQuery(_ raw: String) -> String? {
    let tokens =
      raw
      .components(separatedBy: .whitespacesAndNewlines)
      .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty }
    guard !tokens.isEmpty else { return nil }
    return tokens.map { token in
      let escaped = token.replacingOccurrences(of: "\"", with: "\"\"")
      return "\"\(escaped)\"*"
    }.joined(separator: " AND ")
  }

  private static func queryFTS(
    _ db: OpaquePointer,
    ftsQuery: String,
    limit: Int
  ) -> [ThreadSearchHit] {
    let sql = """
      SELECT thread_id, message_id, title, snippet(thread_messages_fts, 3, '', '', '…', 18)
      FROM thread_messages_fts
      WHERE thread_messages_fts MATCH ?
      ORDER BY bm25(thread_messages_fts)
      LIMIT ?;
      """
    var stmt: OpaquePointer?
    guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else { return [] }
    defer { sqlite3_finalize(stmt) }

    bindText(stmt, 1, ftsQuery)
    sqlite3_bind_int(stmt, 2, Int32(limit))

    var hits: [ThreadSearchHit] = []
    while sqlite3_step(stmt) == SQLITE_ROW {
      let threadId = columnText(stmt, 0) ?? ""
      let messageId = columnText(stmt, 1)
      let title = columnText(stmt, 2) ?? ""
      let snippet = columnText(stmt, 3) ?? ""
      if !threadId.isEmpty {
        hits.append(
          ThreadSearchHit(
            threadId: threadId, messageId: messageId, title: title, snippet: snippet
          ))
      }
    }
    return hits
  }

  private static func escapeLikePattern(_ query: String) -> String {
    query
      .replacingOccurrences(of: "\\", with: "\\\\")
      .replacingOccurrences(of: "%", with: "\\%")
      .replacingOccurrences(of: "_", with: "\\_")
  }

  private static func queryFallbackLike(
    _ db: OpaquePointer,
    query: String,
    limit: Int
  ) -> [ThreadSearchHit] {
    let pattern = "%\(escapeLikePattern(query))%"
    let sql = """
      SELECT tm.thread_id, tm.id, COALESCE(t.title, ''), substr(tm.text, 1, 140)
      FROM thread_messages tm
      LEFT JOIN threads t ON t.id = tm.thread_id
      WHERE tm.text LIKE ? ESCAPE '\\' OR t.title LIKE ? ESCAPE '\\'
      ORDER BY tm.created_at DESC
      LIMIT ?;
      """
    var stmt: OpaquePointer?
    guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else { return [] }
    defer { sqlite3_finalize(stmt) }

    bindText(stmt, 1, pattern)
    bindText(stmt, 2, pattern)
    sqlite3_bind_int(stmt, 3, Int32(limit))

    var hits: [ThreadSearchHit] = []
    var seenThreadIds = Set<String>()
    while sqlite3_step(stmt) == SQLITE_ROW {
      let threadId = columnText(stmt, 0) ?? ""
      let messageId = columnText(stmt, 1)
      let title = columnText(stmt, 2) ?? ""
      let snippet = columnText(stmt, 3) ?? ""
      if !threadId.isEmpty {
        seenThreadIds.insert(threadId)
        hits.append(
          ThreadSearchHit(
            threadId: threadId, messageId: messageId, title: title, snippet: snippet
          ))
      }
    }
    if hits.count < limit {
      let titleSql = """
        SELECT id, title, COALESCE(last_preview, '')
        FROM threads
        WHERE title LIKE ? ESCAPE '\\'
        ORDER BY updated_at DESC
        LIMIT ?;
        """
      var titleStmt: OpaquePointer?
      if sqlite3_prepare_v2(db, titleSql, -1, &titleStmt, nil) == SQLITE_OK, let titleStmt {
        defer { sqlite3_finalize(titleStmt) }
        bindText(titleStmt, 1, pattern)
        sqlite3_bind_int(titleStmt, 2, Int32(limit))
        while hits.count < limit && sqlite3_step(titleStmt) == SQLITE_ROW {
          let threadId = columnText(titleStmt, 0) ?? ""
          let title = columnText(titleStmt, 1) ?? ""
          let preview = columnText(titleStmt, 2) ?? ""
          if !threadId.isEmpty && !seenThreadIds.contains(threadId) {
            seenThreadIds.insert(threadId)
            hits.append(
              ThreadSearchHit(
                threadId: threadId, messageId: nil, title: title, snippet: preview
              ))
          }
        }
      }
    }
    return hits
  }

  @discardableResult
  private static func exec(_ db: OpaquePointer, _ sql: String) -> Bool {
    sqlite3_exec(db, sql, nil, nil, nil) == SQLITE_OK
  }

  private static func runPrepared(
    _ db: OpaquePointer,
    _ sql: String,
    bind: (OpaquePointer) -> Void
  ) {
    var stmt: OpaquePointer?
    guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else { return }
    defer { sqlite3_finalize(stmt) }
    bind(stmt)
    _ = sqlite3_step(stmt)
  }

  private static func bindText(_ stmt: OpaquePointer, _ index: Int32, _ value: String) {
    sqlite3_bind_text(stmt, index, value, -1, forgeSQLiteTransient)
  }

  private static func bindOptionalText(_ stmt: OpaquePointer, _ index: Int32, _ value: String?) {
    if let value {
      sqlite3_bind_text(stmt, index, value, -1, forgeSQLiteTransient)
    } else {
      sqlite3_bind_null(stmt, index)
    }
  }

  private static func columnText(_ stmt: OpaquePointer, _ index: Int32) -> String? {
    guard let ptr = sqlite3_column_text(stmt, index) else { return nil }
    return String(cString: ptr)
  }
}
