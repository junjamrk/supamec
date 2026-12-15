// For the compiler's "when <field>=<value>, <decision> is <value>" form, never
// match the condition and consequence independently across different branches.
// Unknown syntax or multiple decisions are ambiguous and supply no evidence.
export function decisionForRule(rule: string, fields: ReadonlyMap<string, string>): { field: string; value: string } | null {
  let matched: { field: string; value: string } | null = null
  for (const clause of rule.split(/[;；]|\.\s+(?=when\b|if\b)/iu)) {
    const branch = /^(?:when|if)\s+([\w-]+)\s*=\s*([\w-]+)\s*,\s*([\w-]+)(?:\s+is\s+|\s*=\s*)([\w-]+)\.?$/iu.exec(clause.trim())
    if (!branch) return null
    if (fields.get(branch[1]!) !== branch[2]) continue
    if (matched || branch[1] === branch[3]) return null
    matched = { field: branch[3]!, value: branch[4]! }
  }
  return matched
}

export function matchesDecision(rule: string, output: string): boolean {
  if (/\b(?:if|when|not|never|unless|instead|except)\b|[否不未]|[?？]/iu.test(output)) return false
  const fields = new Map<string, string>()
  for (const [, name, value] of output.matchAll(/\b([\w-]+)(?:\s*=\s*|\s+is\s+)([\w-]+)(?=$|[\s).,;])/gu)) {
    if (fields.has(name!)) return false
    fields.set(name!, value!)
  }
  const result = decisionForRule(rule, fields)
  return !!result && fields.get(result.field) === result.value
}
