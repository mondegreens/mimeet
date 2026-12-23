import * as interfacesModule from '../../../../engine/src/voice/interfaces.ts';
import { applyTunables, constant } from './bind.ts';

export function tunablesWith(overrides: Record<string, unknown>): Record<string, unknown> {
  return applyTunables(constant<unknown>(interfacesModule, 'DEFAULT_TUNABLES'), overrides);
}

export const RIG_TUNABLES: Record<string, unknown> = {
  'voice.flush_deadline_ms': 60,
  'voice.context_keepalive_ms': 250,
  'voice.output_deadline_ms': 250,
  'voice.translator_timeout_ms': 3000,
};
