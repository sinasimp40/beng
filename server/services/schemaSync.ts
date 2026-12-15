export function shouldSyncDatabaseSchema(params: {
  previousContent: Uint8Array | null;
  nextContent: Uint8Array | null;
  nextFileExists: boolean;
}): boolean {
  if (!params.nextFileExists) return params.previousContent !== null;
  if (params.nextContent === null || params.previousContent === null) return true;
  return !Buffer.from(params.previousContent).equals(Buffer.from(params.nextContent));
}
