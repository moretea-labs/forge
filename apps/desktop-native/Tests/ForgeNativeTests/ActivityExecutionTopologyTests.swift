import XCTest

@testable import ForgeNative

final class ActivityExecutionTopologyTests: XCTestCase {
  func testSequentialRunNeverDrawsAsParallel() {
    let single = ActivityExecutionBranch(
      id: "req-1",
      taskRef: "#649",
      title: "修复组件预览",
      status: .running,
      actuallyRunning: true,
      stageSummary: "正在验证合成数据"
    )
    let snapshot = ActivityTopologySnapshot.build(
      goalTitle: single.title,
      goalRef: single.taskRef,
      primaryStatus: .running,
      branches: [single]
    )

    XCTAssertFalse(snapshot.isParallel)
    XCTAssertEqual(snapshot.overallStatus, .running)
    XCTAssertEqual(snapshot.summaryLine, "正在验证合成数据")
  }

  func testParallelRunComputesSummaryAndNeverClaimsOverallDoneOnSingleBranchSuccess() {
    let b1 = ActivityExecutionBranch(
      id: "b1",
      taskRef: "T-1",
      title: "检查组件目录",
      status: .delivered,
      actuallyRunning: false,
      stageSummary: "已完成"
    )
    let b2 = ActivityExecutionBranch(
      id: "b2",
      taskRef: "T-2",
      title: "运行单元测试",
      status: .running,
      actuallyRunning: true,
      stageSummary: "执行中"
    )
    let b3 = ActivityExecutionBranch(
      id: "b3",
      taskRef: "T-3",
      title: "截图回归验收",
      status: .waitingDecision,
      actuallyRunning: false,
      stageSummary: "等待确认",
      blocker: "需确认窄窗布局"
    )

    let snapshot = ActivityTopologySnapshot.build(
      goalTitle: "并行验证 #649",
      goalRef: "#649",
      primaryStatus: .delivered,
      branches: [b1, b2, b3]
    )

    XCTAssertTrue(snapshot.isParallel)
    XCTAssertEqual(snapshot.completedCount, 1)
    XCTAssertEqual(snapshot.runningCount, 1)
    XCTAssertEqual(snapshot.attentionCount, 1)
    XCTAssertNotEqual(snapshot.overallStatus, .delivered)
    XCTAssertEqual(snapshot.overallStatus, .waitingDecision)
    XCTAssertEqual(snapshot.summaryLine, "3 项并行 · 1 项完成 · 1 项需关注")
  }

  func testParallelRunBecomesDeliveredOnlyWhenAllBranchesDelivered() {
    let b1 = ActivityExecutionBranch(
      id: "b1",
      taskRef: "T-1",
      title: "分支 A",
      status: .delivered,
      actuallyRunning: false,
      stageSummary: "完成"
    )
    let b2 = ActivityExecutionBranch(
      id: "b2",
      taskRef: "T-2",
      title: "分支 B",
      status: .delivered,
      actuallyRunning: false,
      stageSummary: "完成"
    )

    let snapshot = ActivityTopologySnapshot.build(
      goalTitle: "全部完成目标",
      goalRef: "#649",
      primaryStatus: .running,
      branches: [b1, b2]
    )

    XCTAssertTrue(snapshot.isParallel)
    XCTAssertEqual(snapshot.overallStatus, .delivered)
    XCTAssertEqual(snapshot.summaryLine, "2 项并行 · 2 项完成")
  }
}
