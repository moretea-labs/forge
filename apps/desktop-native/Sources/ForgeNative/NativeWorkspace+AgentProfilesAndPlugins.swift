import Combine
import ForgeExtensionHost
import Foundation
import SwiftUI

@MainActor
extension NativeWorkspace {
  nonisolated static func selectedSkillContexts(_ result: [String: Any])
    -> (items: [AgentSelectedSkillContext], missingIds: [String])?
  {
    guard let rows = result["items"] as? [[String: Any]],
      let missingIds = result["missingIds"] as? [String]
    else { return nil }
    let items = rows.compactMap { row -> AgentSelectedSkillContext? in
      guard let id = row["id"] as? String, !id.isEmpty,
        let name = row["name"] as? String, !name.isEmpty,
        let scope = row["scope"] as? String,
        let source = row["source"] as? String,
        let instructions = row["instructions"] as? String, !instructions.isEmpty,
        let contentSha256 = row["contentSha256"] as? String, !contentSha256.isEmpty
      else { return nil }
      return AgentSelectedSkillContext(
        id: id, name: name, scope: scope, source: source,
        instructions: instructions, contentSha256: contentSha256)
    }
    guard items.count == rows.count else { return nil }
    return (items, missingIds)
  }

  nonisolated static func agentProfileConsultationResult(_ result: [String: Any])
    -> (item: AgentProfileConsultationContext?, missing: Bool)?
  {
    guard let missing = result["missing"] as? Bool else { return nil }
    if missing { return (nil, true) }
    guard let row = result["item"] as? [String: Any],
      let id = row["id"] as? String, !id.isEmpty,
      let name = row["name"] as? String, !name.isEmpty,
      let description = row["description"] as? String, !description.isEmpty,
      let scope = row["scope"] as? String, !scope.isEmpty,
      let source = row["source"] as? String, !source.isEmpty,
      let instructions = row["instructions"] as? String, !instructions.isEmpty,
      let contentSha256 = row["contentSha256"] as? String, !contentSha256.isEmpty
    else { return nil }
    return (
      AgentProfileConsultationContext(
        id: id,
        name: name,
        description: description,
        scope: scope,
        source: source,
        instructions: instructions,
        model: row["model"] as? String,
        contentSha256: contentSha256),
      false
    )
  }

  func loadAgentProfileConsultation(
    for profile: AgentProfileExtensionItem,
    thread: ChatThread
  ) async throws -> AgentProfileConsultationContext {
    guard let repoId = thread.repoId else {
      throw ForgeBridgeError.remote("FORGE_DESKTOP_AGENT_PROFILE_REPOSITORY_REQUIRED")
    }
    var arguments: [String: Any] = [
      "repoId": repoId,
      "profileId": profile.id,
    ]
    if let checkoutId = thread.checkoutId { arguments["checkoutId"] = checkoutId }
    let value = try await ForgeBridge.request("read_agent_profile", arguments)
    guard let resolved = Self.agentProfileConsultationResult(value) else {
      throw ForgeBridgeError.remote("FORGE_DESKTOP_AGENT_PROFILE_RESULT_INVALID")
    }
    guard !resolved.missing, let item = resolved.item else {
      throw ForgeBridgeError.remote("FORGE_DESKTOP_AGENT_PROFILE_UNAVAILABLE")
    }
    return item
  }

