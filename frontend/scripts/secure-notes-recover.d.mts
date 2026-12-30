import type { RecoveryKit } from '../src/lib/secureNotes/block'

export function recoverSecureNote(text: string, passphrase: string, kit?: Partial<RecoveryKit>): Promise<string>
