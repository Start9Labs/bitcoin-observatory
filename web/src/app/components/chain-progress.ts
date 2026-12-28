import { Component, computed, inject, input } from '@angular/core'
import { TuiProgress } from '@taiga-ui/kit'

import { FeedService } from '../services/feed.service'

/** How far the server has read a stretch of the chain, or the node has verified it. */
@Component({
  selector: 'label[appChainProgress]',
  template: `
    <span class="g-between">
      {{ label() }}
      <b class="g-mono">
        {{ store.answering() ? percent() + '%' : 'Paused' }}
      </b>
    </span>
    @if (store.answering()) {
      <progress
        tuiProgressBar
        size="xs"
        [max]="total()"
        [value]="read()"
      ></progress>
    }
    <span tuiSubtitle class="g-secondary">
      @if (store.answering()) {
        <ng-content />
      } @else {
        Continues once Bitcoin answers.
      }
    </span>
  `,
  imports: [TuiProgress],
})
export class ChainProgress {
  protected readonly store = inject(FeedService)

  public readonly label = input.required<string>({ alias: 'appChainProgress' })
  public readonly read = input.required<number>()
  public readonly total = input.required<number>()

  /** Rounded down, so that 100% is never early. */
  protected readonly percent = computed(() =>
    Math.floor(
      Math.min(1, Math.max(0, this.read() / Math.max(1, this.total()))) * 100,
    ),
  )
}
