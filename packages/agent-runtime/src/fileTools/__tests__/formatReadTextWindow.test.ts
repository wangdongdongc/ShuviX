import { describe, it, expect } from 'vitest'
import type { FileSystemPort } from '../port'
import { formatReadTextWindow, readTextContent } from '../read'

function firstText(res: ReturnType<typeof formatReadTextWindow>): string {
  const block = res.content.find((c) => c.type === 'text')
  if (!block || block.type !== 'text') throw new Error('Expected text content block')
  return block.text
}

describe('formatReadTextWindow', () => {
  it('RT-FMT-01: formats standard window with aligned line numbers, Showing range, headerNote, and details', () => {
    const res = formatReadTextWindow({
      displayPath: 'src/app.ts',
      fileSize: 2048,
      lines: ['line 9', 'line 10'],
      offset: 9,
      requestedRange: true,
      totalLines: 100,
      truncatedByBytes: false,
      hasMoreLines: true,
      encoding: 'GB18030',
      escapedControlChars: true,
      headerNote: 'GB18030; mixed text (control characters escaped)'
    })

    const text = firstText(res)
    expect(text).toContain(
      'File: src/app.ts (100 lines, 2.0KB) — GB18030; mixed text (control characters escaped)'
    )
    expect(text).toContain('Showing: lines 9-10')
    // padWidth = String(100).length === 3
    expect(text).toContain('  9│line 9\n 10│line 10')
    expect(text).toContain('(Showing lines 9-10 of 100. Use offset=11 to continue.)')

    expect(res.details).toEqual({
      type: 'read',
      totalLines: 100,
      fileSize: 2048,
      truncated: true,
      encoding: 'GB18030',
      escapedControlChars: true
    })
  })

  it('RT-FMT-02: formats large file with unknown totalLines aligned to lastReadLine', () => {
    const res = formatReadTextWindow({
      displayPath: 'logs/huge.log',
      fileSize: 10 * 1024 * 1024,
      lines: ['row 99', 'row 100'],
      offset: 99,
      requestedRange: true,
      totalLines: undefined,
      truncatedByBytes: false,
      hasMoreLines: true,
      encoding: 'UTF-8'
    })

    const text = firstText(res)
    expect(text).toContain('File: logs/huge.log (large file, 10.0MB)')
    expect(text).toContain('Showing: lines 99-100')
    // padWidth = String(100).length === 3
    expect(text).toContain(' 99│row 99\n100│row 100')
    expect(text).toContain('(Showing lines 99-100, more lines follow. Use offset=101 to continue.)')

    expect('totalLines' in res.details).toBe(false)
    expect(res.details).toEqual({
      type: 'read',
      fileSize: 10 * 1024 * 1024,
      truncated: true,
      encoding: 'UTF-8'
    })
  })

  it('RT-FMT-03: formats byte-capped output footer and marks details.truncated=true', () => {
    const res = formatReadTextWindow({
      displayPath: 'bundle.js',
      fileSize: 512 * 1024,
      lines: ['first', 'second'],
      offset: 1,
      requestedRange: false,
      totalLines: undefined,
      truncatedByBytes: true,
      hasMoreLines: true,
      maxBytes: 50 * 1024
    })

    const text = firstText(res)
    expect(text).toContain('File: bundle.js (large file, 512.0KB)')
    expect(text).not.toContain('Showing: lines')
    expect(text).toContain(
      '(Output capped at 50.0KB. Showing lines 1-2. Use offset=3 to continue.)'
    )
    expect(res.details.truncated).toBe(true)
    expect('totalLines' in res.details).toBe(false)
  })

  it('RT-FMT-04: produces byte-for-byte identical output to readTextContent for the same text', async () => {
    const allLines = Array.from({ length: 12 }, (_, i) => `content line ${i + 1}`)
    const fileSize = allLines.join('\n').length
    const port: FileSystemPort = {
      stat: async () => ({ isFile: true, isDirectory: false, size: fileSize, mtimeMs: 1 }),
      readTextLines: async function* () {
        for (const l of allLines) yield l
      },
      readFile: async () => allLines.join('\n'),
      readBytes: async () => new Uint8Array(),
      writeFile: async () => {},
      readdir: async () => []
    }

    // Full file comparison
    const viaStreamFull = await readTextContent(
      port,
      '/ws/demo.txt',
      { path: 'demo.txt' },
      fileSize,
      {
        encoding: 'UTF-8'
      }
    )
    const viaDirectFull = formatReadTextWindow({
      displayPath: 'demo.txt',
      fileSize,
      lines: allLines,
      offset: 1,
      requestedRange: false,
      totalLines: allLines.length,
      truncatedByBytes: false,
      hasMoreLines: false,
      encoding: 'UTF-8'
    })
    expect(viaDirectFull).toEqual(viaStreamFull)

    // Paginated range comparison with metadata
    const viaStreamPage = await readTextContent(
      port,
      '/ws/demo.txt',
      { path: 'demo.txt', offset: 3, limit: 4 },
      fileSize,
      {
        encoding: 'UTF-16LE',
        escapedControlChars: true,
        headerNote: 'UTF-16LE; mixed text (control characters escaped)'
      }
    )
    const viaDirectPage = formatReadTextWindow({
      displayPath: 'demo.txt',
      fileSize,
      lines: allLines.slice(2, 6),
      offset: 3,
      requestedRange: true,
      totalLines: allLines.length,
      truncatedByBytes: false,
      hasMoreLines: true,
      encoding: 'UTF-16LE',
      escapedControlChars: true,
      headerNote: 'UTF-16LE; mixed text (control characters escaped)'
    })
    expect(viaDirectPage).toEqual(viaStreamPage)
  })

  it('handles empty windows (offset > totalLines and zero-line caps) without malformed ranges or offset loops', () => {
    // offset > totalLines
    const pastEof = formatReadTextWindow({
      displayPath: 'short.txt',
      fileSize: 20,
      lines: [],
      offset: 100,
      requestedRange: true,
      totalLines: 3,
      truncatedByBytes: false,
      hasMoreLines: false
    })
    const pastText = firstText(pastEof)
    expect(pastText).not.toContain('Showing: lines 100-99')
    expect(pastText).toContain('(End of file - total 3 lines)')
    expect(pastEof.details.truncated).toBe(false)

    // Empty lines with truncatedByBytes=true advances offset to offset + 1 (no infinite loop)
    const zeroBytesCap = formatReadTextWindow({
      displayPath: 'huge-line.txt',
      fileSize: 100000,
      lines: [],
      offset: 5,
      requestedRange: true,
      totalLines: undefined,
      truncatedByBytes: true,
      hasMoreLines: true,
      maxBytes: 1024
    })
    const capText = firstText(zeroBytesCap)
    expect(capText).not.toContain('Showing: lines 5-4')
    expect(capText).toContain(
      '(Output capped at 1.0KB. Line 5 exceeds limit; use offset=6 to skip.)'
    )

    // Empty lines with hasMoreLines=true advances offset to offset + 1
    const zeroMore = formatReadTextWindow({
      displayPath: 'odd.txt',
      fileSize: 500,
      lines: [],
      offset: 7,
      requestedRange: true,
      totalLines: 20,
      truncatedByBytes: false,
      hasMoreLines: true
    })
    const moreText = firstText(zeroMore)
    expect(moreText).not.toContain('Showing: lines 7-6')
    expect(moreText).toContain('(No lines returned at offset 7. Use offset=8 to continue.)')
  })
})
