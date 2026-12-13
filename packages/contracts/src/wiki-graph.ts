import { z } from 'zod';
import type { ExperienceView } from './memory-experiences.js';
import { PublicCodeSchema } from './schemas.js';
import { ProjectMaterialSourceKind } from './project-materials.js';

export const PROJECT_WIKI_NODE_KINDS = [
  'project_root',
  'folder',
  'module',
  'memory_cluster',
  'material_project',
  'material_requirement',
  'material_architecture',
  'material_testing',
  'topic_decision',
  'project_experience',
  'project_digest',
] as const;
export const ProjectWikiNodeKindSchema = z.enum(PROJECT_WIKI_NODE_KINDS);
export type ProjectWikiNodeKind = z.infer<typeof ProjectWikiNodeKindSchema>;

export const MANUAL_WIKI_LINK_ENDPOINT_KINDS = [
  'material_project',
  'material_requirement',
  'material_architecture',
  'material_testing',
  'topic_decision',
  'project_experience',
  'project_digest',
] as const;
export const ManualWikiLinkEndpointKindSchema = z.enum(MANUAL_WIKI_LINK_ENDPOINT_KINDS);
export type ManualWikiLinkEndpointKind = z.infer<typeof ManualWikiLinkEndpointKindSchema>;

export const MANUAL_WIKI_LINK_RELATION_TYPES = [
  'depends_on',
  'relates_to',
  'elaborates',
  'verifies',
  'contradicts',
  'supersedes',
] as const;
export const ManualWikiLinkRelationTypeSchema = z.enum(MANUAL_WIKI_LINK_RELATION_TYPES);
export type ManualWikiLinkRelationType = z.infer<typeof ManualWikiLinkRelationTypeSchema>;

export const PROJECT_WIKI_EDGE_ORIGINS = ['hierarchy', 'extracted', 'manual'] as const;
export const ProjectWikiEdgeOriginSchema = z.enum(PROJECT_WIKI_EDGE_ORIGINS);
export type ProjectWikiEdgeOrigin = z.infer<typeof ProjectWikiEdgeOriginSchema>;

export const PROJECT_WIKI_RELATION_TYPES = [
  'contains',
  'references',
  'decides',
  'discusses',
  'adopted_from',
  'supports',
  'contradicts',
  'summarizes',
  'depends_on',
  'relates_to',
  'elaborates',
  'verifies',
  'supersedes',
] as const;
export const ProjectWikiRelationTypeSchema = z.enum(PROJECT_WIKI_RELATION_TYPES);
export type ProjectWikiRelationType = z.infer<typeof ProjectWikiRelationTypeSchema>;

export interface ExtractedWikiReference {
  targetKind: 'path' | 'code' | 'title' | 'route';
  materialSourceKind?: ProjectMaterialSourceKind;
  routeProjectCode?: string;
  target: string;
  anchor?: string;
  line: number;
  excerpt: string;
  truncated?: boolean;
}

export interface ProjectWikiNode {
  key: string;
  kind: ProjectWikiNodeKind;
  code: string;
  title: string;
  summary: string;
  state: 'structure' | 'documented' | 'discussed' | 'confirmed' | 'clue' | 'verified' | 'needs_review' | 'digest';
  sourceKind?: ProjectMaterialSourceKind;
  path?: string;
  revision?: number;
  sourceCitation?: string;
  parentKey?: string;
  folderCode?: string;
  moduleCode?: string;
  topicCode?: string;
  requirementCode?: string;
  contentKind?: string;
  purpose?: string;
  keywords?: string[];
  updatedAt?: string;
  inDegree: number;
  outDegree: number;
}

export interface ProjectWikiEdgeReference {
  anchor?: string;
  line?: number;
  excerpt?: string;
  targetObservedRevision?: number;
}

