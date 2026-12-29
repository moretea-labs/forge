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
      return localApiSettings?.defaultApiProfile?.providerId ?? defaultProvider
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
    if selectedProvider == "codex_chatgpt" {
      return codexChatgptStatus?.signedIn == true
    }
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
    if isActiveThreadBusy { return L10n.t("menubar.status.running") }
    if isProjectOnlyConversation { return L10n.t("workspace.readiness.projectContextOnly") }
    if !selectedProviderReady {
      return L10n.t("workspace.readiness.modelServiceNotConfigured")
    }
    if thread?.repoId == nil { return L10n.t("workspace.readiness.noProjectBound") }
    if thread?.checkoutId == nil { return L10n.t("workspace.readiness.missingWorkspace") }
    if checkoutContextLoading { return L10n.t("workspace.readiness.verifyWorkspace") }
    if !checkoutIsAvailable { return L10n.t("workspace.readiness.workspaceUnavailable") }
    return L10n.t("workspace.readiness.localExecutable")
  }

  var agentWorkspaceStatusDetail: String {
    if isActiveThreadBusy { return liveActivity?.lastActivity ?? L10n.t("workspace.readiness.agentRunning") }
    if isProjectOnlyConversation {
      if let reason = agentSendBlockReason {
        return L10n.t("workspace.composer.noLocalWorkspaceForCode", "\(reason)")
      }
      return L10n.t("workspace.readiness.projectBoundNoLocalWorkspace")
    }
    if !selectedProviderReady {
      return L10n.t("workspace.readiness.modelServiceCheckConfig")
    }
    if thread?.repoId == nil { return L10n.t("workspace.readiness.chatOnlyNoWorkspace") }
    if thread?.checkoutId == nil {
      return L10n.t("workspace.readiness.projectMissingWorkspace")
    }
    if checkoutContextLoading { return L10n.t("workspace.readiness.verifyingSessionWorkspace") }
    if !checkoutIsAvailable {
      return L10n.t("workspace.readiness.workspaceOrGitUnavailable")
    }
    return L10n.t("workspace.readiness.localReadyRemoteSeparate")
  }

  // Single send-readiness boundary shared by the composer and send().
  // A projectless conversation remains valid; repository effects still
  // require the thread's bound checkout to pass physical verification.
  var agentSendBlockReason: String? {
    if isActiveThreadBusy { return L10n.t("workspace.readiness.agentRunningCurrentTask") }
    guard let thread else { return L10n.t("workspace.composer.selectSessionFirst") }
    if thread.readOnly == true {
      if !Self.readOnlyThreadMatchesContext(
        thread, repoId: repoId, checkoutId: checkoutId, projectId: selectedProjectId
      ) {
        return L10n.t("workspace.composer.analysisWorkspaceChanged")
      }
      if !Self.matchesExternalProvider(selectedProvider) {
        return L10n.t("workspace.composer.readOnlyNeedsApiProvider")
      }
    }
    if !Self.agentThreadMatchesContext(
      thread, repoId: repoId, checkoutId: checkoutId, projectId: selectedProjectId
    ) {
      return L10n.t("workspace.readiness.boundToOtherProject")
    }
    if thread.repoId != nil {
      if repositoryAccessLoading { return L10n.t("workspace.readiness.updatingPermissions") }
      if thread.checkoutId == nil { return L10n.t("workspace.readiness.sessionMissingCheckout") }
      if checkoutContextLoading { return L10n.t("workspace.readiness.verifyingCheckout") }
      if !checkoutIsAvailable { return L10n.t("workspace.readiness.checkoutUnavailable") }
    }
    if let missingImage = pendingImageURLs.first(where: { url in
      var isDirectory: ObjCBool = false
      return !FileManager.default.fileExists(atPath: url.path, isDirectory: &isDirectory)
        || isDirectory.boolValue
    }) {
      return L10n.t("workspace.composer.imageMissing", "\(missingImage.lastPathComponent)")
    }
    if let missingFile = pendingContextPaths.first(where: {
      resolveLocalContextFileURL(rootPath: checkoutRoot?.path, relativePath: $0) == nil
    }) {
      return L10n.t("workspace.composer.projectFileMissing", "\(URL(fileURLWithPath:missingFile).lastPathComponent)")
    }
    if !selectedProviderReady {
      if Self.matchesExternalProvider(selectedProvider) {
        return L10n.t("workspace.readiness.apiProviderNotReady")
      }
      return L10n.t("workspace.readiness.modelServiceConfigureInSettings")
    }
    if !pendingImageURLs.isEmpty && !selectedProviderSupportsImages {
      return L10n.t("workspace.composer.nativeAgentNoImages")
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
      self.error = L10n.t("workspace.composer.nativeAgentNoImages")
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
      ? nil : L10n.t("workspace.composer.imageLimits")
  }

  func removePendingImage(_ url: URL) {
    pendingImageURLs.removeAll { $0 == url }
  }

  func addPendingContextFiles(_ urls: [URL]) {
    guard let checkoutRoot else {
      self.error = L10n.t("workspace.composer.noCheckoutFileContext")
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
      ? nil : L10n.t("workspace.composer.fileContextLimits")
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
      self.error = L10n.t("workspace.composer.stopRunningSessionFirst")
      return
    }
    guard currentAgentCommands.contains(where: { $0.id == command.id }) else {
      self.error = L10n.t("workspace.composer.commandNotInDirectory")
      return
    }
    guard
      let nextDraft = Self.preparedCommandDraft(
        commandName: command.name,
        currentDraft: draft
      )
    else {
      self.error = L10n.t("workspace.composer.commandAlreadyInInput")
      return
    }
    draft = nextDraft
    self.error = nil
  }

  func toggleSelectedSkill(_ skillId: String) {
    guard !rejectConversationMutationDuringZenRefinement() else { return }
    guard !isActiveThreadBusy else {
      self.error = L10n.t("workspace.composer.stopRunningSessionFirst")
      return
    }
    guard agentExtensions?.skills.contains(where: { $0.id == skillId }) == true else {
      self.error = L10n.t("workspace.composer.skillNotInDirectory")
      return
    }
    var selected = selectedSkillIds
    if let index = selected.firstIndex(of: skillId) {
      selected.remove(at: index)
    } else {
      guard selected.count < 4 else {
        self.error = L10n.t("workspace.composer.maxSkillsReached")
        return
      }
      selected.append(skillId)
    }
    selectedSkillIds = selected
    self.error = nil
  }
}
