export interface ParsedArgs {
  positional: string[];
  flags: Record<string, string | true>;
}

/**
 * Only tokens shaped like a flag are flags: `--name`, `--name=value`, `-n`.
 * Anything else that merely starts with a dash — a Markdown list body
 * ("- item\n- item"), "-5", "- " — is a positional value. Before, such a
 * memory body was swallowed as a flag and the doc was created empty.
 */
const LONG_FLAG = /^--[A-Za-z][\w.-]*(=[\s\S]*)?$/;
const SHORT_FLAG = /^-[A-Za-z][\w-]*$/;

function isFlagToken(a: string): boolean {
  return LONG_FLAG.test(a) || SHORT_FLAG.test(a);
}

/**
 * Light argparse. Supports `--name value`, `--name=value`, and `-n value`.
 * `--` ends flag parsing.
 */
export function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | true> = {};
  let i = 0;
  while (i < argv.length) {
    const a = argv[i]!;
    if (a === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (LONG_FLAG.test(a)) {
      const eq = a.indexOf('=');
      if (eq >= 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
        i++;
      } else {
        const next = argv[i + 1];
        // A lone "-" is a value (conventionally "read from stdin"), not a flag.
        if (next !== undefined && !isFlagToken(next) && next !== '--') {
          flags[a.slice(2)] = next;
          i += 2;
        } else {
          flags[a.slice(2)] = true;
          i++;
        }
      }
    } else if (SHORT_FLAG.test(a)) {
      const next = argv[i + 1];
      if (next !== undefined && !isFlagToken(next) && next !== '--') {
        flags[a.slice(1)] = next;
        i += 2;
      } else {
        flags[a.slice(1)] = true;
        i++;
      }
    } else {
      positional.push(a);
      i++;
    }
  }
  return { positional, flags };
}
