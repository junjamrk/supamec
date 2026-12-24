import type { Ref } from '../domain.ts'
import type { UserSessionConnector } from '../ports.ts'
import type { ChatLane } from './chat-cross-room.ts'
import { digest, type ChatScope } from './chat-intake.ts'

/**
 * A lane is one conversation of one account. How private it is can change while it is open, so that is not part of
 * its identity: turning on "this Mac only" keeps the conversation's to-dos and what was already read.
 */
export function laneKey(scope: ChatScope) {
  return digest([scope.owner, scope.project, scope.connector, scope.sessionOwner, scope.stream, scope.aliases])
}

export class ChatLanes {
  private readonly rooms = new Map<string, ChatLane>()
  readonly scopeFor: (connector: string, sessionOwner: Ref, stream: Ref) => ChatScope | undefined
  private readonly connectors: Record<string, UserSessionConnector>
  private readonly privacyChanged: (lane: ChatLane) => void

  constructor(
    scopeFor: (connector: string, sessionOwner: Ref, stream: Ref) => ChatScope | undefined,
    connectors: Record<string, UserSessionConnector>,
    privacyChanged: (lane: ChatLane) => void,
  ) {
    this.scopeFor = scopeFor
    this.connectors = connectors
    this.privacyChanged = privacyChanged
  }

  /** Every lane made so far, including those whose source is gone. */
  known(): ChatLane[] { return [...this.rooms.values()] }

  /** Lanes of conversations whose account an installed source still manages. Uninstalling drops them. */
  all(): ChatLane[] {
    return this.known().flatMap(lane => {
      const scope = this.scopeFor(lane.scope.connector, lane.scope.sessionOwner, lane.scope.stream)
      return scope && laneKey(scope) === lane.key ? [this.follow(lane, scope)] : []
    })
  }

  /** The conversation's lane, made when its account's installed source first registers or delivers it. */
  open(source: string, owner: Ref, stream: Ref): ChatLane | undefined {
    const scope = this.scopeFor(source, owner, stream)
    if (!scope) return
    const room = JSON.stringify([source, owner, stream]), known = this.rooms.get(room)
    if (known?.key === laneKey(scope)) {
      const lane = this.follow(known, scope)
      lane.scope = scope
      return lane
    }
    return this.put(scope)
  }

  /** The scope work on this lane may still use. Work started under another privacy level has to start over. */
  live(lane: ChatLane): ChatScope | undefined {
    const scope = this.scopeFor(lane.scope.connector, lane.scope.sessionOwner, lane.scope.stream)
    return scope && laneKey(scope) === lane.key && scope.sensitivity === lane.scope.sensitivity ? scope : undefined
  }

  /** Replacing the lane, rather than editing it, leaves work in flight holding the old privacy level, which `live` rejects. */
  private follow(lane: ChatLane, scope: ChatScope) {
    if (scope.sensitivity === lane.scope.sensitivity) return lane
    const next = this.put(scope)
    this.privacyChanged(next)
    return next
  }

  private put(scope: ChatScope) {
    const connectors = this.connectors
    // A source installed from the market mounts its connector after start-up, so a lane reads the live one.
    const lane: ChatLane = { key: laneKey(scope), scope, get client() {
      const client = connectors[scope.connector]
      if (!client) throw Error('Reading requires a mounted source')
      return client
    } }
    this.rooms.set(JSON.stringify([scope.connector, scope.sessionOwner, scope.stream]), lane)
    return lane
  }
}
