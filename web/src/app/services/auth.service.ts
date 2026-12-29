import { inject, Service, signal } from '@angular/core'
import { Router } from '@angular/router'
import type { Session } from '@bitcoin-ui/scene/api'
import { logout, session } from '@bitcoin-ui/scene/feed'
import { TuiNotificationService } from '@taiga-ui/core'

import { statusOf } from '../utils/refusal'

@Service()
export class AuthService {
  private readonly router = inject(Router)
  private readonly notifications = inject(TuiNotificationService)

  /** Null until the server has answered once. */
  readonly session = signal<Session | null>(null)

  async load() {
    this.session.set(await session().catch(() => this.session()))
  }

  /** Matches the routes again, which picks the login page or the dashboard. */
  async enter() {
    await this.load()
    await this.navigate()
  }

  /** Passes a request through; one that fails because the session ended leaves for the login page. */
  async guard<T>(request: Promise<T>, signal?: AbortSignal) {
    try {
      return await request
    } catch (e) {
      if (!signal?.aborted && statusOf(e) === 401) {
        await this.load()
        if (!this.session()?.authenticated) await this.navigate()
      }
      throw e
    }
  }

  /** The server refused the session; another tab may since have opened a new one. */
  async expire() {
    await this.load()
    this.session.update(
      session => session && { ...session, authenticated: session.public },
    )
    await this.navigate()
  }

  async logout() {
    try {
      await logout()
    } catch {
      this.notifications
        .open('Start9 Bitcoin UI is not answering', {
          label: 'Not logged out',
          appearance: 'negative',
        })
        .subscribe()
      return
    }
    await this.load()
    await this.navigate('/')
  }

  private navigate(url = this.router.url) {
    return this.router.navigateByUrl(url, {
      onSameUrlNavigation: 'reload',
      replaceUrl: true,
    })
  }
}
