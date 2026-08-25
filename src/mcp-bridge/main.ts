import { createMcpBridgeFromEnv, runMcpBridge } from './stdio.js';

try {
  await runMcpBridge(createMcpBridgeFromEnv());
} catch {
  process.stderr.write('yanlan-mcp-bridge failed to start\n');
  process.exitCode = 1;
}
