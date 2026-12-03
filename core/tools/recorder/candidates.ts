// Require repository context. Arbitrary slash-separated names, URL paths and
// ticket/message numbers in the appendix are not repository or ticket keys.
const repo = String.raw`[A-Za-z0-9][\w.-]*(?:/[A-Za-z0-9][\w.-]*)+`;
const numberId = /^[1-9]\d{0,31}$/;
const mrLink = new RegExp(String.raw`\bcode(?:-tx)?\.byted\.org/(${repo})/(?:-/)?merge_requests/(\d+)\b`, 'gi');
const mrShort = new RegExp(String.raw`(?<![\w./-])(${repo})\s*(?:!|\#|/MR[ /#!-]*|\s+MR\s*[#!]?)\s*(\d+)\b`, 'gi');
const bareRepo = new RegExp(String.raw`^\s*(${repo})\s*$`);
const scmPatterns = [
  new RegExp(String.raw`(?:\bSCM\b(?:\s+(?:repo(?:sitory)?|build))?|仓库(?:路径)?|\brepo(?:sitory)?(?:[_ -](?:path|name))?)["'\s:=：\x60]*(${repo})`, 'gi'),
  new RegExp(String.raw`(?<![\w./-])(${repo})\s+(?:v?\d+\.){2,}\d+\b`, 'gi'),
  new RegExp(String.raw`\bcode(?:-tx)?\.byted\.org/(${repo}?)\b(?=/(?:-|merge_requests|blob|tree|commit|commits|issues|pulls|releases)(?:/|\b)|[?#\s|)>"'\x60]|$)`, 'gi'),
];

export function collectRepos(text: string, repos: Set<string>): void {
  // Some card payloads contain a second layer of JSON-escaped strings.
  const plain = text.replace(/\\(["/])/g, '$1');
  const bare = bareRepo.exec(plain);
  if (bare) repos.add(bare[1]!);
  for (const pattern of scmPatterns) {
    for (const match of plain.matchAll(pattern)) {
      const path = match[1]!.replace(/\.git$|[.]+$/g, '');
      if (!path.includes('..') && !path.includes('://')) repos.add(path);
    }
  }
}

export function parseCandidates(markdown: string) {
  const bpm = new Set<string>();
  const instances = new Set<string>();
  const risks = new Set<string>();
  const flows = new Set<string>();
  const repos = new Set<string>();
  const shorthand: { name: string; number: string }[] = [];
  const mrs = new Map<string, { repo: string; number: string }>();
  for (const row of markdown.split(/\r?\n/)) {
    if (!/^\s*\|/.test(row)) continue;
    // Consume complete, explicitly written IDs. Never expand ranges or abbreviated suffixes.
    for (const m of row.matchAll(/(?:\bBPM(?:\s*(?:ticket|单号|单))?[\s:#：`]*|bpm\.bytedance\.net\/record\/|bits\.bytedance\.net\/permission_ticket\/)(\d{5,}(?:(?:\s*[,，/…]\s*|\s*\.\.\.\s*)\d{5,})*)/gi)) {
      for (const id of m[1]!.match(/\d{5,}/g)!) {
        if (numberId.test(id)) bpm.add(id);
      }
    }
    for (const m of row.matchAll(/(?:\binstance(?:[_\s-]*(?:id|code))?|审批实例(?:\s*id)?)[\s:=：#`"/]+([a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}|[a-f\d]{24}|\d{5,32})\b/gi)) instances.add(m[1]!);
    for (const m of row.matchAll(/(?:\b(?:my-)?risk(?:[_\s-]*id)?|\b(?:Byte)?SOC|风险(?:\s*id)?)[\s:=：#`"/]+([a-f\d]{24})\b/gi)) risks.add(m[1]!);
    for (const m of row.matchAll(/(?:\bflow(?:[_\s-]*id)?[\s:=：#`"/]+|\/oncall\/(?:lark\/)?flow\?(?:[^\s|]*?&)?id=)([1-9]\d{0,31})\b/gi)) flows.add(m[1]!);
    for (const pattern of [mrLink, mrShort]) {
      for (const match of row.matchAll(pattern)) {
        const [, path, number] = match;
        if (!numberId.test(number!)) continue;
        mrs.set(path + '!' + number, { repo: path!, number: number! });
        repos.add(path!);
      }
    }
    for (const m of row.matchAll(/(?<![\w./-])([a-z\d][\w.-]*)\s*!\s*(\d+)\b/gi)) {
      if (numberId.test(m[2]!)) shorthand.push({ name: m[1]!, number: m[2]! });
    }
    collectRepos(row, repos);
  }
  // A short repo name is usable only if another row supplies a unique full path.
  for (const { name, number } of shorthand) {
    const paths = [...repos].filter(path => path.endsWith('/' + name));
    if (paths.length === 1) mrs.set(paths[0] + '!' + number, { repo: paths[0]!, number });
  }
  return { bpm, instances, risks, flows, mrs, repos };
}