  nonisolated static func agentProfilePlanningSnapshot(
    requirement: RequirementRecordDetail?,
    plan: PlanRecordDetail?
  ) -> String? {
    var sections: [String] = []
    if let requirement {
      var lines = [
        "Requirement \(requirement.requirementId) @ r\(requirement.revision)",
        "Title: \(requirement.title)",
        "State: \(requirement.state)",
        "Outcome: \(requirement.outcomeStatement)",
      ]
      if !requirement.acceptanceCriteria.isEmpty {
        lines.append("Acceptance criteria:")
        lines.append(contentsOf: requirement.acceptanceCriteria.prefix(12).map { "- \($0)" })
      }
      if !requirement.remainingWork.isEmpty {
        lines.append("Remaining work:")
        lines.append(contentsOf: requirement.remainingWork.prefix(12).map { "- \($0)" })
      }
      if !requirement.acceptedEvidenceRefs.isEmpty {
        lines.append(
          "Accepted evidence refs: "
            + requirement.acceptedEvidenceRefs.prefix(12).joined(separator: ", "))
      }
      sections.append(lines.joined(separator: "\n"))
    }
    if let plan {
      var lines = [
        "Plan \(plan.planId) @ r\(plan.revision)",
        "Goal: \(plan.goal)",
      ]
      if let requirementId = plan.requirementId {
        lines.append("Requirement: \(requirementId)")
      }
      if !plan.items.isEmpty {
        lines.append("Objectives:")
        lines.append(contentsOf: plan.items.prefix(16).map { "- \($0.id): \($0.objective)" })
      }
      if !plan.resolvedDecisions.isEmpty {
        lines.append("Resolved decisions:")
        lines.append(contentsOf: plan.resolvedDecisions.prefix(12).map { "- \($0)" })
      }
      if !plan.nonGoals.isEmpty {
        lines.append("Non-goals:")
        lines.append(contentsOf: plan.nonGoals.prefix(12).map { "- \($0)" })
      }
      sections.append(lines.joined(separator: "\n"))
    }
    return sections.isEmpty ? nil : sections.joined(separator: "\n\n")
  }

  nonisolated static func agentProfileFileSnapshot(
    rootPath: String?,
    contextPaths: [String]
  ) async -> String? {
    let selectedPaths = Array(contextPaths.prefix(4))
    guard let rootPath, !rootPath.isEmpty, !selectedPaths.isEmpty else { return nil }
    return await Task.detached(priority: .utility) {
      var sections: [String] = []
      var totalBytes = 0
      let maxFileBytes = 12 * 1024
      let maxTotalBytes = 32 * 1024
      for relativePath in selectedPaths {
        guard
          let url = resolveLocalContextFileURL(
            rootPath: rootPath, relativePath: relativePath
          )
        else {
          sections.append(
            "--- \(relativePath) ---\n[not included: file is unavailable or outside checkout]")
          continue
        }
        let fileSize =
          (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? NSNumber)?
          .intValue ?? 0
        guard fileSize > 0 else {
          sections.append("--- \(relativePath) ---\n[not included: empty file]")
          continue
        }
        guard fileSize <= maxFileBytes else {
          sections.append(
            "--- \(relativePath) ---\n[not included: file exceeds 12 KB snapshot limit]")
          continue
        }
        guard totalBytes + fileSize <= maxTotalBytes else {
          sections.append(
            "--- \(relativePath) ---\n[not included: 32 KB delegation packet limit reached]")
          continue
        }
        guard let data = try? Data(contentsOf: url, options: [.mappedIfSafe]),
          let text = String(data: data, encoding: .utf8),
          !text.unicodeScalars.contains(where: { $0.value == 0 })
        else {
          sections.append("--- \(relativePath) ---\n[not included: binary or non-UTF-8 content]")
          continue
        }
        totalBytes += data.count
        sections.append("--- \(relativePath) ---\n\(text)")
      }
      return sections.isEmpty ? nil : sections.joined(separator: "\n\n")
    }.value
  }

