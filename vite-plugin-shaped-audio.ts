import type { Connect, Plugin } from 'vite'
import http from 'node:http'
import { isShapedAudio, isDelayedGuide, serveShapedAudio, NET_PROFILE } from './server/shape-audio.mjs'
import { readFile } from 'node:fs/promises'

export function shapedAudioPlugin(): Plugin {
  return {
    name: 'shaped-audio',
    apply: 'serve' as const,
    configureServer(server: import('vite').ViteDevServer) {
      const publicDir = server.config.publicDir
      server.middlewares.use(async (req: Connect.IncomingMessage, res: http.ServerResponse, next: Connect.NextFunction) => {
        if (!req.url) return next()
        const pathname = new URL(req.url, 'http://local').pathname
        if (isDelayedGuide(pathname)) {
          if (typeof publicDir !== 'string') return next()
          await new Promise((r) => setTimeout(r, NET_PROFILE.guideDelayMs))
          try {
            const body = await readFile(publicDir + pathname)
            res.writeHead(200, {
              'Content-Type': 'application/json; charset=utf-8',
              'Content-Length': body.length,
              'Cache-Control': 'no-store',
              'X-Guide-Delay-ms': String(NET_PROFILE.guideDelayMs),
            })
            res.end(body)
          } catch {
            res.writeHead(404)
            res.end()
          }
          return
        }
        if (!isShapedAudio(pathname)) return next()
        if (typeof publicDir !== 'string') return next()
        await serveShapedAudio(req, res, publicDir + pathname)
      })
    },
  }
}
