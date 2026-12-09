import { fetchEnvelope } from './api';
import type {
  CreateProjectWikiLinkInput,
  PersonalWikiGraphView,
  ProjectWikiGraphView,
  ProjectWikiLinkView,
  ProjectWikiNodeSourceView,
  UpdateProjectWikiLinkInput,
} from '../../../packages/contracts/src/wiki-graph';

export type {
  CreateProjectWikiLinkInput,
  ManualWikiLinkEndpointKind,
  ManualWikiLinkRelationType,
  PersonalExperienceProjectRef,
  PersonalWikiEdge,
  PersonalWikiGraphView,
  PersonalWikiNode,
  ProjectWikiEdge,
  ProjectWikiEdgeReference,
  ProjectWikiGraphView,
  ProjectWikiLinkView,
  ProjectWikiNode,
  ProjectWikiNodeKind,
  ProjectWikiNodeSourceView,
  ProjectWikiRelationType,
  UpdateProjectWikiLinkInput,
} from '../../../packages/contracts/src/wiki-graph';

export const projectWikiGraphKey = (ownerCode: string, projectCode: string) =>
  ['project-wiki-graph', ownerCode, projectCode] as const;

export const projectWikiNodeSourceKey = (ownerCode: string, projectCode: string, nodeKey: string) =>
  ['project-wiki-node-source', ownerCode, projectCode, nodeKey] as const;

export const personalWikiGraphKey = (ownerCode: string) =>
  ['personal-wiki-graph', ownerCode] as const;

export function getProjectWikiGraph(projectCode: string) {
  return fetchEnvelope<ProjectWikiGraphView>(`/projects/${encodeURIComponent(projectCode)}/memory/wiki-graph`);
}

export function readProjectWikiNodeSource(projectCode: string, nodeKey: string) {
  return fetchEnvelope<ProjectWikiNodeSourceView>(`/projects/${encodeURIComponent(projectCode)}/memory/wiki-graph/read-source`, {
    method: 'POST',
    body: JSON.stringify({ nodeKey }),
  });
}

export function createProjectWikiLink(projectCode: string, input: CreateProjectWikiLinkInput) {
  return fetchEnvelope<ProjectWikiLinkView>(`/projects/${encodeURIComponent(projectCode)}/memory/wiki-links`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function updateProjectWikiLink(projectCode: string, linkCode: string, input: UpdateProjectWikiLinkInput) {
  return fetchEnvelope<ProjectWikiLinkView>(
    `/projects/${encodeURIComponent(projectCode)}/memory/wiki-links/${encodeURIComponent(linkCode)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(input),
    },
  );
}

export function deleteProjectWikiLink(projectCode: string, linkCode: string) {
  return fetchEnvelope<{ code: string; archived: true }>(
    `/projects/${encodeURIComponent(projectCode)}/memory/wiki-links/${encodeURIComponent(linkCode)}`,
    { method: 'DELETE' },
  );
}

export function getPersonalWikiGraph() {
  return fetchEnvelope<PersonalWikiGraphView>('/memory/personal/wiki-graph');
}
