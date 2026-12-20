/** Built-in search schemas are flat. Argument order has no effect on results. */
export function searchKey(name: string, args: Record<string, unknown>): string {
  return JSON.stringify([name, Object.keys(args).sort().map((key) => [key, args[key]])]);
}