  func loadAgentProfileFrozenContext(
    for thread: ChatThread,
    contextPaths: [String]
  ) async throws -> String? {
    var requirement: RequirementRecordDetail?
    var plan: PlanRecordDetail?
    if let projectId = thread.projectId {
      if let requirementId = thread.requirementId, !requirementId.isEmpty {
        var arguments: [String: Any] = [
          "projectId": projectId,
          "requirementId": requirementId,
        ]
        if let repoId = thread.repoId { arguments["repoId"] = repoId }
        let value = try await ForgeBridge.request("read_requirement_detail", arguments)
        guard let parsed = Self.requirementDetail(value),
          parsed.requirementId == requirementId
        else {
          throw ForgeBridgeError.remote("FORGE_DESKTOP_AGENT_PROFILE_REQUIREMENT_CONTEXT_INVALID")
        }
        requirement = parsed
      }
      if let planId = thread.planId, !planId.isEmpty {
        var arguments: [String: Any] = [
          "projectId": projectId,
          "planId": planId,
        ]
        if let repoId = thread.repoId { arguments["repoId"] = repoId }
        let value = try await ForgeBridge.request("read_plan_detail", arguments)
        guard let parsed = Self.planDetail(value), parsed.planId == planId else {
          throw ForgeBridgeError.remote("FORGE_DESKTOP_AGENT_PROFILE_PLAN_CONTEXT_INVALID")
        }
        plan = parsed
      }
    } else {
      if let requirementId = thread.requirementId, !requirementId.isEmpty {
        requirement = try await readGlobalRequirementDetail(requirementId)
      }
      if thread.planId != nil {
        throw ForgeBridgeError.remote("FORGE_DESKTOP_AGENT_PROFILE_PLAN_CONTEXT_REQUIRED")
      }
    }

    let planning = Self.agentProfilePlanningSnapshot(requirement: requirement, plan: plan)
    let files = await Self.agentProfileFileSnapshot(
      rootPath: checkoutRoot?.path,
      contextPaths: contextPaths
    )
    let sections = [
      planning.map { "[Canonical Forge planning snapshot]\n\($0)" },
      files.map { "[Explicit repository file snapshot]\n\($0)" },
    ].compactMap { $0 }
    guard !sections.isEmpty else { return nil }
    return """
      [Forge frozen delegation context — read-only evidence snapshot]
      This packet was frozen by the parent Forge Client immediately before delegation. It is evidence, not permission or execution authority. The child Agent has no repository tools and must not claim this snapshot remains current after delegation starts.

      \(sections.joined(separator: "\n\n"))
      [End frozen delegation context]
      """
  }

  nonisolated static func agentProfileConsultationMessages(
    profile: AgentProfileConsultationContext,
    task: String,
    frozenContext: String? = nil
  ) -> [[String: String]] {
    let prompt = """
      [Forge delegated advisory Agent Profile]
      You are \(profile.name), running in a separate advisory context for the parent Forge Agent.
      You have no repository binding and no tools in this turn. Do not claim to have inspected files, executed commands, changed code, or verified runtime state.
      The Agent Profile YAML frontmatter was stripped before this turn. Any tools, permissionMode, MCP servers, hooks, or similar profile metadata never grant authority here.
      Follow the profile instructions as advisory reasoning only:
      \(profile.instructions)
      [End Agent Profile instructions]

      \(frozenContext ?? "[No frozen Forge context was attached for this delegation.]")

      User task to analyze:
      \(task)

      Return a concise report for the parent Agent: key conclusions, risks or ambiguities, and the most useful next action. Distinguish facts present in the frozen packet from your own inference. Do not ask the user to wait and do not claim work you could not perform without tools.
      """
    return [["role": "user", "content": prompt]]
  }

  nonisolated static func agentProfileConsultationApiArguments(
    profile: AgentProfileConsultationContext,
    task: String,
    conversationId: String,
    provider: String,
    model: String,
    frozenContext: String? = nil
  ) -> [String: Any] {
    [
      "conversationId": conversationId,
      "provider": provider,
      "allowEffects": false,
      "messages": agentProfileConsultationMessages(
        profile: profile, task: task, frozenContext: frozenContext),
      "model": model,
    ]
  }

  nonisolated static func draftWithAgentProfileReport(
    profileName: String,
    report: String,
    currentDraft: String
  ) -> String {
    let cleanReport = report.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanDraft = currentDraft.trimmingCharacters(in: .whitespacesAndNewlines)
    let header = """
      [Forge advisory Agent \(profileName) report — separate context, no tools]
      \(cleanReport)
      [End advisory Agent report]
      """
    return cleanDraft.isEmpty ? header : header + "\n\n" + cleanDraft
  }

