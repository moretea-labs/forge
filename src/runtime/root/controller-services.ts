import {
  inspectControlPlaneDatabase,
  type ControlPlaneDatabaseInspection,
} from '../control-plane/persistence/sqlite-store';

export class RuntimeControllerServices {
  private initializedDatabase?: ControlPlaneDatabaseInspection;

  constructor(
    private readonly controllerHome: string,
    private readonly inspectDatabase: (
      controllerHome: string,
    ) => ControlPlaneDatabaseInspection = inspectControlPlaneDatabase,
  ) {}

  initialize(): ControlPlaneDatabaseInspection {
    this.initializedDatabase = this.inspectDatabase(this.controllerHome);
    return this.initializedDatabase;
  }
}
