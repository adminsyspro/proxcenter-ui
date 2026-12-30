import type { Dispatch, KeyboardEvent, SetStateAction } from 'react'

import type { BrandingConfig } from '@/contexts/BrandingContext'

type Setter<T> = Dispatch<SetStateAction<T>>

export interface LoginCredentialsFormProps {
  authMethod: string
  email: string
  setEmail: Setter<string>
  username: string
  setUsername: Setter<string>
  password: string
  setPassword: Setter<string>
  isPasswordShown: boolean
  setIsPasswordShown: Setter<boolean>
  rememberMe: boolean
  setRememberMe: Setter<boolean>
  capsLock: boolean
  onPasswordKey: (event: KeyboardEvent) => void
  loading: boolean
  onSubmit: () => void
}

export interface LoginTotpStepProps {
  // The account being signed in: e-mail or directory username.
  account: string
  // Bumped on every refused code, so the digit boxes start empty again.
  attempt: number
  loading: boolean
  error: string
  onSubmit: (code: string) => void
  onBack: () => void
  onSwitchMode: () => void
}

export interface LoginFormPanelProps extends LoginCredentialsFormProps {
  branding: BrandingConfig
  ldapEnabled: boolean
  oidcEnabled: boolean
  oidcProviderName: string
  showLocalForm?: boolean
  setAuthMethod: Setter<string>
  error: string
  onSso: () => void
  mounted: boolean
  // Set once the password was accepted and a second factor is asked for.
  totpStep?: LoginTotpStepProps | null
}

export interface LoginShellProps extends LoginFormPanelProps {
  brandingLoading: boolean
}