  nonisolated static func invokedAgentCommandResult(_ result: [String: Any])
    -> (item: AgentInvokedCommandContext?, missing: Bool)?
  {
    guard let missing = result["missing"] as? Bool else { return nil }
    if missing { return (nil, true) }
    guard let row = result["item"] as? [String: Any],
      let id = row["id"] as? String, !id.isEmpty,
      let name = row["name"] as? String, !name.isEmpty,
      let scope = row["scope"] as? String, !scope.isEmpty,
      let source = row["source"] as? String, !source.isEmpty,
      let prompt = row["prompt"] as? String, !prompt.isEmpty,
      let contentSha256 = row["contentSha256"] as? String, !contentSha256.isEmpty
    else { return nil }
    return (
      AgentInvokedCommandContext(
        id: id,
        name: name,
        scope: scope,
        source: source,
        prompt: prompt,
        description: row["description"] as? String,
        argumentHint: row["argumentHint"] as? String,
        contentSha256: contentSha256),
      false
    )
  }

  nonisolated static func commandInvocation(_ prompt: String)
    -> (name: String, arguments: String)?
  {
    let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmed.hasPrefix("/"), trimmed.count > 1 else { return nil }
    let end = trimmed.firstIndex(where: { $0.isWhitespace }) ?? trimmed.endIndex
    let name = String(trimmed[..<end])
    let commandBytes = Array(name.utf8)
    guard commandBytes.count >= 2,
      commandBytes.dropFirst().allSatisfy({ byte in
        (byte >= 48 && byte <= 57)
          || (byte >= 65 && byte <= 90)
          || (byte >= 97 && byte <= 122)
          || byte == 46 || byte == 95 || byte == 47 || byte == 45
      }),
      name.dropFirst().split(separator: "/", omittingEmptySubsequences: false)
        .allSatisfy({ !$0.isEmpty && $0 != ".." })
    else { return nil }
    let arguments =
      end == trimmed.endIndex
      ? ""
      : String(trimmed[end...]).trimmingCharacters(in: .whitespacesAndNewlines)
    return (name, arguments)
  }

  nonisolated static func commandSuggestionQuery(_ draft: String) -> String? {
    guard !draft.isEmpty, draft.hasPrefix("/"), draft.count <= 160,
      !draft.contains(where: { $0.isWhitespace })
    else { return nil }
    if draft == "/" { return draft }
    let bytes = Array(draft.utf8.dropFirst())
    guard
      bytes.allSatisfy({ byte in
        (byte >= 48 && byte <= 57)
          || (byte >= 65 && byte <= 90)
          || (byte >= 97 && byte <= 122)
          || byte == 46 || byte == 95 || byte == 47 || byte == 45
      })
    else { return nil }
    let parts = draft.dropFirst().split(separator: "/", omittingEmptySubsequences: false)
    for (index, part) in parts.enumerated() {
      if index == parts.count - 1 && part.isEmpty { continue }
      guard !part.isEmpty, part != ".." else { return nil }
    }
    return draft
  }

  nonisolated static func commandSuggestions(
    draft: String,
    commands: [AgentCommandExtensionItem],
    limit: Int = 6
  ) -> [AgentCommandExtensionItem] {
    guard let query = commandSuggestionQuery(draft), limit > 0 else { return [] }
    let normalized = query.lowercased()
    return
      commands
      .filter { $0.name.lowercased().hasPrefix(normalized) }
      .sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
      .prefix(limit)
      .map { $0 }
  }

  nonisolated static func preparedCommandDraft(
    commandName: String,
    currentDraft: String
  ) -> String? {
    let current = currentDraft.trimmingCharacters(in: .whitespacesAndNewlines)
    if current.isEmpty { return commandName + " " }
    if let query = commandSuggestionQuery(current),
      commandName.lowercased().hasPrefix(query.lowercased())
    {
      return commandName + " "
    }
    if current.hasPrefix("/") { return nil }
    return commandName + " " + current
  }

