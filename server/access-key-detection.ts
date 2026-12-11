import type { AccessProvider } from '@shared/credit-access';

// Both services issue sk- keys. Identify them by a successful usage check,
// never by key length/prefix, request history, or a previous browser session.
export async function checkAccessProviders<Primary, Credit>(checks: {
  primary: () => Promise<Primary>;
  sub: () => Promise<Credit>;
  vietcod?: () => Promise<unknown>;
}, provider?: AccessProvider) {
  if (provider === 'sub') return { provider: 'sub' as const, value: await checks.sub() };
  if (provider === 'primary') return { provider: 'primary' as const, value: await checks.primary() };
  let primaryError: unknown;
  try { return { provider: 'primary' as const, value: await checks.primary() }; }
  catch (error) { primaryError = error; }
  let subError: unknown;
  try { return { provider: 'sub' as const, value: await checks.sub() }; }
  catch (error) { subError = error; }
  if (checks.vietcod) {
    try { return { provider: 'vietcod' as const, value: await checks.vietcod() }; }
    catch (vietcodError) {
      // Prefer an upstream availability/rate-limit error over an invalid-key
      // result from another service, so outages are not reported as bad keys.
      for (const error of [primaryError, subError, vietcodError]) {
        const status = error && typeof error === 'object' && 'status' in error ? Number(error.status) : 0;
        if (status === 429 || status >= 500 || error instanceof TypeError) throw error;
      }
      throw vietcodError;
    }
  }
  const status = primaryError && typeof primaryError === 'object' && 'status' in primaryError
    ? Number(primaryError.status) : 502;
  if (status === 429 || status >= 500) throw primaryError;
  throw subError;
}
