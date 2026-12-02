// Minimal local stand-in for Supabase REST/Auth so server code paths run end to end without real data.
// Every REST read returns [] (or a single empty object for .single()), auth returns "no user".
import http from 'node:http';
const port = Number(process.argv[2] || 54399);
http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const accept = String(req.headers.accept || '');
    if (req.url.startsWith('/auth/')) {
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ code: 401, msg: 'no user' }));
    }
    res.writeHead(200, { 'content-type': 'application/json', 'content-range': '0-0/0' });
    res.end(accept.includes('vnd.pgrst.object') ? '{}' : '[]');
  });
}).listen(port, '127.0.0.1', () => console.log(`mock supabase on ${port}`));