export interface ProjectWikiEdge {
  id: string;
  linkCode?: string;
  source: string;
  target: string;
  origin: ProjectWikiEdgeOrigin;
  relationType: ProjectWikiRelationType;
  anchor?: string;
  line?: number;
  excerpt?: string;
  references?: ProjectWikiEdgeReference[];
  note?: string;
  sourceObservedRevision?: number;
  targetObservedRevision?: number;
  sourceCurrentRevision?: number;
  targetCurrentRevision?: number;
  sourceRevisionDrift?: boolean;
  targetRevisionDrift?: boolean;
  createdAt?: string;
}

export interface ProjectWikiGraphCounts {
  nodes: number;
  materials: number;
  decisions: number;
  experiences: number;
  digests: number;
  folders: number;
  modules: number;
  edges: number;
  hierarchyEdges: number;
  extractedEdges: number;
  manualEdges: number;
}

export interface ProjectWikiGraphView {
  projectCode: string;
  projectName: string;
  canWrite: boolean;
  nodes: ProjectWikiNode[];
  edges: ProjectWikiEdge[];
  counts: ProjectWikiGraphCounts;
  truncated: boolean;
  observedAt: string;
}

const optionalWikiNote = z.string().trim().max(500).optional();

export const CreateProjectWikiLinkInput = z.object({
  sourceKind: ManualWikiLinkEndpointKindSchema,
  sourceCode: PublicCodeSchema,
  targetKind: ManualWikiLinkEndpointKindSchema,
  targetCode: PublicCodeSchema,
  relationType: ManualWikiLinkRelationTypeSchema,
  note: optionalWikiNote,
}).strict().refine(
  value => !(value.sourceKind === value.targetKind && value.sourceCode === value.targetCode),
  '关联边的起点和终点不能为同一对象',
);
export type CreateProjectWikiLinkInput = z.infer<typeof CreateProjectWikiLinkInput>;

export const UpdateProjectWikiLinkInput = z.object({
  relationType: ManualWikiLinkRelationTypeSchema.optional(),
  note: z.string().trim().max(500).nullable().optional(),
  verifyRevisions: z.boolean().optional(),
  expectedSourceRevision: z.number().int().positive().optional(),
  expectedTargetRevision: z.number().int().positive().optional(),
}).strict().refine(
  value => value.relationType !== undefined || value.note !== undefined || value.verifyRevisions === true,
  '请提供需要更新的关联类型、备注或版本核对确认',
);
export type UpdateProjectWikiLinkInput = z.infer<typeof UpdateProjectWikiLinkInput>;

export interface ProjectWikiLinkView {
  code: string;
  projectCode: string;
  sourceKind: ManualWikiLinkEndpointKind;
  sourceCode: string;
  sourceKey: string;
  targetKind: ManualWikiLinkEndpointKind;
  targetCode: string;
  targetKey: string;
  relationType: ManualWikiLinkRelationType;
  note?: string;
  sourceObservedRevision?: number;
  targetObservedRevision?: number;
  sourceCurrentRevision?: number;
  targetCurrentRevision?: number;
  sourceRevisionDrift: boolean;
  targetRevisionDrift: boolean;
  createdAt: string;
  updatedAt: string;
}

const safeWikiPath = z.string().min(1).max(256).refine(
  value => !value.includes('\\') && !value.includes('\0') && !value.startsWith('/') && !value.split('/').includes('..'),
  '请使用合法的相对资料虚拟路径',
);

const safeNodeKey = z.string().regex(/^[A-Za-z0-9:_-]{3,80}$/u, '节点标识格式无效');

export const ProjectWikiGraphQueryBase = z.object({
  path: safeWikiPath.optional(),
  sourceCitation: PublicCodeSchema.optional(),
  nodeKey: safeNodeKey.optional(),
  query: z.string().trim().min(1).max(200).optional(),
  hops: z.union([z.literal(1), z.literal(2)]).default(1),
  direction: z.enum(['out', 'in', 'both']).default('both'),
  includeHierarchy: z.boolean().default(false),
  relationTypes: z.array(ProjectWikiRelationTypeSchema).min(1).max(13).optional(),
  limit: z.number().int().min(1).max(60).default(25),
}).strict();

