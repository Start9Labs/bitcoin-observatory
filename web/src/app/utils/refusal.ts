import { effect, type ResourceRef } from '@angular/core'
import { Refusal } from '@observatory/scene/feed'
import { timer } from 'rxjs'

/** The HTTP status behind a failed request, where it got an answer at all. */
export const statusOf = (error: unknown) =>
  error instanceof Refusal ? error.status : null

/** Whether the server has asked for a pause, which `retryRefused` waits out. */
export const isRefused = (resource: ResourceRef<unknown>) =>
  statusOf(resource.error()) === 429

export const refresh = (resource: ResourceRef<unknown>) =>
  !isRefused(resource) && resource.reload()

const FIRST_WAIT = 5
const LONGEST_WAIT = 60

/** Loads again after a refusal for asking too often: when the server said to, or else after twice as long each time. */
export function retryRefused(resource: ResourceRef<unknown>) {
  let wait = FIRST_WAIT
  return effect(onCleanup => {
    if (resource.hasValue()) wait = FIRST_WAIT
    const error = resource.error()
    if (!(error instanceof Refusal) || error.status !== 429) return
    const retry = timer((error.retryAfter ?? wait) * 1000).subscribe(() =>
      resource.reload(),
    )
    if (error.retryAfter === null) wait = Math.min(wait * 2, LONGEST_WAIT)
    onCleanup(() => retry.unsubscribe())
  })
}
