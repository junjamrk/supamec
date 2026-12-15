import { type CodeIntelStore, createCodeIntelStore, type McpShapeTool } from '../../../core/sdk/index.ts'
import { CodeTrigramIndex, createCodeSearchTrigramTool } from './code-trigram-index.ts'
import { createScipBridgeTools, type SourcegraphClient } from './scip-bridge.ts'
import { createSymbolGraphTools, SymbolGraphEngine, type WasmParseOptions } from './symbol-graph.ts'

export * from './code-trigram-index.ts'
export * from './symbol-graph.ts'
export * from './scip-bridge.ts'

export async function refreshCodeIntelWorkspace(
  workspaceRoot: string,
  opts: { store?: CodeIntelStore; force?: boolean; includeGitCoChange?: boolean } & WasmParseOptions = {},
): Promise<{
  workspaceRoot: string
  filesIndexed: number
  symbolsCount: number
  edgesCount: number
  coChangeEdges: number
  wasmParsedFiles: number
  fallbackParsedFiles: number
}> {
  const graph = new SymbolGraphEngine(opts)
  try {
    return await graph.indexWorkspace(workspaceRoot, opts)
  } finally {
    graph.close()
  }
}

export interface CreateCodeIntelToolsOptions {
  codeIntelStore?: CodeIntelStore
  getActiveWorkspaceRoot?: () => string | null
  defaultWorkspaceRoot?: string
  allowedWorkspaceRoots?: readonly string[]
  sourcegraphClient?: SourcegraphClient
}

export function createCodeIntelTools(opts: CreateCodeIntelToolsOptions = {}): readonly McpShapeTool[] {
  let localStore = opts.codeIntelStore
  const getStore = () => localStore ??= createCodeIntelStore(':memory:')
  const shared = {
    getStore,
    getActiveWorkspaceRoot: opts.getActiveWorkspaceRoot,
    defaultWorkspaceRoot: opts.defaultWorkspaceRoot,
    allowedWorkspaceRoots: opts.allowedWorkspaceRoots,
  }
  return [
    createCodeSearchTrigramTool(shared),
    ...createSymbolGraphTools(shared),
    ...createScipBridgeTools({
      ...shared,
      sourcegraphClient: opts.sourcegraphClient,
    }),
  ]
}

export { CodeTrigramIndex }
