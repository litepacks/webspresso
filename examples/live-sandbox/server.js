'use strict';

const { createSandboxApp } = require('./app');

async function main() {
  const { app } = await createSandboxApp({ logging: true });
  const PORT = process.env.PORT || 7331;
  app.listen(PORT, () => {
    console.log(`\n☕ Webspresso Live Sandbox running at http://localhost:${PORT}`);
    console.log(`   • Home:        http://localhost:${PORT}/`);
    console.log(`   • Notes API:   http://localhost:${PORT}/api/notes`);
    console.log(`   • MCP Server:  http://localhost:${PORT}/_mcp`);
    console.log(`   • Admin SPA:   http://localhost:${PORT}/_admin (read-only)`);
    console.log(`   • Healthz:     http://localhost:${PORT}/healthz\n`);
  });
}

main().catch((err) => {
  console.error('Failed to start live sandbox:', err);
  process.exit(1);
});
