/** Core memory sections → the three groups of the memory pane. */
const SECTION_GROUP = { user: 'rhythm', soul: 'style', memory: 'focus', fact: 'focus' }

export function buildMeView({ memory, memoryStatus, profile }) {
  const active = memory.filter(r => r.status === 'active')
  return {
    profile: { ...profile, pauseMemory: Boolean(memoryStatus?.paused) },
    skills: [],
    memorySentences: active.map(r => ({
      id: r.id, section: SECTION_GROUP[r.section] ?? 'focus', text: r.value, source: r.sourceRef || r.section, updatedAt: r.updatedAt,
      record: { section: r.section, key: r.key, project: r.project, value: r.value, brain: r.brain },
    })),
  }
}
