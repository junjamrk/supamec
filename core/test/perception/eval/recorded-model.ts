import type { StructuredModelPort, StructuredModelRequest } from '../../../perception/types.ts'

export class RecordedReplayModelAdapter implements StructuredModelPort {
  readonly providerName = 'recorded-replay'
  readonly isLiveModel = false
  private readonly handlers: Partial<
    Record<StructuredModelRequest<unknown>['purpose'], (userPrompt: string) => unknown>
  >

  constructor(
    handlers: Partial<Record<StructuredModelRequest<unknown>['purpose'], (userPrompt: string) => unknown>> = {},
  ) {
    this.handlers = handlers
  }

  async generateStructured<T>(req: StructuredModelRequest<T>): Promise<T> {
    const fn = this.handlers[req.purpose]
    if (!fn) {
      throw new Error(`No recorded replay handler registered for purpose=${req.purpose}`)
    }
    return req.parse(fn(req.userPrompt))
  }
}
