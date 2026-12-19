import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const INDEX_TS = resolve(dirname(fileURLToPath(import.meta.url)), '../index.ts')

function callsIn(node: ts.Node): ts.CallExpression[] {
  const found: ts.CallExpression[] = []
  const visit = (child: ts.Node): void => {
    if (ts.isCallExpression(child)) found.push(child)
    ts.forEachChild(child, visit)
  }
  visit(node)
  return found
}

function chainOf(expression: ts.Expression): string | undefined {
  if (ts.isIdentifier(expression)) return expression.text
  if (ts.isPropertyAccessExpression(expression)) {
    const head = chainOf(expression.expression)
    return head === undefined ? undefined : `${head}.${expression.name.text}`
  }
  return undefined
}

function contains(outer: ts.Node, inner: ts.Node): boolean {
  return outer.pos <= inner.pos && inner.end <= outer.end
}

function whenReadyBody(sourceFile: ts.SourceFile): ts.Block {
  for (const call of callsIn(sourceFile)) {
    if (!ts.isPropertyAccessExpression(call.expression) || call.expression.name.text !== 'then') {
      continue
    }
    const target = call.expression.expression
    if (!ts.isCallExpression(target) || chainOf(target.expression) !== 'app.whenReady') continue
    const callback = call.arguments[0]
    if (
      callback &&
      (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) &&
      ts.isBlock(callback.body)
    ) {
      return callback.body
    }
  }
  throw new Error('main/index.ts has no app.whenReady().then(async () => { … }) body')
}

function isSettingsReadyAwait(statement: ts.Statement): boolean {
  if (!ts.isExpressionStatement(statement) || !ts.isAwaitExpression(statement.expression)) {
    return false
  }
  const awaited = statement.expression.expression
  if (!ts.isCallExpression(awaited) || chainOf(awaited.expression) !== 'measureAsync') return false
  const [label, load] = awaited.arguments
  return (
    !!label &&
    ts.isStringLiteral(label) &&
    label.text === 'desktopSettingsReady' &&
    !!load &&
    (ts.isArrowFunction(load) || ts.isFunctionExpression(load)) &&
    ts.isIdentifier(load.body) &&
    load.body.text === 'desktopSettingsReady'
  )
}

describe('main/index.ts · settings ready 启动接线', () => {
  it('SR-1 whenReady 先 await measureAsync(desktopSettingsReady)，再读取语言/主题设置', () => {
    const sourceFile = ts.createSourceFile(
      INDEX_TS,
      readFileSync(INDEX_TS, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS
    )
    const body = whenReadyBody(sourceFile)
    const statements = [...body.statements]
    const readyIndex = statements.findIndex(isSettingsReadyAwait)
    expect(readyIndex).toBeGreaterThanOrEqual(0)

    for (const key of ['general.language', 'general.theme']) {
      const reads = callsIn(body).filter(
        (call) =>
          chainOf(call.expression) === 'settingsDao.findByKey' &&
          call.arguments[0] !== undefined &&
          ts.isStringLiteral(call.arguments[0]) &&
          call.arguments[0].text === key
      )
      expect(reads.length, key).toBeGreaterThan(0)
      for (const read of reads) {
        const readIndex = statements.findIndex((statement) => contains(statement, read))
        expect(readIndex, `${key} must be read inside whenReady`).toBeGreaterThanOrEqual(0)
        expect(readIndex, `${key} must wait for desktopSettingsReady`).toBeGreaterThan(readyIndex)
      }
    }
  })
})
