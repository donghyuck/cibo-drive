const http = require('node:http');
const version = require('fs').readFileSync('/version','utf8').trim();
const server = http.createServer((req, res) => {
  if (version === 'bad') res.statusCode = 503;
  const body = JSON.stringify({clientId:'fixture', version, session:req.headers.cookie});
  setTimeout(() => res.end(body), req.url === '/api/slow' ? 3500 : 0);
});
server.listen(4000,'0.0.0.0');
process.on('SIGTERM', () => server.close(() => process.exit(0)));
