/**
 * @param names - names of string options, as on the command line
 * @returns a yargs `check` that rejects an empty value, as in `--from "$UNSET_VARIABLE"`, which
 *   a script would otherwise take for an option that was not given.
 */
export default function nonEmptyCheck(names: string[]) {
  return (argv: Record<string, unknown>): true => {
    for (const name of names) {
      if (argv[name] === '') throw new Error(`--${name} must not be empty`);
    }
    return true;
  };
}