export const ProjectWikiGraphQueryInput = ProjectWikiGraphQueryBase.refine(
  value => Boolean(value.path || value.sourceCitation || value.nodeKey || value.query),
  '请提供 path、sourceCitation、nodeKey 或 query 之一以定位图谱锚点',
);
export type ProjectWikiGraphQueryInput = z.input<typeof ProjectWikiGraphQueryInput>;

export interface ProjectWikiGraphQueryNeighbor {
  node: ProjectWikiNode;
  hop: 1 | 2;
  edges: ProjectWikiEdge[];
}

export interface ProjectWikiGraphQueryView {
  projectCode: string;
  seeds: ProjectWikiNode[];
  neighbors: ProjectWikiGraphQueryNeighbor[];
  edges: ProjectWikiEdge[];
  hops: 1 | 2;
  direction: 'out' | 'in' | 'both';
  includeHierarchy: boolean;
  truncated: boolean;
  observedAt: string;
}

export type PersonalWikiNodeKind =
  | 'account_root'
  | 'personal_group_global'
  | 'personal_group_project'
  | 'personal_preference'
  | 'personal_experience';

export interface PersonalExperienceProjectRef {
  projectCode: string;
  projectName: string;
  historicalProject?: boolean;
  nodeKey?: string;
  source: string;
  kind: 'memory' | 'test_result';
  outcome: ExperienceView['evidence'][number]['outcome'];
  requiresReview?: boolean;
  title?: string;
  path?: string;
  sourceKind?: ProjectMaterialSourceKind;
  quote: string;
  readable: boolean;
}

export interface PersonalWikiNode {
  key: string;
  kind: PersonalWikiNodeKind;
  code: string;
  title: string;
  summary: string;
  parentKey?: string;
  state: 'structure' | 'active' | 'clue' | 'verified' | 'needs_review';
  applicability?: 'account' | 'project';
  projectCode?: string;
  projectName?: string;
  historicalProject?: boolean;
  revision?: number;
  sourceCitation?: string;
  reviewNeeded?: boolean;
  updatedAt?: string;
  projectRefs?: PersonalExperienceProjectRef[];
}

export interface PersonalWikiEdge {
  id: string;
  source: string;
  target: string;
  relationType: 'contains';
}

export interface PersonalWikiGraphView {
  ownerCode: string;
  nodes: PersonalWikiNode[];
  edges: PersonalWikiEdge[];
  counts: {
    globalPreferences: number;
    projectPreferences: number;
    personalExperiences: number;
    projects: number;
  };
  truncated: boolean;
  observedAt: string;
}

export const ProjectWikiNodeSourceInput = z.object({
  nodeKey: safeNodeKey,
}).strict();
export type ProjectWikiNodeSourceInput = z.infer<typeof ProjectWikiNodeSourceInput>;

export interface ProjectWikiNodeSourceView {
  nodeKey: string;
  kind: ProjectWikiNodeKind;
  title: string;
  state: ProjectWikiNode['state'];
  sourceCitation?: string;
  revision?: number;
  body: string;
  citations?: string[];
  evidence?: ExperienceView['evidence'];
  topicCode?: string;
  requirementCode?: string;
  truncated: boolean;
  observedAt: string;
}

export function wikiNodeKeyForEndpoint(kind: ManualWikiLinkEndpointKind, code: string): string {
  switch (kind) {
    case 'material_project': return `material:project:${code}`;
    case 'material_requirement': return `material:requirement:${code}`;
    case 'material_architecture': return `material:architecture:${code}`;
    case 'material_testing': return `material:testing:${code}`;
    case 'topic_decision': return `decision:${code}`;
    case 'project_experience': return `experience:${code}`;
    case 'project_digest': return `digest:${code}`;
  }
}
