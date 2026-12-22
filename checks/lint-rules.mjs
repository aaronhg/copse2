// copse2's own lint rules. Each one stands for a mistake this repo has actually shipped (docs/QUALITY.md says
// which), and its message explains the CAUSE, because the message is the only part everyone is sure to read.
// Every rule has a planted violation in checks/mutants.data.mjs — `npm run mutants` proves it still fires.

const FN = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const words = (s) => /[A-Za-z]{3}/.test(s);
const isCall = (n, obj, prop) => n.callee.type === 'MemberExpression' && n.callee.object.name === obj && n.callee.property.name === prop;

/** catch {} with nothing in it: which failure is fine here, and why, exists nowhere. */
const silentCatch = {
  meta: { type: 'problem', schema: [], messages: { silent: 'This catch swallows every error and does not say why. A swallowed error is how a dead session kept looking alive. Write the reason inside the braces, or handle the error.' } },
  create: (ctx) => ({
    CatchClause(node) {
      if (node.body.body.length) return;
      if (!ctx.sourceCode.getCommentsInside(node.body).some((c) => words(c.value))) ctx.report({ node, messageId: 'silent' });
    },
  }),
};

/** Promise.race against a timer that is not cleared: the loser keeps the Node process alive. */
const raceClearsTimer = {
  meta: { type: 'problem', schema: [], messages: { race: 'Promise.race does not cancel the loser. Its timer stays pending and holds the process open: every --attach command once sat 5s after printing its answer. Use within(), or clear the timer in a `finally` of this function.' } },
  create(ctx) {
    const clears = (n) => {
      if (!n || typeof n.type !== 'string') return false;
      if (n.type === 'CallExpression' && n.callee.name === 'clearTimeout') return true;
      return (ctx.sourceCode.visitorKeys[n.type] || []).some((k) => [].concat(n[k]).some(clears));
    };
    return {
      CallExpression(node) {
        if (!isCall(node, 'Promise', 'race')) return;
        for (let p = node.parent; p && !FN.has(p.type); p = p.parent) if (p.type === 'TryStatement' && clears(p.finalizer)) return;
        ctx.report({ node, messageId: 'race' });
      },
    };
  },
};

/** sleep(600): nobody can tell a wait that is load-bearing from one that is a guess. */
const waitHasReason = {
  meta: { type: 'problem', schema: [], messages: { bare: 'A wait of {{ms}}ms with no reason. Most of copse2\'s own time used to be fixed sleeps nobody could tell from the ones that matter; removing one that DID matter made enter() tap a gate that was not wired yet. Name it as a constant, or say on this line or the one above what it waits for.' } },
  create: (ctx) => ({
    CallExpression(node) {
      const name = node.callee.name;
      const arg = name === 'sleep' ? node.arguments[0] : name === 'setTimeout' ? node.arguments[1] : null;
      if (!arg || arg.type !== 'Literal' || typeof arg.value !== 'number' || arg.value === 0) return;
      const { start, end } = node.loc;
      const explained = ctx.sourceCode.getAllComments().some((c) => words(c.value) && c.loc.end.line >= start.line - 1 && c.loc.start.line <= end.line);
      if (!explained) ctx.report({ node, messageId: 'bare', data: { ms: arg.value } });
    },
  }),
};

/** code; // about this   // about something else — the second one was pushed here by an edit. */
const oneTrailingComment = {
  meta: { type: 'problem', schema: [], messages: { two: 'Two comments at the end of one line. An edit has pushed a neighbour\'s comment onto this line, and it now describes the wrong code. Move it back to the line it is about.' } },
  create: (ctx) => ({
    Program() {
      for (const c of ctx.sourceCode.getAllComments()) {
        const line = ctx.sourceCode.lines[c.loc.start.line - 1];
        if (c.type === 'Line' && line.slice(0, c.loc.start.column).trim() && /\s{2,}\/\/\s/.test(c.value)) ctx.report({ loc: c.loc, messageId: 'two' });
      }
    },
  }),
};

export default {
  rules: {
    'silent-catch': silentCatch,
    'race-clears-timer': raceClearsTimer,
    'wait-has-reason': waitHasReason,
    'one-trailing-comment': oneTrailingComment,
  },
};