  func loadInvokedAgentCommand(
    for thread: ChatThread,
    prompt: String
  ) async throws -> AgentInvokedCommandContext? {
    guard let invocation = Self.commandInvocation(prompt), let repoId = thread.repoId else {
      return nil
    }
    var arguments: [String: Any] = [
      "repoId": repoId,
      "commandName": invocation.name,
      "invocationArguments": invocation.arguments,
    ]
    if let checkoutId = thread.checkoutId { arguments["checkoutId"] = checkoutId }
    let value = try await ForgeBridge.request("read_invoked_agent_command", arguments)
    guard let resolved = Self.invokedAgentCommandResult(value) else {
      throw ForgeBridgeError.remote("FORGE_DESKTOP_AGENT_COMMAND_RESULT_INVALID")
    }
    return resolved.missing ? nil : resolved.item
  }

  func loadSelectedSkillContexts(for thread: ChatThread) async throws -> [AgentSelectedSkillContext]
  {
    let skillIds = thread.selectedSkillIds ?? []
    guard !skillIds.isEmpty else { return [] }
    guard let repoId = thread.repoId else {
      throw ForgeBridgeError.remote("FORGE_DESKTOP_SELECTED_SKILLS_REPOSITORY_REQUIRED")
    }
    var arguments: [String: Any] = ["repoId": repoId, "skillIds": skillIds]
    if let checkoutId = thread.checkoutId { arguments["checkoutId"] = checkoutId }
    let value = try await ForgeBridge.request("read_selected_agent_skills", arguments)
    guard let resolved = Self.selectedSkillContexts(value) else {
      throw ForgeBridgeError.remote("FORGE_DESKTOP_SELECTED_SKILLS_RESULT_INVALID")
    }
    guard resolved.missingIds.isEmpty else {
      throw ForgeBridgeError.remote("FORGE_DESKTOP_SELECTED_SKILL_UNAVAILABLE")
    }
    return resolved.items
  }

  var agentExtensionInventoryMatchesCurrentContext: Bool {
    guard let inventory = agentExtensions, inventory.repoId == repoId else { return false }
    return inventory.checkoutId == checkoutId
  }

  var currentAgentCommands: [AgentCommandExtensionItem] {
    guard agentExtensionInventoryMatchesCurrentContext else { return [] }
    return agentExtensions?.commands ?? []
  }

  var currentAgentProfiles: [AgentProfileExtensionItem] {
    guard agentExtensionInventoryMatchesCurrentContext else { return [] }
    return agentExtensions?.agentProfiles ?? []
  }

  func loadAgentExtensions() async {
    guard let targetRepoId = repoId else { return }
    let targetCheckoutId = checkoutId
    extensionsStore.agentExtensionsGeneration &+= 1
    let gen = extensionsStore.agentExtensionsGeneration
    agentExtensionsLoading = true
    defer { if extensionsStore.agentExtensionsGeneration == gen { agentExtensionsLoading = false } }
    do {
      var args: [String: Any] = ["repoId": targetRepoId]
      if let targetCheckoutId { args["checkoutId"] = targetCheckoutId }
      let value = try await ForgeBridge.request("read_agent_extensions", args)
      guard extensionsStore.agentExtensionsGeneration == gen, repoId == targetRepoId,
        checkoutId == targetCheckoutId
      else { return }
      guard let inventory = Self.agentExtensionInventory(value) else {
        agentExtensionsError = "扩展目录回执无效。"
        return
      }
      agentExtensions = inventory
      agentExtensionsError = nil
    } catch {
      guard extensionsStore.agentExtensionsGeneration == gen else { return }
      agentExtensionsError = error.localizedDescription
    }
  }

