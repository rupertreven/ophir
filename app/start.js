import { createApp } from './server.js';

const port = Number(process.env.OPHIR_PORT ?? 3048);
const { server, close } = createApp({
  databasePath: process.env.OPHIR_DATABASE ?? './data/ophir.sqlite',
  origin: process.env.OPHIR_ORIGIN ?? `http://localhost:${port}`,
  registrationOpen: process.env.OPHIR_REGISTRATION === 'open',
  trustProxy: process.env.OPHIR_TRUST_PROXY === '1',
});

server.listen(port, '127.0.0.1', () => console.log(`Ophir listening on 127.0.0.1:${port}`));
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => void close());
}
