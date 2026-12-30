import { DatePipe, DecimalPipe } from '@angular/common'
import { Component, inject } from '@angular/core'
import { TuiButton, TuiLink, TuiLoader } from '@taiga-ui/core'
import { TuiList } from '@taiga-ui/layout'

import { Copy } from '../../../components/copy'
import { BtcPipe, DurationPipe, FeeRatePipe } from '../../../pipes/format'
import { RefusalPipe } from '../../../pipes/refusal'
import { FeedService, NOW } from '../../../services/feed.service'
import { SelectionService } from '../../../services/selection.service'
import { WatchingService } from '../../../services/watching.service'
import { Payee } from './payee'

@Component({
  selector: 'app-tx-card',
  template: `
    @let txindex = store.txindexStatus();
    @if (selection.tx.error(); as error) {
      <p class="g-secondary">{{ error | refusal }}</p>
    } @else if (selection.tx.value(); as tx) {
      @if (tx.height === null) {
        <section>
          @if (watching.find(tx.txid)) {
            <button
              appearance="secondary"
              iconStart="@tui.bell-off"
              size="s"
              tuiButton
              type="button"
              (click)="watching.remove(tx.txid)"
            >
              Stop watching
            </button>
            @if (watching.audible) {
              <p class="g-secondary">
                Keep this tab open to hear a sound when it is mined
              </p>
            }
          } @else {
            <button
              appearance="primary"
              iconStart="@tui.bell"
              size="s"
              tuiButton
              type="button"
              [disabled]="txindex !== 'ready'"
              (click)="watching.add(tx.txid)"
            >
              Notify me when mined
            </button>
            @if (txindex === 'missing' || txindex === 'building') {
              <p class="g-secondary">
                This page cannot tell when it is mined until this node has a
                full transaction index
              </p>
            }
          }
        </section>
      }
      <dl compact tuiList="s">
        <dt>Id</dt>
        <dd [appCopy]="tx.txid"></dd>
        <dt>Status</dt>
        @if (tx.height === null) {
          <dd>
            <button
              tuiLink
              type="button"
              (click)="selection.follow({ kind: 'mempool' })"
            >
              In the mempool
            </button>
          </dd>
          @if (tx.mempool; as mempool) {
            <dt>Waiting</dt>
            <dd>{{ now() - mempool.enteredAt | duration }}</dd>
            <dt>Ancestors</dt>
            <dd>{{ mempool.ancestors | number }}</dd>
            <dt>Descendants</dt>
            <dd>{{ mempool.descendants | number }}</dd>
          }
        } @else {
          <dd>{{ tx.confirmations | number }} confirmations</dd>
          <dt>Block</dt>
          <dd>
            <button
              tuiLink
              type="button"
              (click)="selection.follow({ kind: 'block', height: tx.height })"
            >
              {{ tx.height | number }}
            </button>
          </dd>
        }
        @if (tx.time !== null) {
          <dt>Time</dt>
          <dd>{{ tx.time * 1000 | date: 'd MMM y, HH:mm:ss' }}</dd>
        }
        <dt>Total output</dt>
        <dd>{{ tx.outputValue | btc }}</dd>
        @if (tx.fee !== null) {
          <dt>Fee</dt>
          <dd>{{ tx.fee | number }} sat</dd>
        }
        @if (tx.feeRate !== null) {
          <dt>Fee rate</dt>
          <dd>{{ tx.feeRate | feeRate }} sat/vB</dd>
        }
      </dl>
      <section>
        <h3>
          {{ tx.inputCount | number }}
          {{ tx.inputCount === 1 ? 'input' : 'inputs' }}
        </h3>
        <dl compact tuiList="s">
          @for (input of tx.inputs; track $index) {
            <dt>
              @if (input.value !== null) {
                {{ input.value | btc }}
              } @else {
                {{ input.txid ? 'Value unknown' : 'New coins' }}
              }
            </dt>
            @if (input.address; as address) {
              <dd [appPayee]="address"></dd>
            } @else if (input.txid; as txid) {
              <dd>
                <button
                  tuiLink
                  type="button"
                  (click)="selection.follow({ kind: 'tx', txid })"
                >
                  {{ txid.slice(0, 8) }}…:{{ input.vout }}
                </button>
              </dd>
            } @else {
              <dd>Coinbase</dd>
            }
          }
        </dl>
        @if (tx.inputCount > tx.inputs.length) {
          <p class="g-secondary">
            and {{ tx.inputCount - tx.inputs.length | number }} more
          </p>
        }
      </section>
      <section>
        <h3>
          {{ tx.outputCount | number }}
          {{ tx.outputCount === 1 ? 'output' : 'outputs' }}
        </h3>
        <dl compact tuiList="s">
          @for (output of tx.outputs; track $index) {
            <dt>{{ output.value | btc }}</dt>
            @if (output.address; as address) {
              <dd [appPayee]="address"></dd>
            } @else {
              <dd>{{ output.type === 'nulldata' ? 'Data' : output.type }}</dd>
            }
          }
        </dl>
        @if (tx.outputCount > tx.outputs.length) {
          <p class="g-secondary">
            and {{ tx.outputCount - tx.outputs.length | number }} more
          </p>
        }
      </section>
      <section>
        <h3>Encoding</h3>
        <dl compact tuiList="s">
          <dt>Size</dt>
          <dd>{{ tx.size | number }} B</dd>
          <dt>Virtual size</dt>
          <dd>{{ tx.vsize | number }} vB</dd>
          <dt>Weight</dt>
          <dd>{{ tx.weight | number }} WU</dd>
          <dt>Version</dt>
          <dd>{{ tx.version }}</dd>
          <dt>Locktime</dt>
          <dd>
            @if (!tx.locktime) {
              None
            } @else if (tx.locktime < 500_000_000) {
              Block {{ tx.locktime | number }}
            } @else {
              {{ tx.locktime * 1000 | date: 'd MMM y, HH:mm' }}
            }
          </dd>
          <dt>Replaceable</dt>
          <dd>{{ tx.replaceable ? 'Yes' : 'No' }}</dd>
          <dt>Witness id</dt>
          <dd [appCopy]="tx.wtxid"></dd>
        </dl>
      </section>
    } @else if (selection.tx.status() === 'loading') {
      <tui-loader />
    } @else {
      <p class="g-secondary">
        @if (txindex === 'missing') {
          This node keeps no transaction index, so it can only show transactions
          in its mempool
        } @else {
          This node cannot find this transaction
        }
      </p>
    }
  `,
  styles: `
    [tuiButton] + p {
      margin-block-start: 0.5rem;
    }
  `,
  host: { class: 'g-card' },
  imports: [
    RefusalPipe,
    BtcPipe,
    Copy,
    DatePipe,
    DecimalPipe,
    DurationPipe,
    FeeRatePipe,
    Payee,
    TuiButton,
    TuiLink,
    TuiList,
    TuiLoader,
  ],
})
export class TxCard {
  protected readonly store = inject(FeedService)
  protected readonly selection = inject(SelectionService)
  protected readonly watching = inject(WatchingService)
  protected readonly now = inject(NOW)
}
