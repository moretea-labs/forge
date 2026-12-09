import SwiftUI

extension AgentPane {
    var composerConfigurationStrip: some View {
        ScrollView(.horizontal) {
            HStack(spacing:5) {
                composerQuickConfigurationControls
            }
            .frame(height:ForgeClientDesign.Shell.composerControlHeight)
        }
        .scrollIndicators(.hidden)
        .frame(height:ForgeClientDesign.Shell.composerControlHeight)
        .disabled(model.busy || model.zenRefinementActive)
        .accessibilityIdentifier("agent.composer.configuration")
    }

    @ViewBuilder
    var composerQuickConfigurationControls: some View {
        if model.thread?.readOnly == true {
            Label("只读",systemImage:"lock.fill")
                .font(.system(size:10,weight:.medium))
                .foregroundStyle(ForgePalette.secondary)
                .accessibilityIdentifier("agent.read-only")
            Button {
                model.openWorkbench()
            } label: {
                Label("返回 Zen",systemImage:"arrow.uturn.backward")
                    .font(.system(size:10,weight:.medium))
            }
            .buttonStyle(.plain)
            .disabled(model.busy)
            .help("返回 Zen 审阅提案")
            .accessibilityIdentifier("agent.return-to-zen")
        }
        if showsQuickProviderPicker {
            quickProviderMenu
        }
        quickModelControl
        if model.thread?.readOnly != true,
           model.checkoutId != nil,
           NativeWorkspace.matchesExternalProvider(model.selectedProvider) {
            quickRepositoryAccessMenu
        }
    }

    var showsQuickProviderPicker: Bool {
        !providerSelectionLocked && quickProviderCount > 1
    }

    var quickProviderCount: Int {
        let profiles = model.localApiSettings?.profiles ?? []
        var count = profiles.filter(\.endpointReady).count
        if let selectedProfile = profiles.first(where: { $0.providerId == model.selectedProvider }),
           !selectedProfile.endpointReady {
            count += 1
        } else if model.selectedProvider == "api" {
            count += 1
        }
        return count
    }

    var providerSelectionLocked: Bool {
        model.busy
    }

    var quickProviderMenu: some View {
        Menu {
            if let profiles = model.localApiSettings?.profiles {
                ForEach(profiles) { profile in
                    Button {
                        model.selectThreadProvider(profile.providerId)
                    } label: {
                        if model.selectedProvider == profile.providerId {
                            Label(profile.label,systemImage:"checkmark")
                        } else {
                            Text(profile.label)
                        }
                    }
                    .disabled(!profile.endpointReady && model.selectedProvider != profile.providerId)
                }
            }
        } label: {
            quickControlLabel(
                quickProviderLabel,
                systemImage:NativeWorkspace.matchesExternalProvider(model.selectedProvider) ? "server.rack" : "cpu"
            )
        }
        .menuStyle(.borderlessButton).menuIndicator(.hidden)
        .tint(ForgePalette.secondary)
        .fixedSize()
        .disabled(providerSelectionLocked)
        .help("切换当前会话的模型服务；已有消息保留，默认服务只影响新会话")
        .accessibilityLabel("模型服务")
        .accessibilityValue(quickProviderLabel)
        .accessibilityIdentifier("agent.provider.quick")
    }

    var quickModelControl: some View {
        Menu {
            if let profiles = model.localApiSettings?.profiles, !profiles.isEmpty {
                ForEach(profiles) { profile in
                    let isSelected = model.selectedProvider == profile.providerId
                    let subtitle = profile.model.trimmingCharacters(in: .whitespacesAndNewlines)
                    let title = subtitle.isEmpty ? profile.label : "\(profile.label) · \(subtitle)"
                    Button {
                        model.selectThreadProvider(profile.providerId)
                    } label: {
                        if isSelected {
                            Label(title, systemImage: "checkmark")
                        } else {
                            Text(title)
                        }
                    }
                    .disabled(!profile.endpointReady && !isSelected)
                }
                Divider()
            }
            Button {
                NotificationCenter.default.post(
                    name: .forgeOpenSettingsTab,
                    object: ForgeSettingsHubTab.routingAndModels
                )
            } label: {
                Label("管理模型服务…", systemImage: "gearshape")
            }
        } label: {
            quickControlLabel(quickModelLabel, systemImage: "cube")
        }
        .menuStyle(.borderlessButton).menuIndicator(.hidden)
        .tint(ForgePalette.secondary)
        .fixedSize()
        .disabled(model.busy)
        .help("就地切换当前会话的模型服务，或打开设置管理模型")
        .accessibilityLabel("模型")
        .accessibilityValue(quickModelLabel)
        .accessibilityIdentifier("agent.model.quick")
    }

