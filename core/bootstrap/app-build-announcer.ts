import type { AppBuild } from '../extensions/app-builds.ts'
import type { AppPreviewRef } from '../extensions/app-builder.ts'
import type { Store } from '../storage/store.ts'
import type { MutableBootRefs } from './types.ts'

/** The owner reads this in the language they asked in. */
function announcement(build: AppBuild): string {
  const { name, prompt, mode, state, error, agent } = build
  const chinese = /\p{Script=Han}/u.test(name + prompt)
  const summary = build.summary ? `\n\n${build.summary}` : ''
  if (state === 'failed') {
    const kept = mode === 'modify'
    return chinese
      ? `「${name}」没有${kept ? '改' : '做'}成：${error}\n${kept ? '原来的版本没有动。' : '没有安装任何东西。'}`
      : `"${name}" was not ${kept ? 'changed' : 'built'}: ${error}\n${kept ? 'The version you have is untouched.' : 'Nothing was installed.'}`
  }
  if (state === 'awaiting_approval') {
    return chinese
      ? `${agent} ${mode === 'modify' ? '改好了' : '做好了'}「${name}」。先看预览和它要的权限，你同意后才会${mode === 'modify' ? '更新' : '安装'}。${summary}`
      : `${agent} finished "${name}". Check the preview and the permissions it asks for. It is ${mode === 'modify' ? 'updated' : 'installed'} only after you approve.${summary}`
  }
  return chinese
    ? `${agent} ${mode === 'modify' ? '改好了' : '做好了'}「${name}」，已经可以用。它没有要求新的权限。${summary}`
    : `${agent} finished "${name}" and it is ready to use. It asked for no new permissions.${summary}`
}

/** Posts the end of a build into the chief conversation, where the owner asked for it. */
export function createAppBuildAnnouncer({ store, owner, nowMs, refs }: {
  readonly store: Store
  readonly owner: string
  readonly nowMs: () => number
  readonly refs: MutableBootRefs
}): (build: AppBuild, preview?: AppPreviewRef) => void {
  return (build, appPreview) => {
    const answer = announcement(build)
    const requestId = `app_build:${build.buildId}`
    store.harness.upsertDurableRequest({
      owner, scope: 'chief_ask', requestId, status: 'completed', mainQuestion: '', nowMs: nowMs(),
      responseJson: JSON.stringify({ answer, ...(appPreview && { appPreview }) }),
    })
    refs.api?.publishCustom('chief.proactive_turn', { owner, turnId: `${requestId}:assistant`, answer, ...(appPreview && { appPreview }) })
    refs.api?.inboxEvents.changed(owner)
  }
}
