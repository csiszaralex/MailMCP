import { CLIENT_NAMES } from '../auth/cimd.js';

/** What a signed-in client is called: its name if it is a known one, else the host of its id. */
export function clientName(clientId: string): string {
  const known = CLIENT_NAMES.get(clientId);
  if (known !== undefined) return known;
  const host = URL.canParse(clientId) ? new URL(clientId).host : '';
  return host === '' ? clientId : host;
}
