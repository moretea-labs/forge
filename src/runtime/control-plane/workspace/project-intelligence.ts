import type { ProjectIdentity } from '../../../../packages/kernel/identity/api/index';

export type ProjectResolutionMatchKind =
  | 'project_id'
  | 'alias'
  | 'display_name'
  | 'repository'
  | 'knowledge_namespace'
  | 'tag';

export interface ProjectResolutionRepositoryHint {
  repositoryId: string;
  displayName?: string;
  remoteUrl?: string;
  checkoutId?: string;
}

export interface ProjectResolutionInput {
  project: ProjectIdentity;
  repositories?: ProjectResolutionRepositoryHint[];
}

export interface ProjectResolutionCandidate {
  projectId: string;
  score: number;
  confidence: 'high' | 'medium' | 'low';
  matchKind: ProjectResolutionMatchKind;
  matchedValue: string;
  repositoryId?: string;
  checkoutId?: string;
}

export interface ProjectResolutionResult {
  query: string;
  resolved?: ProjectResolutionCandidate;
  candidates: ProjectResolutionCandidate[];
  ambiguous: boolean;
}

function normalized(value: string): string {
  return value.normalize('NFKC').trim().toLocaleLowerCase('en-US').replace(/\s+/g, ' ');
}

function contained(query: string, term: string): boolean {
  if (query === term) return true;
  if (term.length < 2) return false;
  const latinWord = /^[a-z0-9][a-z0-9._/-]*$/i.test(term);
  if (!latinWord) return query.includes(term);
  const boundary = (char: string) => !char || !/[a-z0-9]/i.test(char);
  for (let index = query.indexOf(term); index >= 0; index = query.indexOf(term, index + 1)) {
    const before = query[index - 1] ?? '';
    const after = query[index + term.length] ?? '';
    if (boundary(before) && boundary(after)) return true;
  }
  return false;
}

function repositoryTerms(repository: ProjectResolutionRepositoryHint): string[] {
  const terms = [repository.repositoryId, repository.displayName];
  if (repository.remoteUrl) {
    const remote = repository.remoteUrl.replace(/\.git$/i, '');
    terms.push(remote, remote.split(/[/:]/).filter(Boolean).at(-1));
  }
  return terms.filter((value): value is string => Boolean(value?.trim()));
}

function candidateFor(input: ProjectResolutionInput, query: string): ProjectResolutionCandidate | undefined {
  const project = input.project;
  const hits: Array<Omit<ProjectResolutionCandidate, 'projectId' | 'confidence'>> = [];
  const add = (
    matchKind: ProjectResolutionMatchKind,
    value: string,
    exactScore: number,
    containedScore: number,
    repository?: ProjectResolutionRepositoryHint,
  ) => {
    const term = normalized(value);
    if (!term) return;
    const exact = query === term;
    if (!exact && !contained(query, term)) return;
    hits.push({
      score: exact ? exactScore : containedScore,
      matchKind,
      matchedValue: value,
      ...(repository ? { repositoryId: repository.repositoryId, checkoutId: repository.checkoutId } : {}),
    });
  };

  add('project_id', project.projectId, 100, 98);
  for (const alias of project.aliases ?? []) add('alias', alias, 100, 96);
  add('display_name', project.displayName, 94, 90);
  for (const repository of input.repositories ?? []) {
    for (const term of repositoryTerms(repository)) add('repository', term, 90, 86, repository);
  }
  for (const link of project.knowledgeLinks ?? []) add('knowledge_namespace', link.namespace, 78, 72);
  for (const tag of project.tags ?? []) add('tag', tag, 66, 58);

  const best = hits.sort((left, right) => right.score - left.score)[0];
  if (!best) return undefined;
  return {
    projectId: project.projectId,
    ...best,
    confidence: best.score >= 86 ? 'high' : best.score >= 60 ? 'medium' : 'low',
  };
}

export function resolveProjectIntent(queryInput: string, inputs: ProjectResolutionInput[]): ProjectResolutionResult {
  const query = normalized(queryInput);
  if (!query) return { query: '', candidates: [], ambiguous: false };
  const candidates = inputs
    .filter(({ project }) => (project.status ?? 'active') === 'active')
    .map((input) => candidateFor(input, query))
    .filter((value): value is ProjectResolutionCandidate => Boolean(value))
    .sort((left, right) => right.score - left.score || left.projectId.localeCompare(right.projectId))
    .slice(0, 8);
  if (candidates.length === 0) return { query: queryInput.trim(), candidates, ambiguous: false };
  const top = candidates[0]!;
  const second = candidates[1];
  const ambiguous = Boolean(second && second.score >= top.score - 4);
  return {
    query: queryInput.trim(),
    candidates,
    ambiguous,
    ...(!ambiguous && top.confidence === 'high' ? { resolved: top } : {}),
  };
}
