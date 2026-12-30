import { DecimalPipe } from '@angular/common'
import { Component, inject } from '@angular/core'
import { TuiButton, TuiCell, TuiLink, TuiTitle } from '@taiga-ui/core'

import { ShortenPipe } from '../../../pipes/format'
import { FeedService } from '../../../services/feed.service'
import { SelectionService } from '../../../services/selection.service'
import { WatchingService } from '../../../services/watching.service'

@Component({
  selector: 'app-watching',
  template: `
    @let txindex = store.txindexStatus();
    @for (watch of watching.list(); track watch.txid) {
      <div tuiCell="s">
        <span tuiTitle>
          <button
            class="g-mono"
            tuiLink
            type="button"
            [title]="watch.txid"
            (click)="selection.select({ kind: 'tx', txid: watch.txid })"
          >
            {{ watch.txid | shorten: 20 }}
          </button>
          @if (watch.block; as block) {
            <span tuiSubtitle>
              <span class="g-positive">
                Mined in block {{ block.height | number }}
              </span>
            </span>
          } @else {
            <span tuiSubtitle class="g-secondary">
              {{
                watch.missing
                  ? 'No longer in the mempool'
                  : 'Waiting to be mined'
              }}
            </span>
          }
        </span>
        <button
          appearance="flat-grayscale"
          iconStart="@tui.x"
          size="xs"
          tuiIconButton
          type="button"
          (click)="watching.remove(watch.txid)"
        >
          Stop watching {{ watch.txid | shorten: 20 }}
        </button>
      </div>
    }
    @if (watching.mined() < watching.list().length) {
      @if (txindex === 'missing' || txindex === 'building') {
        <p class="g-warning">
          This page cannot tell when they are mined until this node has a full
          transaction index
        </p>
      } @else if (watching.audible && !watching.allowed()) {
        <p class="g-warning">Click anywhere to enable sound</p>
      }
    }
  `,
  styles: `
    :host {
      --tui-padding-inline: 0;
      font: var(--tui-typography-body-s);
    }

    [tuiLink] {
      align-self: start;
    }

    p {
      margin: 0.5rem 0 0;
    }
  `,
  imports: [DecimalPipe, ShortenPipe, TuiButton, TuiCell, TuiLink, TuiTitle],
})
export class Watching {
  protected readonly store = inject(FeedService)
  protected readonly selection = inject(SelectionService)
  protected readonly watching = inject(WatchingService)
}
