import XCTest
@testable import ForgeNative

final class ProjectGovernanceSyncClosureTests: XCTestCase {
  private struct SampleRpcError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
  }

  private var uiDir: URL {
    URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("Sources/ForgeNative/UI")
  }

  private static func samplePolicyPayload(stage: String? = "build") -> [String: Any] {
    var policy: [String: Any] = [
      "orchestrationMode": stage == nil ? "model_owned_auto" : "stage_locked",
      "enforcementMode": "advisory",
      "activeCount": 1,
      "botDiscoveryOpenCount": 0,
    ]
    if let stage { policy["stage"] = stage }
    return ["policy": policy]
  }

  func testFetchRepoPolicyPropagatesTransportAndPayloadErrors() async throws {
    let ok = try await RuntimeDelegationEnvelopeSync.fetchRepoPolicy(repoId: "repo_ok") { action, args in
      XCTAssertEqual(action, "get_repo_policy")
      XCTAssertEqual(args["repo_id"] as? String, "repo_ok")
      return Self.samplePolicyPayload(stage: "harden")
    }
    XCTAssertEqual(ok.stage, "harden")

    do {
      _ = try await RuntimeDelegationEnvelopeSync.fetchRepoPolicy(repoId: "repo_err") { _, _ in
        throw SampleRpcError(message: "bridge timeout 504")
      }
      XCTFail("Expected transport error to propagate")
    } catch {
      XCTAssertEqual(error.localizedDescription, "bridge timeout 504")
    }

    do {
      _ = try await RuntimeDelegationEnvelopeSync.fetchRepoPolicy(repoId: "repo_bad") { _, _ in
        ["unexpected": true]
      }
      XCTFail("Expected invalidPayload error")
    } catch let error as RuntimeDelegationEnvelopeSyncError {
      XCTAssertEqual(error, .invalidPayload(action: "get_repo_policy"))
    }
  }

  func testFetchRepoPoliciesRunsConcurrentlyPreservesPartialSuccessAndFormatsDiagnostics() async {
    let result = await RuntimeDelegationEnvelopeSync.fetchRepoPolicies(
      repoIds: ["repo_a", "repo_b", "repo_a", "", "repo_c"]
    ) { _, args in
      let repoId = args["repo_id"] as? String ?? ""
      switch repoId {
      case "repo_a":
        return Self.samplePolicyPayload(stage: "build")
      case "repo_b":
        throw SampleRpcError(message: "runtime unavailable")
      case "repo_c":
        return ["malformed": 1]
      default:
        throw SampleRpcError(message: "unexpected repo \(repoId)")
      }
    }

    XCTAssertEqual(result.snapshots.count, 1)
    XCTAssertEqual(result.snapshots["repo_a"]?.stage, "build")
    XCTAssertEqual(result.failures.count, 2)
    XCTAssertTrue(result.hasFailures)
    XCTAssertEqual(result.failures["repo_b"], "runtime unavailable")
    XCTAssertTrue(result.failures["repo_c"]?.contains("get_repo_policy") == true)

    let summary = result.diagnosticSummary(
      projectNamesByRepoId: ["repo_b": "Alpha App", "repo_c": "Beta App"]
    )
    XCTAssertNotNil(summary)
    XCTAssertTrue(summary?.hasPrefix("Alpha App: runtime unavailable\nBeta App:") == true)
  }

  func testSaveEnvelopeUpdateStageAndReconcilePropagateErrorsAndPayloads() async throws {
    let policy = ProjectAutopilotPolicy(
      enabled: true,
      defaultModel: "claude-sonnet",
      maxTurns: 20,
      maxToolCalls: 40,
      maxTotalTokens: 120_000,
      minPriority: "high"
    )
    let saved = try await RuntimeDelegationEnvelopeSync.saveEnvelope(
      repoId: "repo_env",
      policy: policy,
      autonomyMode: "full_delegation",
      maxEffectClass: "remote_write",
      maxParallelUnits: 4,
      allowExternalGrowthPublish: true
    ) { action, args in
      XCTAssertEqual(action, "set_delegation_envelope")
      XCTAssertEqual(args["repo_id"] as? String, "repo_env")
      let env = try XCTUnwrap(args["delegation_envelope"] as? [String: Any])
      XCTAssertEqual(env["mode"] as? String, "full_delegation")
      XCTAssertEqual(env["maxEffectClass"] as? String, "remote_write")
      XCTAssertEqual(env["maxParallelUnits"] as? Int, 4)
      let growth = try XCTUnwrap(env["growthPolicy"] as? [String: Any])
      XCTAssertEqual(growth["allowExternalPublish"] as? Bool, true)
      return Self.samplePolicyPayload(stage: nil)
    }
    XCTAssertTrue(saved.isModelAuto)

    do {
      _ = try await RuntimeDelegationEnvelopeSync.updateRepoStage(
        repoId: "repo_env", enforcement: "strict", option: .releaseConverge
      ) { _, _ in
        throw SampleRpcError(message: "stage locked by policy")
      }
      XCTFail("Expected updateRepoStage error to propagate")
    } catch {
      XCTAssertEqual(error.localizedDescription, "stage locked by policy")
    }

    do {
      _ = try await RuntimeDelegationEnvelopeSync.reconcileRepoStage(repoId: "repo_env") { _, _ in
        throw SampleRpcError(message: "reconcile failed")
      }
      XCTFail("Expected reconcileRepoStage error to propagate")
    } catch {
      XCTAssertEqual(error.localizedDescription, "reconcile failed")
    }
  }

  func testProjectAutopilotAndSettingsGovernanceSurfacesWireRecoverableErrorBannersWithoutSilentSwallowing() throws {
    let syncSource = try String(
      contentsOf: uiDir.appendingPathComponent("ProjectAutopilotPopover+Sync.swift"),
      encoding: .utf8
    )
    let popoverSource = try String(
      contentsOf: uiDir.appendingPathComponent("ProjectAutopilotPopover.swift"),
      encoding: .utf8
    )
    let settingsSource = try String(
      contentsOf: uiDir.appendingPathComponent("SettingsProjectGovernanceSection.swift"),
      encoding: .utf8
    )

    XCTAssertFalse(syncSource.contains("try? await"))
    XCTAssertFalse(popoverSource.contains("try? await"))
    XCTAssertFalse(settingsSource.contains("try? await"))

    XCTAssertTrue(popoverSource.contains("ForgeRecoverableErrorBanner("))
    XCTAssertTrue(popoverSource.contains("projectAutopilot.syncErrorBanner"))
    XCTAssertTrue(popoverSource.contains("projectAutopilot.syncError.copyDiagnostics"))
    XCTAssertTrue(popoverSource.contains("savingPolicy"))

    XCTAssertTrue(settingsSource.contains("RuntimeDelegationEnvelopeSync.fetchRepoPolicies("))
    XCTAssertTrue(settingsSource.contains("ForgeRecoverableErrorBanner("))
    XCTAssertTrue(settingsSource.contains("settings.bot.stageGovernance.errorBanner"))
    XCTAssertTrue(settingsSource.contains("settings.bot.stageGovernance.copyErrorDiagnostics"))
  }
}
