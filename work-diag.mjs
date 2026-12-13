import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { archiveSessions, planArchive } from './lib/sessions.js'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-'))
const root = path.join(tmp, 'sessions')
const id = 'session-11111111-2222-3333-4444-555555555555'
const dir = path.join(root, 'ws', id)
fs.mkdirSync(dir, { recursive: true })
const file = path.join(dir, 'session.v4.jsonl.zstd')
fs.writeFileSync(file, Buffer.alloc(2048, 1))
const old = new Date(Date.now() - 7_200_000)
fs.utimesSync(file, old, old)
console.log('locate-ish plan:', JSON.stringify(planArchive(root, [id], { minAgeMs: 3_600_000 }).ok.map(s => s.id)))
const r = archiveSessions(root, [id], { minAgeMs: 3_600_000 })
console.log('result:', JSON.stringify({ archived: r.archived, skipped: r.skipped }))
console.log('exists live:', fs.existsSync(dir))
console.log('tree:', JSON.stringify(fs.readdirSync(root, { withFileTypes: true }).map(d => d.name)))
