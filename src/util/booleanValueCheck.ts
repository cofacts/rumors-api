/**
 * @param args - the command line, as passed to yargs
 * @param names - names of boolean options, as on the command line
 * @returns a yargs `check` that rejects `--name=value` unless the value is true or false. yargs
 *   parses any other value, such as `--dry-run=yes`, to false without an error.
 */
export default function booleanValueCheck(args: string[], names: string[]) {
  return (): true => {
    for (const arg of args) {
      if (arg === '--') break;
      const [, key, value] = arg.match(/^--([^=]+)=(.*)$/s) ?? [];
      if (key === undefined) continue;
      // yargs takes --dryRun for --dry-run
      const name = key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
      if (names.includes(name) && value !== 'true' && value !== 'false')
        throw new Error(`--${name} takes no value, or true or false`);
    }
    return true;
  };
}
