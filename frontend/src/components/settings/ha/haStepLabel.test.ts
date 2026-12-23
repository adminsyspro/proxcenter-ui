import { describe, expect, it } from 'vitest'

import fr from '@/messages/fr.json'

import { haStepLabel } from './haStepLabel'

const t = (key: string) => (fr.ha.steps as Record<string, string>)[key.replace('steps.', '')]

describe('haStepLabel', () => {
  it('translates the steps the orchestrator names', () => {
    expect(haStepLabel('HAProxy, node by node', t)).toBe('HAProxy, nœud par nœud')
    expect(haStepLabel('closing the legacy access', t)).toBe("fermeture de l'ancien accès")
    expect(haStepLabel('key-encrypting key settings, node by node', t)).toBe('réglages de la clé maîtresse, nœud par nœud')
  })

  it('shows a step it does not know as sent', () => {
    expect(haStepLabel('recreating replica', t)).toBe('recreating replica')
    expect(haStepLabel('toString', t)).toBe('toString')
  })
})
