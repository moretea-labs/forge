import Foundation

@MainActor
extension NativeWorkspace {
  var selectedProvider: String {
    let configuredDefault = localApiSettings?.defaultProvider ?? "api"
    let defaultProvider =
      configuredDefault == "api"
      ? (localApiSettings?.defaultApiProfile?.providerId ?? "api")
      : configuredDefault
    guard let provider = thread?.provider else { return defaultProvider }
    if provider == "api" {
      return localApiSettings?.defaultApiProfile?.providerId ?? "api"
    }
    if provider == "codex" { return defaultProvider }
    return provider
  }
  var selectedApiProfile: ApiProviderProfileDetail? {
    localApiSettings?.profile(providerId: selectedProvider)
  }
  var apiProfileReady: Bool {
    guard let profile = localApiSettings?.defaultApiProfile else { return false }
    return profile.endpointReady
      && !profile.model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }
  var selectedProviderReady: Bool {
    if selectedProvider == "codex_chatgpt" { return true }
    if selectedProvider.hasPrefix("api:") || selectedProvider == "api" {
      return selectedApiProfile?.endpointReady == true && !selectedApiModel.isEmpty
    }
    return selectedApiProfile?.endpointReady == true && !selectedApiModel.isEmpty
  }
  var readOnlyAnalysisProvider: String? {
    if Self.matchesExternalProvider(selectedProvider) && selectedProviderReady {
      return selectedProvider
    }
    if let profile = localApiSettings?.defaultApiProfile,
      profile.endpointReady,
      !profile.model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    {
      return profile.providerId
    }
    return nil
  }
  var isProjectOnlyConversation: Bool {
    guard let thread else { return false }
    return thread.projectId != nil && thread.repoId == nil
  }

  var agentOnboardingState: AgentOnboardingState {
    AgentOnboardingState.resolve(
      initialRefreshCompleted: initialRefreshCompleted,
      settingsLoading: settingsLoading,
      checkoutContextLoading: checkoutContextLoading,
      registeringProject: registeringProject,
      registrationError: projectRegistrationError,
      providerReady: selectedProviderReady,
      checkoutIsAvailable: checkoutIsAvailable,
      isProjectOnlyConversation: isProjectOnlyConversation,
      hasBoundRepo: thread?.repoId != nil,
      hasRegisteredProjects: !projects.isEmpty
    )
  }

  var agentWorkspaceStatusLabel: String {
    if isActiveThreadBusy { return "执行中" }
    if isProjectOnlyConversation { return "仅项目上下文" }
    if !selectedProviderReady {
      return "模型服务未配置"
    }
    if thread?.repoId == nil { return "未绑定项目" }
    if thread?.checkoutId == nil { return "缺少工作区" }
    if checkoutContextLoading { return "验证工作区" }
    if !checkoutIsAvailable { return "工作区不可用" }
    return "本地可执行"
  }

  var agentWorkspaceStatusDetail: String {
    if isActiveThreadBusy { return liveActivity?.lastActivity ?? "Agent 正在执行" }
    if isProjectOnlyConversation {
      if let reason = agentSendBlockReason {
        return "\(reason) 尚未关联本地工作区，无法执行代码操作。"
      }
      return "当前会话绑定到项目，可继续需求与计划对话；尚未关联本地工作区，无法执行代码操作。"
    }
    if !selectedProviderReady {
      return "模型服务尚未就绪；请检查 Provider、Endpoint、API Key 与模型配置。"
    }
    if thread?.repoId == nil { return "当前会话可以对话，但没有项目工作区，无法执行代码操作。" }
    if thread?.checkoutId == nil {
      return "当前会话关联了项目，但没有可用工作区；请重新选择项目后新建会话。"
    }
    if checkoutContextLoading { return "正在验证当前会话关联的工作区。" }
    if !checkoutIsAvailable {
      return "当前工作区不可用或缺少 Git 信息；请切换到有效工作区后再执行。"
    }
    return "本地模型服务和当前工作区已就绪；远程连接状态单独显示。"
  }

  // Single send-readiness boundary shared by the composer and send().
  // A projectless conversation remains valid; repository effects still
  // require the thread's bound checkout to pass physical verification.
  var agentSendBlockReason: String? {
    if isActiveThreadBusy { return "Agent 正在执行当前任务。" }
    guard let thread else { return "请先选择会话。" }
    if thread.readOnly == true {
      if !Self.readOnlyThreadMatchesContext(
        thread, repoId: repoId, checkoutId: checkoutId, projectId: selectedProjectId
      ) {
        return "分析工作区已变更，请重新开始分析。"
      }
      if !Self.matchesExternalProvider(selectedProvider) {
        return "只读分析会话需要可用的 API Provider。"
      }
    }
    if !Self.agentThreadMatchesContext(
      thread, repoId: repoId, checkoutId: checkoutId, projectId: selectedProjectId
    ) {
      return "当前会话绑定了其他项目或工作区。请切回原项目，或从当前项目新建会话。"
    }
    if thread.repoId != nil {
      if repositoryAccessLoading { return "正在更新项目权限，完成后即可发送。" }
      if thread.checkoutId == nil { return "当前会话缺少 checkout，请重新选择项目。" }
      if checkoutContextLoading { return "正在验证 checkout，完成后即可发送。" }
      if !checkoutIsAvailable { return "checkout 不可用，请切换到有效的工作区。" }
    }
    if let missingImage = pendingImageURLs.first(where: { url in
      var isDirectory: ObjCBool = false
      return !FileManager.default.fileExists(atPath: url.path, isDirectory: &isDirectory)
        || isDirectory.boolValue
    }) {
      return "图片已移动或删除，请移除后发送：\(missingImage.lastPathComponent)"
    }
    if let missingFile = pendingContextPaths.first(where: {
      resolveLocalContextFileURL(rootPath: checkoutRoot?.path, relativePath: $0) == nil
    }) {
      return "项目文件已移动或不在当前 checkout，请移除后发送：\(URL(fileURLWithPath:missingFile).lastPathComponent)"
    }
    if !selectedProviderReady {
      if Self.matchesExternalProvider(selectedProvider) {
        return "API Provider 未就绪，请检查 Profile、Endpoint、Key 和模型。"
      }
      return "模型服务未就绪，请先在设置中配置可用服务。"
    }
    if !pendingImageURLs.isEmpty && !selectedProviderSupportsImages {
      return "Forge Native Agent 暂不支持图片输入，请移除图片后发送。"
    }
    return nil
  }
  var selectedApiModel: String {
    let threadModel =
      thread?.provider == "codex"
      ? ""
      : (thread?.model?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "")
    if Self.matchesExternalProvider(selectedProvider) && !threadModel.isEmpty { return threadModel }
    if selectedProvider == "codex_chatgpt" { return "codex-chatgpt" }
    return selectedApiProfile?.model.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
  }
  var selectedProviderSupportsImages: Bool { false }

