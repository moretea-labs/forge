export class RequirementAlreadyExistsError extends Error {
  readonly code = 'REQUIREMENT_ALREADY_EXISTS' as const;
  constructor(requirementId: string) {
    super(`REQUIREMENT_ALREADY_EXISTS: ${requirementId}`);
    this.name = 'RequirementAlreadyExistsError';
  }
}
