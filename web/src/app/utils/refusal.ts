import { effect, type ResourceRef } from '@angular/core'
import { Refusal } from '@bitcoin-ui/scene/feed'
import { timer } from 'rxjs'

/** The HTTP status behind a failed request, where it got an answer at all. */
export const statusOf = (error: unknown) =>
  error instanceof Refusal ? error.status : null

export function canRetry(error: unknown): error is Refusal {
  return (
    error instanceof Refusal &&
    (error.status === 429 ||
      (error.status === 503 && error.retryAfter !== null))
  )
}

export const isAwaitingRetry = (resource: ResourceRef<unknown>) =>
  canRetry(resource.error())

export const refresh = (resource: ResourceRef<unknown>) =>
  !isAwaitingRetry(resource) && resource.reload()

const FIRST_WAIT = 5
const LONGEST_WAIT = 60

/** Waits out a rate limit or overload, not a 503 without Retry-After. */
export function retryRefused(resource: ResourceRef<unknown>) {
  let wait = FIRST_WAIT
  return effect(onCleanup => {
    if (resource.hasValue()) wait = FIRST_WAIT
    const error = resource.error()
    if (!canRetry(error)) return
    const retry = timer((error.retryAfter ?? wait) * 1000).subscribe(() =>
      resource.reload(),
    )
    if (error.retryAfter === null) wait = Math.min(wait * 2, LONGEST_WAIT)
    onCleanup(() => retry.unsubscribe())
  })
}