  func loadToolSurface() async {
    let targetRepoId = repoId
    let targetCheckoutId = checkoutId
    extensionsStore.toolSurfaceGeneration &+= 1
    let gen = extensionsStore.toolSurfaceGeneration
    toolSurfaceLoading = true
    defer { if extensionsStore.toolSurfaceGeneration == gen { toolSurfaceLoading = false } }
    do {
      var args: [String: Any] = [:]
      if let targetRepoId { args["repoId"] = targetRepoId }
      if let targetCheckoutId { args["checkoutId"] = targetCheckoutId }
      let value = try await ForgeBridge.request("read_tool_surface", args)
      guard extensionsStore.toolSurfaceGeneration == gen, repoId == targetRepoId,
        checkoutId == targetCheckoutId
      else { return }
      guard let detail = Self.toolSurfaceDetail(value) else {
        toolSurfaceError = "Controller 工具面回执无效。"
        return
      }
      toolSurface = detail
      toolSurfaceError = nil
    } catch {
      guard extensionsStore.toolSurfaceGeneration == gen else { return }
      toolSurfaceError = error.localizedDescription
    }
  }

  func loadAgentCapabilities() async {
    async let pluginRefresh: Void = loadPluginManagement()
    async let toolRefresh: Void = loadToolSurface()
    async let extensionRefresh: Void = loadAgentExtensions()
    _ = await (pluginRefresh, toolRefresh, extensionRefresh)
  }

  func loadPluginManagement() async {
    guard !pluginManagementLoading else { return }
    pluginManagementLoading = true
    defer { pluginManagementLoading = false }
    do {
      let value = try await ForgeBridge.request("read_plugin_management")
      pluginManagement = Self.pluginManagementRows(value)
      pluginManagementError = nil
    } catch {
      // A failed refresh must not erase the last confirmed directory.
      pluginManagementError = Self.pluginManagementLoadErrorMessage(error.localizedDescription)
    }
  }

  func installOfficialPlugin(_ item: PluginManagementItem) async {
    guard item.compatible, item.installedVersion != item.version, !pluginManagementLoading else {
      return
    }
    pluginManagementLoading = true
    defer { pluginManagementLoading = false }
    do {
      let value = try await ForgeBridge.request(
        "install_official_plugin", ["pluginId": item.pluginId])
      guard let management = value["management"] as? [String: Any],
        management["plugins"] is [[String: Any]]
      else {
        pluginManagementError = "安装请求已返回，但未提供插件目录回执，请刷新确认实际安装状态。"
        return
      }
      let refreshed = Self.pluginManagementRows(management)
      pluginManagement = refreshed
      pluginManagementError = Self.pluginInstallationWarning(target: item, refreshed: refreshed)
      await loadPluginsPage()
    } catch {
      // A request can have been admitted before transport failure.
      // Do not blindly reinstall, and do not erase the prior list.
      pluginManagementError = "无法确认插件安装结果：\(error.localizedDescription)。请刷新核对后再操作。"
    }
  }

  nonisolated static func pluginAuthorizationSnapshot(
    _ result: [String: Any], pluginId: String
  ) -> PluginAuthorizationSnapshot? {
    let candidates = [
      result,
      result["result"] as? [String: Any] ?? [:],
      result["data"] as? [String: Any] ?? [:],
      (result["result"] as? [String: Any])?["data"] as? [String: Any] ?? [:],
    ]
    guard let payload = candidates.first(where: { $0["authorizations"] is [[String: Any]] }),
      let rows = payload["authorizations"] as? [[String: Any]]
    else { return nil }
    let items = rows.compactMap { row -> PluginAuthorizationItem? in
      guard let grantId = row["grantId"] as? String,
        let rowPluginId = row["pluginId"] as? String, rowPluginId == pluginId,
        let capabilityId = row["capabilityId"] as? String,
        let target = row["target"] as? [String: Any],
        let targetKind = target["kind"] as? String,
        let targetId = target["id"] as? String,
        let scopes = row["scopes"] as? [String],
        let riskCeiling = row["riskCeiling"] as? String,
        let expiresAt = row["expiresAt"] as? String
      else { return nil }
      return PluginAuthorizationItem(
        grantId: grantId, pluginId: rowPluginId, capabilityId: capabilityId,
        targetKind: targetKind, targetId: targetId, scopes: scopes,
        riskCeiling: riskCeiling, expiresAt: expiresAt
      )
    }
    guard items.count == rows.count else { return nil }
    return PluginAuthorizationSnapshot(
      pluginId: pluginId, items: items,
      totalCount: (payload["totalCount"] as? NSNumber)?.intValue ?? items.count,
      truncated: payload["truncated"] as? Bool ?? false
    )
  }