  func addPendingImages(_ urls: [URL]) {
    guard selectedProviderSupportsImages else {
      self.error = "Forge Native Agent 暂不支持图片输入，请移除图片后发送。"
      return
    }
    let accepted = urls.filter { Self.agentImageExtensions.contains($0.pathExtension.lowercased()) }
    var merged = pendingImageURLs
    for url in accepted {
      let path = url.standardizedFileURL.path
      guard !merged.contains(where: { $0.standardizedFileURL.path == path }) else { continue }
      merged.append(url)
    }
    pendingImageURLs = Array(merged.prefix(4))
    self.error =
      accepted.count == urls.count && merged.count <= 4
      ? nil : "图片仅支持 PNG/JPEG/WebP/GIF，且最多 4 张。"
  }

  func removePendingImage(_ url: URL) {
    pendingImageURLs.removeAll { $0 == url }
  }

  func addPendingContextFiles(_ urls: [URL]) {
    guard let checkoutRoot else {
      self.error = "当前会话没有可用的 checkout 文件上下文。"
      return
    }
    let root = checkoutRoot.resolvingSymlinksInPath().standardizedFileURL
    let rootPrefix = root.path.hasSuffix("/") ? root.path : root.path + "/"
    var accepted: [String] = []
    for url in urls {
      let resolved = url.resolvingSymlinksInPath().standardizedFileURL
      var isDirectory: ObjCBool = false
      guard FileManager.default.fileExists(atPath: resolved.path, isDirectory: &isDirectory),
        !isDirectory.boolValue, resolved.path.hasPrefix(rootPrefix)
      else { continue }
      let relative = String(resolved.path.dropFirst(rootPrefix.count))
      guard !relative.isEmpty, !accepted.contains(relative) else { continue }
      accepted.append(relative)
    }
    var merged = pendingContextPaths
    for path in accepted where !merged.contains(path) { merged.append(path) }
    pendingContextPaths = Array(merged.prefix(8))
    self.error =
      accepted.count == urls.count && merged.count <= 8
      ? nil : "文件上下文仅支持当前 checkout 内的文件，且最多 8 个。"
  }

  func addDroppedAttachments(_ urls: [URL]) {
    let images = urls.filter { Self.agentImageExtensions.contains($0.pathExtension.lowercased()) }
    let files = urls.filter { !Self.agentImageExtensions.contains($0.pathExtension.lowercased()) }
    var issues: [String] = []
    if !images.isEmpty {
      addPendingImages(images)
      if let error { issues.append(error) }
    }
    if !files.isEmpty {
      addPendingContextFiles(files)
      if let error { issues.append(error) }
    }
    self.error = issues.isEmpty ? nil : Array(Set(issues)).sorted().joined(separator: " ")
  }

  func removePendingContextPath(_ path: String) {
    pendingContextPaths.removeAll { $0 == path }
  }

  func prepareCommand(_ command: AgentCommandExtensionItem) {
    guard !rejectConversationMutationDuringZenRefinement() else { return }
    guard !isActiveThreadBusy else {
      self.error = "请先停止正在运行的会话。"
      return
    }
    guard currentAgentCommands.contains(where: { $0.id == command.id }) else {
      self.error = "这个 Command 已不在当前扩展目录，请刷新后重试。"
      return
    }
    guard
      let nextDraft = Self.preparedCommandDraft(
        commandName: command.name,
        currentDraft: draft
      )
    else {
      self.error = "输入框已包含一个 Command；请先发送或清空后再选择。"
      return
    }
    draft = nextDraft
    self.error = nil
  }

  func toggleSelectedSkill(_ skillId: String) {
    guard !rejectConversationMutationDuringZenRefinement() else { return }
    guard !isActiveThreadBusy else {
      self.error = "请先停止正在运行的会话。"
      return
    }
    guard agentExtensions?.skills.contains(where: { $0.id == skillId }) == true else {
      self.error = "这个 Skill 已不在当前扩展目录，请刷新后重新选择。"
      return
    }
    var selected = selectedSkillIds
    if let index = selected.firstIndex(of: skillId) {
      selected.remove(at: index)
    } else {
      guard selected.count < 4 else {
        self.error = "当前会话最多启用 4 个 Skill。"
        return
      }
      selected.append(skillId)
    }
    selectedSkillIds = selected
    self.error = nil
  }
}
