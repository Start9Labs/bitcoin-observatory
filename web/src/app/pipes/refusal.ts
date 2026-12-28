import { Pipe, PipeTransform } from '@angular/core'

import { statusOf } from '../utils/refusal'

/** Why a request failed: the server's own words where it gave any. */
@Pipe({ name: 'refusal' })
export class RefusalPipe implements PipeTransform {
  transform(error: Error) {
    const status = statusOf(error)
    // Without a sentence from the server, the message is the request and its status.
    if (
      (status === 429 || status === 503) &&
      !error.message.endsWith(`: ${status}`)
    )
      return error.message
    return status === 429
      ? 'Too many lookups for now. Trying again shortly'
      : 'Start9 Bitcoin UI is not answering'
  }
}
