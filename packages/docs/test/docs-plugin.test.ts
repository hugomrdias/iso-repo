import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'
import { parse } from 'iso-yaml-codec/parse'
import { buildFrontmatter, docsPlugin } from '../docs-plugin.ts'

function extractFrontmatter(markdown: string): {
  raw: string
  data: unknown
} {
  const match = /^---\n([\s\S]*?)\n---\n\n/.exec(markdown)
  assert.ok(match?.[1], `Expected YAML frontmatter block in:\n${markdown}`)
  return {
    raw: match[1],
    data: parse(match[1]),
  }
}

describe('buildFrontmatter', () => {
  it('omits undefined pagination keys and matches expected YAML format', () => {
    const out = buildFrontmatter('iso-base')
    assert.equal(out, 'title: iso-base\neditUrl: false\n')
    assert.deepEqual(parse(out), {
      title: 'iso-base',
      editUrl: false,
    })
  })

  it('includes explicit pagination booleans when provided', () => {
    const disabled = buildFrontmatter('iso-base', { pagination: false })
    assert.equal(
      disabled,
      'title: iso-base\nnext: false\nprev: false\neditUrl: false\n'
    )
    assert.deepEqual(parse(disabled), {
      title: 'iso-base',
      next: false,
      prev: false,
      editUrl: false,
    })

    const enabled = buildFrontmatter('iso-base', { pagination: true })
    assert.equal(
      enabled,
      'title: iso-base\nnext: true\nprev: true\neditUrl: false\n'
    )
    assert.deepEqual(parse(enabled), {
      title: 'iso-base',
      next: true,
      prev: true,
      editUrl: false,
    })
  })

  it('adds sidebar order 0 for toc pages', () => {
    const out = buildFrontmatter('iso-base', { pagination: true, isToc: true })
    assert.equal(
      out,
      'title: iso-base\nnext: true\nprev: true\neditUrl: false\nsidebar:\n  order: 0\n'
    )
    assert.deepEqual(parse(out), {
      title: 'iso-base',
      next: true,
      prev: true,
      editUrl: false,
      sidebar: { order: 0 },
    })
  })

  it('safely quotes special and ambiguous YAML titles and round-trips losslessly', () => {
    const titles = [
      '',
      '@hugomrdias/docs',
      'iso-base/utf8',
      '<internal>',
      'Foo: Bar',
      "it's: fine",
      'say "hi": now',
      'null',
      'true',
      'false',
      '123',
      '0x10',
      '---',
      'foo # bar',
      ' leading',
      'trailing ',
      'line1\nline2',
    ]

    for (const title of titles) {
      const out = buildFrontmatter(title)
      assert.deepEqual(
        parse(out),
        { title, editUrl: false },
        `Round-trip failed for title ${JSON.stringify(title)}:\n${out}`
      )
    }
  })
})

describe('docsPlugin', () => {
  it('generates Starlight markdown files with valid YAML frontmatter', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'docs-plugin-'))
    try {
      const srcDir = path.join(tempDir, 'src')
      await fs.mkdir(srcDir, { recursive: true })
      await fs.writeFile(
        path.join(tempDir, 'package.json'),
        JSON.stringify({ name: 'fixture', type: 'module' })
      )
      await fs.writeFile(
        path.join(tempDir, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'Bundler',
            strict: true,
          },
          include: ['index.ts'],
        })
      )
      await fs.writeFile(
        path.join(tempDir, 'index.ts'),
        "/** Greet someone. */\nexport function greet(name: string): string {\n  return 'Hello, ' + name\n}\n"
      )

      const plugin = docsPlugin({
        outputDirectory: 'api',
        pagination: false,
        typeDocOptions: {
          name: '@hugomrdias/docs',
          entryPointStrategy: 'resolve',
          entryPoints: [path.join(tempDir, 'index.ts')],
          tsconfig: path.join(tempDir, 'tsconfig.json'),
        },
      })

      const setupHook = plugin.hooks['config:setup']
      assert.ok(setupHook)

      const noop = () => undefined
      await setupHook({
        astroConfig: {
          base: '/',
          root: pathToFileURL(`${tempDir}/`),
          srcDir: pathToFileURL(`${srcDir}/`),
        },
        command: 'build',
        logger: {
          info: noop,
          warn: noop,
          error: noop,
          debug: noop,
        },
      } as unknown as Parameters<typeof setupHook>[0])

      const apiDir = path.join(srcDir, 'content', 'docs', 'api')
      const tocMd = await fs.readFile(path.join(apiDir, 'toc.md'), 'utf8')
      const greetMd = await fs.readFile(
        path.join(apiDir, 'functions', 'greet.md'),
        'utf8'
      )

      const tocFm = extractFrontmatter(tocMd)
      assert.deepEqual(tocFm.data, {
        title: '@hugomrdias/docs',
        next: false,
        prev: false,
        editUrl: false,
        sidebar: { order: 0 },
      })

      const greetFm = extractFrontmatter(greetMd)
      assert.deepEqual(greetFm.data, {
        title: 'greet',
        next: false,
        prev: false,
        editUrl: false,
      })
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true })
    }
  })
})