    var quickRepositoryAccessMenu: some View {
        Menu {
            Button {
                Task { _ = await model.setRepositoryAccessMode("request") }
            } label: {
                if model.repositoryAccessMode == "request" {
                    Label("请求权限",systemImage:"checkmark")
                } else {
                    Text("请求权限")
                }
            }

            Button {
                Task { _ = await model.setRepositoryAccessMode("full_access") }
            } label: {
                if model.repositoryAccessMode == "full_access" {
                    Label("完全访问",systemImage:"checkmark")
                } else {
                    Text("完全访问")
                }
            }
            Divider()
            Button {
                Task { await model.loadRepositoryAccess() }
            } label: {
                Label("重新读取权限",systemImage:"arrow.clockwise")
            }
            .help("从当前项目重新读取已保存的权限模式")
            .accessibilityLabel("重新读取项目权限")
            .accessibilityHint("重新读取当前项目的权限状态；读取期间暂停发送")
            .accessibilityIdentifier("agent.repository-access.retry")
            Divider()
            Button {
                NotificationCenter.default.post(
                    name: .forgeOpenSettingsTab,
                    object: ForgeSettingsHubTab.authorizations
                )
            } label: {
                Label("工作流授权与安全策略…", systemImage: "checkmark.shield")
            }
            Button {
                NotificationCenter.default.post(
                    name: .forgeOpenSettingsTab,
                    object: ForgeSettingsHubTab.credentials
                )
            } label: {
                Label("托管凭据库…", systemImage: "key.horizontal")
            }
        } label: {
            quickControlLabel(
                model.repositoryAccessMode == "full_access" ? "完全访问" : "请求权限",
                systemImage:model.repositoryAccessMode == "full_access" ? "checkmark.shield" : "lock"
            )
        }
        .menuStyle(.borderlessButton).menuIndicator(.hidden)
        .tint(ForgePalette.secondary)
        .fixedSize()
        .disabled(model.busy || model.repositoryAccessLoading)
        .help("当前模型服务的项目权限")
        .accessibilityLabel("项目权限")
        .accessibilityValue(model.repositoryAccessMode == "full_access" ? "完全访问" : "请求权限")
        .accessibilityIdentifier("agent.repository-access.quick")
    }

    func quickControlLabel(_ title:String,systemImage:String) -> some View {
        HStack(spacing:3) {
            Image(systemName:systemImage)
                .font(.system(size:11.5,weight:.medium))
                .symbolRenderingMode(.hierarchical)
                .foregroundStyle(ForgePalette.secondary.opacity(0.78))
            Text(title)
                .font(ForgeClientDesign.Shell.control)
                .foregroundStyle(ForgePalette.secondary.opacity(0.88))
                .lineLimit(1)
                .truncationMode(.middle)
                .frame(maxWidth:138,alignment:.leading)
            Image(systemName:"chevron.down")
                .font(.system(size:6.5,weight:.semibold))
                .foregroundStyle(ForgePalette.secondary.opacity(0.45))
        }
        .padding(.horizontal,5)
        .frame(height:ForgeClientDesign.Shell.composerControlHeight)
        .contentShape(RoundedRectangle(cornerRadius:8,style:.continuous))
        .forgeHoverFill(cornerRadius:8)
    }

    var quickProviderLabel: String {
        return model.localApiSettings?.profiles.first(where: { $0.providerId == model.selectedProvider })?.label ?? "选择服务"
    }

    var quickModelLabel: String {
        model.selectedApiModel.isEmpty ? "模型" : model.selectedApiModel
    }

    func activityIcon(_ phase: String) -> String {
        switch phase {
        case "tool": return "hammer"
        case "responding": return "text.bubble"
        case "finishing": return "checkmark.circle"
        case "thinking": return "brain.head.profile"
        default: return "bolt"
        }
    }

    func contextChip(_ title: String, systemImage: String, remove: @escaping () -> Void) -> some View {
        HStack(spacing:6) {
            Image(systemName:systemImage)
                .font(.system(size:9.5,weight:.medium))
            Text(title).lineLimit(1)
            Button(action:remove) {
                Image(systemName:"xmark")
                    .font(.system(size:8,weight:.semibold))
            }
            .buttonStyle(.plain)
        }
        .font(.system(size:10.5,weight:.medium))
        .foregroundStyle(ForgePalette.secondary)
        .padding(.horizontal,8)
        .frame(height:25)
        .background(ForgePalette.softFill,
                    in:RoundedRectangle(cornerRadius:8,style:.continuous))
    }
}
