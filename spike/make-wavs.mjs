// Spike only: writes a synthetic meeting pair, me.wav and them.wav, each a 440 Hz sine at 16 kHz, 16-bit mono PCM,
// laid out as the recorder writes them (a JUNK chunk before fmt and an FLLR chunk before data, so a reader that
// assumes a 44-byte header fails here as it would on a real recording). A pure sine makes any join between parts
// audible as a click. Usage: node spike/make-wavs.mjs [folder] [hours]. Default ~/Library/Caches/listen-spike, 4 h
// (two files of about 460 MB each). Phase runs on across the whole file, so the file itself has no join.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const folder = process.argv[2] || path.join(os.homedir(), 'Library/Caches/listen-spike')
const hours = Number(process.argv[3] || 4)
if (!(hours > 0 && hours <= 6)) throw new Error('hours: 0 < h <= 6')
const RATE = 16000
const frames = Math.round(hours * 3600 * RATE)
const BLOCK = RATE * 10
fs.mkdirSync(folder, { recursive: true })

function header(dataBytes) {
  const junk = Buffer.alloc(8 + 28)
  junk.write('JUNK', 0, 'latin1'); junk.writeUInt32LE(28, 4)
  const fmt = Buffer.alloc(8 + 16)
  fmt.write('fmt ', 0, 'latin1'); fmt.writeUInt32LE(16, 4)
  fmt.writeUInt16LE(1, 8); fmt.writeUInt16LE(1, 10); fmt.writeUInt32LE(RATE, 12)
  fmt.writeUInt32LE(RATE * 2, 16); fmt.writeUInt16LE(2, 20); fmt.writeUInt16LE(16, 22)
  const fllr = Buffer.alloc(8 + 12)
  fllr.write('FLLR', 0, 'latin1'); fllr.writeUInt32LE(12, 4)
  const dataHead = Buffer.alloc(8)
  dataHead.write('data', 0, 'latin1'); dataHead.writeUInt32LE(dataBytes, 4)
  const body = Buffer.concat([Buffer.from('WAVE', 'latin1'), junk, fmt, fllr, dataHead])
  const riff = Buffer.alloc(8)
  riff.write('RIFF', 0, 'latin1'); riff.writeUInt32LE(body.length + dataBytes, 4)
  return Buffer.concat([riff, body])
}

for (const [name, amp] of [['me.wav', 0.12], ['them.wav', 0.12]]) {
  const file = path.join(folder, name)
  const fd = fs.openSync(file + '.part', 'w')
  try {
    fs.writeSync(fd, header(frames * 2))
    const buf = Buffer.alloc(BLOCK * 2)
    for (let at = 0; at < frames; at += BLOCK) {
      const n = Math.min(BLOCK, frames - at)
      for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(amp * 32767 * Math.sin((2 * Math.PI * 440 * (at + i)) / RATE)), i * 2)
      fs.writeSync(fd, buf, 0, n * 2)
    }
  } finally {
    fs.closeSync(fd)
  }
  fs.renameSync(file + '.part', file)
  console.log(file, (fs.statSync(file).size / 1e6).toFixed(1) + ' MB')
}
