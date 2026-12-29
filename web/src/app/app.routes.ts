import { inject } from '@angular/core'
import { Routes } from '@angular/router'

import { AuthService } from './services/auth.service'
import { matchCard } from './utils/link'

const authenticated = () => !!inject(AuthService).session()?.authenticated

export const routes: Routes = [
  {
    matcher: matchCard,
    canMatch: [authenticated],
    loadComponent: () => import('./routes/dashboard'),
  },
  {
    path: '**',
    canMatch: [() => !authenticated()],
    loadComponent: () => import('./routes/login'),
  },
  { path: '**', redirectTo: '' },
]
