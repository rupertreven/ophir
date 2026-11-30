import { join } from 'node:path';
import { createApp } from './app/server.js';

const { RUPERT_SOCKET, RUPERT_DATA } = process.env;
if (!RUPERT_SOCKET || !RUPERT_DATA) throw new Error('Missing Rupert socket or data directory.');
process.umask(0o077);

const { server, close } = createApp({
  databasePath: join(RUPERT_DATA, 'ophir.sqlite'),
  origin: 'https://ophir.matthiasr.com',
  registrationOpen: true,
  trustProxy: true,
});

// Rupert's nginx worker group needs access to this socket. The database stays private.
process.umask(0o007);
server.listen(RUPERT_SOCKET, () => {
  process.umask(0o077);
  console.log('Ophir runtime ready.');
});
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => void close());
}
