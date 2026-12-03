// Claude Desktop third-party inference import format (separate from Claude Code settings).
export function buildClaudeDesktopConfig(baseUrl: string, apiKey: string): string {
  const url = new URL(baseUrl);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Invalid Claude Desktop gateway URL');
  }
  return JSON.stringify({
    $schemaVersion: 2,
    inference: {
      provider: 'gateway',
      baseUrl: url.toString().replace(/\/$/, ''),
      credential: { kind: 'static', apiKey: apiKey.trim() || 'sk-YOUR_KEY' },
    },
    hasCompletedOnboarding: true,
    models: { discoveryEnabled: true },
  }, null, 2);
}
