const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = 8080;
const FIXTURES_DIR = __dirname;

const MIME_TYPES = {
  '.html': 'text/html',
  '.vtt': 'text/vtt',
  '.webm': 'video/webm',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
};

const server = http.createServer((req, res) => {
  // Handle CORS
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }
  
  let filePath = path.join(FIXTURES_DIR, req.url === '/' ? '/test-video.html' : req.url);
  const ext = path.extname(filePath);
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  
  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': contentType });
    res.end(content);
  });
});

server.listen(PORT, () => {
  console.log(`Test fixtures server running at http://localhost:${PORT}`);
});

module.exports = server;