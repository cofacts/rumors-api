/**
 * @param names - names of number options, as on the command line
 * @returns a yargs `check` that rejects a value that is not a positive integer. yargs parses
 *   `--limit abc` to NaN without an error, and a repeated option to an array.
 */
export default function positiveIntegerCheck(names: string[]) {
  return (argv: Record<string, unknown>): true => {
    for (const name of names) {
      const value = argv[name];
      if (value === undefined) continue;
      if (!Number.isInteger(value) || (value as number) <= 0)
        throw new Error(`--${name} must be a positive integer`);
    }
    return true;
  };
}
