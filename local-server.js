const http = require('http');
const { PORT, handleRequest, getNetworkAddresses, startSseHeartbeat } = require('./lib/app');

const HOST = '0.0.0.0';
const server = http.createServer(handleRequest);

startSseHeartbeat();

server.listen(PORT, HOST, () => {
  const addrs = getNetworkAddresses();
  console.log(`\n> Hello World; Cup 2026 - Sistema de Asistencia QR`);
  console.log(`  Local:    http://localhost:${PORT}`);
  for (const item of addrs) {
    console.log(`  Red (${item.name}): ${item.url}`);
  }
  console.log(`\n  Frontends disponibles:`);
  console.log(`  - Panel Principal : /`);
  console.log(`  - Panel Admin     : /admin`);
  console.log(`  - Pantalla QR     : /qr`);
  console.log(`  - Proyector       : /proyector`);
  console.log(`  - Pantalla En Vivo: /pantalla`);
  console.log(`  - Escaneo Móvil   : /scan\n`);
});
