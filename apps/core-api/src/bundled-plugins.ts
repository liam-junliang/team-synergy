import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { diagramDesignHosts, maxPluginArtifactBytes, pluginHosts, type PluginHost } from '@team-synergy/contracts';
import { DomainError } from '@team-synergy/domain';
import { z } from 'zod';

const artifactSchema = z.object({
  format: z.enum(['zip', 'tgz']), filename: z.string(),
  size_bytes: z.number().int().positive().max(maxPluginArtifactBytes), sha256: z.string().regex(/^[a-f\d]{64}$/u),
  installation_instructions: z.string().max(4000),
});
export const diagramArtifacts = z.array(artifactSchema.extend({ host: z.enum(diagramDesignHosts) })).length(diagramDesignHosts.length);
const collabArtifacts = z.array(artifactSchema.extend({ host: z.enum(pluginHosts) })).length(pluginHosts.length);

export async function readVerifiedArtifacts<T extends PluginHost>(directory: URL, prefix: string,
  artifacts: (z.infer<typeof artifactSchema> & { host: T })[]) {
  if (new Set(artifacts.map(artifact => artifact.host)).size !== artifacts.length) throw new Error('duplicate targets');
  return Promise.all(artifacts.map(async artifact => {
    const format = artifact.host === 'dsh' ? 'tgz' : 'zip';
    if (artifact.format !== format || artifact.filename !== `${prefix}-${artifact.host}.${format}`) {
      throw new Error('invalid target');
    }
    const bytes = await readFile(new URL(artifact.filename, directory));
    if (bytes.length !== artifact.size_bytes || createHash('sha256').update(bytes).digest('hex') !== artifact.sha256) {
      throw new Error('archive hash mismatch');
    }
    return { ...artifact, bytes };
  }));
}

const collabManifest = z.object({
  schema_version: z.literal(1), plugin: z.literal('team-synergy-collab'), version: z.string().regex(/^\d+\.\d+\.\d+$/u),
  artifacts: collabArtifacts,
  signature: z.object({ algorithm: z.literal('ed25519'), value: z.string().base64() }).optional(),
});

export async function readCollabPlugin(directory = new URL('../dist/collab-plugins/', import.meta.url)) {
  try {
    const manifest = collabManifest.parse(JSON.parse(await readFile(new URL('manifest.json', directory), 'utf8')));
    const artifacts = await readVerifiedArtifacts(directory, manifest.plugin, manifest.artifacts);
    return { manifest, artifacts };
  } catch {
    throw new DomainError('plugin_bundle_unavailable', '当前部署的协作插件安装包缺失或校验失败');
  }
}
