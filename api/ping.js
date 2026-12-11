module.exports = (req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(
    JSON.stringify({
      ok: true,
      build: 'v4',
      node: process.version,
      vercel: Boolean(process.env.VERCEL || process.env.VERCEL_ENV),
    })
  );
};
