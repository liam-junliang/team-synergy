import { memoryModelSettings } from './memory-model-config.js';
import { listMemoryModels } from './memory-model-request.js';

// Optional operator command. Never run discovery from a capture job or during startup.
try {
  const ids = await listMemoryModels(memoryModelSettings());
  for (const id of ids) process.stdout.write(id + '\n');
} catch {
  process.stderr.write('无法列出模型。请检查兼容接口地址与凭据，或直接填写 TSP_MEMORY_MODEL。\n');
  process.exitCode = 1;
}
