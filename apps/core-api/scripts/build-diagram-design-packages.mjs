import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writeNpmTarball, writeZip } from './diagram-design/archives.mjs';

const skillDirectory = fileURLToPath(new URL('../../../skills/diagram-design/', import.meta.url));
const upstreamDirectory = fileURLToPath(new URL('./diagram-design/upstream/', import.meta.url));
const defaultOutput = fileURLToPath(new URL('../../../output/diagram-design-plugins/', import.meta.url));
const publisher = 'team-synergy-diagram-design';
const pluginName = 'diagram-design';
const dshPackageName = 'team-synergy-diagram-design-dsh';
const notices = ['LICENSE', 'THIRD_PARTY_LICENSES.md', 'UPSTREAM.md'];

async function readTree(directory, base = '') {
  const files = [];
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const name = base + entry.name;
    const location = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await readTree(location, name + '/'));
    else if (entry.isFile()) files.push({ name, data: await readFile(location) });
    else throw new Error('Unexpected Diagram Design package input: ' + location);
  }
  return files;
}

function file(name, value) {
  return { name, data: Buffer.from(value, 'utf8') };
}

function jsonFile(name, value) {
  return file(name, JSON.stringify(value, null, 2) + '\n');
}

function under(prefix, files) {
  return files.map(({ name, data }) => ({ name: prefix + '/' + name, data }));
}

function sortFiles(files) {
  return [...files].sort((left, right) => Buffer.compare(Buffer.from(left.name), Buffer.from(right.name)));
}

export async function buildDiagramDesignPackages(outputDirectory = defaultOutput) {
  const [skill, upstream, provider] = await Promise.all([
    readTree(skillDirectory),
    readTree(upstreamDirectory),
    readFile(new URL('./diagram-design/dsh-provider.mjs', import.meta.url)),
  ]);
  const required = (files, name) => {
    const input = files.find(item => item.name === name);
    if (!input) throw new Error('Missing Diagram Design package input: ' + name);
    return input;
  };
  const codexPlugin = required(upstream, '.codex-plugin/plugin.json');
  const claudePlugin = required(upstream, '.claude-plugin/plugin.json');
  const codexMetadata = JSON.parse(codexPlugin.data);
  const claudeMetadata = JSON.parse(claudePlugin.data);
  const version = codexMetadata.version;
  const skillVersion = /^ {2}version: (\d+\.\d+\.\d+)\r?$/m.exec(required(skill, 'SKILL.md').data.toString('utf8'))?.[1];
  const provenance = required(skill, 'UPSTREAM.md').data.toString('utf8');
  const commit = /\/commit\/([a-f0-9]{40})\)/.exec(provenance)?.[1];
  if (codexMetadata.name !== pluginName || claudeMetadata.name !== pluginName || version !== skillVersion
    || version !== claudeMetadata.version || !/^\d+\.\d+\.\d+$/.test(version) || !commit) {
    throw new Error('Diagram Design skill, manifests and provenance must describe the same upstream release');
  }

  const repository = codexMetadata.repository;
  const legalFiles = notices.map(name => required(skill, name));
  const skillFiles = under('skills/' + pluginName, skill);
  const commonFiles = [...legalFiles, ...skillFiles];
  const localPlugin = './plugins/' + pluginName;
  const selector = pluginName + '@' + publisher;

  const codexMarket = jsonFile('.agents/plugins/marketplace.json', {
    name: publisher,
    interface: { displayName: 'Team Synergy · Diagram Design' },
    plugins: [{
      name: pluginName,
      source: { source: 'local', path: localPlugin },
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      category: 'Creativity',
    }],
  });
  const codexFiles = under('diagram-design-codex', [
    codexMarket,
    ...under('plugins/' + pluginName, [
      codexPlugin,
      ...upstream.filter(item => item.name.startsWith('assets/')),
      ...commonFiles,
    ]),
  ]);

  const claudeMarket = jsonFile('.claude-plugin/marketplace.json', {
    name: publisher,
    owner: { name: 'Team Synergy' },
    plugins: [{ name: pluginName, version, description: claudeMetadata.description, source: localPlugin }],
  });
  const claudeFiles = under('diagram-design-claudecode', [
    claudeMarket,
    ...under('plugins/' + pluginName, [
      claudePlugin,
      ...upstream.filter(item => item.name.startsWith('commands/')),
      ...commonFiles,
    ]),
  ]);

  const dshFiles = [
    jsonFile('package.json', {
      name: dshPackageName,
      version,
      description: 'Diagram Design skill bundle for DeepSeek Harness',
      type: 'module',
      main: 'index.mjs',
      repository: { type: 'git', url: 'git+' + repository + '.git' },
      author: codexMetadata.author,
      license: 'MIT',
      engines: { dsh: '>=0.2.2-rc.5 <0.3.0' },
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }),
    file('cordis.patch.yml', '- insert:\n    - id: ' + publisher + '\n      name: ' + dshPackageName + '\n'),
    { name: 'index.mjs', data: provider },
    ...commonFiles,
  ];
  const archive = (host, format, data, installation_instructions) => ({
    host,
    filename: 'diagram-design-' + version + '-' + host + '.' + format,
    format,
    sha256: createHash('sha256').update(data).digest('hex'),
    size_bytes: data.length,
    installation_instructions,
    data,
  });
  const packages = [
    archive('codex', 'zip', writeZip(sortFiles(codexFiles)),
      '解压后在包含 diagram-design-codex 的目录运行：\n'
      + 'codex plugin marketplace add ./diagram-design-codex\n'
      + 'codex plugin add ' + selector),
    archive('dsh', 'tgz', writeNpmTarball(sortFiles(dshFiles)),
      '在下载目录为实际使用的 DSH profile 安装，以下以 headless 为例：\ndsh plugin --profile headless add ./diagram-design-' + version + '-dsh.tgz\n'
      + '启动同一 profile 后使用 diagram-design 技能。'),
    archive('claudecode', 'zip', writeZip(sortFiles(claudeFiles)),
      '解压后在包含 diagram-design-claudecode 的目录运行：\n'
      + 'claude plugin marketplace add ./diagram-design-claudecode\n'
      + 'claude plugin install ' + selector),
  ];
  await mkdir(outputDirectory, { recursive: true });
  for (const { filename, data } of packages) await writeFile(path.join(outputDirectory, filename), data);
  const manifest = {
    schema_version: 1,
    plugin: pluginName,
    version,
    upstream: { repository, commit },
    artifacts: packages.map(({ data, ...metadata }) => metadata),
  };
  await writeFile(path.join(outputDirectory, 'manifest.json'), jsonFile('manifest.json', manifest).data);
  return manifest;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  if (args.length !== 0 && (args.length !== 2 || args[0] !== '--out' || !args[1])) {
    throw new Error('Usage: node apps/core-api/scripts/build-diagram-design-packages.mjs [--out directory]');
  }
  const output = path.resolve(args[1] ?? defaultOutput);
  const { version, artifacts } = await buildDiagramDesignPackages(output);
  process.stdout.write(JSON.stringify({ output, version, artifacts }) + '\n');
}
