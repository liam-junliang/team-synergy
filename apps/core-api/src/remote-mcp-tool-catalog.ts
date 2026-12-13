import { readFile } from 'node:fs/promises';
import type { AgentToolModule } from '@team-synergy/contracts';
import { z } from 'zod';

export { AgentToolModuleSchema as RemoteMcpToolModuleSchema, SearchAgentToolsInput as SearchRemoteMcpToolsInput,
  searchAgentTools as searchRemoteMcpTools, type AgentToolModule as RemoteMcpToolModule } from '@team-synergy/contracts';

type GuideTool = { name: string; module: AgentToolModule; description: string; schema: z.ZodType };

/** Keep the bundled examples, but publish sections only for tools available to this caller. */
export async function readConnectorSkill(visible: readonly GuideTool[], module?: AgentToolModule) {
  const path = module ? `references/${module}.md` : 'SKILL.md';
  const source = await readFile(new URL(`../dist/connector-skill/${path}`, import.meta.url), 'utf8');
  const name = 'team-synergy-connector';
  if (!module) {
    const modules = new Set<string>(visible.map(tool => tool.module));
    // Keep the reference index navigable, including modules with docs but no registered tools.
    const markdown = source.replace(/^(\| .*?\]\(references\/([a-z]+)\.md\) \|).*$/gm,
      (line, link, key) => modules.has(key) ? line : `${link} 当前范围没有可用工具 |`);
    return { name, path, markdown };
  }
  const remaining = new Map(visible.filter(tool => tool.module === module).map(tool => [tool.name, tool]));
  if (!remaining.size) return { name, path, markdown: '当前连接在此范围没有可用工具。请调用 search_tools 核对可用模块。' };
  const sections = source.split(/(?=^## )/m).filter(section => {
    const heading = /^## `([a-z0-9_]+)`$/m.exec(section)?.[1];
    return !heading || remaining.delete(heading);
  });
  for (const tool of remaining.values()) {
    const input = z.toJSONSchema(tool.schema, { io: 'input' });
    const required = input.required?.length ? `必填参数为 ${input.required.join('、')}` : '没有必填参数';
    sections.push(`\n\n## \`${tool.name}\`\n\n${tool.description}\n\n${required}。完整字段与约束见工具 inputSchema。`);
  }
  return { name, path, markdown: sections.join('') };
}
