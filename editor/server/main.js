import { createServer } from 'node:http';
import { createEditor } from './app.js';
import { loadConfig } from './config.js';

const config = loadConfig();
const server = createServer(await createEditor(config));
server.listen(config.port, config.host, () => {
  console.info(`Site editor listening on ${config.host}:${config.port} for ${config.origin}/editor/.`);
});
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => server.close(() => process.exit(0)));
}
