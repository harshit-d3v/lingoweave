// Static server for demo/ with no dependencies. Used by the Playwright config.
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { extname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('../demo/', import.meta.url)))
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' }
const port = Number(process.env.PORT ?? 4817)

createServer(async (req, res) => {
  let pathname
  try {
    pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname)
  } catch {
    res.writeHead(400).end('bad request')
    return
  }
  if (pathname.includes('\0')) {
    res.writeHead(400).end('bad request')
    return
  }
  const rel = pathname === '/' ? '/index.html' : pathname
  const file = resolve(root, '.' + rel)
  if (file !== root && !file.startsWith(root + sep)) {
    res.writeHead(403).end('forbidden')
    return
  }
  try {
    const body = await readFile(file)
    res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' })
    res.end(body)
  } catch {
    res.writeHead(404).end('not found')
  }
}).listen(port, () => console.log(`demo at http://localhost:${port}`))
