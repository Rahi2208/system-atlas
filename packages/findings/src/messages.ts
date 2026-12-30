// Message codes and argument builders (B6): a finding says a CODE and ARGS, never a finished sentence.
// The UI dictionary (M4.3) turns a code into text.
export const MESSAGE_CODES = {
  noJson204: 'rule.noJson204',
  guard204: 'fix.guard204',
  dropJson: 'fix.dropJson',
} as const;

export interface Message {
  code: string;
  args: (string | number)[];
}

/** `rule.noJson204`: args `[<METHOD> <route>, <file>:<line>]` */
export const noJson204 = (methodRoute: string, file: string, line: number): Message => ({ code: MESSAGE_CODES.noJson204, args: [methodRoute, `${file}:${line}`] });
/** `fix.guard204`: args `[<function name>, <file>:<line>]` */
export const guard204 = (fnName: string, file: string, line: number): Message => ({ code: MESSAGE_CODES.guard204, args: [fnName, `${file}:${line}`] });
/** `fix.dropJson`: args `[<function name>, <file>:<line>]` */
export const dropJson = (fnName: string, file: string, line: number): Message => ({ code: MESSAGE_CODES.dropJson, args: [fnName, `${file}:${line}`] });