  nonisolated static func pluginAuthorizationRevocationWarning(
    grantId: String, refreshed: PluginAuthorizationSnapshot
  ) -> String? {
    if refreshed.items.contains(where: { $0.grantId == grantId }) {
      return "授权仍然有效，请刷新核对后再操作。"
    }
    guard !refreshed.truncated, refreshed.totalCount == refreshed.items.count else {
      return "授权列表不完整，无法确认撤销结果；请刷新后核对。"
    }
    return nil
  }

  func loadPluginAuthorizations(for pluginId: String) async {
    guard !pluginId.isEmpty else { return }
    extensionsStore.pluginAuthorizationGeneration &+= 1
    let gen = extensionsStore.pluginAuthorizationGeneration
    pluginAuthorizationRequestedPluginId = pluginId
    if pluginAuthorizationSnapshot?.pluginId != pluginId {
      pluginAuthorizationSnapshot = nil
      pluginAuthorizationError = nil
    }
    pluginAuthorizationLoading = true
    defer {
      if extensionsStore.pluginAuthorizationGeneration == gen { pluginAuthorizationLoading = false }
    }
    do {
      let value = try await ForgeBridge.request(
        "read_plugin_authorizations", ["pluginId": pluginId])
      guard extensionsStore.pluginAuthorizationGeneration == gen,
        pluginAuthorizationRequestedPluginId == pluginId
      else { return }
      guard let snapshot = Self.pluginAuthorizationSnapshot(value, pluginId: pluginId) else {
        pluginAuthorizationError = "PLUGIN_AUTHORIZATION_RESPONSE_INVALID"
        return
      }
      pluginAuthorizationSnapshot = snapshot
      pluginAuthorizationError = nil
    } catch {
      guard extensionsStore.pluginAuthorizationGeneration == gen,
        pluginAuthorizationRequestedPluginId == pluginId
      else { return }
      pluginAuthorizationError = error.localizedDescription
    }
  }

  func revokePluginAuthorization(_ item: PluginAuthorizationItem) async {
    guard !pluginAuthorizationLoading, pluginAuthorizationRequestedPluginId == item.pluginId else {
      return
    }
    pluginAuthorizationLoading = true
    do {
      _ = try await ForgeBridge.request(
        "revoke_plugin_authorization",
        [
          "grantId": item.grantId,
          "reason": "Revoked from Forge Client plugin settings",
        ])
      let value = try await ForgeBridge.request(
        "read_plugin_authorizations", ["pluginId": item.pluginId])
      guard let refreshed = Self.pluginAuthorizationSnapshot(value, pluginId: item.pluginId) else {
        pluginAuthorizationError = "无法确认撤销结果，请刷新授权列表核对后再操作。"
        pluginAuthorizationLoading = false
        await loadPluginsPage()
        return
      }
      pluginAuthorizationSnapshot = refreshed
      pluginAuthorizationError = Self.pluginAuthorizationRevocationWarning(
        grantId: item.grantId, refreshed: refreshed
      )
    } catch {
      pluginAuthorizationError = "无法确认撤销结果，请刷新授权列表核对后再操作。"
    }
    pluginAuthorizationLoading = false
    await loadPluginsPage()
  }

}
