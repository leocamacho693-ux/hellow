module.exports = async (req, res) => {
  try {
    const { handleRequest } = require('../lib/app');
    await handleRequest(req, res);
  } catch (err) {
    console.error('Vercel handler error:', err);
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Error interno del servidor', detail: err.message }));
    }
  }
};
