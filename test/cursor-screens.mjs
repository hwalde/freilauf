// Freilauf tests — the screens of cursor's TUI (Grok Build 2.0.25), in the shape
// real runs left them: 200×50 cells, every row placed with a cursor position, not
// one line break in the stream.

const WIDTH = 200
const HEIGHT = 50
const SIDEBAR = 39

/** `right`: the rows next to the sidebar, the last one at the bottom edge. */
function withSidebar(right) {
  const left = ['  + New Agent', '', '  Sessions', '  Today', ' ▏◆ Implement the task…  now']
  return Array.from({ length: HEIGHT }, (_, i) =>
    `${(left[i] ?? '').padEnd(SIDEBAR)}│${right[i - (HEIGHT - right.length)] ?? ''}`)
}

const REFUSED_SUBAGENT = '     ◆ Subagent failed in 1m0s (Session error: Rate limited: "You\'ve hit your usage limit for Opus: Switch to a different model or set a Spend Limit to cont'

export const LIMIT_DIALOG = [
  '  ┃',
  "  ┃  You've hit your usage limit",
  '  ┃',
  '  ┃  Switch to a different model or set a Spend Limit to continue with Gemini. Your usage limits will reset when your monthly cycle ends on 1/14/2027.',
  '  ┃',
  '  ┃  1 (○) View Usage                 www.cursor.com/dashboard?tab=usage',
  '  ┃  2 (○) Upgrade to Pro+            cursor.com/api/auth/checkoutDeepControl?tier=pro_plus&allowTrial=false',
  '  ┃  3 (○) Continue with API pricing  cursor.com/dashboard/spending',
  '  ┃  4 (○) Try Again                  Resubmit the last prompt once you have usage again',
  '  ┃',
  `  ┃  ${'↑/↓ navigate · y copy'.padEnd(140)}Enter:submit`,
  '  ┃',
]
const INPUT_BOX = [
  `  ╭${'─'.repeat(150)}`,
  '  │ ❯',
  `  ╰${'─'.repeat(150)}`,
  '',
  '  Shift+Tab:mode  │  Ctrl+c:cancel  │  Ctrl+x:shortcuts',
  '',
]

/** The account is out of usage: the dialog stands where the input box was. */
export const limitScreen = withSidebar([REFUSED_SUBAGENT, '', ...LIMIT_DIALOG, '',
  '  Tab:next answer  │  Esc:scrollback  │  Shift+x:dismiss', ''])

/** A working agent: a subagent was refused, and it has the dialog's own text on its screen. */
export const workingScreen = withSidebar([REFUSED_SUBAGENT, '     ◈ Read notes/limit-dialog.txt', ...LIMIT_DIALOG,
  ...INPUT_BOX])

/** The dialog in a narrow window: the text and the line of key hints wrap. */
export const narrowLimitScreen = [REFUSED_SUBAGENT.slice(0, 60), '', '  ┃', "  ┃  You've hit your usage limit", '  ┃',
  '  ┃  Switch to a different model or set a Spend Limit to', '  ┃  continue with Gemini. Your usage limits will reset when',
  '  ┃  your monthly cycle ends on 1/14/2027.', '  ┃', ...LIMIT_DIALOG.slice(5, 9).map(z => z.slice(0, 60)), '  ┃',
  '  ┃  ↑/↓ navigate · y copy', '  ┃  Enter:submit', '  ┃', '', '  Tab:next answer  │  Esc:scrollback', '  Shift+x:dismiss', '']

/** The same text above a question the agent itself asks: another dialog's footer. */
export const questionScreen = withSidebar([...LIMIT_DIALOG.slice(0, -2), '', '  ┃', '  ┃  Which file first?', '  ┃',
  '  ┃  ↑/↓ navigate · y copy', '  ┃', '', '  Tab:next answer  │  Esc:scrollback  │  Shift+x:dismiss', ''])

/** Logged out: a full screen without the sidebar. */
export const signInScreen = Object.assign(Array(HEIGHT).fill(''), {
  12: `${' '.repeat(95)}Grok Build`,
  15: `${' '.repeat(89)}Choose a sign-in method`,
  17: `${' '.repeat(74)}▶ Sign in with Cursor`,
  18: `${' '.repeat(76)}For Cursor and unified accounts, and work SSO`,
  20: `${' '.repeat(76)}Sign in with Grok`,
  23: `${' '.repeat(76)}Use a Cursor or xAI API key`,
  49: '   Select ↑/↓ | Continue Enter | Continue signed out Esc | Quit Ctrl+q',
})

/** The bytes the TUI sends for these rows. */
export const paint = (rows) => '\x1b[?25l' + rows.map((row, i) =>
  `\x1b[${i + 1};1H\x1b[38;2;200;200;200;48;2;20;20;20m${row.slice(0, WIDTH - 1).padEnd(WIDTH - 1)}\x1b[39;49m`).join('') + '\x1b[0m'
