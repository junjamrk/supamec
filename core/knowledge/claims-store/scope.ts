export function referencesScopedPage(text: string): boolean {
  return /(?:^|[^\p{L}\p{N}_-])scoped[/\\]/iu.test(text)
}
