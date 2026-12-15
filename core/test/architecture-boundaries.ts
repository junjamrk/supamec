import { dirname, join, normalize, relative, resolve } from 'node:path'
import ts from 'typescript'

const pureCaches: Readonly<Record<string, string>> = {
  'core/notifications/briefing-time.ts:formatters': 'Intl formatter construction is memoized by IANA time zone.',
  'core/model/router/wire.ts:cachedAiSdk': 'Wraps Node module exports. Contains no provider, credential, or request state.',
  'packs/coding/code-intel/ast-parser.ts:loadedLanguages': 'Parsed tree-sitter grammars keyed by their absolute WASM paths.',
  'packs/coding/code-intel/ast-parser.ts:initializedWasmBinaryPath': 'Cache key for the parser library WASM initialization.',
  'packs/coding/code-intel/ast-parser.ts:wasmInitPromise': 'Coalesces initialization of the same parser binary, clearing failed loads.',
}
const instanceStateTypes = new Set(['Map', 'Set', 'WeakMap', 'WeakSet', 'ParsedPageCache', 'CoreContext', 'RouterBudgetPool', 'BrainGitLocks', 'ReadSlots', 'ScenarioPackRegistry'])

function unwrap(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)
    || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression
  return node
}

export function inspectBoundaries(file: string, content: string): string[] {
  const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true)
  const problems = new Set<string>()
  const scopes = new Map<ts.Node, Map<string, ts.Expression | undefined>>()
  const report = (node: ts.Node, message: string) => {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source))
    problems.add(`${file}:${line + 1}: ${message}`)
  }
  const isScope = (node: ts.Node) => ts.isSourceFile(node) || ts.isBlock(node) || ts.isFunctionLike(node)
    || ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node) || ts.isCaseBlock(node)
  const collect = (node: ts.Node, parentScope: ts.Node) => {
    const scope = isScope(node) ? node : parentScope
    if (isScope(node)) scopes.set(node, new Map())
    if ((ts.isVariableDeclaration(node) || ts.isParameter(node)) && ts.isIdentifier(node.name)) {
      scopes.get(scope)!.set(node.name.text, node.initializer)
    }
    ts.forEachChild(node, child => collect(child, scope))
  }
  collect(source, source)
  const bindingOf = (identifier: ts.Identifier) => {
    for (let ancestor: ts.Node | undefined = identifier.parent; ancestor; ancestor = ancestor.parent) {
      const bindings = scopes.get(ancestor)
      if (bindings?.has(identifier.text)) return bindings.get(identifier.text)
    }
  }
  const inPack = file.startsWith('packs/')
  const inCore = file.startsWith('core/') && file !== 'core/main.ts'

  // Preserve literal path components even when the base directory or file name is supplied at runtime.
  const pathValue = (expr: ts.Expression, seen = new Set<ts.Node>()): string => {
    const node = unwrap(expr)
    if (ts.isStringLiteralLike(node)) return node.text
    if (ts.isIdentifier(node)) {
      const value = bindingOf(node)
      if (!value || seen.has(value)) return '?'
      return pathValue(value, new Set([...seen, value]))
    }
    if (ts.isTemplateExpression(node)) {
      return node.head.text + node.templateSpans.map(s => pathValue(s.expression, seen) + s.literal.text).join('')
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      return pathValue(node.left, seen) + pathValue(node.right, seen)
    }
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'href') return pathValue(node.expression, seen)
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const name = node.expression.getText(source).split('.').at(-1)
      const args = node.arguments ?? []
      if (name === 'resolve' || name === 'join') return join(...args.map(a => pathValue(a, seen)))
      if ((name === 'URL' || name === 'pathToFileURL' || name === 'fileURLToPath') && args[0]) return pathValue(args[0], seen)
    }
    return '?'
  }
  const checkPath = (node: ts.Node, raw: string) => {
    const parts = normalize(raw.replaceAll('\\', '/')).split('/')
    const target = relative(process.cwd(), resolve(dirname(file), raw))
    if (inCore && parts.includes('packs') && (parts.length > 1 || raw === './packs')) {
      report(node, 'Core references a pack implementation ' + raw)
    }
    if (inPack && (target.startsWith('core/') || parts.includes('core'))) {
      const coreIndex = parts.lastIndexOf('core')
      if (!(target.startsWith('core/sdk/') || (coreIndex >= 0 && parts[coreIndex + 1] === 'sdk'))) {
        report(node, 'Pack references a private Core module ' + raw)
      }
    }
  }
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier) checkPath(node.moduleSpecifier, pathValue(node.moduleSpecifier))
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      checkPath(node, node.argument.literal.text)
    } else if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const name = node.expression.getText(source).split('.').at(-1)
      if (name === 'import' || name === 'require' || node.expression.getText(source).endsWith('require.resolve')) {
        if (node.arguments?.[0]) checkPath(node, pathValue(node.arguments[0]))
      } else if (name === 'join' || name === 'resolve' || name === 'URL') checkPath(node, pathValue(node))
    } else if (ts.isStringLiteralLike(node) && inCore && node.text.includes('packs/')) {
      checkPath(node, node.text)
    }
    ts.forEachChild(node, visit)
  }
  if (inCore || inPack) visit(source)
  const inspectModuleState = (node: ts.Node, binding = '') => {
    if (ts.isFunctionLike(node)) return
    if (ts.isClassLike(node)) {
      for (const member of node.members) {
        if (ts.isClassStaticBlockDeclaration(member)
          || (ts.isPropertyDeclaration(member) && member.modifiers?.some(m => m.kind === ts.SyntaxKind.StaticKeyword))) {
          inspectModuleState(member, member.name?.getText(source))
        }
      }
      return
    }
    if (ts.isVariableDeclaration(node)) {
      binding = node.name.getText(source)
      if (Object.hasOwn(pureCaches, file + ':' + binding)) return
      if (ts.isVariableDeclarationList(node.parent) && node.parent.flags & ts.NodeFlags.Let) {
        report(node, 'Mutable module state ' + binding)
      }
    }
    if (ts.isNewExpression(node) && instanceStateTypes.has(node.expression.getText(source).split('.').at(-1)!)) {
      report(node, 'Mutable module state ' + (binding || node.expression.getText(source)))
    }
    ts.forEachChild(node, child => inspectModuleState(child, binding))
  }
  inspectModuleState(source)
  return [...problems]
}
