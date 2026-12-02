import type { AccessProvider } from '@shared/credit-access';

// Both services issue sk- keys. Identify them by a successful usage check,
// never by key length/prefix, request history, or a previous browser session.
export async function checkAccessProviders<Primary, Credit>(checks: {
  primary: () => Promise<Primary>;
  sub: () => Promise<Credit>;
}, provider?: AccessProvider) {
  if (provider === 'sub') return { provider: 'sub' as const, value: await checks.sub() };
  if (provider === 'primary') return { provider: 'primary' as const, value: await checks.primary() };
  let primaryError: unknown;
  try { return { provider: 'primary' as const, value: await checks.primary() }; }
  catch (error) { primaryError = error; }
  try { return { provider: 'sub' as const, value: await checks.sub() }; }
  catch (error) {
    // If a service was unreachable, do not incorrectly tell the customer their
    // key is invalid just because the other service did not recognize it.
    const status = primaryError && typeof primaryError === 'object' && 'status' in primaryError
      ? Number(primaryError.status) : 502;
    if (status === 429 || status >= 500) throw primaryError;
    throw error;
  }
}
