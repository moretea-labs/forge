export interface ControllerCheckEffects {
  /** Repository-relative read scopes. Use [\".\"] for the whole checkout. */
  reads?: string[];
  /** Repository-relative write scopes. Use [\".\"] for the whole checkout. */
  writes?: string[];
  cache?: 'read' | 'write';
  temp?: 'isolated' | 'shared';
  git?: 'read' | 'index' | 'refs' | 'write';
  network?: 'read' | 'write';
  /** Host-wide coordination resources used by checks that exercise shared local services/devices. */
  hostServices?: string[];
}

export type ControllerCheckCostClass = 'L0' | 'L1' | 'L2' | 'L3' | 'L4';
export type ControllerCheckRiskFloor = 'readonly' | 'low' | 'medium' | 'high' | 'destructive';
export type ControllerCheckPhase = 'pre_edit' | 'post_edit' | 'pre_finalize' | 'release';
export type ControllerCheckExecutionAuthority = 'isolated_controller_home' | 'live_controller_home';

export interface ControllerCheckSelection {
  /** Execution cost only; it does not lower severity or automatically run the check. */
  costClass: ControllerCheckCostClass;
  /** Lowest change-risk band where this check is normally useful when selected mechanically. */
  riskFloor: ControllerCheckRiskFloor;
  phases: ControllerCheckPhase[];
}

export interface ControllerCheck {
  id: string;
  description: string;
  command: string[];
  cwd: string;
  timeoutMs: number;
  source: 'repo-config' | 'package-script';
  /** Where authority-sensitive child state is resolved. Ordinary checks stay isolated. */
  executionAuthority?: ControllerCheckExecutionAuthority;
  effects?: ControllerCheckEffects;
  /** Selection/preflight metadata; intentionally excluded from physical execution identity. */
  selection?: ControllerCheckSelection;
}

export interface ControllerCheckSnapshot extends ControllerCheck {
  schemaVersion: 1;
  registryRevision: string;
  definitionDigest: string;
}
