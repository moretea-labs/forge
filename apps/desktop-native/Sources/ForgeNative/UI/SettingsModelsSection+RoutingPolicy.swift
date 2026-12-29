import SwiftUI

extension SettingsModelsSection {
  func routingPolicySection(
    availableModelIds: [String],
    effectiveRouting: (modelId: String?, precedence: String, fellBack: Bool)
  ) -> some View {
    VStack(alignment: .leading, spacing: 14) {
      Text(L10n.t("settings.models.routingPolicy"))
        .font(.system(size: 13.5, weight: .semibold))
        .foregroundStyle(theme.ink.primary.color)

      HStack(spacing: 12) {
        Text(L10n.t("settings.models.mode"))
          .font(.system(size: 12.5))
          .foregroundStyle(theme.ink.secondary.color)
        Spacer()
        ForgeSegmentedControl(
          options: DetaillessRoutingSelectionMode.allCases,
          selection: $routingStore.policy.selectionMode,
          title: { mode in
            switch mode {
            case .auto: return L10n.t("expertise.mode.auto")
            case .preference: return L10n.t("settings.models.preference")
            case .strictPin: return L10n.t("settings.models.locked")
            }
          }
        )
      }

      if routingStore.policy.selectionMode == .auto {
        HStack(spacing: 12) {
          Text(L10n.t("settings.models.objective"))
            .font(.system(size: 12.5))
            .foregroundStyle(theme.ink.secondary.color)
          Spacer()
          ForgeSegmentedControl(
            options: DetaillessAutoOptimizeTarget.allCases,
            selection: $routingStore.policy.optimizeFor,
            title: { target in
              switch target {
              case .balanced: return L10n.t("routing.policy.balanced")
              case .quality: return L10n.t("settings.models.quality")
              case .speed: return L10n.t("settings.models.speed")
              case .cost: return L10n.t("settings.models.cost")
              }
            }
          )
        }
      } else {
        HStack(spacing: 12) {
          Text(L10n.t("settings.models.preferredModel"))
            .font(.system(size: 12.5))
            .foregroundStyle(theme.ink.secondary.color)
          Spacer()
          ForgeFlatMenuTrigger(
            systemName: "cpu",
            helpText: L10n.t("settings.models.selectGlobalPreferred"),
            title: routingStore.policy.preferredModelId ?? L10n.t("expertise.mode.auto")
          ) {
            Button(L10n.t("expertise.mode.auto")) {
              routingStore.policy.preferredModelId = nil
            }
            if !availableModelIds.isEmpty {
              Divider()
              ForEach(availableModelIds, id: \.self) { modelId in
                Button {
                  routingStore.policy.preferredModelId = modelId
                  if routingStore.policy.fallbackModelId == modelId {
                    routingStore.policy.fallbackModelId = nil
                  }
                } label: {
                  if routingStore.policy.preferredModelId == modelId {
                    ForgeLabel(modelId, icon: .check)
                  } else {
                    Text(modelId)
                  }
                }
              }
            }
          }
        }

        if routingStore.policy.selectionMode == .preference {
          HStack(spacing: 12) {
            Text(L10n.t("settings.models.fallbackModel"))
              .font(.system(size: 12.5))
              .foregroundStyle(theme.ink.secondary.color)
            Spacer()
            ForgeFlatMenuTrigger(
              systemName: "arrow.triangle.branch",
              helpText: L10n.t("settings.models.degradedFallbackModel"),
              title: routingStore.policy.fallbackModelId ?? L10n.t("expertise.mode.auto")
            ) {
              Button(L10n.t("expertise.mode.auto")) {
                routingStore.policy.fallbackModelId = nil
              }
              let fallbackCandidates = availableModelIds.filter {
                $0 != routingStore.policy.preferredModelId
              }
              if !fallbackCandidates.isEmpty {
                Divider()
                ForEach(fallbackCandidates, id: \.self) { modelId in
                  Button {
                    routingStore.policy.fallbackModelId = modelId
                  } label: {
                    if routingStore.policy.fallbackModelId == modelId {
                      ForgeLabel(modelId, icon: .check)
                    } else {
                      Text(modelId)
                    }
                  }
                }
              }
            }
          }
        }
      }

      HStack(spacing: 8) {
        Text(L10n.t("settings.models.currentlyActive"))
          .font(.system(size: 12.5))
          .foregroundStyle(theme.ink.secondary.color)
        Spacer()
        if let chosen = effectiveRouting.modelId, !chosen.isEmpty {
          ForgeMetaBadge(
            text: displayModelLabel(chosen),
            tone: effectiveRouting.fellBack ? .caution : .positive
          )
        } else if routingStore.policy.selectionMode == .strictPin {
          ForgeMetaBadge(text: L10n.t("settings.models.noMatchingModels"), tone: .critical)
        }
        let precedenceLabel =
          effectiveRouting.precedence == "Auto"
          ? L10n.t("expertise.mode.auto")
          : effectiveRouting.precedence
        Text(precedenceLabel)
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.tertiary.color)
      }
    }
  }

  private func displayModelLabel(_ raw: String) -> String {
    UsageAnalyticsEngine.displayProviderName(raw)
  }
}
