import { createKiroMcpBridgeFromEnv, runKiroMcpStdioBridge } from './mcp-bridge-stdio.js';

process.on('SIGTERM', () => {
  process.exit(0);
});

process.on('SIGINT', () => {
  process.exit(0);
});

try {
  await runKiroMcpStdioBridge(createKiroMcpBridgeFromEnv());
} catch {
  process.stderr.write('yanlan-kiro-mcp-bridge failed to start\n');
  process.exitCode = 1;
}
