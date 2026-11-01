export function writeStructuredLog(entry: Record<string, unknown>): void {
  console.log(JSON.stringify(entry));
}
